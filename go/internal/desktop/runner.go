//go:build linux

// Package desktop runs Windows and Linux machines: QEMU from package vm, with
// its network behind package netwall, its screen in package screen and the
// helper of package helper in it.
package desktop

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

const (
	// bootTime is how long a system may take to start and sign in before it is
	// saved, and settleTime how long it may take after that to get quiet.
	bootTime   = 10 * time.Minute
	settleTime = 3 * time.Minute
	// A system is quiet when it used less than quietShare of one processor for
	// quietTime.
	quietShare = 0.1
	quietTime  = 5 * time.Second
)

// Config says where everything is.
type Config struct {
	// Qemu is the folder of our QEMU.
	Qemu string
	// Data has the folder systems, and gets one for the running machines.
	Data string
	// FirstUser is described at vm.Config.
	FirstUser int
	// Helpers is the folder with the helper programs for each kind of system.
	Helpers string
	Log     *slog.Logger
}

// Runner implements host.Runner for Windows and Linux.
type Runner struct {
	config Config
	engine *vm.Engine
	wall   netwall.Wall
	// helpers has the program for each family, which is also the profile.
	helpers map[string]program
}

var _ host.Runner = (*Runner)(nil)

// New starts the engine. It also deletes the machines a crash left behind.
func New(ctx context.Context, config Config) (*Runner, error) {
	r := &Runner{config: config, wall: netwall.New(), helpers: map[string]program{}}
	contents := map[string]string{}
	for family, name := range map[string]string{
		protocol.Linux: "freshboot-helper-linux-amd64", protocol.Windows: "freshboot-helper-windows-amd64.exe",
	} {
		found, err := readProgram(filepath.Join(config.Helpers, name))
		if errors.Is(err, os.ErrNotExist) {
			// The one that was installed with a system stays.
			config.Log.Warn("a helper is missing", "path", found.path)
			continue
		}
		if err != nil {
			return nil, err
		}
		r.helpers[family], contents[family] = found, found.sha256
	}
	var err error
	r.engine, err = vm.New(ctx, vm.Config{
		Qemu: config.Qemu, Machines: filepath.Join(config.Data, "machines"), FirstUser: config.FirstUser,
		Settle: r.settle, Contents: contents, Log: config.Log,
	})
	return r, err
}

// program is a helper for one family of systems.
type program struct {
	path, sha256 string
	size         int64
}

func readProgram(path string) (program, error) {
	found := program{path: path}
	file, err := os.Open(path)
	if err != nil {
		return found, err
	}
	defer func() { _ = file.Close() }()
	hash := sha256.New()
	found.size, err = io.Copy(hash, file)
	found.sha256 = hex.EncodeToString(hash.Sum(nil))
	return found, err
}

// Engine is for whoever builds systems.
func (r *Runner) Engine() *vm.Engine { return r.engine }

// Close closes every machine that is still open.
func (r *Runner) Close() { r.engine.Close() }

func (r *Runner) image(system protocol.System) (vm.Image, error) {
	return vm.LoadImage(systems.Dir(r.config.Data, system.ID))
}

// Fits implements host.Runner.
func (r *Runner) Fits(system protocol.System, size protocol.MachineSize) error {
	image, err := r.image(system)
	if err != nil {
		return err
	}
	return r.engine.Fits(image, size)
}

// Prepare implements host.Runner.
func (r *Runner) Prepare(ctx context.Context, system protocol.System, size protocol.MachineSize) error {
	image, err := r.image(system)
	if err != nil {
		return err
	}
	return r.engine.Prepare(ctx, image, size)
}

// Open implements host.Runner.
func (r *Runner) Open(ctx context.Context, spec host.Spec) (host.Machine, error) {
	image, err := r.image(spec.System)
	if err != nil {
		return nil, err
	}
	v, err := r.engine.Open(ctx, image, vm.Spec{Machine: spec.Name, Size: spec.Size, Display: spec.Display})
	if err != nil {
		return nil, err
	}
	m, err := r.connect(v, spec)
	if err != nil {
		return nil, errors.Join(err, v.Close())
	}
	return m, nil
}

