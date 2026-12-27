//go:build linux

package desktop

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"image/png"
	"io"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/iso"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

const (
	// setupTime is how long the scripts may take after the installer.
	setupTime = 2 * time.Hour
	// offTime is how long a system may take to turn off, and to start again.
	// Windows installs updates in both.
	offTime   = 30 * time.Minute
	checkTime = 2 * time.Minute
	// startedTime is how long the checks may fail after a start.
	startedTime = time.Minute
	testTime    = 10 * time.Minute
	// calmTime is how long a new desktop is watched for windows that nobody
	// asked for.
	calmTime = 15 * time.Second
	// seedImage is the CD that a system is installed with.
	seedImage = "seed.iso"
)

// family has what is different about building Windows and Linux.
type family struct {
	message string
	// firstBoot is how long the installer may take until our helper answers.
	firstBoot time.Duration
	// media gives the CDs for the installer. It can write some into the folder
	// of the system, and changes the disk when the system comes as one.
	media func(b *build) ([]string, error)
	// during goes on while the installer runs.
	during func(ctx context.Context, b *build)
	// Then the names of the scripts, and commands as administrator: unpack puts
	// a tar into a new folder, script runs a file in it, and off deletes it,
	// gives free space back to the host and turns the system off.
	kind, unpack, script, restart, off string
	// installs is what the installer may reach. Without the internet, Windows
	// can't download its updates before the first desktop.
	installs protocol.NetworkPolicy
	// again boots once more without the CDs before the scripts run.
	again bool
}

var families = map[string]family{protocol.Linux: linux, protocol.Windows: windows}

const linuxSetup = "/run/freshboot-setup"

var linux = family{
	message: "Starting the cloud image", firstBoot: 15 * time.Minute,
	media: (*build).cloudInit, installs: internet,
	kind:    ".sh",
	unpack:  "rm -rf " + linuxSetup + " && mkdir -p " + linuxSetup + " && tar -x -C " + linuxSetup,
	script:  "cd " + linuxSetup + " && FRESHBOOT_USER='%s' FRESHBOOT_PASSWORD='%s' sh %s 2>&1",
	restart: "systemctl --no-block reboot",
	off:     "rm -rf " + linuxSetup + "; sync; fstrim --all --verbose; systemctl --no-block poweroff",
}

// internet is what a machine may reach while it is built.
var internet = protocol.NetworkPolicy{Mode: protocol.NetworkInternet}

// Make implements systems.Maker. Linux is made from the cloud image of its
// publisher and Windows from its CD. The files in the folder of a system say how,
// with .sh for Linux and .ps1 for Windows:
//
//	seed/    what cloud-init or the setup of Windows gets. It only has to run
//	         "install" of the helper
//	setup    makes a finished desktop, as administrator
//	update   brings everything up to date, for a refresh
//	finish   runs in the finished desktop before it is saved, as administrator
//
// A line "::progress 40 Installing the desktop" from a script is shown to the
// person who waits. "::version" and "::expires" say something about the system.
func (r *Runner) Make(job *systems.Job) ([]systems.Step, func()) {
	b := &build{runner: r, job: job, family: families[job.Definition.Family]}
	first := systems.Step{ID: "install", Message: b.family.message, Do: b.install}
	script, message := "setup", "Setting up the desktop"
	if job.Old != "" {
		first.Message = "Starting a copy of " + job.Definition.Name
		script, message = "update", "Installing updates"
	}
	return []systems.Step{
		first,
		{ID: "setup", Message: message, Do: func(ctx context.Context) error { return b.setup(ctx, script) }},
		{ID: "check", Message: "Checking that everything works", Do: b.check},
		{ID: "compact", Message: "Making the disk small", Do: b.compact, Lasts: true},
		{ID: "save", Message: "Waiting until it is quiet, then saving it", Do: b.save},
		{ID: "test", Message: "Trying a copy", Do: b.test},
	}, b.end
}

// build is the machine of a system that is being made.
type build struct {
	runner *Runner
	job    *systems.Job
	family family

	vm     *vm.VM
	wall   netwall.Link
	screen *screen.QEMU
	helper *helper.Link
}

func (b *build) image() (vm.Image, error) { return vm.LoadImage(b.job.Dir) }

func (b *build) end() {
	if b.vm == nil {
		return
	}
	b.job.Show(nil)
	if err := errors.Join(b.screen.Close(), b.wall.Close(), b.vm.Close()); err != nil {
		b.job.Logf("Closing the machine: %v", err)
	}
	b.vm = nil
}

