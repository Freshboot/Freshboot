//go:build linux

package android

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

const (
	setupTime = time.Hour
	offTime   = 3 * time.Minute
	// leaveTime is how long the emulator gets to end the streams of its screen.
	leaveTime = 3 * time.Second
	testTime  = 10 * time.Minute
	// calmTime is how long a new phone is watched for windows that nobody asked
	// for.
	calmTime = 10 * time.Second
	// idleTime is how long a test copy does nothing, to see what a system
	// contacts by itself.
	idleTime = 2 * time.Minute
	// maxUnpacked is the largest file of the emulator and of Android.
	maxUnpacked = 16 << 30
	// setupPath is where the script for the setup is in the phone.
	setupPath = "/data/local/tmp/setup.sh"
)

// The downloads of a system.
const (
	emulatorDownload = "emulator"
	imageDownload    = "image"
)

// screens are the sizes that phones and tablets have. They are the ones of
// common devices, but with fewer pixels, since the processor draws all of them.
// The wide side of a tablet is its natural one.
var screens = map[string]about{
	"phone":  {Width: 720, Height: 1600, Density: 280},
	"tablet": {Width: 1600, Height: 1000, Density: 200},
}

// Make implements systems.Maker. A system is made from the emulator and the
// image of Google. There is nothing in it to update, so a refresh makes it
// again. The script setup.sh runs in it as root, see systems.Lines for what it
// can say.
func (r *Runner) Make(job *systems.Job) ([]systems.Step, func()) {
	b := &build{runner: r, job: job}
	return []systems.Step{
		{ID: "install", Message: "Unpacking the emulator and Android", Do: b.unpack},
		{ID: "setup", Message: "Starting it for the first time", Do: b.setup},
		{ID: "check", Message: "Checking that everything works", Do: b.check, Lasts: true},
		{ID: "save", Message: "Waiting until it is quiet, then saving it", Do: b.save},
		{ID: "test", Message: "Trying a copy", Do: b.test},
	}, b.end
}

// build is the phone of a system that is being made.
type build struct {
	runner *Runner
	job    *systems.Job
	phone  *machine
}

func (b *build) end() {
	if b.phone == nil {
		return
	}
	b.job.Show(nil)
	if err := b.phone.Close(); err != nil {
		b.job.Logf("Closing the phone: %v", err)
	}
	b.phone = nil
}

func (b *build) unpack(ctx context.Context) error {
	d := b.job.Definition
	a, known := screens[d.Form]
	if !known {
		return fmt.Errorf("nobody knows the screen of a %s", d.Form)
	}
	level, err := apiLevel(b.job.Downloads[imageDownload])
	if err != nil {
		return err
	}
	// The emulator looks at the names of these folders.
	a.Images = path.Join("system-images", "android-"+level, "google_apis/x86_64")
	a.Parts = map[string]string{}
	for folder, download := range map[string]string{emulatorFolder: emulatorDownload, a.Images: imageDownload} {
		file := b.job.Downloads[download]
		a.Parts[folder] = file[strings.LastIndexByte(file, '_')+1:]
		if err := b.part(ctx, file, folder, a.Parts[folder]); err != nil {
			return fmt.Errorf("could not unpack the %s: %w", download, err)
		}
	}
	// Without these two folders the emulator says that there is no SDK.
	for _, name := range []string{"platforms", "platform-tools"} {
		if err := os.MkdirAll(filepath.Join(b.job.Dir, name), 0o755); err != nil { //nolint:gosec // The emulator is another user.
			return err
		}
	}
	// The emulator runs as another user, and wants to list its SDK. It can get
	// to this system, but not look around. The key in there is only for root.
	if err := os.Chmod(b.job.Dir, 0o755); err != nil { //nolint:gosec // See above.
		return err
	}
	for _, dir := range []string{filepath.Dir(b.job.Dir), filepath.Dir(filepath.Dir(b.job.Dir))} {
		if err := os.Chmod(dir, 0o711); err != nil { //nolint:gosec // See above.
			return err
		}
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return err
	}
	packed, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	return errors.Join(
		os.WriteFile(filepath.Join(b.job.Dir, keyFile), pem.EncodeToMemory(&pem.Block{Type: keyKind, Bytes: packed}), 0o600),
		a.write(b.job.Dir),
	)
}

// apiLevel reads which Android an image has, like 36 or 37.0.
func apiLevel(archive string) (string, error) {
	files, err := zip.OpenReader(archive)
	if err != nil {
		return "", err
	}
	defer func() { _ = files.Close() }()
	about, err := files.Open("x86_64/source.properties")
	if err != nil {
		return "", err
	}
	text, err := io.ReadAll(io.LimitReader(about, 64<<10))
	level := iniValue(string(text), "AndroidVersion.ApiLevel")
	if err == nil && (level == "" || strings.Trim(level, "0123456789.") != "") {
		err = errors.New("the image does not say which Android it has")
	}
	return level, errors.Join(err, about.Close())
}

