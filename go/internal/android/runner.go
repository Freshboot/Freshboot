//go:build linux

package android

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

const (
	// bootTime is how long a phone may take to start from its disk, the first
	// time and later.
	bootTime = 10 * time.Minute
	// A phone is quiet when it used less than quietShare of one processor for
	// quietTime. It gets settleTime for that: a copy of a busy phone is slow for
	// as long as that phone had something left to do.
	quietShare = 0.75
	quietTime  = 5 * time.Second
	settleTime = 8 * time.Minute
)

// Config says where everything is.
type Config struct {
	// Data gets a folder for the running phones.
	Data string
	// Systems are the ones that were built.
	Systems *systems.Store
	// FirstUser is the first of the user ids for emulators, by default 61100.
	// Each runs as another one. They need no names.
	FirstUser int
	Log       *slog.Logger
}

// Runner implements host.Runner for Android, and builds the systems.
type Runner struct {
	config    Config
	group     *process.Group
	wall      netwall.Wall
	processor string

	// saving is full while a phone is being saved. files is held for reading
	// while a copy opens the files of one, and for writing while they go.
	saving chan struct{}
	files  sync.RWMutex

	// boots counts the phones that were started for building.
	boots atomic.Int64

	mu   sync.Mutex
	open map[*machine]struct{}
}

var (
	_ host.Runner   = (*Runner)(nil)
	_ host.Phone    = (*machine)(nil)
	_ systems.Maker = (*Runner)(nil)
)

// New gets ready to run phones, and deletes the ones a crash left behind. It
// gives an error when this server can't keep them walled off.
func New(config Config) (*Runner, error) {
	if err := Works(); err != nil {
		return nil, err
	}
	r := &Runner{config: config, wall: netwall.New(), saving: make(chan struct{}, 1), open: map[*machine]struct{}{}}
	var err error
	if r.processor, err = processor(); err != nil {
		return nil, err
	}
	r.group, err = process.New(filepath.Join(config.Data, "phones"), cmp.Or(config.FirstUser, firstUser), users, config.Log)
	return r, err
}

// Works says why this server can't run phones.
func Works() error {
	if runtime.GOARCH != "amd64" {
		return errors.New("they only run on 64 bit Intel and AMD processors")
	}
	if err := tryFence(); err != nil {
		return fmt.Errorf("this server can't wall them off: %w", err)
	}
	// The fence looks into the emulator, which is a child of ours.
	if text, err := os.ReadFile("/proc/sys/kernel/yama/ptrace_scope"); err == nil && strings.TrimSpace(string(text)) > "1" {
		return errors.New("this server can't wall them off: kernel.yama.ptrace_scope can be 1 at most")
	}
	kvm, err := os.Stat(kvmDevice)
	if err != nil || os.Geteuid() != 0 {
		return nil //nolint:nilerr // Both are said for all machines.
	}
	try := exec.Command("/proc/self/exe") //nolint:noctx // It takes no time.
	try.Args = []string{fenceName, kvmDevice}
	try.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
		Uid: firstUser, Gid: firstUser, Groups: []uint32{kvm.Sys().(*syscall.Stat_t).Gid},
	}}
	if err := try.Run(); err != nil {
		return fmt.Errorf("the user of a phone can't use %s: %w", kvmDevice, err)
	}
	return nil
}

// tryFence asks if Linux has everything the fence needs, which is version 5.9
// and seccomp.
func tryFence() error {
	var version unix.Utsname
	if err := unix.Uname(&version); err != nil {
		return err
	}
	var major, minor int
	if _, err := fmt.Sscanf(unix.ByteSliceToString(version.Release[:]), "%d.%d", &major, &minor); err != nil {
		return err
	}
	if major < 5 || major == 5 && minor < 9 {
		return fmt.Errorf("it needs Linux 5.9 or newer, this is %d.%d", major, minor)
	}
	action := uint32(unix.SECCOMP_RET_USER_NOTIF)
	//nolint:gosec // The kernel takes a pointer.
	if _, _, problem := unix.Syscall(unix.SYS_SECCOMP, unix.SECCOMP_GET_ACTION_AVAIL, 0, uintptr(unsafe.Pointer(&action))); problem != 0 {
		return fmt.Errorf("seccomp does not work: %w", problem)
	}
	return nil
}

// Close closes every phone that is still open.
func (r *Runner) Close() {
	r.mu.Lock()
	var open []*machine
	for m := range r.open {
		open = append(open, m)
	}
	r.mu.Unlock()
	var wait sync.WaitGroup
	for _, m := range open {
		wait.Go(func() { _ = m.Close() })
	}
	wait.Wait()
	r.group.Close()
}

// image gives the files of a system. They stay until done is called.
func (r *Runner) image(system protocol.System) (_ installed, done func(), err error) {
	dir, done, err := r.config.Systems.Use(system.ID)
	if err != nil {
		return installed{}, nil, err
	}
	i, err := loadImage(dir)
	if err != nil {
		done()
		return i, nil, err
	}
	return i, done, nil
}

// Open implements host.Runner.
func (r *Runner) Open(ctx context.Context, spec host.Spec) (host.Machine, error) {
	i, done, err := r.image(spec.System)
	if err != nil {
		return nil, err
	}
	// The emulator has every file open once it answers.
	defer done()
	if spec.Log, err = systems.MarkTraffic(i.dir, spec.Log); err != nil {
		return nil, err
	}
	m, err := r.copy(ctx, i, spec)
	if err != nil {
		return nil, err
	}
	return m, nil
}

