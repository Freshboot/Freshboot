//go:build linux

package vm

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Config says how an Engine works.
type Config struct {
	// Qemu is the folder of our QEMU, with bin and share in it.
	Qemu string
	// Machines is the folder for what running machines write. Everything in it
	// is deleted at the start. It should be on the same disk as the systems.
	Machines string
	// FirstUser is the first of the user ids for QEMU processes, by default
	// 60600. Each runs as another one. They need no names.
	FirstUser int
	// Settle waits until a system that was just started is ready to be saved:
	// signed in, quiet, with its helper waiting.
	Settle func(ctx context.Context, image Image, machine *VM) error
	// Contents names what Settle puts into a system, for each profile. A system
	// that was saved with something else is saved again.
	Contents map[string]string
	Log      *slog.Logger
}

const (
	// firstUser is in a range that neither Debian nor systemd gives out.
	firstUser = 60600
	users     = 500
)

// Engine starts machines. It is safe to use from many goroutines.
type Engine struct {
	config Config
	host   fingerprint
	users  chan int
	starts chan func()
	stop   chan struct{}
	lock   *os.File

	mu     sync.Mutex
	open   map[*VM]struct{}
	states map[string]*state
}

// Spec is what one machine gets.
type Spec struct {
	Machine protocol.ID
	Size    protocol.MachineSize
	Display protocol.Display
	// Media are CD images. Only Build has them.
	Media []string
}

// New makes an Engine. It needs root, to give every QEMU its own user. Machines
// that a crash left behind are ended and deleted.
func New(ctx context.Context, config Config) (*Engine, error) {
	if os.Geteuid() != 0 {
		return nil, errors.New("running machines needs root, to give each of them a user without any rights")
	}
	if config.FirstUser == 0 {
		config.FirstUser = firstUser
	}
	if config.Log == nil {
		config.Log = slog.New(slog.DiscardHandler)
	}
	e := &Engine{
		config: config,
		users:  make(chan int, users),
		starts: make(chan func()),
		stop:   make(chan struct{}),
		open:   map[*VM]struct{}{},
		states: map[string]*state{},
	}
	for i := range users {
		e.users <- config.FirstUser + i
	}
	//nolint:gosec // Each machine has to get into its own folder, but can't list the others.
	if err := os.MkdirAll(config.Machines, 0o711); err != nil {
		return nil, err
	}
	var err error
	if e.lock, err = os.OpenFile(config.Machines+".lock", os.O_CREATE|os.O_RDWR, 0o600); err != nil {
		return nil, err
	}
	if err := unix.Flock(int(e.lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = e.lock.Close()
		return nil, fmt.Errorf("another program runs machines in %s", config.Machines)
	}
	go e.starter()
	if err := errors.Join(e.clean(), e.probe(ctx)); err != nil {
		e.Close()
		return nil, err
	}
	return e, nil
}

// Version is the version of QEMU.
func (e *Engine) Version() string {
	version, _, _ := strings.Cut(e.host.QEMU, " ")
	return version
}

// Close closes every machine.
func (e *Engine) Close() {
	e.mu.Lock()
	var open []*VM
	for v := range e.open {
		open = append(open, v)
	}
	e.mu.Unlock()
	var wait sync.WaitGroup
	for _, v := range open {
		wait.Go(func() { _ = v.Close() })
	}
	wait.Wait()
	close(e.stop)
	_ = e.lock.Close()
}

func (e *Engine) remember(v *VM) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.open[v] = struct{}{}
}

func (e *Engine) forget(v *VM) {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.open, v)
	// The user goes to the end of the line.
	e.users <- v.user
}

// starter starts all processes from one thread that lives as long as the
// engine. Linux kills them when that thread ends, so none outlives us.
func (e *Engine) starter() {
	runtime.LockOSThread()
	for {
		select {
		case start := <-e.starts:
			start()
		case <-e.stop:
			return
		}
	}
}

func (e *Engine) spawn(cmd *exec.Cmd) error {
	result := make(chan error, 1)
	select {
	case e.starts <- func() { result <- cmd.Start() }:
		return <-result
	case <-e.stop:
		return errors.New("the engine is closed")
	}
}

