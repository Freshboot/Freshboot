//go:build linux

package vm

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// ErrOff is the end of a machine that turned itself off.
var ErrOff = errors.New("the machine turned itself off")

// VM is one running QEMU process.
type VM struct {
	engine *Engine
	dir    string
	user   int
	cmd    *exec.Cmd
	output *tail

	monitor                  *monitor
	network, helper, display net.Conn
	migration                chan string
	restarted                chan struct{}

	mu      sync.Mutex
	closing bool
	err     error
	done    chan struct{}
	close   func() error
}

// Network carries Ethernet frames, see package netwall. Each has its length in
// front, in 4 bytes with the biggest first.
func (v *VM) Network() net.Conn { return v.network }

// Helper is the serial port to the helper, see package helper.
func (v *VM) Helper() net.Conn { return v.helper }

// Display is the D-Bus connection of the screen, sound and input, see package
// screen. QEMU is the side that waits for the greeting.
func (v *VM) Display() net.Conn { return v.display }

// Done is closed when the process has ended, for whatever reason.
func (v *VM) Done() <-chan struct{} { return v.done }

// Err says why it ended. It is nil after Close, and ErrOff when the system
// turned the machine off.
func (v *VM) Err() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.err
}

// Restarted gets something each time the system in the machine restarts.
func (v *VM) Restarted() <-chan struct{} { return v.restarted }

// Used is how much memory and disk space the machine has for itself, in bytes.
// What it shares with other copies is not in it.
func (v *VM) Used() (memory, disk int64) {
	status, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", v.cmd.Process.Pid))
	if err == nil {
		_, after, _ := strings.Cut(string(status), "RssAnon:")
		_, _ = fmt.Sscan(after, &memory)
		memory <<= 10
	}
	var info unix.Stat_t
	if unix.Stat(filepath.Join(v.dir, diskFile), &info) == nil {
		disk = info.Blocks * 512
	}
	return memory, disk
}

// CPUTime is how long the machine has used a processor so far.
func (v *VM) CPUTime() (time.Duration, error) {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", v.cmd.Process.Pid))
	if err != nil {
		return 0, err
	}
	// The name in brackets may have spaces in it. Then come the third field and
	// the others, 14 and 15 are the times in hundredths of a second.
	_, after, _ := strings.Cut(string(stat), ") ")
	fields := strings.Fields(after)
	if len(fields) < 13 {
		return 0, errors.New("the process has no times")
	}
	var ticks int64
	for _, field := range fields[11:13] {
		n, err := strconv.ParseInt(field, 10, 64)
		if err != nil {
			return 0, err
		}
		ticks += n
	}
	return time.Duration(ticks) * 10 * time.Millisecond, nil
}

// DiskUse is how many bytes the machine has read from its disk and written to
// it so far.
func (v *VM) DiskUse(ctx context.Context) (int64, error) {
	var disks []struct {
		Stats struct {
			Read    int64 `json:"rd_bytes"`
			Written int64 `json:"wr_bytes"`
		} `json:"stats"`
	}
	if err := v.monitor.do(ctx, "query-blockstats", nil, &disks); err != nil {
		return 0, err
	}
	var used int64
	for _, disk := range disks {
		used += disk.Stats.Read + disk.Stats.Written
	}
	return used, nil
}

// Close kills the process and deletes everything it had. It returns when both
// are done, and may be called twice.
func (v *VM) Close() error { return v.close() }

func (v *VM) closeOnce() error {
	v.mu.Lock()
	v.closing = true
	v.mu.Unlock()
	if v.cmd != nil {
		_ = v.cmd.Process.Kill() // It may be gone already.
		<-v.done
	}
	for _, conn := range []net.Conn{v.monitor.conn, v.network, v.helper, v.display} {
		_ = conn.Close()
	}
	err := os.RemoveAll(v.dir)
	v.engine.forget(v)
	return err
}

// files are the open files a QEMU process gets. It can't open anything outside
// its own folder by itself.
type files struct {
	list []*os.File
	args []string
}

// number is what the file is called in the process.
func (f *files) number(file *os.File) int {
	f.list = append(f.list, file)
	return len(f.list) + 2
}

// path is for a file everyone may read.
func (f *files) path(file *os.File) string {
	return fmt.Sprintf("/proc/self/fd/%d", f.number(file))
}