func (r *Runner) copy(ctx context.Context, i installed, spec host.Spec) (*machine, error) {
	r.files.RLock()
	defer r.files.RUnlock()
	state, err := r.saved(i, spec.Size)
	if err != nil {
		return nil, err
	}
	p, err := startPhone(ctx, r.group, start{name: string(spec.Name), image: i, saved: state})
	if err != nil {
		return nil, err
	}
	return r.connect(p, i, spec)
}

// boot starts a phone from its disk, for building and saving it. It has no
// network, so nothing in it signs up anywhere and is the same in every copy.
func (r *Runner) boot(ctx context.Context, i installed, state string, save bool) (*machine, error) {
	p, err := startPhone(ctx, r.group, start{
		name: fmt.Sprintf("build-%s-%d", filepath.Base(filepath.Dir(i.dir)), r.boots.Add(1)), image: i, boot: state, save: save,
	})
	if err != nil {
		return nil, err
	}
	return r.connect(p, i, host.Spec{Network: protocol.NetworkPolicy{Mode: protocol.NetworkOff}, Log: func(protocol.Connection) {}})
}

func (r *Runner) connect(p *phone, i installed, spec host.Spec) (*machine, error) {
	// The frames of the phone wait in the socket until now.
	wall, err := r.wall.Attach(p.network, spec.Network, spec.Log)
	if err != nil {
		return nil, errors.Join(err, p.Close())
	}
	m := &machine{phone: p, wall: wall, screen: newDisplay(p, i.about), about: i.about}
	m.ctx, m.stop = context.WithCancel(context.Background())
	m.forget = func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		delete(r.open, m)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.open[m] = struct{}{}
	return m, nil
}

// settle waits until a phone can be saved: it is ready and does nothing.
func (r *Runner) settle(ctx context.Context, m *machine) error {
	boot, cancel := context.WithTimeout(ctx, bootTime)
	defer cancel()
	// Before Android is up, or it shows a notice that the console is on.
	if err := m.silence(boot); err != nil {
		return err
	}
	if err := m.booted(boot); err != nil {
		return err
	}
	// The second one starts at the end.
	if err := m.silence(boot); err != nil {
		return err
	}
	// Once before it is saved, so what a phone reads and starts for this is in
	// memory in every copy.
	if err := m.name(boot, host.Setup{Name: "FB-0000"}); err != nil {
		return err
	}
	return r.quiet(ctx, m)
}

// quiet waits until a phone shows its home screen and does nothing. One that is
// never quiet can be saved too, its copies are only slower.
func (r *Runner) quiet(ctx context.Context, m *machine) error {
	id := m.phone.cmd.Process.Pid
	began := time.Now()
	for started := began; ; {
		since := time.Now()
		before, err := process.CPUTime(id)
		if err != nil {
			return m.phone.explain(err)
		}
		if err := m.phone.pause(ctx, quietTime); err != nil {
			return m.phone.explain(err)
		}
		now, err := process.CPUTime(id)
		if err != nil {
			return m.phone.explain(err)
		}
		isQuiet := (now - before).Seconds() < quietShare*time.Since(since).Seconds()
		out, err := m.ask(ctx, focusLine+"; "+iconsLine)
		if err != nil {
			return m.phone.explain(err)
		}
		name, isHome := "", false
		if found := focused.FindStringSubmatch(out); found != nil {
			name, _ = broken(found[1])
			lines := strings.Split(strings.TrimSpace(out), "\n")
			isHome = strings.Contains(found[1], "launcher") && lines[len(lines)-1] != "0"
		}
		switch {
		case time.Since(began) > bootTime+settleTime:
			return errors.New("the new phone does not get to its home screen")
		case name != "":
			// On a slow server a program may not respond while Android starts.
			// Every copy would have the window that says so. It closes with the
			// program, which Android starts again.
			r.config.Log.Warn("a program of the new phone is broken, it starts again", "name", helper.Clean(name, 256))
			if _, err := m.ask(ctx, "su 0 sh -c "+quote("kill -9 $(pidof "+quote(name)+")")); err != nil {
				return m.phone.explain(err)
			}
			started = time.Now()
		case isHome && (isQuiet || time.Since(started) > settleTime):
			if !isQuiet {
				r.config.Log.Warn("the phone does not get quiet, it is saved anyway")
			}
			// What went wrong until now is not about a copy.
			_, err := m.ask(ctx, "su 0 sh -c "+quote(forget))
			return m.phone.explain(err)
		}
	}
}

// iconsLine counts the apps on the home screen that have a size. While the home
// screen loads there are none.
const iconsLine = `dumpsys activity top | grep -cE 'BubbleTextView\{[0-9a-f]+ V[^}]* [0-9]+,[0-9]+-[1-9]' || true`

// silence stops two programs that are only in the Android of an emulator: a
// shell for its serial port, and one that sends it the whole log all the time.
func (m *machine) silence(ctx context.Context) error {
	for {
		try, cancel := context.WithTimeout(ctx, adbTime)
		_, err := m.sure(try, "su 0 sh -c "+quote("stop console; stop goldfish-logcat"))
		cancel()
		if err == nil {
			return nil
		}
		if waited := m.phone.pause(ctx, askEvery); waited != nil {
			return m.phone.explain(errors.Join(waited, err))
		}
	}
}

// forget deletes the logs of a phone and its reports about crashes.
const forget = "rm -f /data/anr/* /data/tombstones/* /data/system/dropbox/*; logcat -b all -c"
