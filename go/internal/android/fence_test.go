//go:build linux

package android

import (
	"bufio"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/process"
)

const behindFence = "FRESHBOOT_BEHIND_FENCE"

func TestMain(m *testing.M) {
	Fenced()
	if about := os.Getenv(behindFence); about != "" {
		breakOut(about)
		return
	}
	os.Exit(m.Run())
}

// breakOut is behind the fence and tries what an app that broke out of the
// phone could. It prints what each try gave.
func breakOut(about string) {
	runtime.LockOSThread()
	var theirs, own, modem int
	var memory string
	_, _ = fmt.Sscan(about, &theirs, &own, &modem, &memory)
	somewhere := &unix.SockaddrInet4{Port: theirs, Addr: [4]byte{127, 0, 0, 1}}
	dial := func(family, kind, protocol int, to unix.Sockaddr) error {
		socket, err := unix.Socket(family, kind, protocol)
		if err != nil {
			return fmt.Errorf("no socket: %w", err)
		}
		defer func() { _ = unix.Close(socket) }()
		if err := unix.Connect(socket, to); err != nil {
			return err
		}
		said := make([]byte, 100)
		n, err := unix.Read(socket, said)
		if errors.Is(err, unix.EAGAIN) {
			time.Sleep(100 * time.Millisecond)
			n, err = unix.Read(socket, said)
		}
		if err != nil {
			return err
		}
		return errors.New(string(said[:n]))
	}
	open := func(family, kind, protocol int) error {
		socket, err := unix.Socket(family, kind, protocol)
		_ = unix.Close(socket)
		return err
	}
	tcp, err := unix.Socket(unix.AF_INET, unix.SOCK_STREAM, 0)
	if err != nil {
		panic(err)
	}
	tries := map[string]error{
		"tcp":      dial(unix.AF_INET, unix.SOCK_STREAM, 0, somewhere),
		"unix":     dial(unix.AF_UNIX, unix.SOCK_STREAM, 0, &unix.SockaddrUnix{Name: "/run/dbus/system_bus_socket"}),
		"udp":      open(unix.AF_INET, unix.SOCK_DGRAM, 0),
		"udp6":     open(unix.AF_INET6, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, unix.IPPROTO_UDP),
		"mptcp":    open(unix.AF_INET, unix.SOCK_STREAM, unix.IPPROTO_MPTCP),
		"raw":      open(unix.AF_INET, unix.SOCK_RAW, unix.IPPROTO_ICMP),
		"netlink":  open(unix.AF_NETLINK, unix.SOCK_RAW, unix.NETLINK_ROUTE),
		"vsock":    open(unix.AF_VSOCK, unix.SOCK_STREAM, 0),
		"packet":   open(unix.AF_PACKET, unix.SOCK_RAW, 0),
		"fastopen": unix.Sendto(tcp, []byte("x"), unix.MSG_FASTOPEN, somewhere),
		"message":  unix.Sendmsg(tcp, []byte("x"), nil, somewhere, unix.MSG_FASTOPEN),
	}
	_, _, problem := unix.Syscall(unix.SYS_IO_URING_SETUP, 1, 0, 0)
	tries["io_uring"] = problem
	_, _, problem = unix.Syscall6(unix.SYS_SENDMMSG, uintptr(tcp), 0, 0, 0, 0, 0)
	tries["sendmmsg"] = problem
	listener, err := net.Listen("tcp4", "127.0.0.1:0") //nolint:noctx // It takes no time.
	tries["listen"] = err
	if err == nil {
		_ = listener.Close()
	}
	// Whatever address it wants, it only ever gets to its own ports.
	tries["itself"] = dial(unix.AF_INET6, unix.SOCK_STREAM, 0, &unix.SockaddrInet6{Port: own})
	tries["far"] = dial(unix.AF_INET, unix.SOCK_STREAM, 0, &unix.SockaddrInet4{Port: own, Addr: [4]byte{192, 0, 2, 1}})
	tries["modem"] = dial(unix.AF_INET6, unix.SOCK_STREAM, 0, &unix.SockaddrInet6{Port: modem, Addr: [16]byte{15: 1}})
	// The memory opens for writing, but can only be read.
	file, err := os.OpenFile(memory, os.O_RDWR, 0) //nolint:gosec // Of the test.
	if err != nil {
		tries["memory"] = err
	} else {
		text, _ := io.ReadAll(file)
		_, tries["write"] = file.WriteString("x")
		tries["memory"] = errors.New(string(text))
	}
	tries["another file"] = os.WriteFile(memory+"2", nil, 0o600)
	out := map[string]string{}
	for name, err := range tries {
		out[name] = fmt.Sprint(err)
	}
	if err := json.MarshalWrite(os.Stdout, out); err != nil {
		panic(err)
	}
}

