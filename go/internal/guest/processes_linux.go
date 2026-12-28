package guest

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// snapshot reads every process from /proc.
func snapshot() ([]helper.Process, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	all := make([]helper.Process, 0, len(entries))
	for _, entry := range entries {
		id, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		if one, ok := readProcess(id); ok {
			all = append(all, one)
		}
	}
	return all, nil
}

// readProcess reads /proc/<id>/stat. The name in it is in brackets and can
// have anything in it, so the fields are counted from the last bracket.
func readProcess(id int) (helper.Process, bool) {
	stat, err := os.ReadFile("/proc/" + strconv.Itoa(id) + "/stat")
	if err != nil {
		return helper.Process{}, false
	}
	end := bytes.LastIndexByte(stat, ')')
	if end < 0 {
		return helper.Process{}, false
	}
	fields := strings.Fields(string(stat[end+1:]))
	if len(fields) < 20 || fields[0] == "Z" || fields[0] == "X" {
		return helper.Process{}, false
	}
	parent, _ := strconv.Atoi(fields[1])
	started, _ := strconv.ParseUint(fields[19], 10, 64)
	ticks := func(at int) int64 { n, _ := strconv.ParseInt(fields[at], 10, 64); return n }
	return helper.Process{
		ID: id, Parent: parent, Name: programName(id), Started: started,
		// A tick is 10 ms on every Linux we have.
		Work: (ticks(11) + ticks(12)) * 10,
	}, true
}

// detail adds what is only wanted in a list for the host.
func detail(one *helper.Process) {
	one.Path = processPath(one.ID)
	one.Work += movedKB(one.ID)
}

func processPath(id int) string {
	path, _ := os.Readlink("/proc/" + strconv.Itoa(id) + "/exe")
	return helper.Clean(strings.TrimSuffix(path, " (deleted)"), 4096)
}

// movedKB is what a process read and wrote. Only root sees it for all of them.
func movedKB(id int) (total int64) {
	counts, _ := os.ReadFile("/proc/" + strconv.Itoa(id) + "/io")
	for line := range strings.Lines(string(counts)) {
		if name, value, _ := strings.Cut(line, ":"); name == "rchar" || name == "wchar" {
			n, _ := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
			total += n >> 10
		}
	}
	return total
}

// programName is the file name of a program, or the name of the script when
// the program only runs scripts.
func programName(id int) string {
	folder := "/proc/" + strconv.Itoa(id)
	comm, _ := os.ReadFile(folder + "/comm")
	short := strings.TrimSpace(string(comm))
	exe, err := os.Readlink(folder + "/exe")
	if err != nil {
		return helper.Clean(short, 256)
	}
	name := filepath.Base(strings.TrimSuffix(exe, " (deleted)"))
	for _, runner := range []string{"python", "perl", "bash", "dash", "sh", "ruby", "gjs", "node", "busybox"} {
		if short != "" && strings.HasPrefix(name, runner) {
			return helper.Clean(short, 256)
		}
	}
	return helper.Clean(name, 256)
}

// recorder hears from the kernel about every process that starts and ends, with
// the exit code. Nothing else tells the exit code of a process that somebody
// else started, and looking from time to time misses short ones.
type recorder struct {
	mu      sync.Mutex
	err     error
	byID    map[int]*record
	all     []*record
	changed chan struct{} // Closed and made new when a process ended.
}

type record struct {
	id, parentID int
	parent       *record
	name         string
	endedAt      time.Time // Zero while it runs.
	status       *syscall.WaitStatus
	leaving      *syscall.WaitStatus // Its first thread has ended, maybe not the others.
}

const (
	connectorGroup = 1 // CN_IDX_PROC
	connectorValue = 1 // CN_VAL_PROC
	startListening = 1 // PROC_CN_MCAST_LISTEN

	eventFork = 0x00000001
	eventExec = 0x00000002
	eventExit = 0x80000000
)

// records starts the recorder at its first use. The service does it at once.
var records = sync.OnceValue(func() *recorder {
	r := &recorder{byID: map[int]*record{}, changed: make(chan struct{})}
	socket, err := listenToProcesses()
	if err != nil {
		r.err = err
		return r
	}
	r.scan()
	go r.follow(socket)
	return r
})

