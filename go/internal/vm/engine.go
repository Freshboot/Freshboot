//go:build linux

package vm

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/process"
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
	// Rehearse does with a first copy what happens to every one when it opens.
	// It gives a function that ends the machine, and can be nil. See touched.go.
	Rehearse func(ctx context.Context, image Image, machine *VM) (end func(), err error)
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
	group  *process.Group

	mu     sync.Mutex
	open   map[*VM]struct{}
	states map[string]*state

	// lastOpen is when a copy was opened last, in nanoseconds.
	lastOpen atomic.Int64
	stop     context.CancelFunc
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
	if config.FirstUser == 0 {
		config.FirstUser = firstUser
	}
	if config.Log == nil {
		config.Log = slog.New(slog.DiscardHandler)
	}
	group, err := process.New(config.Machines, config.FirstUser, users, config.Log)
	if err != nil {
		return nil, err
	}
	e := &Engine{config: config, group: group, open: map[*VM]struct{}{}, states: map[string]*state{}}
	if err := e.probe(ctx); err != nil {
		e.Close()
		return nil, err
	}
	ctx, e.stop = context.WithCancel(context.WithoutCancel(ctx))
	go e.keepStock(ctx)
	return e, nil
}

// Version is the version of QEMU.
func (e *Engine) Version() string {
	version, _, _ := strings.Cut(e.host.QEMU, " ")
	return version
}

// Close closes every machine.
func (e *Engine) Close() {
	if e.stop != nil {
		e.stop()
	}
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
	e.group.Close()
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
	e.group.Give(v.user)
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
