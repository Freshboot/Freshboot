//go:build linux

// Package process runs the programs that machines are made of. Each gets a user
// of its own without any rights, and none outlives us.
package process

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Group is a folder in which each machine has its own, with the users that its
// programs run as.
type Group struct {
	Folder string
	first  int
	count  int
	users  chan int
	starts chan func()
	stop   chan struct{}
	lock   *os.File
	log    *slog.Logger
}

// New takes a folder for itself. It needs root. Everything that a crash left
// behind there is ended and deleted. The users have numbers from first on and
// need no names.
func New(folder string, first, count int, log *slog.Logger) (*Group, error) {
	if os.Geteuid() != 0 {
		return nil, errors.New("running machines needs root, to give each of them a user without any rights")
	}
	g := &Group{
		Folder: folder, first: first, count: count,
		users: make(chan int, count), starts: make(chan func()), stop: make(chan struct{}), log: log,
	}
	for i := range count {
		g.users <- first + i
	}
	//nolint:gosec // Each machine has to get into its own folder, but can't list the others.
	if err := os.MkdirAll(folder, 0o711); err != nil {
		return nil, err
	}
	var err error
	if g.lock, err = os.OpenFile(folder+".lock", os.O_CREATE|os.O_RDWR, 0o600); err != nil {
		return nil, err
	}
	if err := unix.Flock(int(g.lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = g.lock.Close()
		return nil, fmt.Errorf("another program runs machines in %s", folder)
	}
	if err := g.clean(log); err != nil {
		_ = g.lock.Close()
		return nil, err
	}
	go g.starter()
	return g, nil
}

// Close ends every program that still runs and lets go of the folder.
func (g *Group) Close() {
	close(g.stop)
	_ = g.lock.Close()
}

// Take gives a user that nobody else is until Give. False means none is left.
func (g *Group) Take() (user int, ok bool) {
	select {
	case user = <-g.users:
		return user, true
	default:
		return 0, false
	}
}

// Give takes a user back, to the end of the line. Its programs were ended, but
// one that broke out could have started more, and the next machine with this
// user would be open to them.
func (g *Group) Give(user int) {
	if left := endAll(user); left > 0 {
		g.log.Warn("a machine left programs behind, they were ended", "user", user, "programs", left)
	}
	g.users <- user
}

// endAll ends every program of a user, and says how many there were. One can
// start others while we look, so it goes on until none is left.
func endAll(user int) (ended int) {
	for range 100 {
		found := 0
		folders, _ := filepath.Glob("/proc/[0-9]*")
		for _, folder := range folders {
			var info unix.Stat_t
			if unix.Stat(folder, &info) != nil || int(info.Uid) != user {
				continue
			}
			id, err := strconv.Atoi(filepath.Base(folder))
			if err != nil || id == os.Getpid() || !isLeft(folder, user) {
				continue
			}
			found++
			_ = syscall.Kill(id, syscall.SIGKILL)
		}
		if found == 0 {
			break
		}
		ended += found
		time.Sleep(time.Millisecond)
	}
	return ended
}

// isLeft says if a program still runs and is not from another host program on
// this computer, which may use the same numbers for its users. The parent of
// those is that program. One that was left behind has none any more.
func isLeft(folder string, user int) bool {
	stat, err := os.ReadFile(folder + "/stat")
	// The name in brackets may have brackets too.
	_, after, _ := strings.Cut(string(stat[bytes.LastIndexByte(stat, ')')+1:]), " ")
	fields := strings.Fields(after)
	// One that ended but was not collected yet can do nothing.
	if err != nil || len(fields) < 2 || fields[0] == "Z" || fields[0] == "X" {
		return false
	}
	var parent unix.Stat_t
	return fields[1] == "1" || fields[1] == strconv.Itoa(os.Getpid()) ||
		unix.Stat("/proc/"+fields[1], &parent) != nil || int(parent.Uid) == user
}

// Free is how many users nobody has.
func (g *Group) Free() int { return len(g.users) }

// starter starts all programs from one thread that lives as long as the group.
// Linux kills them when that thread ends, so none outlives us.
func (g *Group) starter() {
	runtime.LockOSThread()
	for {
		select {
		case start := <-g.starts:
			start()
		case <-g.stop:
			return
		}
	}
}

// Start starts a program as one of the users, which dies with us. It can be in
// more groups than its own.
func (g *Group) Start(cmd *exec.Cmd, user int, groups ...int) error {
	also := make([]uint32, len(groups))
	for i, group := range groups {
		also[i] = uint32(group)
	}
	cmd.WaitDelay = time.Second
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{Uid: uint32(user), Gid: uint32(user), Groups: also},
		Setsid:     true,
		Pdeathsig:  syscall.SIGKILL,
	}
	result := make(chan error, 1)
	select {
	case g.starts <- func() { result <- cmd.Start() }:
	case <-g.stop:
		return errors.New("this host is stopping")
	}
	if err := <-result; err != nil {
		return err
	}
	// When memory runs out, a machine goes before the host program does.
	_ = os.WriteFile(fmt.Sprintf("/proc/%d/oom_score_adj", cmd.Process.Pid), []byte("500"), 0)
	return nil
}