func (b *build) boot(ctx context.Context, image vm.Image, media ...string) (err error) {
	d := b.job.Definition
	network := internet
	if len(media) > 0 {
		network = b.family.installs
	}
	spec := vm.Spec{Machine: protocol.ID("build-" + string(d.ID)), Size: d.Sizes[0], Display: savedDisplay, Media: media}
	v, err := b.runner.engine.Build(ctx, image, spec)
	if err != nil {
		return err
	}
	wall, err := b.runner.wall.Attach(v.Network(), network, func(protocol.Connection) {})
	if err != nil {
		return errors.Join(err, v.Close())
	}
	display, err := screen.NewQEMU(v.Display(), nil)
	if err != nil {
		return errors.Join(err, wall.Close(), v.Close())
	}
	b.vm, b.wall, b.screen, b.helper = v, wall, display, helper.New(v.Helper())
	b.job.Show(display)
	return nil
}

// install starts a machine that has our helper.
func (b *build) install(ctx context.Context) error {
	d := b.job.Definition
	var image vm.Image
	var media []string
	if b.job.Old != "" {
		old, err := vm.LoadImage(b.job.Old)
		if err != nil {
			return err
		}
		if image, err = b.runner.engine.Copy(ctx, old, b.job.Dir); err != nil {
			return err
		}
	} else {
		var err error
		image, err = b.runner.engine.Create(ctx, vm.Image{
			Dir: b.job.Dir, System: d.ID, Profile: d.Family, DiskGB: d.DiskGb,
		}, b.job.Downloads["disk"])
		if err != nil {
			return err
		}
		defer func() { _ = os.Remove(b.seedPath()) }()
		if media, err = b.family.media(b); err != nil {
			return err
		}
	}
	if err := b.boot(ctx, image, media...); err != nil {
		return err
	}
	err := b.alive(ctx, b.family.firstBoot, func(ctx context.Context) error {
		if b.family.during != nil && len(media) > 0 {
			during, stop := context.WithCancel(ctx)
			defer stop()
			go b.family.during(during, b)
		}
		facts, err := b.helper.Connect(ctx)
		if err != nil {
			return fmt.Errorf("the helper did not answer: %w", err)
		}
		return b.runner.update(ctx, d.Family, b.helper, facts, false)
	})
	if err != nil || !b.family.again || len(media) == 0 {
		return err
	}
	b.job.Progress(-1, "Starting it without the CD")
	if err := b.off(ctx); err != nil {
		return err
	}
	if err := b.boot(ctx, image); err != nil {
		return err
	}
	return b.alive(ctx, bootTime, func(ctx context.Context) error {
		_, err := signedIn(ctx, b.helper)
		return err
	})
}

func (b *build) seedPath() string { return filepath.Join(b.job.Dir, seedImage) }

// cloudInit gives cloud-init its CD, with the helper on it.
func (b *build) cloudInit() ([]string, error) {
	files, err := b.seedFiles()
	if err != nil {
		return nil, err
	}
	return []string{b.seedPath()}, b.writeSeed("cidata", files)
}

// seedFiles are the files for the installer, and the helper.
func (b *build) seedFiles() (map[string][]byte, error) {
	all, err := b.job.Definition.Files()
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{}
	for name, content := range all {
		if name, found := strings.CutPrefix(name, "seed/"); found {
			files[name] = content
		}
	}
	program := b.runner.helpers[b.job.Definition.Family]
	if program.sha256 == "" {
		return nil, fmt.Errorf("the helper is missing: %s", program.path)
	}
	name := "freshboot-helper" + filepath.Ext(program.path)
	files[name], err = os.ReadFile(program.path)
	return files, err
}

func (b *build) writeSeed(label string, files map[string][]byte) error {
	file, err := os.OpenFile(b.seedPath(), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	return errors.Join(iso.Write(file, label, files), file.Close())
}

// alive limits the time of something and says when the machine ended instead.
func (b *build) alive(ctx context.Context, limit time.Duration, do func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		select {
		case <-b.vm.Done():
			cancel()
		case <-stop:
		}
	}()
	err := do(ctx)
	if err == nil {
		return nil
	}
	select {
	case <-b.vm.Done():
		return errors.Join(err, b.vm.Err())
	default:
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("it took longer than %s: %w", limit, err)
	}
	return err
}

// setup runs a script and then the last one in the desktop.
func (b *build) setup(ctx context.Context, script string) error {
	return b.alive(ctx, setupTime, func(ctx context.Context) error {
		if err := b.script(ctx, script); err != nil {
			return err
		}
		b.job.Progress(-1, "Starting the new desktop")
		if err := b.restart(ctx); err != nil {
			return err
		}
		return b.script(ctx, "finish")
	})
}