// clean ends and deletes what a crash left behind.
func (e *Engine) clean() error {
	processes, err := filepath.Glob("/proc/[0-9]*")
	if err != nil {
		return err
	}
	for _, process := range processes {
		info, err := os.Stat(process)
		if err != nil {
			continue
		}
		user := int(info.Sys().(*syscall.Stat_t).Uid)
		command, err := os.ReadFile(process + "/cmdline")
		// The folder is checked too, since another data folder may have an
		// engine of its own.
		if err != nil || user < e.config.FirstUser || user >= e.config.FirstUser+users ||
			!strings.Contains(string(command), e.config.Machines+"/") {
			continue
		}
		id, err := strconv.Atoi(filepath.Base(process))
		if err != nil {
			continue
		}
		e.config.Log.Warn("ending a machine that was left behind", "process", id)
		_ = syscall.Kill(id, syscall.SIGKILL)
		for range 100 {
			if syscall.Kill(id, 0) != nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	left, err := os.ReadDir(e.config.Machines)
	if err != nil {
		return err
	}
	for _, entry := range left {
		err = errors.Join(err, os.RemoveAll(filepath.Join(e.config.Machines, entry.Name())))
	}
	return err
}

// fingerprint is what a saved state depends on.
type fingerprint struct {
	// QEMU is its version, and the hash of the program after it.
	QEMU string `json:"qemu"`
	// Processor is the hash of everything a machine sees of it.
	Processor string `json:"processor"`
	// Hardware is the hash of what QEMU is started with.
	Hardware string `json:"hardware"`
	// Contents is described at Config.
	Contents string `json:"contents,omitzero"`
}

// probe finds out which QEMU and processor this is, by asking QEMU.
func (e *Engine) probe(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	program, err := os.Open(filepath.Join(e.config.Qemu, "bin/qemu-system-x86_64"))
	if err != nil {
		return fmt.Errorf("QEMU is missing: %w", err)
	}
	defer func() { _ = program.Close() }()
	hash := sha256.New()
	if _, err := io.Copy(hash, program); err != nil {
		return err
	}
	v, err := e.start(ctx, "probe", Spec{}, func(_ string, h *hardware, _ *files) error {
		h.probe = true
		return nil
	})
	if err != nil {
		return err
	}
	defer func() { _ = v.Close() }()
	var version struct {
		QEMU struct {
			Major int `json:"major"`
			Minor int `json:"minor"`
			Micro int `json:"micro"`
		} `json:"qemu"`
	}
	var processor struct {
		Model jsontext.Value `json:"model"`
	}
	if err := v.monitor.do(ctx, "query-version", nil, &version); err != nil {
		return v.explain(err)
	}
	host := map[string]any{"type": "full", "model": map[string]any{"name": "host"}}
	if err := v.monitor.do(ctx, "query-cpu-model-expansion", host, &processor); err != nil {
		return v.explain(err)
	}
	if err := processor.Model.Canonicalize(); err != nil {
		return err
	}
	e.host = fingerprint{
		QEMU:      fmt.Sprintf("%d.%d.%d %s", version.QEMU.Major, version.QEMU.Minor, version.QEMU.Micro, short(hash.Sum(nil))),
		Processor: short(sum(processor.Model)),
	}
	return nil
}

func sum(data []byte) []byte {
	hash := sha256.Sum256(data)
	return hash[:]
}

func short(hash []byte) string { return hex.EncodeToString(hash[:12]) }

// fingerprint is what a state saved here and now would have.
func (e *Engine) fingerprint(image Image, size protocol.MachineSize) fingerprint {
	fits := e.host
	// The same start as a real one, only with made up names of files.
	same := hardware{
		Profile: profiles[image.Profile], Spec: Spec{Size: size},
		Firmware: "firmware", Vars: "vars", Disks: []string{"machine", "saved", "installed"}, Memory: "memory", KVM: "kvm",
	}
	fits.Contents = e.config.Contents[image.Profile]
	fits.Hardware = short(sum([]byte(strings.Join(same.args(), "\n"))))
	return fits
}
