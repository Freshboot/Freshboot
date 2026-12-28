//go:build linux

package vm

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Files of an installed system. Everything belongs to root and is only ever
// written by Create and Build.
//
//	image.json         what it is
//	disk.qcow2         the installed disk
//	vars.fd            settings of the firmware
//	saved/2x2048/      the saved state for a machine of this size
//	    saved.json     what it fits, written last
//	    memory         the memory, with holes where it is zero
//	    devices        the devices, as QEMU wrote them
//	    disk.qcow2     what changed on the disk since the installation
//	    empty.qcow2    a layer without anything, copied for each machine
//	    vars.fd
const (
	infoFile    = "image.json"
	diskFile    = "disk.qcow2"
	varsFile    = "vars.fd"
	savedDir    = "saved"
	savedFile   = "saved.json"
	memoryFile  = "memory"
	devicesFile = "devices"
	emptyFile   = "empty.qcow2"
	touchedFile = "touched"
	busyFile    = "busy"
)

// maxDisk is the largest disk of a machine in GB, and maxFile the largest file
// a QEMU process may write: a full disk with its tables.
const (
	maxDisk = 512
	maxFile = (maxDisk + maxDisk/10) << 30
)

// Image is an installed system. See Create and LoadImage.
type Image struct {
	Dir     string            `json:"-"`
	System  protocol.SystemID `json:"system"`
	Profile string            `json:"profile"`
	// DiskGB is how large the machine thinks its disk is.
	DiskGB int `json:"diskGb"`
}

// LoadImage reads what Create made.
func LoadImage(dir string) (Image, error) {
	image := Image{Dir: dir}
	err := readJSON(filepath.Join(dir, infoFile), &image)
	if err == nil && (profiles[image.Profile].Machine == "" || image.DiskGB <= 0) {
		err = fmt.Errorf("%s has no profile %q in this version", image.System, image.Profile)
	}
	return image, err
}

// Create makes a system with an empty disk, or with a copy of the disk in from,
// in a new folder. Build boots it.
func (e *Engine) Create(ctx context.Context, image Image, from string) (Image, error) {
	profile, ok := profiles[image.Profile]
	if !ok {
		return image, fmt.Errorf("there is no profile %q", image.Profile)
	}
	if image.DiskGB <= 0 || image.DiskGB > maxDisk {
		return image, fmt.Errorf("a disk of %d GB is not possible", image.DiskGB)
	}
	if err := os.MkdirAll(image.Dir, 0o700); err != nil {
		return image, err
	}
	disk := filepath.Join(image.Dir, diskFile)
	size := fmt.Sprintf("%dG", image.DiskGB)
	var err error
	if from == "" {
		err = e.img(ctx, "create", "-q", "-f", "qcow2", disk, size)
	} else {
		err = errors.Join(e.img(ctx, "convert", "-O", "qcow2", from, disk), e.img(ctx, "resize", "-q", disk, size))
	}
	if err != nil {
		return image, err
	}
	return e.finish(ctx, image, e.share(profile.Vars))
}

// Copy makes a system out of an installed one, to change it with Build. The one
// it comes from can be used meanwhile.
func (e *Engine) Copy(ctx context.Context, from Image, dir string) (Image, error) {
	image := from
	image.Dir = dir
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return image, err
	}
	if err := e.img(ctx, "convert", "-O", "qcow2", filepath.Join(from.Dir, diskFile), filepath.Join(dir, diskFile)); err != nil {
		return image, err
	}
	return e.finish(ctx, image, filepath.Join(from.Dir, varsFile))
}

func (e *Engine) finish(ctx context.Context, image Image, vars string) (Image, error) {
	if err := copyFile(ctx, filepath.Join(image.Dir, varsFile), vars); err != nil {
		return image, err
	}
	//nolint:gosec // See readable.
	if err := os.Chmod(filepath.Join(image.Dir, diskFile), readable); err != nil {
		return image, err
	}
	return image, writeJSON(filepath.Join(image.Dir, infoFile), image)
}

// Compact writes the disk again without what the system deleted. No machine may
// use it.
func (e *Engine) Compact(ctx context.Context, image Image) error {
	disk := filepath.Join(image.Dir, diskFile)
	fresh := disk + ".new"
	defer func() { _ = os.Remove(fresh) }()
	if err := e.img(ctx, "convert", "-O", "qcow2", disk, fresh); err != nil {
		return err
	}
	//nolint:gosec // See readable.
	return errors.Join(os.Chmod(fresh, readable), os.Rename(fresh, disk))
}

func (e *Engine) img(ctx context.Context, args ...string) error {
	out, err := exec.CommandContext(ctx, filepath.Join(e.config.Qemu, "bin/qemu-img"), args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("qemu-img %s: %w: %.500s", args[0], err, out)
	}
	return nil
}

// share is the path of a file that comes with QEMU.
func (e *Engine) share(name string) string {
	return filepath.Join(e.config.Qemu, "share/qemu", name)
}

// saved is what saved.json has.
type saved struct {
	Fits    fingerprint `json:"fits"`
	SavedAt time.Time   `json:"savedAt"`
}

func (image Image) saved(size protocol.MachineSize) string {
	return filepath.Join(image.Dir, savedDir, fmt.Sprintf("%dx%d", size.CPUs, size.MemoryMb))
}

func readJSON(path string, into any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return protocol.Decode(data, into)
}

func writeJSON(path string, value any) error {
	data, err := protocol.Encode(value)
	if err != nil {
		return err
	}
	if err := os.WriteFile(path+".new", data, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}