// part puts one download into a folder of the system. The phone and the tablet
// of the same Android have the same files, so they share them on the disk and
// in memory.
func (b *build) part(ctx context.Context, archive, folder, id string) error {
	into := filepath.Join(b.job.Dir, folder)
	if err := os.RemoveAll(into); err != nil { // From a try before.
		return err
	}
	if err := os.MkdirAll(filepath.Dir(into), 0o755); err != nil { //nolint:gosec // The emulator is another user.
		return err
	}
	others, _ := filepath.Glob(filepath.Join(b.job.Dir, "../../*/*", aboutFile))
	for _, other := range others {
		i, err := loadImage(filepath.Dir(other))
		if err != nil || i.Parts[folder] != id || i.dir == b.job.Dir {
			continue
		}
		if err = copyFolder(ctx, filepath.Join(i.dir, folder), into, "--link"); err == nil {
			b.job.Logf("%s is shared with %s", folder, i.dir)
			return nil
		}
		b.job.Logf("It can't be shared: %v", err)
		if err := os.RemoveAll(into); err != nil {
			return err
		}
	}
	return unpack(ctx, archive, into, func(percent float64) { b.job.Progress(percent, "") })
}

// unpack unpacks a zip file without its outer folder.
func unpack(ctx context.Context, archive, into string, progress func(percent float64)) error {
	files, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer func() { _ = files.Close() }()
	if err := os.MkdirAll(into, 0o755); err != nil { //nolint:gosec // The emulator is another user.
		return err
	}
	root, err := os.OpenRoot(into)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	var all, done uint64
	for _, file := range files.File {
		all += file.UncompressedSize64
	}
	for _, file := range files.File {
		_, name, _ := strings.Cut(strings.TrimSuffix(file.Name, "/"), "/")
		if name == "" {
			continue
		}
		if err := unpackOne(ctx, root, file, name); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		done += file.UncompressedSize64
		progress(100 * float64(done) / float64(max(1, all)))
	}
	return nil
}

func unpackOne(ctx context.Context, root *os.Root, file *zip.File, name string) error {
	if file.Mode().IsDir() {
		return root.MkdirAll(name, 0o755)
	}
	if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
		return err
	}
	in, err := file.Open()
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	if file.Mode()&fs.ModeSymlink != 0 {
		target, err := io.ReadAll(io.LimitReader(in, 4096))
		if err != nil {
			return err
		}
		return root.Symlink(string(target), name)
	}
	if file.UncompressedSize64 > maxUnpacked {
		return errors.New("the file is too large")
	}
	mode := fs.FileMode(0o644)
	if file.Mode()&0o111 != 0 {
		mode = 0o755
	}
	out, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	return errors.Join(writeSparse(ctx, out, in), out.Close())
}

// writeSparse leaves holes where the content is empty. Disks have a lot of
// that.
func writeSparse(ctx context.Context, out *os.File, in io.Reader) error {
	buffer, empty := make([]byte, 1<<20), make([]byte, 1<<20)
	var size int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := io.ReadFull(in, buffer)
		if bytes.Equal(buffer[:n], empty[:n]) {
			_, seeked := out.Seek(int64(n), io.SeekCurrent)
			if seeked != nil {
				return seeked
			}
		} else if _, err := out.Write(buffer[:n]); err != nil {
			return err
		}
		size += int64(n)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return out.Truncate(size)
		}
		if err != nil {
			return err
		}
	}
}

// setup starts Android for the first time and changes what it needs.
func (b *build) setup(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, setupTime)
	defer cancel()
	i, err := loadImage(b.job.Dir)
	if err != nil {
		return err
	}
	files, err := b.job.Definition.Files()
	if err != nil {
		return err
	}
	state := filepath.Join(i.dir, offFolder)
	if err := os.RemoveAll(state); err != nil {
		return err
	}
	if err := i.write(state, b.job.Definition.Sizes[0]); err != nil {
		return err
	}
	if b.phone, err = b.runner.boot(ctx, i, state, false); err != nil {
		return err
	}
	b.job.Show(b.phone.screen)
	boot, cancel := context.WithTimeout(ctx, bootTime)
	defer cancel()
	if err := b.phone.booted(boot); err != nil {
		return fmt.Errorf("Android did not start: %w", err) //nolint:staticcheck // It is a name.
	}
	a, err := b.phone.phone.adb(ctx)
	if err != nil {
		return err
	}
	if err := a.push(ctx, setupPath, bytes.NewReader(files["setup.sh"])); err != nil {
		return err
	}
	out := &systems.Lines{Job: b.job}
	code, err := a.run(ctx, shell{line: "su 0 sh " + setupPath + " 2>&1; code=$?; rm " + setupPath + "; exit $code", out: out})
	if err == nil && code != 0 {
		err = fmt.Errorf("the setup ended with code %d: %s", code, out.Last)
	}
	if err != nil {
		return b.phone.phone.explain(err)
	}
	number, err := b.phone.sure(ctx, findLanguages)
	if err != nil {
		return b.phone.phone.explain(err)
	}
	if i.Languages, err = strconv.Atoi(number); err != nil {
		return errors.New("this Android has no call to change the language")
	}
	return i.about.write(i.dir)
}