func (r *Runner) connect(v *vm.VM, spec host.Spec) (_ *machine, err error) {
	m := &machine{vm: v, helper: helper.New(v.Helper())}
	m.ctx, m.stop = context.WithCancel(context.Background())
	// Nothing left the machine so far, its frames wait in the socket.
	if m.wall, err = r.wall.Attach(v.Network(), spec.Network, spec.Log); err != nil {
		m.stop()
		return nil, err
	}
	qemu, err := screen.NewQEMU(v.Display(), m.pasted)
	if err != nil {
		m.stop()
		return nil, errors.Join(err, m.wall.Close())
	}
	m.screen = newDisplay(qemu, m.helper)
	m.work.Go(m.afterRestarts)
	return m, nil
}

// settle waits until a system can be saved: somebody is signed in, it has our
// helper, and it has nothing left to do.
func (r *Runner) settle(ctx context.Context, image vm.Image, v *vm.VM) error {
	// It is never closed, since that would show in the saved state.
	link := helper.New(v.Helper())
	ended := func(err error) error { return errors.Join(err, v.Err()) }
	boot, cancel := context.WithTimeout(ctx, bootTime)
	defer cancel()
	facts, err := link.Connect(boot)
	for err == nil && !facts.Session {
		if err = pause(boot, 200*time.Millisecond); err == nil {
			facts, err = link.Facts(boot)
		}
	}
	if err != nil {
		return ended(fmt.Errorf("nobody was signed in: %w", err))
	}
	if err := r.update(ctx, image.Profile, link, facts); err != nil {
		return ended(fmt.Errorf("could not update the helper: %w", err))
	}
	// Once before it is saved, so what the system reads and starts for this is
	// in memory in every copy. It saves half of the time.
	if err := rehearse(boot, link); err != nil {
		return ended(fmt.Errorf("could not set a name: %w", err))
	}
	return ended(quiet(ctx, v))
}

// rehearse gives a system an identity that each copy replaces with its own.
func rehearse(ctx context.Context, link *helper.Link) error {
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		return err
	}
	if _, err := link.Hello(ctx, helper.Identity{Name: "FB-0000", TimeZone: "UTC", Seed: seed}); err != nil {
		return err
	}
	return pause(ctx, helper.IdentityRest+time.Second)
}

// update gives the system the helper of this version.
func (r *Runner) update(ctx context.Context, family string, link *helper.Link, facts helper.Facts) error {
	ours := r.helpers[family]
	if ours.sha256 == "" || facts.Program == ours.sha256 {
		return nil
	}
	program, err := os.Open(ours.path)
	if err != nil {
		return err
	}
	defer func() { _ = program.Close() }()
	r.config.Log.Info("updating the helper", "from", facts.Version)
	ctx, cancel := context.WithTimeout(ctx, settleTime)
	defer cancel()
	facts, err = link.Update(ctx, program, ours.size, ours.sha256)
	for err == nil && !facts.Session {
		if err = pause(ctx, 200*time.Millisecond); err == nil {
			facts, err = link.Facts(ctx)
		}
	}
	return err
}

// quiet waits until a system does nothing, or for settleTime.
func quiet(ctx context.Context, v *vm.VM) error {
	since, before := time.Now(), time.Duration(-1)
	for end := since.Add(settleTime); time.Now().Before(end); {
		used, err := v.CPUTime()
		if err != nil {
			return err
		}
		if before >= 0 && float64(used-before) < quietShare*float64(time.Since(since)) {
			return nil
		}
		since, before = time.Now(), used
		if err := pause(ctx, quietTime); err != nil {
			return err
		}
	}
	return nil
}

func pause(ctx context.Context, long time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(long):
		return nil
	}
}
