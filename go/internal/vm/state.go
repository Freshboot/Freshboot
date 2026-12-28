//go:build linux

package vm

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// savedDisplay is the screen of every saved system.
var savedDisplay = protocol.Display{Width: 1280, Height: 800}

// ErrNotSaved means a system was installed but never saved in this size.
var ErrNotSaved = errors.New("the system was not saved yet")

// state is the saved state of one system in one size.
type state struct {
	// saving is full while it is being saved.
	saving chan struct{}
	// files is held for reading while a copy opens the files, and for writing
	// while they are replaced.
	files sync.RWMutex
}

func (e *Engine) state(dir string) *state {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.states[dir]
	if s == nil {
		s = &state{saving: make(chan struct{}, 1)}
		e.states[dir] = s
	}
	return s
}

// Build boots a system from its installed disk, the slow way, to install it.
// What it changes stays on that disk, so a saved state is deleted. When the
// system turns itself off, the machine ends with ErrOff. Close it then.
func (e *Engine) Build(ctx context.Context, image Image, spec Spec) (*VM, error) {
	if err := os.RemoveAll(filepath.Join(image.Dir, savedDir)); err != nil {
		return nil, err
	}
	v, err := e.start(ctx, string(spec.Machine), spec, func(_ string, h *hardware, f *files) error {
		h.Profile, h.Durable = profiles[image.Profile], true
		var err error
		if h.Firmware, err = f.open(e.share(h.Profile.Firmware)); err != nil {
			return err
		}
		disk, err := os.OpenFile(filepath.Join(image.Dir, diskFile), os.O_RDWR, 0)
		if err != nil {
			return err
		}
		h.Disks = []string{f.pass(disk)}
		vars, err := os.OpenFile(filepath.Join(image.Dir, varsFile), os.O_RDWR, 0)
		if err != nil {
			return err
		}
		h.Vars = f.pass(vars)
		for _, path := range spec.Media {
			media, err := os.Open(path)
			if err != nil {
				return err
			}
			h.Media = append(h.Media, f.pass(media))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return v.resume(ctx)
}

// resume lets a machine run. It is closed when that fails.
func (v *VM) resume(ctx context.Context) (*VM, error) {
	if err := v.monitor.do(ctx, "cont", nil, nil); err != nil {
		return nil, errors.Join(v.explain(err), v.Close())
	}
	return v, nil
}

// Fits says why a system can't be opened here right now: it was never saved in
// this size, or on another processor or with another QEMU. Open saves it again
// then, but takes long.
func (e *Engine) Fits(image Image, size protocol.MachineSize) error {
	var was saved
	err := readJSON(filepath.Join(image.saved(size), savedFile), &was)
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotSaved
	}
	if err != nil {
		return err
	}
	now := e.fingerprint(image, size)
	switch {
	case was.Fits.QEMU != now.QEMU:
		return fmt.Errorf("the system was saved with QEMU %s, and this is %s", was.Fits.QEMU, now.QEMU)
	case was.Fits.Processor != now.Processor:
		return errors.New("the system was saved on another processor")
	case was.Fits.Hardware != now.Hardware:
		return errors.New("the system was saved with other virtual hardware")
	case was.Fits.Contents != now.Contents:
		return errors.New("the system was saved with another version of the helper")
	}
	return nil
}

// Forget deletes the state of a system, so Prepare has to boot and save it again.
func (e *Engine) Forget(image Image, size protocol.MachineSize) error {
	dir := image.saved(size)
	s := e.state(dir)
	s.files.Lock()
	defer s.files.Unlock()
	return os.RemoveAll(dir)
}

// Prepare makes sure that copies of a system open fast. It saves the system
// when there is no state that fits, which takes about a minute, and reads the
// state into memory. A host calls it for each system at the start.
func (e *Engine) Prepare(ctx context.Context, image Image, size protocol.MachineSize) error {
	if err := e.save(ctx, image, size, false); err != nil {
		return err
	}
	return e.warm(ctx, image, size)
}

// SavedAt says when a system was saved, or nothing when it never was.
func (e *Engine) SavedAt(image Image, size protocol.MachineSize) time.Time {
	var was saved
	if readJSON(filepath.Join(image.saved(size), savedFile), &was) != nil {
		return time.Time{}
	}
	return was.SavedAt
}

// Renew saves a system again. Copies are made of the old state until the new one
// is complete.
func (e *Engine) Renew(ctx context.Context, image Image, size protocol.MachineSize) error {
	if err := e.save(ctx, image, size, true); err != nil {
		return err
	}
	return e.warm(ctx, image, size)
}

// save makes a new state when there is none that fits, or always with again.
func (e *Engine) save(ctx context.Context, image Image, size protocol.MachineSize, again bool) error {
	dir := image.saved(size)
	if !again && e.Fits(image, size) == nil {
		return nil
	}
	s := e.state(dir)
	select {
	case s.saving <- struct{}{}:
		defer func() { <-s.saving }()
	case <-ctx.Done():
		return ctx.Err()
	}
	why := e.Fits(image, size) // Someone else may have saved it while we waited.
	if why == nil {
		if !again {
			return nil
		}
		why = errors.New("the last time was long ago")
	}
	e.config.Log.Info("saving a system", "system", image.System, "cpus", size.CPUs, "memoryMb", size.MemoryMb, "why", why)
	started := time.Now()
	fresh := dir + ".new"
	defer func() { _ = os.RemoveAll(fresh) }()
	if err := errors.Join(os.RemoveAll(fresh), os.MkdirAll(fresh, 0o700)); err != nil {
		return err
	}
	if err := e.saveTo(ctx, image, size, fresh); err != nil {
		return fmt.Errorf("could not save %s: %w", image.System, err)
	}
	if err := e.learn(ctx, image, size, fresh); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		e.config.Log.Warn("Machines of this system open slower", "system", image.System, "why", err)
	}
	if err := process.ToDisk(fresh); err != nil {
		return err
	}
	s.files.Lock()
	defer s.files.Unlock()
	if err := errors.Join(os.RemoveAll(dir), os.Rename(fresh, dir)); err != nil {
		return err
	}
	e.config.Log.Info("saved a system", "system", image.System, "took", time.Since(started).Round(time.Second))
	return nil
}

func (e *Engine) saveTo(ctx context.Context, image Image, size protocol.MachineSize, fresh string) error {
	profile := profiles[image.Profile]
	if err := e.img(ctx, "create", "-q", "-f", "qcow2", filepath.Join(fresh, emptyFile), fmt.Sprintf("%dG", image.DiskGB)); err != nil {
		return err
	}
	// The memory is a file that only exists in memory. On a disk the kernel
	// would write it out all the time while the system boots.
	fd, err := unix.MemfdCreate("machine", unix.MFD_CLOEXEC)
	if err != nil {
		return err
	}
	memory := os.NewFile(uintptr(fd), "memory")
	defer func() { _ = memory.Close() }()
	if err := memory.Truncate(int64(size.MemoryMb) << 20); err != nil {
		return err
	}

	name := protocol.ID(fmt.Sprintf("save-%s-%dx%d", image.System, size.CPUs, size.MemoryMb))
	spec := Spec{Machine: name, Size: size, Display: savedDisplay}
	v, err := e.start(ctx, string(name), spec, func(dir string, h *hardware, f *files) error {
		h.Profile, h.Keep = profile, true
		number, err := unix.FcntlInt(memory.Fd(), unix.F_DUPFD_CLOEXEC, 3)
		if err != nil {
			return err
		}
		h.Memory = f.path(os.NewFile(uintptr(number), "memory"))
		layers := []string{filepath.Join(image.Dir, diskFile)}
		return e.layers(ctx, dir, h, f, filepath.Join(fresh, emptyFile), filepath.Join(image.Dir, varsFile), layers)
	})
	if err != nil {
		return err
	}
	defer func() { _ = v.Close() }()
	if _, err := v.resume(ctx); err != nil {
		return err
	}
	if err := e.config.Settle(ctx, image, v); err != nil {
		return err
	}
	if err := v.monitor.do(ctx, "stop", nil, nil); err != nil {
		return v.explain(err)
	}
	if err := v.migrate(ctx, "migrate", filepath.Join(v.dir, devicesFile)); err != nil {
		return err
	}
	// Quit and not kill, so the disk is complete.
	if err := v.monitor.do(ctx, "quit", nil, nil); err != nil {
		return v.explain(err)
	}
	select {
	case <-v.done:
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := v.Err(); !errors.Is(err, ErrOff) {
		return err
	}
	if err := copySparse(ctx, filepath.Join(fresh, memoryFile), memory); err != nil {
		return err
	}
	for _, name := range []string{devicesFile, diskFile, varsFile} {
		if err := copyFile(ctx, filepath.Join(fresh, name), filepath.Join(v.dir, name)); err != nil {
			return err
		}
	}
	return writeJSON(filepath.Join(fresh, savedFile), saved{Fits: e.fingerprint(image, size), SavedAt: protocol.Now()})
}

// layers fills in what every machine but the one of Build has: a new layer of
// its own over disks that nobody can write to, and its own firmware settings.
func (e *Engine) layers(ctx context.Context, dir string, h *hardware, f *files, empty, vars string, below []string) error {
	disk := filepath.Join(dir, diskFile)
	h.Vars = filepath.Join(dir, varsFile)
	err := errors.Join(copyFile(ctx, disk, empty), copyFile(ctx, h.Vars, vars),
		os.Chmod(disk, 0o600), os.Chmod(h.Vars, 0o600))
	if err != nil {
		return err
	}
	if h.Firmware, err = f.open(e.share(h.Profile.Firmware)); err != nil {
		return err
	}
	h.Disks = []string{disk}
	for _, path := range below {
		path, err := f.open(path)
		if err != nil {
			return err
		}
		h.Disks = append(h.Disks, path)
	}
	return nil
}

// migrate writes or reads the state of the devices. The memory is left out,
// since it is in its own file already.
func (v *VM) migrate(ctx context.Context, command, path string) error {
	on := func(name string) map[string]any { return map[string]any{"capability": name, "state": true} }
	capabilities := map[string]any{"capabilities": []any{on("events"), on("x-ignore-shared")}}
	if err := v.monitor.do(ctx, "migrate-set-capabilities", capabilities, nil); err != nil {
		return v.explain(err)
	}
	if err := v.monitor.do(ctx, command, map[string]any{"uri": "file:" + path}, nil); err != nil {
		return v.explain(err)
	}
	return v.migrated(ctx)
}

// Open starts a new copy of a system. It returns once the copy runs, which
// takes a fraction of a second. Nothing the copy does changes the saved system.
//
// When there is no state that fits this host, Open saves the system first. Ask
// Fits before, to tell people why it takes long.
func (e *Engine) Open(ctx context.Context, image Image, spec Spec) (*VM, error) {
	if err := e.save(ctx, image, spec.Size, false); err != nil {
		return nil, err
	}
	dir := image.saved(spec.Size)
	s := e.state(dir)
	s.files.RLock()
	defer s.files.RUnlock()
	return e.openFrom(ctx, dir, image, spec)
}

func (e *Engine) openFrom(ctx context.Context, dir string, image Image, spec Spec) (*VM, error) {
	spec.Media = nil
	e.lastOpen.Store(time.Now().UnixNano())
	touched, err := os.ReadFile(filepath.Join(dir, touchedFile))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	var devices string
	v, err := e.start(ctx, string(spec.Machine), spec, func(own string, h *hardware, f *files) error {
		h.Profile, h.incoming = profiles[image.Profile], true
		var err error
		if h.Memory, err = f.open(filepath.Join(dir, memoryFile)); err != nil {
			return err
		}
		// A state that was only just saved has none.
		if h.Busy, err = f.open(filepath.Join(dir, busyFile)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if devices, err = f.open(filepath.Join(dir, devicesFile)); err != nil {
			return err
		}
		layers := []string{filepath.Join(dir, diskFile), filepath.Join(image.Dir, diskFile)}
		return e.layers(ctx, own, h, f, filepath.Join(dir, emptyFile), filepath.Join(dir, varsFile), layers)
	})
	if err != nil {
		return nil, err
	}
	if err := v.touch(touched, int64(spec.Size.MemoryMb)<<20); err != nil {
		e.config.Log.Warn("A machine opens slower", "machine", spec.Machine, "why", err)
	}
	if err := v.migrate(ctx, "migrate-incoming", devices); err != nil {
		return nil, errors.Join(err, v.Close())
	}
	return v.resume(ctx)
}

// warm reads a saved state, so the kernel has it in memory when a copy needs
// it. It costs little when it is there already.
func (e *Engine) warm(ctx context.Context, image Image, size protocol.MachineSize) error {
	dir := image.saved(size)
	s := e.state(dir)
	s.files.RLock()
	defer s.files.RUnlock()
	for _, path := range []string{
		filepath.Join(dir, memoryFile), filepath.Join(dir, devicesFile), filepath.Join(dir, diskFile),
		filepath.Join(dir, varsFile), filepath.Join(dir, emptyFile), e.share(profiles[image.Profile].Firmware),
	} {
		if err := readAll(ctx, path); err != nil {
			return err
		}
	}
	return nil
}