func listenToProcesses() (int, error) {
	socket, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, unix.NETLINK_CONNECTOR)
	if err != nil {
		return 0, err
	}
	_ = unix.SetsockoptInt(socket, unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, 4<<20)
	err = unix.Bind(socket, &unix.SockaddrNetlink{Family: unix.AF_NETLINK, Groups: connectorGroup})
	if err == nil {
		message := make([]byte, 0, 40)
		order := binary.NativeEndian
		message = order.AppendUint32(message, 40) // nlmsghdr
		message = order.AppendUint16(message, unix.NLMSG_DONE)
		message = append(message, make([]byte, 10)...)
		message = order.AppendUint32(message, connectorGroup) // cn_msg
		message = order.AppendUint32(message, connectorValue)
		message = append(message, make([]byte, 8)...)
		message = order.AppendUint16(message, 4)
		message = append(message, 0, 0)
		message = order.AppendUint32(message, startListening)
		err = unix.Sendto(socket, message, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK})
	}
	if err != nil {
		_ = unix.Close(socket)
		return 0, err
	}
	return socket, nil
}

func (r *recorder) follow(socket int) {
	buffer := make([]byte, 64<<10)
	for {
		n, from, err := unix.Recvfrom(socket, buffer, 0)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if errors.Is(err, unix.ENOBUFS) {
			r.scan() // Some news were lost.
			continue
		}
		if err != nil {
			r.mu.Lock()
			r.err = err
			r.wake()
			r.mu.Unlock()
			return
		}
		// Only the kernel has port 0. Others may send to this group as root.
		if sender, ok := from.(*unix.SockaddrNetlink); !ok || sender.Pid != 0 {
			continue
		}
		r.event(buffer[:n])
	}
}

// event reads one proc_event behind its two headers.
func (r *recorder) event(message []byte) {
	const headers, data = 16 + 20, 16 + 20 + 16
	if len(message) < data+16 {
		return
	}
	order := binary.NativeEndian
	field := func(number int) uint32 { return order.Uint32(message[data+4*number:]) }
	r.mu.Lock()
	defer r.mu.Unlock()
	switch order.Uint32(message[headers:]) {
	case eventFork:
		parent, thread, id := int(field(1)), field(2), field(3)
		if thread == id { // Otherwise it is a new thread.
			r.add(int(id), parent)
		}
	case eventExec:
		if one := r.byID[int(field(1))]; one != nil {
			one.leaving = nil
			if name := programName(one.id); name != "" { // It may have ended already.
				one.name = name
			}
		}
	case eventExit:
		if one := r.byID[int(field(1))]; one != nil && (field(0) == field(1) || one.leaving != nil) {
			status := syscall.WaitStatus(field(2))
			waiting := one.leaving != nil
			one.leaving = &status
			if !waiting {
				go r.leave(one)
			}
		}
	}
}

// leave waits for the end of a process whose first thread has ended. The others
// can go on, and one of them can start another program in its place, like the
// starter of a snap does. In that moment there seems to be no thread at all, so
// it is only over when that is seen twice.
func (r *recorder) leave(one *record) {
	gone := false
	for wait := 5 * time.Millisecond; ; wait = min(2*wait, 200*time.Millisecond) {
		before := gone
		gone = !hasThreads(one.id)
		r.mu.Lock()
		over := one.leaving == nil || !one.endedAt.IsZero()
		if before && gone && !over {
			r.end(one, one.leaving)
			over = true
		}
		r.mu.Unlock()
		if over {
			return
		}
		time.Sleep(wait)
	}
}

// hasThreads is true while any thread of a process runs.
func hasThreads(id int) bool {
	folder := "/proc/" + strconv.Itoa(id) + "/task/"
	threads, _ := os.ReadDir(folder)
	return slices.ContainsFunc(threads, func(thread os.DirEntry) bool {
		stat, _ := os.ReadFile(folder + thread.Name() + "/stat")
		fields := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:]))
		return len(fields) > 0 && fields[0] != "Z" && fields[0] != "X"
	})
}

func (r *recorder) add(id, parentID int) *record {
	one := &record{id: id, parentID: parentID, parent: r.byID[parentID]}
	if one.parent != nil {
		one.name = one.parent.name // Until it starts a program of its own.
	}
	if old := r.byID[id]; old != nil && old.endedAt.IsZero() {
		r.end(old, nil)
	}
	r.byID[id] = one
	r.all = append(r.all, one)
	return one
}

