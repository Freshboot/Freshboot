//go:build linux

package process

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const behindFilter = "FRESHBOOT_BEHIND_FILTER"

func TestMain(m *testing.M) {
	EnterShut()
	if os.Getenv(behindFilter) != "" {
		breakOut()
		return
	}
	os.Exit(m.Run())
}

// breakOut tries what somebody could who took over QEMU, and prints what each
// try gave.
func breakOut() {
	ask := func(call uintptr, args ...uintptr) error {
		all := [6]uintptr{}
		copy(all[:], args)
		_, _, problem := unix.RawSyscall6(call, all[0], all[1], all[2], all[3], all[4], all[5])
		return problem
	}
	tries := map[string]error{
		"tcp":          ask(unix.SYS_SOCKET, unix.AF_INET, unix.SOCK_STREAM),
		"udp6":         ask(unix.SYS_SOCKET, unix.AF_INET6, unix.SOCK_DGRAM),
		"unix":         ask(unix.SYS_SOCKET, unix.AF_UNIX, unix.SOCK_STREAM),
		"vsock":        ask(unix.SYS_SOCKET, unix.AF_VSOCK, unix.SOCK_STREAM),
		"other tcp":    ask(0x40000000|unix.SYS_SOCKET, unix.AF_INET, unix.SOCK_STREAM),
		"connect":      ask(unix.SYS_CONNECT, 3),
		"listen":       ask(unix.SYS_LISTEN, 3),
		"io_uring":     ask(unix.SYS_IO_URING_SETUP, 1),
		"ptrace":       ask(unix.SYS_PTRACE),
		"other memory": ask(unix.SYS_PROCESS_VM_READV, uintptr(os.Getppid())),
	}
	pipe := os.NewFile(3, "given")
	_, tries["given"] = pipe.WriteString("hello")
	var files unix.Rlimit
	tries["limit"] = errors.Join(unix.Getrlimit(unix.RLIMIT_NOFILE, &files), fmt.Errorf("%d", files.Max))
	out := map[string]string{}
	for name, err := range tries {
		out[name] = fmt.Sprint(err)
	}
	if err := json.MarshalWrite(os.Stdout, out); err != nil {
		panic(err)
	}
}

func TestShut(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ours, theirs, err := Socket()
	if err != nil {
		t.Fatal(err)
	}
	defer ours.Close() //nolint:errcheck // test
	cmd := Shut(Limits{Files: 77, Threads: 4096, FileSize: 1 << 20}, program)
	cmd.Env = []string{behindFilter + "=1"}
	cmd.ExtraFiles = []*os.File{theirs}
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	got := map[string]string{}
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	for name, said := range got {
		want := unix.EPERM.Error()
		switch name {
		case "given":
			want = "<nil>"
		case "limit":
			want = "77"
		}
		if said != want {
			t.Errorf("%s gave %q", name, said)
		}
	}
	if len(got) < 12 {
		t.Errorf("only got %v", got)
	}
	said := make([]byte, 5)
	if _, err := ours.Read(said); err != nil || string(said) != "hello" {
		t.Errorf("the socket it was given said %q: %v", said, err)
	}
}

// A machine that broke out could leave a program behind, which would be there
// for the next machine with the same user.
func TestNothingIsLeft(t *testing.T) {
	const user = 60699
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	g, err := New(filepath.Join(t.TempDir(), "machines"), user, 1, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	if _, ok := g.Take(); !ok {
		t.Fatal("no user")
	}
	cmd := exec.Command("/bin/sh", "-c", "(setsid sleep 1000 & setsid sleep 1000 &) >/dev/null 2>&1")
	if err := g.Start(cmd, user); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	for range 100 {
		if running(user) == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if n := running(user); n != 2 {
		t.Fatalf("%d programs run", n)
	}
	g.Give(user)
	if n := running(user); n != 0 {
		t.Errorf("%d programs are left", n)
	}
}

// The first thread says who owns the whole program. A machine must never be able
// to end us.
func TestOnThread(t *testing.T) {
	for range 200 {
		var both sync.WaitGroup
		for range 20 {
			both.Go(func() {
				OnThread(func() {
					if unix.Gettid() == unix.Getpid() {
						t.Error("it was the first thread")
					}
				})
			})
		}
		both.Wait()
	}
}

func running(user int) (n int) {
	folders, _ := filepath.Glob("/proc/[0-9]*")
	for _, folder := range folders {
		var info unix.Stat_t
		stat, err := os.ReadFile(folder + "/stat")
		if err == nil && unix.Stat(folder, &info) == nil && int(info.Uid) == user && !strings.Contains(string(stat), ") Z") {
			n++
		}
	}
	return n
}
