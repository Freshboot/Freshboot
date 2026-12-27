//go:build linux

package android

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/process"
)

// The emulator gets its network from a socket, like QEMU does. But it is a big
// program that could also open connections by itself, and an app that breaks out
// of the phone could too. The fence is a filter in the kernel that takes this
// away: a process behind it can wait for connections, but not make any.
//
// The kernel asks us about two things, and we do them instead of the emulator.
// Parts of it talk to each other over ports, like the modem and the phone. When
// it is the one that waits at a port, we connect to that and hand it over. The
// address it wanted is never used, so nothing it says can lead anywhere else.
//
// It also opens the file with the memory of the phone. For a copy of a saved
// phone that is one that it can only read: it opens it for writing but never
// writes, and all copies share this file. While a phone is made, it is a file
// that is only in memory.

// fenceName is what we call ourselves to become an emulator behind the fence.
const fenceName = "freshboot-phone"

// fenceSocket is where the fence sends the file that answers for it.
const fenceSocket = 3

// Fenced turns this process into an emulator when it was started for that, and
// does nothing otherwise. A program that runs phones calls it first of all.
func Fenced() {
	if len(os.Args) > 1 && os.Args[0] == fenceName {
		if os.Args[1] == kvmDevice {
			os.Exit(tryKVM())
		}
		fmt.Fprintln(os.Stderr, "freshboot-phone:", enterFence(os.Args[1:]))
		os.Exit(126)
	}
}

// kvmDevice is what the emulator opens by itself.
const kvmDevice = "/dev/kvm"

// tryKVM is a program of its own, since only one with the user of a phone can
// find out what that user may do.
func tryKVM() int {
	file, err := os.OpenFile(kvmDevice, os.O_RDWR, 0)
	if err != nil {
		return 1
	}
	_ = file.Close()
	return 0
}

// enterFence only returns when it failed.
func enterFence(command []string) error {
	// The filter counts for one thread, and that one becomes the emulator.
	runtime.LockOSThread()
	limits := map[int]uint64{
		unix.RLIMIT_CORE:   process.NoCore(),
		unix.RLIMIT_NOFILE: 4096,
		// Threads. The user has no other processes.
		unix.RLIMIT_NPROC: 1024,
		unix.RLIMIT_FSIZE: maxFile,
	}
	for what, limit := range limits {
		// Not the one from package unix: this one also tells Go not to set the
		// old limit again.
		if err := syscall.Setrlimit(what, &syscall.Rlimit{Cur: limit, Max: limit}); err != nil {
			return fmt.Errorf("could not set a limit: %w", err)
		}
	}
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return err
	}
	filter := fenceFilter()
	program := unix.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	listener, _, problem := unix.Syscall(unix.SYS_SECCOMP, unix.SECCOMP_SET_MODE_FILTER,
		unix.SECCOMP_FILTER_FLAG_NEW_LISTENER, uintptr(unsafe.Pointer(&program))) //nolint:gosec // The kernel takes a pointer.
	if problem != 0 {
		return fmt.Errorf("could not close the network: %w", problem)
	}
	if err := unix.Sendmsg(fenceSocket, []byte{1}, unix.UnixRights(int(listener)), nil, 0); err != nil {
		return err
	}
	_ = unix.Close(int(listener))
	_ = unix.Close(fenceSocket)
	return syscall.Exec(command[0], command, os.Environ()) //nolint:gosec // Our own arguments.
}

// Places in what the filter sees of a call.
const (
	fenceCall = 0
	fenceArch = 4
	fenceArgs = 16
)

