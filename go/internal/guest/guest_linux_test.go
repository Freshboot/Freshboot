package guest

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// testPort is a socket pair instead of the serial port.
func testPort(t *testing.T) (net.Conn, func() (io.ReadWriteCloser, error)) {
	t.Helper()
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	file := os.NewFile(uintptr(pair[0]), "host")
	defer func() { _ = file.Close() }()
	conn, err := net.FileConn(file)
	if err != nil {
		t.Fatal(err)
	}
	_ = unix.SetNonblock(pair[1], true)
	device := os.NewFile(uintptr(pair[1]), "machine")
	return conn, func() (io.ReadWriteCloser, error) { return device, nil }
}

// crash really touches memory it must not, without the handler of Go.
func crash() {
	_ = syscall.Exec("/bin/sh", []string{"sh", "-c", "kill -SEGV $$"}, nil)
}

func startProgram(t *testing.T, path, name string) (int, func()) {
	t.Helper()
	command := exec.Command(path)
	command.Env = append(os.Environ(), "FRESHBOOT_TEST_PROGRAM="+name)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = command.Wait() }()
	return command.Process.Pid, func() { _ = command.Process.Kill() }
}

func startShell(t *testing.T, line string) int {
	t.Helper()
	command := exec.Command("/bin/sh", "-c", line)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = command.Wait() }()
	return command.Process.Pid
}

// needed skips a test, but not in the CI job that promises to have everything.
func needed(t *testing.T, there bool, what string) {
	t.Helper()
	if there {
		return
	}
	if os.Getenv("FRESHBOOT_TEST_EVERYTHING") != "" {
		t.Fatalf("this needs %s", what)
	}
	t.Skipf("this needs %s", what)
}

func needsWatch(t *testing.T) {
	t.Helper()
	needed(t, os.Geteuid() == 0, "root")
}

func needsLogs(t *testing.T) {
	t.Helper()
	_, err := os.Stat("/run/systemd/journal/socket")
	needed(t, err == nil, "a journal")
	needed(t, os.Geteuid() == 0, "root")
}

func writeLog(t *testing.T, text string) {
	t.Helper()
	if err := exec.Command("logger", text).Run(); err != nil {
		t.Fatal(err)
	}
}

func needsDesktop(t *testing.T) {
	t.Helper()
	_, err := listWindows()
	needed(t, err == nil, "a desktop with a window manager")
}

func windowProgram(t *testing.T) (string, []string) {
	t.Helper()
	const path = "/usr/bin/xterm"
	return path, []string{"-T", "A test window", "-e", "sleep 60"}
}

// typingProgram writes what is typed into a file, line by line.
func typingProgram(file string) (string, []string) {
	return "/usr/bin/xterm", []string{"-u8", "-T", "Typing", "-e", "cat > '" + file + "'"}
}

// installedPort is a terminal instead of the serial port. A service can open it
// by its path, and again after a restart.
func installedPort(t *testing.T) (string, net.Conn) {
	t.Helper()
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|unix.O_NOCTTY|unix.O_NONBLOCK, 0)
	if err != nil {
		t.Fatal(err)
	}
	var number int
	if err := onFile(master, func(fd int) error {
		number, err = unix.IoctlGetInt(fd, unix.TIOCGPTN)
		return errors.Join(err, unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0))
	}); err != nil {
		t.Fatal(err)
	}
	path := "/dev/pts/" + strconv.Itoa(number)
	// Open all the time, or the other end breaks when the service restarts.
	device, err := os.OpenFile(path, os.O_RDWR|unix.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = errors.Join(master.Close(), device.Close()) })
	if err := onFile(device, func(fd int) error {
		settings, err := unix.IoctlGetTermios(fd, unix.TCGETS)
		if err != nil {
			return err
		}
		settings.Iflag, settings.Oflag, settings.Lflag = 0, 0, 0
		return unix.IoctlSetTermios(fd, unix.TCSETS, settings)
	}); err != nil {
		t.Fatal(err)
	}
	return path, terminalConn{master}
}

// terminalConn lacks only the addresses to be a net.Conn.
type terminalConn struct{ *os.File }

func (terminalConn) LocalAddr() net.Addr  { return nil }
func (terminalConn) RemoteAddr() net.Addr { return nil }

