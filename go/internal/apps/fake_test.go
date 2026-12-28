package apps

import (
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// answer is what one command does.
type answer struct {
	// has is a part of the command line it answers.
	has  string
	code int
	out  string
	err  error
	took time.Duration
	// then changes the machine when it is done.
	then func(*fake)
}

// fake is a machine that only exists here. Its times pass in a bubble of
// synctest.
type fake struct {
	t *testing.T

	mu        sync.Mutex
	answers   []answer
	ran       []helper.Command
	opened    []protocol.LaunchTarget
	windows   []helper.Window
	processes []helper.Process
	apps      []helper.App
	logs      []protocol.LogEntry
	files     map[string]string
	notes     []string
	// open is what happens after something is opened, and gives its process.
	open func() (int, error)
	// blind machines can't tell which windows they have.
	blind bool
	news  chan struct{}
	watch map[int]chan helper.Ended
}

func newFake(t *testing.T, family string, answers ...answer) (*fake, *Machine) {
	f := &fake{t: t, answers: answers, files: map[string]string{}, news: make(chan struct{}), watch: map[int]chan helper.Ended{}}
	f.open = func() (int, error) { return 1, nil }
	name := map[string]string{protocol.Windows: "Windows 11", protocol.Linux: "Debian 13"}[family]
	return f, New(t.Context(), f, protocol.System{Name: name, Family: family}, func(entry protocol.LogEntry) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.notes = append(f.notes, entry.Text)
	})
}

// change does something to the machine that a watcher of windows hears about.
func (f *fake) change(do func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	do()
	close(f.news)
	f.news = make(chan struct{})
}

// later changes it after a while.
func (f *fake) later(after time.Duration, do func()) {
	time.AfterFunc(after, func() { f.change(do) })
}

func (f *fake) show(window helper.Window) {
	window.Visible = true
	f.windows = append(f.windows, window)
}

// run starts a process that can be watched.
func (f *fake) run(process helper.Process) int {
	f.processes = append(f.processes, process)
	f.watch[process.ID] = make(chan helper.Ended, 10)
	return process.ID
}

// end ends a process.
func (f *fake) end(ended helper.Ended) {
	f.processes = slices.DeleteFunc(f.processes, func(one helper.Process) bool { return one.ID == ended.Process })
	f.windows = slices.DeleteFunc(f.windows, func(one helper.Window) bool { return one.Process == ended.Process })
	f.watch[ended.Process] <- ended
	close(f.watch[ended.Process])
}

func (f *fake) lines(part string) (found []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, command := range f.ran {
		if strings.Contains(command.Line, part) {
			found = append(found, command.As+": "+command.Line)
		}
	}
	return found
}

func (f *fake) GetFile(_ context.Context, path string, into io.Writer) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for name, content := range f.files {
		if strings.HasPrefix(path, name) {
			_, err := io.WriteString(into, content)
			return err
		}
	}
	return errors.New("no such file")
}

func (f *fake) Run(ctx context.Context, command helper.Command) (int, error) {
	f.mu.Lock()
	f.ran = append(f.ran, command)
	at := slices.IndexFunc(f.answers, func(one answer) bool { return strings.Contains(command.Line, one.has) })
	if at < 0 {
		f.mu.Unlock()
		return 0, nil
	}
	reply := f.answers[at]
	// The last answer to a command counts for all after it.
	if slices.ContainsFunc(f.answers[at+1:], func(one answer) bool { return one.has == reply.has }) {
		f.answers = slices.Delete(f.answers, at, at+1)
	}
	f.mu.Unlock()
	select {
	case <-time.After(reply.took):
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	if command.Stdout != nil {
		_, _ = io.WriteString(command.Stdout, reply.out)
	}
	if reply.then != nil {
		f.change(func() { reply.then(f) })
	}
	return reply.code, reply.err
}

func (f *fake) Open(_ context.Context, target protocol.LaunchTarget, _ []string) (process int, err error) {
	f.change(func() {
		f.opened = append(f.opened, target)
		process, err = f.open()
	})
	return process, err
}

func (f *fake) Windows(context.Context) ([]helper.Window, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.blind {
		return nil, helper.ErrCantTell
	}
	return slices.Clone(f.windows), nil
}

func (f *fake) WatchWindows(ctx context.Context, each func([]helper.Window) bool) error {
	for {
		f.mu.Lock()
		windows, news := slices.Clone(f.windows), f.news
		f.mu.Unlock()
		if !each(windows) {
			return nil
		}
		select {
		case <-news:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (f *fake) Processes(context.Context) ([]helper.Process, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.processes), nil
}

func (f *fake) Apps(context.Context) ([]helper.App, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.apps), nil
}

func (f *fake) Watch(ctx context.Context, process int, each func(helper.Ended)) error {
	f.mu.Lock()
	ends := f.watch[process]
	f.mu.Unlock()
	for {
		select {
		case ended, more := <-ends:
			if !more {
				return nil
			}
			each(ended)
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (f *fake) Logs(_ context.Context, _ time.Time, each func(protocol.LogEntry) bool) error {
	f.mu.Lock()
	entries := slices.Clone(f.logs)
	f.mu.Unlock()
	for _, entry := range entries {
		if !each(entry) {
			break
		}
	}
	return nil
}

func problem(t *testing.T, err error) *protocol.Error {
	t.Helper()
	known := new(protocol.Error)
	if !errors.As(err, &known) {
		t.Fatalf("this is no answer for a person: %v", err)
	}
	return known
}
