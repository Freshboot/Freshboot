//go:build linux

package desktop

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

// savedDisplay is the screen of every saved system.
var savedDisplay = protocol.Display{Width: 1280, Height: 800}

// machine is one copy with everything that is connected to it.
type machine struct {
	vm     *vm.VM
	wall   netwall.Link
	helper *helper.Link
	screen *display
	// ctx ends with the machine, and work is what runs until then.
	ctx  context.Context
	stop context.CancelFunc
	work sync.WaitGroup
}

// afterRestarts finds the helper again each time the system restarted.
func (m *machine) afterRestarts() {
	for {
		select {
		case <-m.ctx.Done():
			return
		case <-m.vm.Restarted():
			_, _ = m.helper.Connect(m.ctx)
		}
	}
}

// Warm implements host.Machine.
func (m *machine) Warm(ctx context.Context) error {
	_, err := m.helper.Connect(ctx)
	return m.explain(err)
}

// Ready implements host.Machine.
func (m *machine) Ready(ctx context.Context, setup host.Setup) error {
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		return err
	}
	if setup.Display != savedDisplay {
		if err := m.screen.SetSize(protocol.SetSize{Width: uint16(setup.Display.Width), Height: uint16(setup.Display.Height)}); err != nil {
			return m.explain(err)
		}
	}
	zone := setup.TimeZone
	if zone == "" {
		zone = "UTC"
	}
	if _, err := m.helper.Hello(ctx, helper.Identity{Name: setup.Name, TimeZone: zone, Seed: seed}); err != nil {
		return m.explain(err)
	}
	m.work.Go(func() { m.screen.run(m.ctx) })
	return nil
}

// explain adds why the machine ended, when that is why something failed.
func (m *machine) explain(err error) error {
	if err == nil {
		return nil
	}
	select {
	case <-m.vm.Done():
		return errors.Join(err, m.vm.Err())
	default:
		return err
	}
}

// Screen implements host.Machine.
func (m *machine) Screen() screen.Source { return m.screen }

// Network implements host.Machine.
func (m *machine) Network() netwall.Link { return m.wall }

// Used implements host.Machine.
func (m *machine) Used() host.Room {
	memory, disk := m.vm.Used()
	return host.Room{MemoryMb: int(memory >> 20), DiskMb: int(disk >> 20)}
}

// PutFile implements host.Machine.
func (m *machine) PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (string, error) {
	return m.helper.PutFile(ctx, file, folder, content)
}

// GetFile implements host.Machine.
func (m *machine) GetFile(ctx context.Context, path string, into io.Writer) error {
	return m.helper.GetFile(ctx, path, into)
}

// ListFiles implements host.Machine.
func (m *machine) ListFiles(ctx context.Context, path string) (protocol.ListFilesResult, error) {
	return m.helper.ListFiles(ctx, path)
}

// Install implements host.Machine.
func (m *machine) Install(context.Context, string, protocol.InstallParams, func(string)) (none protocol.InstallResult, err error) {
	return none, protocol.Errorf(protocol.CodeNotSupported, "This version can't install apps by itself")
}

// Launch implements host.Machine. Only a window that was not there before
// counts as opened.
func (m *machine) Launch(ctx context.Context, options protocol.LaunchParams) (seen host.Seen, err error) {
	before, err := m.helper.Windows(ctx)
	cantTell := errors.Is(err, helper.ErrCantTell)
	if err != nil && !cantTell {
		return seen, err
	}
	if _, err := m.helper.Open(ctx, options.Target, options.Arguments); err != nil {
		return seen, err
	}
	if cantTell {
		return host.Seen{Outcome: protocol.Unverified, Message: "The app was started, but this system can't tell if it has a window"}, nil
	}
	old := map[string]bool{}
	for _, window := range before {
		old[window.ID] = window.Visible
	}
	seen = host.Seen{
		Outcome: protocol.NoWindow,
		Message: fmt.Sprintf("The app was started but showed no window for %d seconds", options.TimeoutSeconds),
	}
	look, cancel := context.WithTimeout(ctx, time.Duration(options.TimeoutSeconds)*time.Second)
	defer cancel()
	err = m.helper.WatchWindows(look, func(windows []helper.Window) bool {
		for _, window := range windows {
			if window.Visible && !old[window.ID] {
				seen = host.Seen{Outcome: protocol.Opened, Window: &protocol.Window{Title: window.Title, Program: window.Program}}
				return false
			}
		}
		return true
	})
	if err != nil && look.Err() == nil {
		return host.Seen{}, err
	}
	return seen, ctx.Err()
}

// limited keeps the start of an output.
type limited struct {
	text []byte
	cut  bool
}

func (l *limited) Write(p []byte) (int, error) {
	room := min(len(p), protocol.MaxExecOutput-len(l.text))
	l.text = append(l.text, p[:room]...)
	l.cut = l.cut || room < len(p)
	return len(p), nil
}

// String gives valid text that is not longer than the bytes were.
func (l *limited) String() string { return strings.ToValidUTF8(string(l.text), "?") }

// Run implements host.Machine.
func (m *machine) Run(ctx context.Context, command protocol.ExecParams) (protocol.ExecResult, error) {
	var out, problems limited
	code, err := m.helper.Run(ctx, helper.Command{Line: command.Command, As: command.As, Stdout: &out, Stderr: &problems})
	if err != nil {
		return protocol.ExecResult{}, err
	}
	return protocol.ExecResult{ExitCode: code, Stdout: out.String(), Stderr: problems.String(), Truncated: out.cut || problems.cut}, nil
}

// Terminal implements host.Machine.
func (m *machine) Terminal(ctx context.Context, terminal host.Terminal) (int, error) {
	return m.helper.Run(ctx, helper.Command{
		As: terminal.As, Stdin: terminal.In, Stdout: terminal.Out, Terminal: &terminal.Size, Resize: terminal.Resize,
	})
}

// Clipboard implements host.Machine.
func (m *machine) Clipboard(ctx context.Context) (string, error) { return m.helper.Clipboard(ctx) }

// SetClipboard implements host.Machine.
func (m *machine) SetClipboard(ctx context.Context, text string) error {
	if err := m.helper.SetClipboard(ctx, text); err != nil {
		return err
	}
	m.screen.known(text)
	return nil
}

// pasted is what a viewer puts on the clipboard.
func (m *machine) pasted(text string) error {
	ctx, cancel := context.WithTimeout(m.ctx, helperTime)
	defer cancel()
	return m.SetClipboard(ctx, text)
}

// Logs implements host.Machine.
func (m *machine) Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error {
	return m.helper.Logs(ctx, since, each)
}

// Done implements host.Machine.
func (m *machine) Done() <-chan struct{} { return m.vm.Done() }

// Err implements host.Machine.
func (m *machine) Err() error {
	err := m.vm.Err()
	if errors.Is(err, vm.ErrOff) {
		return host.ErrTurnedOff
	}
	return err
}

// Close implements host.Machine.
func (m *machine) Close() error {
	m.stop()
	err := m.vm.Close()
	// They only have closed connections left, and say so.
	_ = m.helper.Close()
	_ = m.screen.Close()
	_ = m.wall.Close()
	m.work.Wait()
	return err
}
