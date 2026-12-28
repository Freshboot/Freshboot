//go:build linux

package vm

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// A new copy shares all of its memory with the saved system. The first write to
// a page gives the copy its own, and stops all of its processors for that. The
// first second has thousands of those, on nearly the same pages in every copy.
// The first read of a page stops only one processor, but there are many more.
//
// So one copy is opened after the save and used for a moment, and we remember
// what it needed. Later copies get the busiest parts as their own memory in huge
// pages before they run, see docker/qemu/busy.patch. In the other parts they get
// their own of the pages that are written to.
//
// Parts that only have zeros are new memory in huge pages for each copy. Nothing
// is copied for these. They are what a machine takes when it starts more
// programs or installs an app.

const (
	pageSize = 4096
	partSize = 2 << 20
	// busyPages is how many pages of a part a copy needs to touch, so that the
	// whole part is copied. One that it writes to counts as many as writeCost.
	busyPages = 32
	writeCost = 8
	// busyShare is how much of the memory is copied at most: one part of it.
	busyShare = 2
	// emptyPart marks a part with only zeros in the list of busy ones.
	emptyPart = 1 << 31
)

// learn finds what a copy of the state in dir touches at first. The list of pages
// has the number of each and the four bytes it starts with. Writing those again
// changes nothing, but makes the page the copy's own.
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
	empty, err := emptyParts(memory)
	if err != nil {
		return err
	}
	var list, parts []byte
	err = v.asUser(func() error {
		pages, used, err := v.touched(int64(size.MemoryMb) << 20)
		if err != nil {
			return err
		}
		whole := map[uint32]bool{}
		for _, part := range empty {
			used[part], whole[part] = 0, true
			parts = binary.LittleEndian.AppendUint32(parts, part|emptyPart)
		}
		for _, part := range busiest(used) {
			whole[part] = true
			parts = binary.LittleEndian.AppendUint32(parts, part)
		}
		for _, page := range pages {
			if whole[page/(partSize/pageSize)] {
				continue
			}
			start := make([]byte, 4)
			if _, err := memory.ReadAt(start, int64(page)*pageSize); err != nil {
				return err
			}
			list = append(binary.LittleEndian.AppendUint32(list, page), start...)
		}
		return nil
	})
	if err != nil {
		return err
	}
	return errors.Join(
		os.WriteFile(filepath.Join(dir, touchedFile), list, 0o600),
		//nolint:gosec // QEMU opens this one as its own user. Others don't get into the folder.
		os.WriteFile(filepath.Join(dir, busyFile), parts, 0o644))
}

// busiest gives the parts that are worth a copy, the busiest first. Used has how
// many pages of each were touched, see touched.
func busiest(used []int) []uint32 {
	var parts []uint32
	for part, pages := range used {
		if pages >= busyPages {
			parts = append(parts, uint32(part))
		}
	}
	slices.SortStableFunc(parts, func(a, b uint32) int { return used[b] - used[a] })
	return parts[:min(len(parts), len(used)/busyShare)]
}

// emptyParts lists the parts of a memory that only have zeros.
func emptyParts(memory io.Reader) ([]uint32, error) {
	var empty []uint32
	part, zeros := make([]byte, partSize), make([]byte, partSize)
	for number := uint32(0); ; number++ {
		n, err := io.ReadFull(memory, part)
		if err == io.EOF {
			return empty, nil
		}
		if err != nil {
			return nil, err
		}
		if bytes.Equal(part[:n], zeros) {
			empty = append(empty, number)
		}
	}
}

// touch gives the machine its own of the pages in the list. It must not run yet.
func (v *VM) touch(list []byte, size int64) error {
	if len(list) == 0 {
		return nil
	}
	return v.asUser(func() error {
		start, err := v.memoryAt()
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

// memoryAt finds the memory of the machine in its process. The busy parts are cut
// out of the map of the file.
func (v *VM) memoryAt() (uintptr, error) {
	maps, err := os.ReadFile(fmt.Sprintf("/proc/%d/maps", v.cmd.Process.Pid))
	if err != nil {
		return 0, err
	}
	for line := range strings.Lines(string(maps)) {
		var start, end, offset uintptr
		var rights string
		if _, err := fmt.Sscanf(line, "%x-%x %s %x", &start, &end, &rights, &offset); err == nil &&
			strings.HasSuffix(strings.TrimSpace(line), "/"+memoryFile) {
			return start - offset, nil
		}
	}
	return 0, errors.New("the memory is not in the process")
}

// touched lists the pages that the machine has for its own, and says how much it
// used each part of the memory.
func (v *VM) touched(size int64) (own []uint32, used []int, err error) {
	start, err := v.memoryAt()
	if err != nil {
		return nil, nil, err
	}
	file, err := os.Open(fmt.Sprintf("/proc/%d/pagemap", v.cmd.Process.Pid))
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = file.Close() }()
	entries := make([]byte, size/pageSize*8)
	if _, err := file.ReadAt(entries, int64(start/pageSize*8)); err != nil {
		return nil, nil, err
	}
	used = make([]int, (size+partSize-1)/partSize)
	for i := range uint32(size / pageSize) {
		const present, swapped, ofFile = 1 << 63, 1 << 62, 1 << 61
		entry := binary.LittleEndian.Uint64(entries[i*8:])
		if entry&(present|swapped) == 0 {
			continue
		}
		used[i/(partSize/pageSize)]++
		if entry&swapped != 0 || entry&ofFile == 0 {
			own = append(own, i)
			used[i/(partSize/pageSize)] += writeCost - 1
		}
	}
	return own, used, nil
}