func try(m *machine) systems.Try {
	return func(ctx context.Context, check systems.Check, out io.Writer) (int, error) {
		return m.call(ctx, shell{line: as(check.As, check.Run), out: out, errors: out})
	}
}

func (b *build) check(ctx context.Context) error {
	if err := b.job.Check(ctx, time.Minute, try(b.phone)); err != nil {
		return err
	}
	b.job.Progress(-1, "Turning it off")
	if err := b.phone.off(ctx); err != nil {
		return err
	}
	b.end()
	return belongsTo(0, filepath.Join(b.job.Dir, offFolder))
}

func (b *build) save(ctx context.Context) error {
	i, err := loadImage(b.job.Dir)
	if err != nil {
		return err
	}
	return b.runner.prepare(ctx, i, b.job.Definition.Sizes[0], func(m host.Machine) {
		if m == nil {
			b.job.Show(nil)
			return
		}
		b.job.Show(m.Screen())
	})
}

// test opens a copy the way it is opened for people. The clean list comes from
// it too, so it has what every copy has.
func (b *build) test(ctx context.Context) (err error) {
	ctx, cancel := context.WithTimeout(ctx, testTime)
	defer cancel()
	i, err := loadImage(b.job.Dir)
	if err != nil {
		return err
	}
	started := time.Now()
	var traffic systems.Traffic
	m, err := b.runner.copy(ctx, i, host.Spec{
		Name: protocol.ID("test-" + string(b.job.Definition.ID)), System: b.job.Definition.System(), Size: b.job.Definition.Sizes[0],
		Network: protocol.NetworkPolicy{Mode: protocol.NetworkInternet}, Log: traffic.Add,
	})
	if err != nil {
		return err
	}
	session, err := screen.New(m.screen, screen.Options{Log: b.runner.config.Log})
	if err != nil {
		return errors.Join(err, m.Close())
	}
	defer func() {
		_ = session.Close() // Closing the phone is what counts.
		err = errors.Join(err, m.Close())
	}()
	if err := m.Ready(ctx, host.Setup{Name: "FB-TEST"}); err != nil {
		return err
	}
	b.job.Logf("A copy was open after %d ms", time.Since(started).Milliseconds())
	if err := m.phone.pause(ctx, calmTime); err != nil {
		return err
	}
	picture, err := session.Screenshot(ctx)
	if err != nil {
		return err
	}
	b.job.Picture(picture)
	if err := systems.Drawn(picture); err != nil {
		return err
	}
	// A copy without any problem has nothing here.
	if crashes, err := m.ask(ctx, "logcat -d -b crash -v brief -t 100"); err != nil {
		return err
	} else if crashes != "" {
		b.job.Logf("Something crashed in the copy: %s", helper.Clean(crashes, 4000))
	}
	seen, _, err := m.look(ctx, "")
	if err != nil {
		return err
	}
	if seen.Window == nil || !strings.Contains(seen.Window.Program, "launcher") {
		return fmt.Errorf("a new phone does not show its home screen: %+v", seen.Window)
	}
	if icons, err := m.ask(ctx, iconsLine); err != nil {
		return err
	} else if strings.TrimSpace(icons) == "0" {
		return errors.New("the home screen of a new phone is empty")
	}
	b.job.Progress(-1, "Noting what it contacts by itself")
	if err := m.phone.pause(ctx, time.Until(started.Add(idleTime))); err != nil {
		return err
	}
	// Before the checks, which may use the network.
	count, err := traffic.Save(b.job.Dir)
	if err != nil {
		return err
	}
	b.job.Logf("An idle copy contacted %d places", count)
	if err := b.job.Check(ctx, 0, try(m)); err != nil {
		return err
	}
	b.job.Progress(-1, "Listing what a clean phone has")
	return b.job.CleanList(func(add func(inventory.Item) error) error { return m.inventory(ctx, add) })
}
