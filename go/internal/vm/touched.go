//go:build linux

package vm

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// A new copy shares all of its memory with the saved system. The first write to
// a page gives the copy its own, and stops all of its processors for that. The
// first second has thousands of those, on nearly the same pages in every copy.
// So one copy is opened after the save, we remember what it wrote to, and later
// copies get their own of these pages before they run.

const pageSize = 4096

// learn finds the pages that a copy of the state in dir writes to at first. The
// list has the number of each and the four bytes it starts with. Writing those
// again changes nothing, but makes the page the copy's own.
func (e *Engine) learn(ctx context.Context, image Image, size protocol.MachineSize, dir string) error {
	if e.config.Rehearse == nil {
		return nil
	}
	name := fmt.Sprintf("learn-%s-%dx%d", image.System, size.CPUs, size.MemoryMb)
	v, err := e.openFrom(ctx, dir, image, Spec{Machine: protocol.ID(name), Size: size, Display: savedDisplay})
	if err != nil {
		return err
	}
	defer func() { _ = v.Close() }()
	end, err := e.config.Rehearse(ctx, image, v)
	if err != nil {
		return err
	}
	defer end()
	memory, err := os.Open(filepath.Join(dir, memoryFile))
	if err != nil {
		return err
	}
	defer func() { _ = memory.Close() }()
	var list []byte
	err = v.asUser(func() error {
		pages, err := v.written(int64(size.MemoryMb) << 20)
		for _, page := range pages {
			start := make([]byte, 4)
			if _, err := memory.ReadAt(start, int64(page)*pageSize); err != nil {
				return err
			}
			list = append(binary.LittleEndian.AppendUint32(list, page), start...)
		}
		return err
	})
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, touchedFile), list, 0o600)
}

// touch gives the machine its own of the pages in the list. It must not run yet.
func (v *VM) touch(list []byte, size int64) error {
	if len(list) == 0 {
		return nil
	}
	return v.asUser(func() error {
		start, err := v.memoryAt(size)
		if err != nil {
			return err
		}
		// Linux takes this many at once.
		const most = 1024
		local, remote := make([]unix.Iovec, 0, most), make([]unix.RemoteIovec, 0, most)
		for len(list) >= 8 {
			local, remote = local[:0], remote[:0]
			for ; len(list) >= 8 && len(local) < most; list = list[8:] {
				page := int64(binary.LittleEndian.Uint32(list))
				if (page+1)*pageSize > size {
					return errors.New("the list of pages does not belong to this memory")
				}
				local = append(local, unix.Iovec{Base: &list[4], Len: 4})
				remote = append(remote, unix.RemoteIovec{Base: start + uintptr(page*pageSize), Len: 4})
			}
			if _, err := unix.ProcessVMWritev(v.cmd.Process.Pid, local, remote, 0); err != nil {
				return err
			}
		}
		return nil
	})
}

// asUser does something as the user of the machine. Even root may not look into
// the process of another user in a container.
func (v *VM) asUser(do func() error) error {
	done := make(chan error, 1)
	go func() {
		// Only this thread changes, and it ends with this function.
		runtime.LockOSThread()
		user := uintptr(v.user)
		for _, call := range []uintptr{unix.SYS_SETRESGID, unix.SYS_SETRESUID} {
			if _, _, err := unix.RawSyscall(call, user, user, user); err != 0 {
				done <- err
				return
			}
		}
		done <- do()
	}()
	return <-done
}

// memoryAt finds the memory of the machine in its process.
func (v *VM) memoryAt(size int64) (uintptr, error) {
	maps, err := os.ReadFile(fmt.Sprintf("/proc/%d/maps", v.cmd.Process.Pid))
	if err != nil {
		return 0, err
	}
	for line := range strings.Lines(string(maps)) {
		var start, end uintptr
		if _, err := fmt.Sscanf(line, "%x-%x", &start, &end); err == nil && int64(end-start) == size &&
			strings.HasSuffix(strings.TrimSpace(line), "/"+memoryFile) {
			return start, nil
		}
	}
	return 0, errors.New("the memory is not in the process")
}

// written lists the pages that the machine has for its own.
func (v *VM) written(size int64) ([]uint32, error) {
	start, err := v.memoryAt(size)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(fmt.Sprintf("/proc/%d/pagemap", v.cmd.Process.Pid))
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	entries := make([]byte, size/pageSize*8)
	if _, err := file.ReadAt(entries, int64(start/pageSize*8)); err != nil {
		return nil, err
	}
	var pages []uint32
	for i := range uint32(size / pageSize) {
		const present, swapped, ofFile = 1 << 63, 1 << 62, 1 << 61
		entry := binary.LittleEndian.Uint64(entries[i*8:])
		if entry&swapped != 0 || entry&present != 0 && entry&ofFile == 0 {
			pages = append(pages, i)
		}
	}
	return pages, nil
}
