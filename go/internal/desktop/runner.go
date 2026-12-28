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
	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

const (
	// bootTime is how long a system may take to start and sign in before it is
	// saved, and updateTime how long the update of the helper may take.
	bootTime   = 10 * time.Minute
	updateTime = 5 * time.Minute
	// A system is quiet when it used less than quietShare of one processor and
	// quietDisk bytes of its disk in each second of quietTime. Windows that does
	// nothing still uses 0.15 when the server is a virtual machine itself.
	quietShare        = 0.1
	quietShareWindows = 0.25
	quietDisk         = 1 << 20
	quietTime         = 5 * time.Second
	quietLimit        = 10 * time.Minute
	// lateServices is how long after its start Windows still starts services. It
	// begins with the ones that can wait after two minutes.
	lateServices = 3 * time.Minute
	// ahead is how far the clock of Windows goes before a save. After a week it
	// turns the search for updates on again.
	ahead = 6 * 24 * time.Hour
)

// Config says where everything is.
type Config struct {
	// Qemu is the folder of our QEMU.
	Qemu string
	// Data gets a folder for the running machines.
	Data string
	// Systems are the ones that were built.
	Systems *systems.Store
	// FirstUser is described at vm.Config.
	FirstUser int
	// Helpers is the folder with the helper programs for each kind of system.
	Helpers string
	Log     *slog.Logger
}

// Runner implements host.Runner for Windows and Linux, and builds the systems.
type Runner struct {
	config Config
	engine *vm.Engine
	wall   netwall.Wall
	// helpers has the program for each family, which is also the profile.
	helpers map[string]program
}

var (
	_ host.Runner   = (*Runner)(nil)
	_ systems.Maker = (*Runner)(nil)
)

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
		Settle: r.settle, Rehearse: r.rehearse, Contents: contents, Log: config.Log,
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

// image gives the files of a system. They stay until done is called.
func (r *Runner) image(system protocol.System) (_ vm.Image, done func(), err error) {
	dir, done, err := r.config.Systems.Use(system.ID)
	if err != nil {
		return vm.Image{}, nil, err
	}
	image, err := vm.LoadImage(dir)
	if err != nil {
		done()
		return image, nil, err
	}
	return image, done, nil
}

// Fits implements host.Runner.
func (r *Runner) Fits(system protocol.System, size protocol.MachineSize) error {
	image, done, err := r.image(system)
	if err != nil {
		return err
	}
	defer done()
	return r.engine.Fits(image, size)
}

// Prepare implements host.Runner.
func (r *Runner) Prepare(ctx context.Context, system protocol.System, size protocol.MachineSize) error {
	image, done, err := r.image(system)
	if err != nil {
		return err
	}
	defer done()
	return r.engine.Prepare(ctx, image, size)
}

// oldAfter is when a saved Windows is old. More and more becomes due in its
// copies, and they do all of that when they open. After 7 days it also looks for
// updates.
const oldAfter = 6 * 24 * time.Hour

// Old implements host.Runner.
func (r *Runner) Old(system protocol.System, size protocol.MachineSize) bool {
	image, done, err := r.image(system)
	if err != nil {
		return false
	}
	defer done()
	return image.Profile == protocol.Windows && time.Since(r.engine.SavedAt(image, size)) > oldAfter
}

// Renew implements host.Runner.
func (r *Runner) Renew(ctx context.Context, system protocol.System, size protocol.MachineSize) error {
	image, done, err := r.image(system)
	if err != nil {
		return err
	}
	defer done()
	return r.engine.Renew(ctx, image, size)
}

// Open implements host.Runner.
func (r *Runner) Open(ctx context.Context, spec host.Spec) (host.Machine, error) {
	image, done, err := r.image(spec.System)
	if err != nil {
		return nil, err
	}
	// The machine has every file open once it runs.
	defer done()
	if spec.Log, err = systems.MarkTraffic(image.Dir, spec.Log); err != nil {
		return nil, err
	}
	clean, err := systems.OpenClean(image.Dir)
	if err != nil {
		return nil, err
	}
	m, err := r.open(ctx, image, spec)
	if err != nil {
		return nil, errors.Join(err, clean.Close())
	}
	m.clean = clean
	return m, nil
}

