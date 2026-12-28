//go:build linux

package process

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// QEMU gets its network, screen and helper from sockets that we made. It never
// needs one of its own, so a filter in the kernel takes them away. A program
// that breaks out of a machine then has no way to anywhere: not to the server,
// not to the network of this computer and not to other machines.

// shutName is what we call ourselves to become a program without sockets.
const shutName = "freshboot-shut"

// Limits are what a program may use. It can't raise them.
type Limits struct {
	// Threads of its user, who has no other programs.
	Files, Threads, FileSize uint64
}

// Set puts the limits on this process. There are never crash dumps.
func (l Limits) Set() error {
	for what, limit := range map[int]uint64{
		unix.RLIMIT_CORE: NoCore(), unix.RLIMIT_NOFILE: l.Files, unix.RLIMIT_NPROC: l.Threads, unix.RLIMIT_FSIZE: l.FileSize,
	} {
		// Not the one from package unix: this one also tells Go not to set the
		// old limit again.
		if err := syscall.Setrlimit(what, &syscall.Rlimit{Cur: limit, Max: limit}); err != nil {
			return fmt.Errorf("could not set a limit: %w", err)
		}
	}
	return nil
}

// Shut is a program that can only use the sockets it is given. It works in
// programs that call EnterShut.
func Shut(limits Limits, args ...string) *exec.Cmd {
	//nolint:noctx // It lives until it is closed and not as long as a request.
	cmd := exec.Command("/proc/self/exe")
	cmd.Args = []string{shutName}
	for _, limit := range []uint64{limits.Files, limits.Threads, limits.FileSize} {
		cmd.Args = append(cmd.Args, strconv.FormatUint(limit, 10))
	}
	cmd.Args = append(cmd.Args, args...)
	return cmd
}

// EnterShut turns this process into the program when Shut started it, and does
// nothing otherwise. A program that runs machines calls it first of all.
func EnterShut() {
	if len(os.Args) > 4 && os.Args[0] == shutName {
		fmt.Fprintln(os.Stderr, "freshboot-shut:", enterShut(os.Args[1:4], os.Args[4:]))
		os.Exit(126)
	}
}

// enterShut only returns when it failed.
func enterShut(numbers, command []string) error {
	var limits Limits
	for i, to := range []*uint64{&limits.Files, &limits.Threads, &limits.FileSize} {
		var err error
		if *to, err = strconv.ParseUint(numbers[i], 10, 64); err != nil {
			return err
		}
	}
	// The filter counts for one thread, and that one becomes the program.
	runtime.LockOSThread()
	if err := limits.Set(); err != nil {
		return err
	}
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return err
	}
	filter := shutFilter()
	program := unix.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	//nolint:gosec // The kernel takes a pointer.
	if _, _, problem := unix.Syscall(unix.SYS_SECCOMP, unix.SECCOMP_SET_MODE_FILTER, 0, uintptr(unsafe.Pointer(&program))); problem != 0 {
		return fmt.Errorf("could not close the network: %w", problem)
	}
	return syscall.Exec(command[0], command, os.Environ()) //nolint:gosec // Our own arguments.
}

// shutFilter refuses every way to get a new socket, and to look into other
// programs. What else is refused is up to QEMU, its user and the container.
func shutFilter() []unix.SockFilter {
	arch := uint32(unix.AUDIT_ARCH_X86_64)
	if runtime.GOARCH == "arm64" {
		arch = unix.AUDIT_ARCH_AARCH64
	}
	refused := []uint32{
		unix.SYS_SOCKET, unix.SYS_CONNECT, unix.SYS_BIND, unix.SYS_LISTEN,
		// It can do all of these too.
		unix.SYS_IO_URING_SETUP, unix.SYS_IO_URING_ENTER, unix.SYS_IO_URING_REGISTER,
		unix.SYS_PTRACE, unix.SYS_PROCESS_VM_READV, unix.SYS_PROCESS_VM_WRITEV, unix.SYS_PIDFD_GETFD,
	}
	const (
		load, equal, atLeast = unix.BPF_LD | unix.BPF_W | unix.BPF_ABS, unix.BPF_JMP | unix.BPF_JEQ, unix.BPF_JMP | unix.BPF_JGE
		call, architecture   = 0, 4
	)
	filter := []unix.SockFilter{
		{Code: load, K: architecture},
		{Code: equal, K: arch, Jt: 1},
		{Code: unix.BPF_RET, K: unix.SECCOMP_RET_KILL_PROCESS},
		{Code: load, K: call},
		// From here on is the second set of numbers for the same calls.
		{Code: atLeast, K: 0x40000000, Jt: uint8(len(refused)) + 1},
	}
	for i, number := range refused {
		filter = append(filter, unix.SockFilter{Code: equal, K: number, Jt: uint8(len(refused) - i)})
	}
	return append(filter,
		unix.SockFilter{Code: unix.BPF_RET, K: unix.SECCOMP_RET_ALLOW},
		unix.SockFilter{Code: unix.BPF_RET, K: unix.SECCOMP_RET_ERRNO | uint32(unix.EPERM)})
}