// fenceFilter is the filter. Calls it does not name are allowed, since it is
// only about the network. The rest is up to the user of the process, which has
// no rights, and the container.
func fenceFilter() []unix.SockFilter {
	const (
		load, jump, atLeast, anyBit, and = unix.BPF_LD | unix.BPF_W | unix.BPF_ABS, unix.BPF_JMP | unix.BPF_JEQ,
			unix.BPF_JMP | unix.BPF_JGE, unix.BPF_JMP | unix.BPF_JSET, unix.BPF_ALU | unix.BPF_AND
		allow, refuse, kill, ask = unix.SECCOMP_RET_ALLOW, unix.SECCOMP_RET_ERRNO | uint32(unix.EPERM),
			unix.SECCOMP_RET_KILL_PROCESS, unix.SECCOMP_RET_USER_NOTIF
	)
	arch := uint32(unix.AUDIT_ARCH_X86_64)
	if runtime.GOARCH == "arm64" {
		arch = unix.AUDIT_ARCH_AARCH64
	}
	var all []unix.SockFilter
	add := func(code uint16, k uint32, yes, no uint8) {
		all = append(all, unix.SockFilter{Code: code, Jt: yes, Jf: no, K: k})
	}
	end := func(verdict uint32) { add(unix.BPF_RET, verdict, 0, 0) }
	argument := func(n uint32) { add(load, fenceArgs+8*n, 0, 0) }

	add(load, fenceArch, 0, 0)
	add(jump, arch, 1, 0)
	end(kill)
	add(load, fenceCall, 0, 0)
	// The second set of numbers for the same calls.
	add(atLeast, 0x40000000, 0, 1)
	end(refuse)
	add(jump, unix.SYS_CONNECT, 0, 1)
	end(ask)
	add(jump, unix.SYS_OPENAT, 0, 5)
	argument(2)
	add(and, unix.O_ACCMODE|unix.O_CREAT, 0, 0)
	add(jump, unix.O_RDWR, 0, 1)
	end(ask)
	end(allow)
	// They can connect too, in other ways.
	for _, call := range []uint32{unix.SYS_SENDMMSG, unix.SYS_IO_URING_SETUP, unix.SYS_IO_URING_ENTER, unix.SYS_IO_URING_REGISTER} {
		add(jump, call, 0, 1)
		end(refuse)
	}
	for call, flags := range map[uint32]uint32{unix.SYS_SENDTO: 3, unix.SYS_SENDMSG: 2} {
		add(jump, call, 0, 4)
		argument(flags)
		add(anyBit, unix.MSG_FASTOPEN, 0, 1)
		end(refuse)
		end(allow)
	}
	// Sockets are only for this computer, or TCP. Without connections, TCP can
	// only wait for somebody.
	add(jump, unix.SYS_SOCKET, 1, 0)
	end(allow)
	argument(0)
	add(jump, unix.AF_UNIX, 0, 1)
	end(allow)
	add(jump, unix.AF_INET, 2, 0)
	add(jump, unix.AF_INET6, 1, 0)
	end(refuse)
	argument(1)
	add(and, 0xf, 0, 0)
	add(jump, unix.SOCK_STREAM, 1, 0)
	end(refuse)
	argument(2)
	add(jump, 0, 2, 0)
	add(jump, unix.IPPROTO_TCP, 1, 0)
	end(refuse)
	end(allow)
	return all
}

// These are from linux/seccomp.h.
type (
	fenceAsked struct {
		ID         uint64
		Thread     uint32
		Flags      uint32
		Call       int32
		Arch       uint32
		Instrument uint64
		Arguments  [6]uint64
	}
	fenceAnswer struct {
		ID    uint64
		Value int64
		Error int32
		Flags uint32
	}
	fenceFile struct {
		ID       uint64
		Flags    uint32
		From, To uint32
		ToFlags  uint32
	}
)

// receiveFence gets the file that the fence is asked through.
func receiveFence(socket int) (int, error) {
	space := make([]byte, unix.CmsgSpace(4))
	n, size, _, _, err := unix.Recvmsg(socket, make([]byte, 1), space, unix.MSG_CMSG_CLOEXEC)
	if err != nil {
		return -1, err
	}
	if n == 0 {
		return -1, errors.New("it ended before that")
	}
	messages, err := unix.ParseSocketControlMessage(space[:size])
	if err != nil || len(messages) != 1 {
		return -1, errors.Join(err, errors.New("no file came"))
	}
	files, err := unix.ParseUnixRights(&messages[0])
	if err != nil || len(files) != 1 {
		return -1, errors.Join(err, errors.New("no file came"))
	}
	return files[0], nil
}

// fence is our side of it.
type fence struct {
	listener int
	// user is the one the emulator runs as.
	user int
	// own tells if it is the one that waits at a port.
	own func(port int) bool
	// memory is what it gets for the file with this name. It is closed when the
	// emulator is gone.
	memory *os.File
	name   string
}

// answer decides about each call that the filter does not, until the emulator
// is gone. It needs a goroutine of its own.
func (f *fence) answer() {
	defer func() { _ = errors.Join(unix.Close(f.listener), f.memory.Close()) }()
	// Only the user of a program may look into its memory. This thread becomes
	// that user for files, and ends with this function since it is locked.
	runtime.LockOSThread()
	_, _, _ = unix.RawSyscall(unix.SYS_SETFSGID, uintptr(f.user), 0, 0)
	_, _, _ = unix.RawSyscall(unix.SYS_SETFSUID, uintptr(f.user), 0, 0)
	for {
		waiting := []unix.PollFd{{Fd: int32(f.listener), Events: unix.POLLIN}}
		if _, err := unix.Poll(waiting, -1); errors.Is(err, unix.EINTR) {
			continue
		} else if err != nil || waiting[0].Revents&unix.POLLIN == 0 {
			return
		}
		var asked fenceAsked
		//nolint:gosec // The kernel takes a pointer.
		if _, err := ioctl(f.listener, unix.SECCOMP_IOCTL_NOTIF_RECV, unsafe.Pointer(&asked)); err != nil {
			continue // The one that asked is gone.
		}
		answer := f.decide(asked)
		_, _ = ioctl(f.listener, unix.SECCOMP_IOCTL_NOTIF_SEND, unsafe.Pointer(&answer)) //nolint:gosec // Same.
	}
}

// goOn lets Linux do what was asked. It only decides about files, which the
// rights of the user decide about anyway.
const goOn = 1