func (r *Runner) open(ctx context.Context, image vm.Image, spec host.Spec) (*machine, error) {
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
	m := &machine{vm: v, helper: helper.New(v.Helper()), system: spec.System}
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
	// Neither the network nor the helper is closed before the machine is, since
	// that would show in the saved state.
	wall, err := r.wall.Attach(v.Network(), internet, func(protocol.Connection) {})
	if err != nil {
		return err
	}
	go func() {
		<-v.Done()
		_ = wall.Close()
	}()
	link := helper.New(v.Helper())
	ended := func(err error) error { return errors.Join(err, v.Err()) }
	started := time.Now()
	boot, cancel := context.WithTimeout(ctx, bootTime)
	defer cancel()
	facts, err := signedIn(boot, link)
	if err != nil {
		return ended(err)
	}
	if err := r.update(ctx, image.Profile, link, facts, true); err != nil {
		return ended(fmt.Errorf("could not update the helper: %w", err))
	}
	// Once before it is saved, so what the system reads and starts for this is
	// in memory in every copy, which is faster.
	if err := identify(boot, link, time.Now()); err != nil {
		return ended(fmt.Errorf("could not set a name: %w", err))
	}
	if image.Profile == protocol.Windows {
		if err := openMenus(ctx, v); err != nil {
			return ended(fmt.Errorf("could not open the menus: %w", err))
		}
		// The clock of a copy jumps when it opens, and Windows does what became due
		// since the save. Here it does that once for all copies.
		if err := identify(ctx, link, time.Now().Add(ahead)); err != nil {
			return ended(fmt.Errorf("could not set the clock ahead: %w", err))
		}
		if err := pause(ctx, time.Until(started.Add(lateServices))); err != nil {
			return ended(err)
		}
		if err := r.quiet(ctx, image, v); err != nil {
			return ended(err)
		}
		// Then the tables of the disk are in the memory of every copy. Without
		// them its first list of changes takes many times longer.
		if err := link.Inventory(ctx, func(inventory.Item) error { return nil }); err != nil {
			return ended(fmt.Errorf("could not read the list of files: %w", err))
		}
		if err := identify(ctx, link, time.Now()); err != nil {
			return ended(fmt.Errorf("could not set the clock back: %w", err))
		}
		// Reading them loads much for the first time, and closing waits for it.
		if err := link.Logs(ctx, started, func(protocol.LogEntry) bool { return true }); err != nil {
			return ended(fmt.Errorf("could not read the logs: %w", err))
		}
		if err := clearLogs(ctx, link); err != nil {
			return ended(fmt.Errorf("could not clear the logs: %w", err))
		}
	}
	if err := r.quiet(ctx, image, v); err != nil {
		return ended(err)
	}
	if image.Profile == protocol.Linux {
		if err := clearMemory(boot, link); err != nil {
			return ended(fmt.Errorf("could not clear the free memory: %w", err))
		}
	}
	return ended(r.quiet(ctx, image, v))
}

// asked is the part of the link that signedIn needs.
type asked interface {
	Connect(ctx context.Context) (helper.Facts, error)
	Facts(ctx context.Context) (helper.Facts, error)
}

// signedIn waits until somebody is. The helper can answer and go away again,
// since Windows restarts more than once for some updates.
func signedIn(ctx context.Context, link asked) (helper.Facts, error) {
	facts, err := link.Connect(ctx)
	for (err == nil && !facts.Session) || (err != nil && protocol.AsError(err).Code == protocol.CodeTimedOut) {
		if err := pause(ctx, 200*time.Millisecond); err != nil {
			return facts, fmt.Errorf("nobody was signed in: %w", err)
		}
		if err == nil {
			facts, err = link.Facts(ctx)
		}
		if err != nil {
			facts, err = link.Connect(ctx)
		}
	}
	if err != nil {
		return facts, fmt.Errorf("nobody was signed in: %w", err)
	}
	return facts, nil
}

// clearMemory fills the free memory of a Linux system with zeros. It was used
// while the system started, and the saved state would keep what is in it.
func clearMemory(ctx context.Context, link *helper.Link) error {
	const line = `set -e
free=$(awk '/^MemFree:/ { print int($2 / 1024) - 100 }' /proc/meminfo)
[ "$free" -gt 0 ] || exit 0
folder=$(mktemp -d)
mount -t tmpfs -o size=100% none "$folder"
head -c "${free}M" /dev/zero > "$folder/zeros" || true
umount "$folder"
rmdir "$folder"`
	return runAsAdmin(ctx, link, line)
}

// clearLogs empties the logs of Windows. What it wrote while its clock was ahead
// would look like news in every copy.
func clearLogs(ctx context.Context, link *helper.Link) error {
	return runAsAdmin(ctx, link, `wevtutil.exe cl Application && wevtutil.exe cl System && `+
		`wevtutil.exe cl Microsoft-Windows-AppXDeploymentServer/Operational && `+
		`wevtutil.exe cl "Microsoft-Windows-Windows Defender/Operational" && `+
		`wevtutil.exe cl Microsoft-Windows-CodeIntegrity/Operational`)
}