// script puts the files of the system into the machine and runs one of them.
func (b *build) script(ctx context.Context, name string) error {
	name += b.family.kind
	files, err := b.job.Definition.Files()
	if err != nil {
		return err
	}
	var packed bytes.Buffer
	archive := tar.NewWriter(&packed)
	for _, name := range slices.Sorted(maps.Keys(files)) {
		if err := archive.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(files[name]))}); err != nil {
			return err
		}
		if _, err := archive.Write(files[name]); err != nil {
			return err
		}
	}
	if err := archive.Close(); err != nil {
		return err
	}
	out := &progressLines{job: b.job}
	if err := b.run(ctx, helper.Command{Line: b.family.unpack, Stdin: &packed}); err != nil {
		return fmt.Errorf("could not copy the setup files: %w", err)
	}
	account := cmp.Or(b.job.Definition.Account, &protocol.Account{})
	line := fmt.Sprintf(b.family.script, account.User, account.Password, path.Base(name))
	if err := b.run(ctx, helper.Command{Line: line, Stdout: out}); err != nil {
		return fmt.Errorf("%s: %w: %s", name, err, out.last)
	}
	return nil
}

// run runs a command as root that has to work.
func (b *build) run(ctx context.Context, command helper.Command) error {
	command.As = cmp.Or(command.As, protocol.AsAdmin)
	if command.Stdout == nil {
		command.Stdout = b.job.Log
	}
	if command.Stderr == nil {
		command.Stderr = b.job.Log
	}
	code, err := b.helper.Run(ctx, command)
	if err == nil && code != 0 {
		err = fmt.Errorf("it ended with code %d", code)
	}
	return err
}

// restart restarts the system and waits until somebody is signed in again.
func (b *build) restart(ctx context.Context) error {
	select {
	case <-b.vm.Restarted(): // One from before.
	default:
	}
	// The answer may not come any more.
	_, _ = b.helper.Run(ctx, helper.Command{Line: b.family.restart, As: protocol.AsAdmin, Stdout: io.Discard, Stderr: io.Discard})
	wait, cancel := context.WithTimeout(ctx, offTime)
	defer cancel()
	select {
	case <-b.vm.Restarted():
	case <-wait.Done():
		return errors.New("the system did not restart")
	}
	boot, cancel := context.WithTimeout(ctx, offTime)
	defer cancel()
	_, err := signedIn(boot, b.helper)
	return err
}

func (b *build) check(ctx context.Context) error {
	err := b.alive(ctx, testTime, func(ctx context.Context) error { return b.checks(ctx, b.helper, startedTime) })
	if err != nil {
		return err
	}
	return b.off(ctx)
}

