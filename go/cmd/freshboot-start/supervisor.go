//go:build linux

package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// Docker kills everything 10 seconds after it asked. The host program needs
	// up to 8 to close its machines, and the server hears about it until then.
	hostTime = 8 * time.Second
	lastTime = 9500 * time.Millisecond

	firstWait   = time.Second
	longestWait = 30 * time.Second
	// A part that ran this long was fine, so the waits start over.
	fineAfter = time.Minute
)

// part is one of our programs.
type part struct {
	name      string
	args, env []string
	// needed is for a part whose failure at the very start ends the container,
	// so Docker shows that it does not work.
	needed bool

	pid     int
	started time.Time
	wait    time.Duration
	// again is when a crashed part starts next.
	again time.Time
}

// supervisor starts the parts and looks after them. Only run touches the parts,
// so no process can end before we know its id.
type supervisor struct {
	// parts start in this order and end in the other one.
	parts []*part
	// up is closed once the first part works. The others start after that. It
	// is nil when they don't have to wait.
	up      chan struct{}
	signals chan os.Signal
	spawn   func(p *part, output *os.File) (pid int, err error)

	// followers write what the parts say.
	followers sync.WaitGroup
	mu        sync.Mutex
	out       io.Writer
}

func (s *supervisor) run() error {
	up := s.up
	works := up == nil
	if err := s.start(s.parts[0]); err != nil && s.parts[0].needed {
		return err
	}
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-up:
			up, works = nil, true
			for _, p := range s.parts[1:] {
				_ = s.start(p) // It is tried again.
			}
		case got := <-s.signals:
			if got != syscall.SIGCHLD {
				s.stop()
				return nil
			}
			for _, ended := range s.reap() {
				if ended.needed && !works {
					s.stop()
					return fmt.Errorf("the %s ended right away, see above", ended.name)
				}
			}
		case now := <-tick.C:
			for _, p := range s.parts {
				if p.pid == 0 && !p.again.IsZero() && now.After(p.again) {
					_ = s.start(p)
				}
			}
		}
	}
}

func (s *supervisor) say(name, text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = fmt.Fprintf(s.out, "%-6s | %s\n", name, text)
}

func (s *supervisor) start(p *part) error {
	p.started, p.again = time.Now(), time.Time{}
	read, write, err := os.Pipe()
	if err == nil {
		p.pid, err = s.spawn(p, write)
		_ = write.Close()
		if err != nil {
			_ = read.Close()
		}
	}
	if err != nil {
		s.say("start", fmt.Sprintf("could not start the %s: %v", p.name, err))
		s.later(p)
		return err
	}
	s.followers.Go(func() { s.follow(p.name, read) })
	return nil
}

// follow writes what a part says, with its name in front of each line.
func (s *supervisor) follow(name string, from io.ReadCloser) {
	defer func() { _ = from.Close() }()
	reader := bufio.NewReaderSize(from, 64<<10)
	for {
		// A line that is too long comes in pieces.
		line, _, err := reader.ReadLine()
		if err != nil {
			return
		}
		s.say(name, string(line))
	}
}

func (s *supervisor) later(p *part) {
	if time.Since(p.started) > fineAfter {
		p.wait = 0
	}
	p.wait = min(max(firstWait, 2*p.wait), longestWait)
	p.again = time.Now().Add(p.wait)
}

// reap takes note of every process that ended. As the first process of the
// container we also get those whose parent is gone.
func (s *supervisor) reap() (ended []*part) {
	for {
		var status unix.WaitStatus
		pid, err := unix.Wait4(-1, &status, unix.WNOHANG, nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil || pid <= 0 {
			return ended
		}
		for _, p := range s.parts {
			if p.pid != pid {
				continue
			}
			p.pid = 0
			how := fmt.Sprintf("with code %d", status.ExitStatus())
			if status.Signaled() {
				how = "by the signal " + status.Signal().String()
			}
			s.later(p)
			s.say("start", fmt.Sprintf("the %s ended %s", p.name, how))
			ended = append(ended, p)
		}
	}
}

// stop ends the parts, the last one first.
func (s *supervisor) stop() {
	begin := time.Now()
	for i := len(s.parts) - 1; i >= 0; i-- {
		p := s.parts[i]
		if p.pid == 0 {
			continue
		}
		_ = unix.Kill(p.pid, unix.SIGTERM)
		limit := lastTime
		if i > 0 {
			limit = hostTime
		}
		for p.pid != 0 && time.Since(begin) < limit {
			s.reap()
			time.Sleep(20 * time.Millisecond)
		}
	}
	for _, p := range s.parts {
		if p.pid != 0 {
			s.say("start", fmt.Sprintf("the %s did not end in time", p.name))
			_ = unix.Kill(p.pid, unix.SIGKILL)
		}
	}
	said := make(chan struct{})
	go func() { s.followers.Wait(); close(said) }()
	select {
	case <-said:
	case <-time.After(200 * time.Millisecond):
	}
}

// spawn does not use os/exec, which wants to wait for its processes itself.
func spawn(p *part, output *os.File) (int, error) {
	path, err := exec.LookPath(p.args[0])
	if err != nil {
		return 0, err
	}
	nothing, err := os.Open(os.DevNull)
	if err != nil {
		return 0, err
	}
	defer func() { _ = nothing.Close() }()
	return syscall.ForkExec(path, p.args, &syscall.ProcAttr{
		Env:   p.env,
		Files: []uintptr{nothing.Fd(), output.Fd(), output.Fd()},
		// Not the group of the terminal, so Ctrl+C only comes to us.
		Sys: &syscall.SysProcAttr{Setsid: true},
	})
}