// pass is for a file that the user of the process could not open itself.
func (f *files) pass(file *os.File) string {
	n := f.number(file)
	f.args = append(f.args, "-add-fd", fmt.Sprintf("fd=%d,set=%d", n, n))
	return fmt.Sprintf("/dev/fdset/%d", n)
}

func (f *files) close() {
	for _, file := range f.list {
		_ = file.Close()
	}
	f.list = nil
}

// open opens a file for reading that is closed with the others.
func (f *files) open(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	return f.path(file), nil
}

// socket makes a pair of connected sockets: our end, and the one for QEMU.
func socket() (*net.UnixConn, *os.File, error) {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, nil, err
	}
	ours, theirs := os.NewFile(uintptr(pair[0]), "socket"), os.NewFile(uintptr(pair[1]), "socket")
	defer func() { _ = ours.Close() }()
	conn, err := net.FileConn(ours)
	if err != nil {
		return nil, nil, errors.Join(err, theirs.Close())
	}
	return conn.(*net.UnixConn), theirs, nil
}

// start runs QEMU for a machine that does not run yet. Its folder exists and is
// filled by prepare, which also says what is different about this one. The
// caller closes the VM, also when there is an error with it.
func (e *Engine) start(ctx context.Context, name string, spec Spec, prepare func(dir string, h *hardware, f *files) error) (_ *VM, err error) {
	v := &VM{engine: e, dir: filepath.Join(e.config.Machines, name), done: make(chan struct{}), migration: make(chan string, 32), restarted: make(chan struct{}, 1)}
	select {
	case v.user = <-e.users:
	default:
		return nil, protocol.Errorf(protocol.CodeNoRoom, "This host runs too many machines")
	}
	if err := os.Mkdir(v.dir, 0o700); err != nil {
		e.users <- v.user
		return nil, err
	}
	v.close = sync.OnceValue(v.closeOnce)

	var f files
	defer f.close()
	var control, network, helper *net.UnixConn
	var h hardware
	sockets := []struct {
		conn   **net.UnixConn
		number *int
	}{{&control, &h.Monitor}, {&network, &h.Network}, {&helper, &h.Helper}}
	for _, s := range sockets {
		var theirs *os.File
		if *s.conn, theirs, err = socket(); err != nil {
			break
		}
		*s.number = f.number(theirs)
	}
	screen, screenEnd, screenErr := socket()
	if err = errors.Join(err, screenErr); err != nil {
		// Out of files. The ends we have are closed by the garbage collector.
		_ = os.RemoveAll(v.dir)
		e.users <- v.user
		return nil, err
	}
	defer func() { _ = screenEnd.Close() }()
	v.network, v.helper, v.display = network, helper, screen
	v.monitor = newMonitor(control, v.event)
	e.remember(v)
	defer func() {
		if err != nil {
			_ = v.Close()
		}
	}()

	h.Name, h.Spec = name, spec
	kvm, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0)
	if err != nil {
		return nil, fmt.Errorf("this server can't run machines: %w", err)
	}
	h.KVM = f.pass(kvm)
	if err := prepare(v.dir, &h, &f); err != nil {
		return nil, err
	}
	if err := own(v.dir, v.user); err != nil {
		return nil, err
	}
	if err := v.run(append(f.args, h.args()...), &f); err != nil {
		return nil, err
	}
	// Without our copies of its ends, the sockets close when QEMU ends.
	f.close()
	if err := v.monitor.do(ctx, "qmp_capabilities", nil, nil); err != nil {
		return nil, v.explain(err)
	}
	// The socket for the screen goes over the monitor, QEMU has no option for it.
	number := map[string]any{"fdname": "screen"}
	if err := v.monitor.do(ctx, "getfd", number, nil, int(screenEnd.Fd())); err != nil {
		return nil, v.explain(err)
	}
	if err := v.monitor.do(ctx, "add_client", map[string]any{"protocol": "@dbus-display", "fdname": "screen"}, nil); err != nil {
		return nil, v.explain(err)
	}
	return v, nil
}

// own gives a folder and the files in it to a user.
func own(dir string, user int) error {
	entries, err := os.ReadDir(dir)
	for _, entry := range entries {
		err = errors.Join(err, os.Lchown(filepath.Join(dir, entry.Name()), user, user))
	}
	return errors.Join(err, os.Lchown(dir, user, user))
}