func runAsAdmin(ctx context.Context, link *helper.Link, line string) error {
	var out host.Output
	code, err := link.Run(ctx, helper.Command{Line: line, As: protocol.AsAdmin, Stdout: &out, Stderr: &out})
	if err == nil && code != 0 {
		err = errors.New(helper.Clean(out.String(), 500))
	}
	return err
}

// rehearse does what happens to every copy when it opens, and gives the desktop
// time for what it does by itself after that.
func (r *Runner) rehearse(ctx context.Context, _ vm.Image, v *vm.VM) (end func(), err error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	m, err := r.connect(v, host.Spec{Network: internet, Log: func(protocol.Connection) {}})
	if err != nil {
		return nil, err
	}
	// It also shows its screen like a real one.
	session, err := screen.New(m.screen, screen.Options{Log: r.config.Log})
	if err != nil {
		_ = m.Close()
		return nil, err
	}
	end = func() {
		_ = session.Close()
		_ = m.Close()
	}
	err = m.Warm(ctx)
	if err == nil {
		err = m.Ready(ctx, host.Setup{Name: "FB-0001", Display: savedDisplay})
	}
	if err == nil {
		err = tryOut(ctx, m.screen)
	}
	if err == nil {
		err = m.Logs(ctx, time.Now().Add(-time.Minute), func(protocol.LogEntry) bool { return true })
	}
	if err != nil {
		end()
		return nil, err
	}
	return end, nil
}

// tryOut does what people do first: they click on the desktop, and open a menu.
func tryOut(ctx context.Context, display screen.Source) error {
	at := func(x, y uint16, buttons uint8) any { return protocol.PointerInput{X: x, Y: y, Buttons: buttons} }
	const left, right = 1, 2
	for _, step := range []struct {
		wait  time.Duration
		event any
	}{
		{time.Second, at(640, 400, 0)},
		{0, at(640, 400, left)}, {0, at(700, 460, left)}, {time.Second, at(760, 520, left)}, {time.Second, at(760, 520, 0)},
		{0, at(640, 400, right)}, {4 * time.Second, at(640, 400, 0)},
		{0, protocol.KeyInput{Code: protocol.KeyCodes["Escape"], Down: true}},
		{time.Second, protocol.KeyInput{Code: protocol.KeyCodes["Escape"]}},
		{4 * time.Second, at(640, 700, 0)},
	} {
		if err := errors.Join(display.Input(step.event), pause(ctx, step.wait)); err != nil {
			return err
		}
	}
	return nil
}

// identify gives a system an identity that each copy replaces with its own.
func identify(ctx context.Context, link *helper.Link, now time.Time) error {
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		return err
	}
	if _, err := link.Hello(ctx, helper.Identity{Name: "FB-0000", TimeZone: "UTC", Seed: seed, Time: now}); err != nil {
		return err
	}
	return pause(ctx, helper.IdentityRest+time.Second)
}

// update gives the system the helper of this version. It can wait until the
// part in the desktop is there again.
func (r *Runner) update(ctx context.Context, family string, link *helper.Link, facts helper.Facts, session bool) error {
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
	ctx, cancel := context.WithTimeout(ctx, updateTime)
	defer cancel()
	facts, err = link.Update(ctx, program, ours.size, ours.sha256)
	for err == nil && session && !facts.Session {
		if err = pause(ctx, 200*time.Millisecond); err == nil {
			facts, err = link.Facts(ctx)
		}
	}
	return err
}

// quiet waits until a system does nothing. One that never does can be saved
// too, its copies are only slower.
func (r *Runner) quiet(ctx context.Context, image vm.Image, v *vm.VM) error {
	cpu, err := v.CPUTime()
	if err != nil {
		return err
	}
	disk, err := v.DiskUse(ctx)
	if err != nil {
		return err
	}
	share := quietShare
	if image.Profile == protocol.Windows {
		share = quietShareWindows
	}
	for end := time.Now().Add(quietLimit); time.Now().Before(end); {
		since := time.Now()
		if err := pause(ctx, quietTime); err != nil {
			return err
		}
		cpuNow, err := v.CPUTime()
		if err != nil {
			return err
		}
		diskNow, err := v.DiskUse(ctx)
		if err != nil {
			return err
		}
		seconds := time.Since(since).Seconds()
		if (cpuNow-cpu).Seconds() < share*seconds && float64(diskNow-disk) < quietDisk*seconds {
			return nil
		}
		cpu, disk = cpuNow, diskNow
	}
	r.config.Log.Warn("the system does not get quiet, it is saved anyway", "system", image.System)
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
