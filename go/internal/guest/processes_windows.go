package guest

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func snapshot() ([]helper.Process, error) {
	list, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = windows.CloseHandle(list) }()
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	var all []helper.Process
	for err = windows.Process32First(list, &entry); err == nil; err = windows.Process32Next(list, &entry) {
		// One that ended stays in the list as long as anybody has it open.
		if entry.Threads == 0 && entry.ProcessID != 0 {
			continue
		}
		all = append(all, helper.Process{
			ID: int(entry.ProcessID), Parent: int(entry.ParentProcessID),
			Name: helper.Clean(windows.UTF16ToString(entry.ExeFile[:]), 256), Started: startTime(entry.ProcessID),
		})
	}
	if !errors.Is(err, windows.ERROR_NO_MORE_FILES) {
		return nil, err
	}
	return all, nil
}

func startTime(id uint32) uint64 {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, id)
	if err != nil {
		return 0
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var started, ended, kernel, user windows.Filetime
	if windows.GetProcessTimes(handle, &started, &ended, &kernel, &user) != nil {
		return 0
	}
	return uint64(started.HighDateTime)<<32 | uint64(started.LowDateTime)
}

func programName(id int) string {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(id))
	if err != nil {
		return ""
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	return handleName(handle)
}

func handleName(handle windows.Handle) string {
	path := handlePath(handle)
	if path == "" {
		return ""
	}
	return helper.Clean(filepath.Base(path), 256)
}

func handlePath(handle windows.Handle) string {
	path := make([]uint16, 1024)
	size := uint32(len(path))
	if windows.QueryFullProcessImageName(handle, 0, &path[0], &size) != nil {
		return ""
	}
	return helper.Clean(windows.UTF16ToString(path[:size]), 4096)
}

// detail adds what is only wanted in a list for the host.
func detail(one *helper.Process) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(one.ID))
	if err != nil {
		return
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	one.Path = handlePath(handle)
	var started, ended, kernel, user windows.Filetime
	if windows.GetProcessTimes(handle, &started, &ended, &kernel, &user) == nil {
		for _, spent := range []windows.Filetime{kernel, user} {
			// These count 100 ns, not a date.
			one.Work += (int64(spent.HighDateTime)<<32 | int64(spent.LowDateTime)) / 10_000
		}
	}
	var moved windows.IO_COUNTERS
	if _, err := ask(procGetProcessIoCounters, uintptr(handle), pointer(&moved)); err == nil {
		one.Work += int64((moved.ReadTransferCount + moved.WriteTransferCount) >> 10)
	}
}

func killProcess(id int) {
	handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(id))
	if err != nil {
		return
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	_ = windows.TerminateProcess(handle, 1)
}

// watchProcess keeps every process of the family open. That keeps the exit
// code, and nobody else gets the id. New children are looked for ten times a
// second, one that lives shorter can be missed.
func watchProcess(c *call) (any, error) {
	var params helper.ProcessParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	const access = windows.PROCESS_QUERY_LIMITED_INFORMATION | windows.SYNCHRONIZE
	root, err := windows.OpenProcess(access, false, uint32(params.Process))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil, protocol.Errorf(protocol.CodeNotFound, "There is no such process")
	}
	if err != nil {
		return nil, err
	}
	c.listen()
	family := map[int]helper.Process{params.Process: {
		ID: params.Process, Name: handleName(root), Started: startTime(uint32(params.Process)),
	}}
	running := map[int]windows.Handle{params.Process: root}
	defer func() {
		for _, handle := range running {
			_ = windows.CloseHandle(handle)
		}
	}()
	for {
		all, err := snapshot()
		if err != nil {
			return nil, err
		}
		before := len(family)
		addFamily(all, family)
		if len(family) > before {
			for id, one := range family {
				if _, known := running[id]; known || one.Parent == 0 {
					continue
				}
				if handle, err := windows.OpenProcess(access, false, uint32(id)); err == nil {
					running[id] = handle
				}
				one.Parent = 0 // Seen. The handle is only opened once.
				family[id] = one
			}
		}
		for id, handle := range running {
			if state, _ := windows.WaitForSingleObject(handle, 0); state != windows.WAIT_OBJECT_0 {
				continue
			}
			ended := describe(handle)
			ended.Process, ended.Name = id, family[id].Name
			_ = windows.CloseHandle(handle)
			delete(running, id)
			if err := c.item(ended); err != nil {
				return nil, err
			}
		}
		if len(running) == 0 {
			return nil, nil
		}
		select {
		case <-c.ctx.Done():
			return nil, c.ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func describe(handle windows.Handle) helper.Ended {
	var status uint32
	if windows.GetExitCodeProcess(handle, &status) != nil {
		return helper.Ended{Reason: "nobody saw how it ended"}
	}
	code := int(status)
	ended := helper.Ended{ExitCode: &code}
	// A crash leaves the error that stopped the program. Errors have both of
	// the highest bits set, like access violation 0xC0000005.
	if status>>30 == 3 && windows.NTStatus(status) != windows.STATUS_CONTROL_C_EXIT ||
		windows.NTStatus(status) == windows.STATUS_BREAKPOINT {
		ended.Crashed = true
		ended.Reason = fmt.Sprintf("0x%08X", status)
		if status == 0xE0434352 {
			ended.Reason += " .NET exception"
		} else if status>>28 == 0xC {
			// The text has several lines.
			ended.Reason += " " + strings.Join(strings.Fields(windows.NTStatus(status).Error()), " ")
		}
	}
	return ended
}