// signIn does what a desktop does with the autostart entry.
func signIn(t *testing.T) {
	t.Helper()
	person, err := user.Lookup(os.Getenv("FRESHBOOT_TEST_USER"))
	if err != nil {
		t.Fatal(err)
	}
	output, err := exec.Command("sudo", "-u", person.Username, "XDG_RUNTIME_DIR=/run/user/"+person.Uid,
		"DISPLAY="+os.Getenv("DISPLAY"), programPath, "signed-in").CombinedOutput()
	if err != nil {
		t.Fatalf("sign in: %v: %s", err, output)
	}
}

// An app that ends at once is gone before anybody can look for it.
func TestOpenOfAShortApp(t *testing.T) {
	needsWatch(t)
	_, err := exec.LookPath("gio")
	needed(t, err == nil, "gio")
	entry := filepath.Join(t.TempDir(), "short.desktop")
	if err := os.WriteFile(entry, []byte("[Desktop Entry]\nType=Application\nName=Short\nExec=sh -c \"exit 3\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	records()
	m := connected(t)
	for range 5 {
		process, err := m.Open(within(t, 20*time.Second), protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: entry}, nil)
		if err != nil || process == 0 {
			t.Fatalf("opened %d, %v", process, err)
		}
		code := -1
		var all []string
		if err := m.Watch(within(t, 20*time.Second), process, func(ended helper.Ended) {
			all = append(all, fmt.Sprintf("%+v", ended))
			if ended.Process == process && ended.ExitCode != nil {
				code = *ended.ExitCode
			}
		}); err != nil || code != 3 {
			t.Errorf("process %d ended with %d, %v: %s", process, code, err, all)
		}
	}
}

// becomeShell is what a snap does: another thread than the first one replaces
// the whole program. The kernel then tells that the first thread ended.
func becomeShell() {
	for {
		go func() {
			runtime.LockOSThread()
			if unix.Gettid() == os.Getpid() {
				select {}
			}
			time.Sleep(300 * time.Millisecond)
			_ = syscall.Exec("/bin/sh", []string{"sh", "-c", "sleep 1; exit 4"}, nil)
		}()
		time.Sleep(200 * time.Millisecond)
	}
}

func TestWatchOfAProgramThatBecomesAnother(t *testing.T) {
	needsWatch(t)
	t.Setenv("FRESHBOOT_TEST_PROGRAM", "become")
	m := connected(t)
	for range 5 {
		command := exec.Command(os.Args[0])
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		go func() { _ = command.Wait() }()
		began := time.Now()
		var all []helper.Ended
		if err := m.Watch(within(t, 20*time.Second), command.Process.Pid, func(ended helper.Ended) {
			if ended.Process == command.Process.Pid {
				all = append(all, ended)
			}
		}); err != nil {
			t.Fatal(err)
		}
		if len(all) != 1 || all[0].ExitCode == nil || *all[0].ExitCode != 4 || time.Since(began) < time.Second {
			t.Errorf("ended after %v: %+v", time.Since(began), all)
		}
	}
}

// The journal asks for the name of a program late, or knows the one before it.
func TestLogOfWhatAnAppPrints(t *testing.T) {
	for _, test := range []struct{ line, source string }{
		{`{"MESSAGE":"text","_TRANSPORT":"stdout","SYSLOG_IDENTIFIER":"freshboot-helper","_COMM":"systemd-run"}`, helper.SourceApp},
		{`{"MESSAGE":"text","_TRANSPORT":"stdout","SYSLOG_IDENTIFIER":"freshboot-helper"}`, helper.SourceApp},
		{`{"MESSAGE":"text","_TRANSPORT":"stdout","SYSLOG_IDENTIFIER":"other.desktop","_COMM":"other"}`, "other.desktop"},
		{`{"MESSAGE":"text","_TRANSPORT":"syslog","_COMM":"daemon"}`, "daemon"},
	} {
		if entry, ok := journalEntry([]byte(test.line)); !ok || entry.Source != test.source {
			t.Errorf("%s: %+v", test.line, entry)
		}
	}
}

func TestLikeRoot(t *testing.T) {
	for path, want := range map[string]bool{"/": true, "/etc": true, "/proc": false, "/sys": false, "/not/there": false} {
		if likeRoot(path) != want {
			t.Errorf("%s is like the root: %t", path, !want)
		}
	}
}