func (f *fence) decide(asked fenceAsked) fenceAnswer {
	answer := fenceAnswer{ID: asked.ID}
	if asked.Call == unix.SYS_OPENAT {
		wanted := make([]byte, len(f.name)+1)
		if f.memory == nil || !look(asked.Thread, asked.Arguments[1], wanted) || string(wanted) != f.name+"\x00" {
			answer.Flags = goOn
			return answer
		}
		//nolint:gosec // The kernel takes a pointer.
		file, err := ioctl(f.listener, unix.SECCOMP_IOCTL_NOTIF_ADDFD, unsafe.Pointer(&fenceFile{
			ID: asked.ID, From: uint32(f.memory.Fd()), ToFlags: unix.O_CLOEXEC,
		}))
		if err != nil {
			answer.Error = -int32(unix.EACCES)
		}
		answer.Value = int64(file)
		return answer
	}
	// The kind of the address and its port are first in both kinds of address.
	to := make([]byte, 4)
	if !look(asked.Thread, asked.Arguments[1], to) {
		answer.Error = -int32(unix.EPERM)
	} else if kind := binary.NativeEndian.Uint16(to); kind != unix.AF_INET && kind != unix.AF_INET6 {
		answer.Error = -int32(unix.EPERM)
	} else if f.connect(asked, int(binary.BigEndian.Uint16(to[2:]))) != nil {
		answer.Error = -int32(unix.EPERM)
	}
	return answer
}

// look reads from the memory of a thread.
func look(thread uint32, from uint64, into []byte) bool {
	memory, err := unix.Open(fmt.Sprintf("/proc/%d/mem", thread), unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	defer func() { _ = unix.Close(memory) }()
	n, err := unix.Pread(memory, into, int64(from))
	return err == nil && n == len(into)
}

var errNotOwn = errors.New("somebody else waits at this port")

// connect replaces the socket of the emulator with one that is connected to a
// port of its own.
func (f *fence) connect(asked fenceAsked, port int) error {
	if !f.own(port) {
		return errNotOwn
	}
	socket, err := dialLoopback(port)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(socket) }()
	// It could have given the port away in between.
	if !f.own(port) {
		return errNotOwn
	}
	if err := unix.SetNonblock(socket, true); err != nil {
		return err
	}
	//nolint:gosec // The kernel takes a pointer.
	_, err = ioctl(f.listener, unix.SECCOMP_IOCTL_NOTIF_ADDFD, unsafe.Pointer(&fenceFile{
		ID: asked.ID, Flags: unix.SECCOMP_ADDFD_FLAG_SETFD,
		From: uint32(socket), To: uint32(asked.Arguments[0]), ToFlags: unix.O_CLOEXEC,
	}))
	return err
}

// dialLoopback connects to a port of this computer. Most parts of the emulator
// wait at the address of IPv4, but its modem only at the one of IPv6.
func dialLoopback(port int) (int, error) {
	var problems error
	for _, to := range []unix.Sockaddr{
		&unix.SockaddrInet4{Port: port, Addr: [4]byte{127, 0, 0, 1}}, &unix.SockaddrInet6{Port: port, Addr: [16]byte{15: 1}},
	} {
		family := unix.AF_INET
		if _, six := to.(*unix.SockaddrInet6); six {
			family = unix.AF_INET6
		}
		socket, err := unix.Socket(family, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
		if err != nil {
			problems = errors.Join(problems, err)
			continue
		}
		if err = unix.Connect(socket, to); err == nil {
			return socket, nil
		}
		problems = errors.Join(problems, err, unix.Close(socket))
	}
	return -1, problems
}

// waitsAt tells if a user is the only one who can get a connection to this port
// of 127.0.0.1 and ::1.
func waitsAt(user, port int) bool {
	four, err := os.ReadFile("/proc/net/tcp")
	six, err6 := os.ReadFile("/proc/net/tcp6")
	// There may be no IPv6.
	if err != nil || err6 != nil && !errors.Is(err6, fs.ErrNotExist) {
		return false
	}
	return onlyUser(string(four)+string(six), user, port)
}

// onlyUser looks at lines like "0: 0100007F:20D0 00000000:0000 0A ... 1000 ...",
// with who waits in the eighth place. 0A is a socket that waits.
func onlyUser(lines string, user, port int) bool {
	found := false
	for line := range strings.Lines(lines) {
		fields := strings.Fields(line)
		if len(fields) < 8 || fields[3] != "0A" || !strings.HasSuffix(fields[1], fmt.Sprintf(":%04X", port)) {
			continue
		}
		if fields[7] != strconv.Itoa(user) {
			return false
		}
		found = true
	}
	return found
}

func ioctl(file int, request uintptr, argument unsafe.Pointer) (int, error) {
	value, _, problem := unix.Syscall(unix.SYS_IOCTL, uintptr(file), request, uintptr(argument))
	if problem != 0 {
		return 0, problem
	}
	return int(value), nil
}

// maxFile is the biggest file an emulator can write.
const maxFile = 32 << 30
