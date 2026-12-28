//go:build linux

package android

import (
	"context"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Files of a system. There are two phones in it: the one that was set up and
// turned off, and the one that runs and was saved. Copies start from the second
// one. It only works on the processor, with the emulator and in the folder that
// it was saved with, and is made again from the first one when one of them is
// another.
const (
	aboutFile = "phone.json"
	keyFile   = "adb.pem"
	offFolder = "off"
	// savedPrefix is before the fingerprint of a saved phone.
	savedPrefix = "saved-"
	// savedFile is in a saved phone that is complete.
	savedFile = "complete"
)

// about describes a system, in aboutFile.
type about struct {
	// Images is the folder with the disks of Android, in the files of the
	// system.
	Images  string `json:"images"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Density int    `json:"density"`
	// Parts says which download each folder is from.
	Parts map[string]string `json:"parts"`
	// Languages is the number of the call that changes the language, which each
	// version of Android has another one for.
	Languages int `json:"languages,omitempty"`
}

// installed is a system on this host.
type installed struct {
	about

	dir string
	key *rsa.PrivateKey
}

func loadImage(dir string) (i installed, err error) {
	i.dir = dir
	text, err := os.ReadFile(filepath.Join(dir, aboutFile))
	if err != nil {
		return i, err
	}
	if err := protocol.Decode(text, &i.about); err != nil {
		return i, err
	}
	text, err = os.ReadFile(filepath.Join(dir, keyFile))
	if err != nil {
		return i, err
	}
	i.key, err = readKey(text)
	return i, err
}

func (a about) write(dir string) error {
	text, err := protocol.Encode(a)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, aboutFile), text, 0o600)
}

// keyKind is what the first line of a key says.
const keyKind = "PRIVATE KEY"

func readKey(text []byte) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(text)
	if block == nil {
		return nil, errors.New("the key of the phone is broken")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	made, ok := key.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("the key of the phone is of another kind")
	}
	return made, nil
}

// config is what the emulator reads about a phone.
func (i installed) config(size protocol.MachineSize) string {
	// On a tablet the wide side is the natural one.
	orientation := "portrait"
	if i.Width > i.Height {
		orientation = "landscape"
	}
	return fmt.Sprintf(`AvdId=%[1]s
PlayStore.enabled=no
abi.type=x86_64
avd.ini.encoding=UTF-8
avd.name=%[1]s
disk.cachePartition=yes
disk.dataPartition.size=16G
hw.accelerometer=yes
hw.audioInput=no
hw.audioOutput=yes
hw.battery=yes
hw.camera.back=emulated
hw.camera.front=emulated
hw.cpu.arch=x86_64
hw.cpu.ncore=%[2]d
hw.dPad=no
hw.gps=yes
hw.gpu.enabled=yes
hw.gpu.mode=software
hw.gyroscope=yes
hw.initialOrientation=%[3]s
hw.keyboard=yes
hw.lcd.density=%[4]d
hw.lcd.height=%[5]d
hw.lcd.width=%[6]d
hw.mainKeys=no
hw.ramSize=%[7]d
hw.sdCard=no
hw.trackBall=no
image.sysdir.1=%[8]s/
runtime.network.latency=none
runtime.network.speed=full
showDeviceFrame=no
tag.id=google_apis
`, phoneName, size.CPUs, orientation, i.Density, i.Height, i.Width, size.MemoryMb, i.Images)
}

// write makes a phone out of nothing, for the emulator to start.
func (i installed) write(state string, size protocol.MachineSize) error {
	avd := filepath.Join(state, phoneName+".avd")
	if err := os.MkdirAll(avd, 0o755); err != nil { //nolint:gosec // The emulator is another user.
		return err
	}
	return errors.Join(i.point(state),
		os.WriteFile(filepath.Join(avd, "config.ini"), []byte(i.config(size)), 0o644)) //nolint:gosec // Same.
}

// point says where the phone is.
func (i installed) point(state string) error {
	// The folder of the images says which Android it is, like android-36.
	version := path.Base(path.Dir(path.Dir(i.Images)))
	text := fmt.Sprintf("avd.ini.encoding=UTF-8\npath=%s\ntarget=%s\n", filepath.Join(state, phoneName+".avd"), version)
	return os.WriteFile(filepath.Join(state, phoneName+".ini"), []byte(text), 0o644) //nolint:gosec // Same.
}

// belongsTo gives everything in a folder to a user, 0 for only reading. Nobody
// may use the folder, or files could change while it looks at them.
func belongsTo(user int, dir string) error {
	//nolint:gosec // See above.
	return filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := os.Lchown(path, user, user); err != nil || entry.Type()&fs.ModeSymlink != 0 {
			return err
		}
		mode := fs.FileMode(0o644)
		if entry.IsDir() {
			mode = 0o755
		}
		return os.Chmod(path, mode)
	})
}

// fingerprint is what a phone that is saved here and now would have.
func (r *Runner) fingerprint(i installed, size protocol.MachineSize) (string, error) {
	version, err := os.ReadFile(filepath.Join(i.dir, emulatorFolder, "source.properties"))
	if err != nil {
		return "", err
	}
	hash := sha256.New()
	_, _ = fmt.Fprintf(hash, "%s\n%s\n%s\n%s\n%s", stateVersion, version, r.processor, i.dir, i.config(size))
	return hex.EncodeToString(hash.Sum(nil)[:12]), nil
}

// stateVersion changes when phones have to be saved again for another reason.
const stateVersion = "2"

// processor is everything about the processor that phones see.
func processor() (string, error) {
	text, err := os.ReadFile("/proc/cpuinfo")
	if err != nil {
		return "", err
	}
	first, _, _ := strings.Cut(string(text), "\n\n")
	var kept []string
	for line := range strings.Lines(first) {
		name, _, _ := strings.Cut(line, ":")
		switch strings.TrimSpace(name) {
		case "vendor_id", "cpu family", "model", "stepping", "flags":
			kept = append(kept, line)
		}
	}
	return strings.Join(kept, ""), nil
}

// saved is the folder of the saved phone, and an error when there is none for
// this host.
func (r *Runner) saved(i installed, size protocol.MachineSize) (string, error) {
	print, err := r.fingerprint(i, size)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(i.dir, savedPrefix+print)
	if _, err := os.Stat(filepath.Join(dir, savedFile)); err != nil {
		return dir, errors.New("the phone was not saved on this host yet")
	}
	return dir, nil
}

// Fits implements host.Runner.
func (r *Runner) Fits(system protocol.System, size protocol.MachineSize) error {
	i, done, err := r.image(system)
	if err != nil {
		return err
	}
	defer done()
	_, err = r.saved(i, size)
	return err
}

// Old implements host.Runner. A saved phone does nothing special when it is old.
func (r *Runner) Old(protocol.System, protocol.MachineSize) bool { return false }

// Renew implements host.Runner.
func (r *Runner) Renew(context.Context, protocol.System, protocol.MachineSize) error { return nil }

// Prepare implements host.Runner.
func (r *Runner) Prepare(ctx context.Context, system protocol.System, size protocol.MachineSize) error {
	i, done, err := r.image(system)
	if err != nil {
		return err
	}
	defer done()
	return r.prepare(ctx, i, size, func(host.Machine) {})
}

// prepare saves a phone when that is needed. While it does, show has the phone,
// and gets nil when it is over.
func (r *Runner) prepare(ctx context.Context, i installed, size protocol.MachineSize, show func(host.Machine)) error {
	select {
	case r.saving <- struct{}{}:
		defer func() { <-r.saving }()
	case <-ctx.Done():
		return ctx.Err()
	}
	dir, err := r.saved(i, size)
	if err == nil {
		return readAhead(dir)
	}
	if err := r.dropSaved(i); err != nil {
		return err
	}
	if err := r.save(ctx, i, size, dir, show); err != nil {
		return errors.Join(err, os.RemoveAll(dir))
	}
	return nil
}

// dropSaved deletes every saved phone. Copies that run have their files open.
func (r *Runner) dropSaved(i installed) error {
	old, err := filepath.Glob(filepath.Join(i.dir, savedPrefix+"*"))
	r.files.Lock()
	defer r.files.Unlock()
	for _, dir := range old {
		err = errors.Join(err, os.RemoveAll(dir))
	}
	return err
}

// save starts the phone that is off, waits until it is quiet and saves it.
func (r *Runner) save(ctx context.Context, i installed, size protocol.MachineSize, dir string, show func(host.Machine)) error {
	if err := os.Mkdir(dir, 0o755); err != nil { //nolint:gosec // The emulator is another user.
		return err
	}
	avd := filepath.Join(dir, phoneName+".avd")
	if err := copyFolder(ctx, filepath.Join(i.dir, offFolder, phoneName+".avd"), avd, "--sparse=always", "--reflink=auto"); err != nil {
		return err
	}
	if err := i.write(dir, size); err != nil {
		return err
	}
	m, err := r.boot(ctx, i, dir, true)
	if err != nil {
		return err
	}
	show(m)
	err = errors.Join(r.settle(ctx, m), ctx.Err())
	show(nil)
	if err == nil {
		err = m.phone.off(ctx)
	}
	if err == nil {
		if _, err = os.Stat(filepath.Join(dir, snapshotFolder, "ram.bin")); err != nil {
			err = fmt.Errorf("the emulator did not save the phone: %w", err)
		} else {
			err = m.phone.writeMemory(filepath.Join(dir, memoryFile))
		}
	}
	if err := errors.Join(err, m.Close()); err != nil {
		return err
	}
	if err := i.template(ctx, dir); err != nil {
		return err
	}
	// From now on nobody can change it.
	if err := belongsTo(0, dir); err != nil {
		return err
	}
	if err := process.ToDisk(dir); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, savedFile), nil, 0o600)
}

// copyFolder is cp for a folder that is not there yet.
func copyFolder(ctx context.Context, from, to string, options ...string) error {
	var out process.Tail
	command := exec.CommandContext(ctx, "cp", append(options, "-r", "--no-dereference", "--", from, to)...) //nolint:gosec // Our own folders.
	command.Stdout, command.Stderr = &out, &out
	if err := command.Run(); err != nil {
		return fmt.Errorf("could not copy the phone: %w: %s", errors.Join(ctx.Err(), err), &out)
	}
	return nil
}

const (
	// snapshotFolder has a saved phone, except for its disks.
	snapshotFolder = phoneName + ".avd/snapshots/default_boot"
	memoryFile     = snapshotFolder + "/ram.img"
	// machineDisk has the state of the processors and devices of a saved phone.
	// It is on this disk since that is the first one.
	machineDisk = "cache.img.qcow2"
	// templateFolder is in a saved phone, and is what a copy starts with.
	templateFolder = "copy"
	// smallFile is how big a file can be that each copy gets.
	smallFile = 1 << 20
)

// template makes the folder that every copy starts with. It has links to the
// memory and the disks of the saved phone, and new disks that only have what
// changes in the copy.
func (i installed) template(ctx context.Context, saved string) error {
	avd, to := filepath.Join(saved, phoneName+".avd"), filepath.Join(saved, templateFolder)
	disks, err := filepath.Glob(filepath.Join(avd, "*.img.qcow2"))
	if err != nil {
		return err
	}
	made := filepath.Join(to, phoneName+".avd")
	if err := os.MkdirAll(made, 0o755); err != nil { //nolint:gosec // The emulator is another user.
		return err
	}
	for _, disk := range disks {
		if filepath.Base(disk) == machineDisk {
			err = os.Rename(disk, filepath.Join(made, machineDisk))
		} else {
			// The emulator wants to find what it saved on every disk.
			own := filepath.Join(made, filepath.Base(disk))
			err = errors.Join(i.disk(ctx, "snapshot", "-a", "default_boot", disk),
				i.disk(ctx, "create", "-f", "qcow2", "-b", disk, own),
				i.disk(ctx, "snapshot", "-c", "default_boot", own))
		}
		if err != nil {
			return err
		}
	}
	return filepath.WalkDir(avd, func(from string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(avd, from)
		if err != nil {
			return err
		}
		info, err := entry.Info()
		switch to := filepath.Join(made, name); {
		case err != nil:
			return err
		case entry.IsDir():
			return os.MkdirAll(to, 0o755) //nolint:gosec // The emulator is another user.
		// They are about the phone that was saved, or are made each time.
		case strings.HasSuffix(name, ".lock"), strings.HasSuffix(name, ".img.qcow2"), name == "initrd", !entry.Type().IsRegular():
			return nil
		case info.Size() > smallFile:
			return os.Symlink(from, to) //nolint:gosec // Only we can write there.
		default:
			return copyFile(from, to)
		}
	})
}

// disk runs the program for disks that comes with the emulator.
func (i installed) disk(ctx context.Context, arguments ...string) error {
	emulator := filepath.Join(i.dir, emulatorFolder)
	command := exec.CommandContext(ctx, filepath.Join(emulator, "qemu-img"), arguments...) //nolint:gosec // Our own arguments.
	command.Env = []string{"LD_LIBRARY_PATH=" + filepath.Join(emulator, "lib64")}
	if out, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("could not make a disk: %w: %s", errors.Join(ctx.Err(), err), out)
	}
	return nil
}

// copySaved makes a phone that goes on where the saved one is.
func (i installed) copySaved(saved, state string) error {
	from := filepath.Join(saved, templateFolder)
	err := filepath.WalkDir(from, func(file string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(from, file)
		if err != nil {
			return err
		}
		switch to := filepath.Join(state, name); {
		case entry.IsDir():
			return os.Mkdir(to, 0o755) //nolint:gosec // The emulator is another user.
		case entry.Type()&fs.ModeSymlink != 0:
			where, err := os.Readlink(file)
			if err != nil {
				return err
			}
			return os.Symlink(where, to) //nolint:gosec // Same.
		default:
			return copyFile(file, to)
		}
	})
	return errors.Join(err, i.point(state))
}

func copyFile(from, to string) error {
	in, err := os.Open(from) //nolint:gosec // Our own files.
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644) //nolint:gosec // Same.
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

// readAhead asks Linux to have a saved phone in memory.
func readAhead(saved string) error {
	for _, name := range []string{
		memoryFile, snapshotFolder + "/textures.bin", filepath.Join(templateFolder, phoneName+".avd", machineDisk),
	} {
		file, err := os.Open(filepath.Join(saved, name)) //nolint:gosec // Our own folder.
		if err != nil {
			return err
		}
		// It is only a wish.
		_ = unix.Fadvise(int(file.Fd()), 0, 0, unix.FADV_WILLNEED)
		_ = file.Close()
	}
	return nil
}