// noCore is the limit that gives no crash dumps, which could have parts of a
// machine in them. With 0, Linux still gives one to programs like
// systemd-coredump, but not with 1. We may be unable to go up to 1 again. The
// memory of the machine is never in a dump, see dump=off.
func noCore() uint64 {
	var limit unix.Rlimit
	if unix.Getrlimit(unix.RLIMIT_CORE, &limit) != nil {
		return 0
	}
	return min(1, limit.Max)
}

// run starts the process as its own user, with nothing from us but the files.
func (v *VM) run(args []string, f *files) error {
	limits := []string{
		fmt.Sprintf("--core=%d", noCore()),
		"--nofile=1024",
		// Threads. The user has no other processes.
		"--nproc=256",
		fmt.Sprintf("--fsize=%d", maxFile),
		"--",
		filepath.Join(v.engine.config.Qemu, "bin/qemu-system-x86_64"),
	}
	//nolint:noctx // It lives until Close and not as long as a request.
	v.cmd = exec.Command("/usr/bin/prlimit", append(limits, args...)...)
	v.output = &tail{}
	v.cmd.Dir = v.dir
	v.cmd.Env = []string{"TMPDIR=" + v.dir}
	v.cmd.Stderr = v.output
	v.cmd.ExtraFiles = f.list
	v.cmd.WaitDelay = time.Second
	v.cmd.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{Uid: uint32(v.user), Gid: uint32(v.user)},
		Setsid:     true,
		Pdeathsig:  syscall.SIGKILL,
	}
	if err := v.engine.spawn(v.cmd); err != nil {
		v.cmd = nil
		return fmt.Errorf("could not start QEMU: %w", err)
	}
	// When memory runs out, a machine goes before the host program does.
	_ = os.WriteFile(fmt.Sprintf("/proc/%d/oom_score_adj", v.cmd.Process.Pid), []byte("500"), 0)
	go v.wait()
	return nil
}

func (v *VM) wait() {
	err := v.cmd.Wait()
	v.mu.Lock()
	switch {
	case v.closing:
	case err == nil:
		v.err = ErrOff
	default:
		v.err = fmt.Errorf("QEMU ended by itself (%w): %s", err, v.output)
	}
	v.mu.Unlock()
	close(v.done)
}

// explain says why QEMU ended when that is why it does not answer.
func (v *VM) explain(err error) error {
	if !errors.Is(err, errGone) {
		return err
	}
	select {
	case <-v.done:
		return errors.Join(err, v.Err())
	case <-time.After(2 * time.Second):
		return err
	}
}

// fullPause is how long a machine waits after the disk of the host was full.
const fullPause = 5 * time.Second

func (v *VM) event(name string, data jsontext.Value) {
	var said struct {
		Status string `json:"status"`
		Guest  bool   `json:"guest"`
		Action string `json:"action"`
	}
	if protocol.Decode(data, &said) != nil {
		return
	}
	switch {
	case name == "MIGRATION":
		select {
		case v.migration <- said.Status:
		default:
		}
	case name == "RESET" && said.Guest:
		select {
		case v.restarted <- struct{}{}:
		default:
		}
	case name == "BLOCK_IO_ERROR" && said.Action == "stop":
		// QEMU stopped the machine and does the write again when it goes on.
		time.AfterFunc(fullPause, func() {
			ctx, cancel := context.WithTimeout(context.Background(), fullPause)
			defer cancel()
			_ = v.monitor.do(ctx, "cont", nil, nil)
		})
	}
}

// migrated waits until the state is written or read.
func (v *VM) migrated(ctx context.Context) error {
	for {
		select {
		case status := <-v.migration:
			switch status {
			case "completed":
				return nil
			case "failed", "cancelled":
				var why struct {
					Desc string `json:"error-desc"`
				}
				_ = v.monitor.do(ctx, "query-migrate", nil, &why)
				return fmt.Errorf("QEMU could not move the state: %s %s", why.Desc, v.output)
			}
		case <-v.done:
			return errors.Join(errGone, v.Err())
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// tail keeps the last lines of what a process says.
type tail struct {
	mu   sync.Mutex
	text []byte
}

const tailSize = 4096

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.text = append(t.text, p[max(0, len(p)-tailSize):]...)
	t.text = t.text[max(0, len(t.text)-tailSize):]
	return len(p), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.ToValidUTF8(strings.TrimSpace(string(t.text)), "?")
}