func (g *Group) clean(log *slog.Logger) error {
	processes, err := filepath.Glob("/proc/[0-9]*")
	if err != nil {
		return err
	}
	for _, process := range processes {
		info, err := os.Stat(process)
		if err != nil {
			continue
		}
		user := int(info.Sys().(*syscall.Stat_t).Uid)
		command, err := os.ReadFile(process + "/cmdline")
		// The folder is checked too, since another data folder may have a group
		// of its own.
		if err != nil || user < g.first || user >= g.first+g.count || !strings.Contains(string(command), g.Folder+"/") {
			continue
		}
		id, err := strconv.Atoi(filepath.Base(process))
		if err != nil {
			continue
		}
		log.Warn("ending a machine that was left behind", "process", id)
		_ = syscall.Kill(id, syscall.SIGKILL)
		for range 100 {
			if syscall.Kill(id, 0) != nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	left, err := os.ReadDir(g.Folder)
	if err != nil {
		return err
	}
	for _, entry := range left {
		err = errors.Join(err, os.RemoveAll(filepath.Join(g.Folder, entry.Name())))
	}
	return err
}

// Own gives a folder and the files in it to a user.
func Own(dir string, user int) error {
	entries, err := os.ReadDir(dir)
	for _, entry := range entries {
		err = errors.Join(err, os.Lchown(filepath.Join(dir, entry.Name()), user, user))
	}
	return errors.Join(err, os.Lchown(dir, user, user))
}

// NoCore is the limit that gives no crash dumps, which could have parts of a
// machine in them. With 0, Linux still gives one to programs like
// systemd-coredump, but not with 1. We may be unable to go up to 1 again.
func NoCore() uint64 {
	var limit unix.Rlimit
	if unix.Getrlimit(unix.RLIMIT_CORE, &limit) != nil {
		return 0
	}
	return min(1, limit.Max)
}

// OnThread does something on a thread of its own, which ends after it. So it can
// change what the thread may do. The first thread of a program never ends and
// says who owns the program, so it is not that one.
func OnThread(do func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread()
		if unix.Gettid() == unix.Getpid() {
			// Nothing else gets this thread while we have it.
			OnThread(do)
			runtime.UnlockOSThread()
			return
		}
		do()
	}()
	<-done
}

// Socket makes a pair of connected sockets: our end, and the one for a program.
func Socket() (*net.UnixConn, *os.File, error) {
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

// Memory is how much memory a program has for itself, in bytes. What it shares
// with others is not in it.
func Memory(id int) (memory int64) {
	status, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", id))
	if err == nil {
		_, after, _ := strings.Cut(string(status), "RssAnon:")
		_, _ = fmt.Sscan(after, &memory)
	}
	return memory << 10
}

// CPUTime is how long a program has used a processor so far.
func CPUTime(id int) (time.Duration, error) {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", id))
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

// Tail keeps the last part of what a program says.
type Tail struct {
	mu   sync.Mutex
	text []byte
}

const (
	tailSize  = 4096
	tailLines = 6
	tailWidth = 300
)

// Write implements io.Writer.
func (t *Tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.text = append(t.text, p[max(0, len(p)-tailSize):]...)
	t.text = t.text[max(0, len(t.text)-tailSize):]
	return len(p), nil
}

// String has the last lines, short enough to be read as the reason of an error.
func (t *Tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	lines := strings.Split(strings.TrimSpace(string(t.text)), "\n")
	lines = lines[max(0, len(lines)-tailLines):]
	for at, line := range lines {
		lines[at] = strings.ToValidUTF8(line[:min(len(line), tailWidth)], "?")
	}
	return strings.Join(lines, "\n")
}