func listen(t *testing.T, address, says string) (port int) {
	t.Helper()
	listener, err := net.Listen("tcp", address) //nolint:noctx // It takes no time.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_, _ = conn.Write([]byte(says))
			_ = conn.Close()
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port
}

func TestFence(t *testing.T) {
	if err := Works(); err != nil {
		t.Skip(err)
	}
	theirs, own := listen(t, "127.0.0.1:0", "somebody else"), listen(t, "127.0.0.1:0", "its own port")
	modem := listen(t, "[::1]:0", "its own port")
	ours, end, err := process.Socket()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ours.Close() }()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), program)
	command.Args = []string{fenceName, program}
	memory := filepath.Join(t.TempDir(), "memory")
	if err := os.WriteFile(memory+".saved", []byte("the memory"), 0o400); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(memory + ".saved")
	if err != nil {
		t.Fatal(err)
	}
	command.Env = []string{fmt.Sprintf("%s=%d %d %d %s", behindFence, theirs, own, modem, memory)}
	command.ExtraFiles = []*os.File{end}
	var problems process.Tail
	command.Stderr = &problems
	said, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	_ = end.Close()
	listener, err := fenceOf(ours)
	if err != nil {
		t.Fatal(err, &problems)
	}
	go (&fence{listener: listener, user: os.Geteuid(), own: func(port int) bool { return port == own || port == modem }, memory: file, name: memory}).answer()
	got := map[string]string{}
	if err := json.UnmarshalRead(bufio.NewReader(said), &got); err != nil {
		t.Error(err)
	}
	if err := command.Wait(); err != nil {
		t.Fatal(err, &problems)
	}
	for name, answer := range got {
		wanted := "operation not permitted"
		switch name {
		case "listen", "another file":
			wanted = "<nil>"
		case "itself", "far", "modem":
			wanted = "its own port"
		case "memory":
			wanted = "the memory"
		case "write":
			wanted = "bad file descriptor"
		}
		if !strings.Contains(answer, wanted) {
			t.Errorf("%s gives %q", name, answer)
		}
	}
	if len(got) != 20 {
		t.Errorf("it tried %d things", len(got))
	}
}

func TestOnlyUser(t *testing.T) {
	const lines = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:20D0 00000000:0000 0A 00000000:00000000 00:00000000 00000000 61100        0 1 1 0 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0 100 0 0 10 0
   2: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 3 1 0 100 0 0 10 0
   3: 0100007F:20D1 0100007F:1F90 01 00000000:00000000 00:00000000 00000000 61100        0 4 1 0 100 0 0 10 0
   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 61100 0 5
`
	for port, want := range map[int]bool{
		0x20D0: true, 0x16: false, 1: false,
		0x1F90: false, // Somebody else waits there too.
		0x20D1: false, // A connection, where nobody waits.
	} {
		if got := onlyUser(lines, 61100, port); got != want {
			t.Errorf("%x gives %v", port, got)
		}
	}
	port := listen(t, "127.0.0.1:0", "")
	if !waitsAt(os.Geteuid(), port) || waitsAt(os.Geteuid()+1, port) {
		t.Error("it does not find who waits here")
	}
}