// off turns the system off and closes the machine.
func (b *build) off(ctx context.Context) error {
	err := b.alive(ctx, offTime, func(ctx context.Context) error {
		return b.run(ctx, helper.Command{Line: b.family.off})
	})
	if err != nil {
		return err
	}
	select {
	case <-b.vm.Done():
	case <-time.After(offTime):
		return errors.New("the system did not turn itself off")
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := b.vm.Err(); !errors.Is(err, vm.ErrOff) {
		return err
	}
	b.end()
	return nil
}

// checks runs the commands of the definition. It runs all of them, so one build
// shows everything that is wrong. A desktop that just started gets patience, since
// its sound and other parts may come a little later.
func (b *build) checks(ctx context.Context, link *helper.Link, patience time.Duration) error {
	var problems []error
	last := time.Now().Add(patience)
	for i, check := range b.job.Definition.Checks {
		b.job.Progress(float64(i*100/len(b.job.Definition.Checks)), "Checking: "+check.Name)
		err := b.try(ctx, link, check)
		for err != nil && time.Now().Before(last) && pause(ctx, time.Second) == nil {
			err = b.try(ctx, link, check)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", check.Name, err))
		}
	}
	return errors.Join(problems...)
}

func (b *build) try(ctx context.Context, link *helper.Link, check systems.Check) error {
	ctx, cancel := context.WithTimeout(ctx, checkTime)
	defer cancel()
	var out limited
	code, err := link.Run(ctx, helper.Command{Line: check.Run, As: check.As, Stdout: &out, Stderr: &out})
	b.job.Logf("%s gives %d\n%s", check.Name, code, out.String())
	if err == nil && code != 0 {
		err = errors.New(cmp.Or(helper.Clean(out.String(), 300), "it does not work"))
	}
	return err
}

func (b *build) compact(ctx context.Context) error {
	image, err := b.image()
	if err != nil {
		return err
	}
	return b.runner.engine.Compact(ctx, image)
}

func (b *build) save(ctx context.Context) error {
	image, err := b.image()
	if err != nil {
		return err
	}
	return b.runner.engine.Prepare(ctx, image, b.job.Definition.Sizes[0])
}

// test opens a copy the way it is opened for people. The clean list comes from
// it too, so it has what every copy has.
func (b *build) test(ctx context.Context) (err error) {
	ctx, cancel := context.WithTimeout(ctx, testTime)
	defer cancel()
	image, err := b.image()
	if err != nil {
		return err
	}
	name := protocol.ID("test-" + string(b.job.Definition.ID))
	started := time.Now()
	m, err := b.runner.open(ctx, image, host.Spec{
		Name: name, System: b.job.Definition.System(), Size: b.job.Definition.Sizes[0], Display: savedDisplay,
		Network: internet, Log: func(protocol.Connection) {},
	})
	if err != nil {
		return err
	}
	session, err := screen.New(m.Screen(), screen.Options{Log: b.runner.config.Log})
	if err != nil {
		return errors.Join(err, m.Close())
	}
	defer func() {
		_ = session.Close() // Closing the machine is what counts.
		err = errors.Join(err, m.Close())
	}()
	if err := m.Ready(ctx, host.Setup{Name: "FB-TEST", Display: savedDisplay}); err != nil {
		return err
	}
	picture, err := session.Screenshot(ctx)
	if err != nil {
		return err
	}
	b.job.Logf("A copy was open after %d ms", time.Since(started).Milliseconds())
	b.job.Picture(picture)
	if err := notBlank(picture); err != nil {
		return err
	}
	if err := pause(ctx, calmTime); err != nil {
		return err
	}
	if picture, err = session.Screenshot(ctx); err != nil {
		return err
	}
	b.job.Picture(picture)
	windows, err := m.helper.Windows(ctx)
	if err != nil && !errors.Is(err, helper.ErrCantTell) {
		return err
	}
	for _, window := range windows {
		if window.Visible {
			return fmt.Errorf("a new machine has an open window: %s (%s)", window.Title, window.Program)
		}
	}
	if err := b.checks(ctx, m.helper, 0); err != nil {
		return err
	}
	b.job.Progress(-1, "Listing what a clean machine has")
	return b.cleanList(ctx, m.helper)
}

// notBlank is for a screen that shows nothing.
func notBlank(picture []byte) error {
	shown, err := png.Decode(bytes.NewReader(picture))
	if err != nil {
		return err
	}
	size := shown.Bounds()
	colors := map[any]bool{}
	for y := size.Min.Y; y < size.Max.Y; y += 4 {
		for x := size.Min.X; x < size.Max.X; x += 4 {
			colors[shown.At(x, y)] = true
		}
	}
	if len(colors) < 10 {
		return errors.New("the screen of a copy is empty")
	}
	return nil
}

func (b *build) cleanList(ctx context.Context, link *helper.Link) error {
	file, err := os.OpenFile(filepath.Join(b.job.Dir, systems.CleanFile), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	packed := gzip.NewWriter(file)
	list := inventory.NewWriter(packed)
	count := 0
	started := time.Now()
	err = link.Inventory(ctx, func(item inventory.Item) error {
		count++
		return list.Write(item)
	})
	if err = errors.Join(err, list.Flush(), packed.Close(), file.Close()); err != nil {
		return err
	}
	if count < 1000 {
		return fmt.Errorf("the list of a clean machine only has %d things", count)
	}
	b.job.Logf("The list has %d things, it took %d ms", count, time.Since(started).Milliseconds())
	return nil
}

// progressLines writes to the log and picks out what a script says about how
// far it is.
type progressLines struct {
	job  *systems.Job
	line []byte
	// last is the last thing it said, which often is what went wrong.
	last string
}

// What a script can say. The version is more exact than what we know before, and
// the end is when an evaluation stops working.
const (
	progressMark = "::progress "
	versionMark  = "::version "
	expiresMark  = "::expires "
)

func (p *progressLines) Write(data []byte) (int, error) {
	for part := range bytes.Lines(data) {
		p.line = append(p.line, part[:min(len(part), 1000)]...)
		if part[len(part)-1] != '\n' {
			break
		}
		p.take(strings.TrimSpace(helper.Clean(string(p.line), 1000)))
		p.line = p.line[:0]
	}
	if len(p.line) > 4000 {
		p.line = p.line[:0]
	}
	return len(data), nil
}

func (p *progressLines) take(line string) {
	if version, found := strings.CutPrefix(line, versionMark); found {
		p.job.Made.Version = helper.Clean(version, 50)
	}
	if end, found := strings.CutPrefix(line, expiresMark); found {
		p.job.Made.ExpiresAt, _ = time.Parse(time.RFC3339, end)
	}
	rest, found := strings.CutPrefix(line, progressMark)
	if !found {
		if line != "" {
			p.last = line
			_, _ = fmt.Fprintln(p.job.Log, line)
		}
		return
	}
	number, message, _ := strings.Cut(rest, " ")
	if percent, err := strconv.ParseFloat(number, 64); err == nil && percent == percent {
		p.job.Progress(percent, helper.Clean(message, 100))
	}
}