func (r *recorder) end(one *record, status *syscall.WaitStatus) {
	if !one.endedAt.IsZero() {
		return
	}
	one.endedAt, one.status = time.Now(), cmp.Or(status, one.leaving)
	r.wake()
	// Forget what ended long ago.
	if len(r.all) > 8192 {
		kept := r.all[:0]
		for _, old := range r.all {
			if old.endedAt.IsZero() || time.Since(old.endedAt) < time.Minute {
				kept = append(kept, old)
				continue
			}
			if r.byID[old.id] == old {
				delete(r.byID, old.id)
			}
		}
		clear(r.all[len(kept):])
		r.all = kept
	}
}

func (r *recorder) wake() {
	close(r.changed)
	r.changed = make(chan struct{})
}

// scan compares the table with /proc.
func (r *recorder) scan() {
	r.mu.Lock()
	defer r.mu.Unlock()
	running, err := snapshot()
	if err != nil {
		return
	}
	there := map[int]bool{}
	for _, one := range running {
		there[one.ID] = true
		known := r.byID[one.ID]
		if known == nil || !known.endedAt.IsZero() {
			known = r.add(one.ID, one.Parent)
		}
		known.name = one.Name
	}
	for _, one := range r.byID {
		if one.parent == nil {
			if parent := r.byID[one.parentID]; parent != one {
				one.parent = parent
			}
		}
		if !there[one.id] {
			r.end(one, nil)
		}
	}
}

// family lists a process and everything that came from it.
func (r *recorder) family(root *record) []*record {
	var found []*record
	for _, one := range r.all {
		for up, steps := one, 0; up != nil && steps < 1000; up, steps = up.parent, steps+1 {
			if up == root {
				found = append(found, one)
				break
			}
		}
	}
	return found
}

// opened gives the app when gio was asked for. It ends at once, and starts the
// app last, after some copies of itself that look for the desktop.
func (r *recorder) opened(root *record) *record {
	r.mu.Lock()
	defer r.mu.Unlock()
	app := root
	for app.name == "gio" && (app.leaving != nil || !app.endedAt.IsZero()) {
		last := app
		for _, one := range r.all {
			if one.parent == app {
				last = one
			}
		}
		if last == app {
			break
		}
		app = last
	}
	return app
}

// call names a process that may be gone before its name could be read.
func (r *recorder) call(id int, name string) {
	if one, _ := r.find(id); one != nil {
		r.mu.Lock()
		one.name = name
		r.mu.Unlock()
	}
}

// find waits a moment for a process that has only just started, the news about
// it may still be on the way.
func (r *recorder) find(id int) (*record, error) {
	for tries := 0; ; tries++ {
		r.mu.Lock()
		one, err := r.byID[id], r.err
		r.mu.Unlock()
		if one != nil || err != nil || tries == 25 {
			return one, err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func watchProcess(c *call) (any, error) {
	var params helper.ProcessParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	r := records()
	root, err := r.find(params.Process)
	if err != nil {
		return nil, helper.ErrCantTell
	}
	if root == nil {
		return nil, protocol.Errorf(protocol.CodeNotFound, "There is no such process")
	}
	root = r.opened(root)
	c.listen()
	told := map[*record]bool{}
	for {
		r.mu.Lock()
		changed, running, err := r.changed, false, r.err
		var news []helper.Ended
		for _, one := range r.family(root) {
			if one.endedAt.IsZero() {
				running = true
			} else if !told[one] {
				told[one] = true
				ended := describe(one)
				if one == root {
					ended.Process = params.Process
				}
				news = append(news, ended)
			}
		}
		r.mu.Unlock()
		if err != nil {
			return nil, helper.ErrCantTell
		}
		for _, one := range news {
			if err := c.item(one); err != nil {
				return nil, err
			}
		}
		if !running {
			return nil, nil
		}
		select {
		case <-changed:
		case <-c.ctx.Done():
			return nil, c.ctx.Err()
		}
	}
}

func describe(one *record) helper.Ended {
	ended := helper.Ended{Process: one.id, Name: one.name}
	switch {
	case one.status == nil:
		ended.Reason = "nobody saw how it ended"
	case one.status.Signaled():
		signal := one.status.Signal()
		ended.Reason = unix.SignalName(signal)
		switch signal {
		case unix.SIGSEGV, unix.SIGABRT, unix.SIGBUS, unix.SIGFPE, unix.SIGILL, unix.SIGTRAP, unix.SIGSYS:
			ended.Crashed = true
		}
	default:
		code := one.status.ExitStatus()
		ended.ExitCode = &code
	}
	return ended
}
