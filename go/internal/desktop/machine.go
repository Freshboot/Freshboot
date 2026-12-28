//go:build linux

package desktop

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/apps"
	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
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
	system protocol.System
	apps   *apps.Machine
	// name is the computer name, and clean what a new machine has.
	name  string
	clean *systems.Clean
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
	m.name = setup.Name
	m.work.Go(func() { m.screen.run(m.ctx) })
	m.apps = apps.New(m.ctx, m.helper, m.system, setup.Note)
	m.work.Go(m.remember)
	return nil
}

// remember notes what a new machine has, for a person who installs something by
// hand. It waits until the machine has nothing better to do.
func (m *machine) remember() {
	select {
	case <-m.ctx.Done():
	case <-time.After(2 * helper.IdentityRest):
		ctx, cancel := context.WithTimeout(m.ctx, helperTime)
		defer cancel()
		_ = m.apps.Remember(ctx)
	}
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

// Accepts implements host.Machine.
func (m *machine) Accepts(options protocol.InstallParams) error {
	return apps.Accepts(m.system, options)
}

// Install implements host.Machine.
func (m *machine) Install(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (protocol.InstallResult, error) {
	return m.apps.Install(ctx, path, options, progress)
}

// Launch implements host.Machine.
func (m *machine) Launch(ctx context.Context, options protocol.LaunchParams) (host.Seen, error) {
	return m.apps.Launch(ctx, options)
}

// Apps implements host.Machine.
func (m *machine) Apps(ctx context.Context) ([]protocol.App, error) { return m.apps.Added(ctx) }

// Uninstall implements host.Machine.
func (m *machine) Uninstall(ctx context.Context, options protocol.UninstallParams) (protocol.UninstallResult, error) {
	return m.apps.Uninstall(ctx, options)
}

// Windows implements host.Machine.
func (m *machine) Windows(ctx context.Context) ([]protocol.ScreenWindow, error) {
	all, err := m.helper.Windows(ctx)
	if err != nil {
		return nil, err
	}
	windows := []protocol.ScreenWindow{}
	for _, one := range all {
		if one.Visible && (one.Title != "" || one.Program != "") {
			windows = append(windows, protocol.ScreenWindow{Title: one.Title, Program: one.Program, Width: one.Width, Height: one.Height})
		}
	}
	return windows, nil
}

// Elements implements host.Machine.
func (m *machine) Elements(ctx context.Context) (protocol.ElementsResult, error) {
	return m.helper.Elements(ctx)
}

// Run implements host.Machine.
func (m *machine) Run(ctx context.Context, command protocol.ExecParams) (protocol.ExecResult, error) {
	var out, problems host.Output
	code, err := m.helper.Run(ctx, helper.Command{Line: command.Command, As: command.As, Stdout: &out, Stderr: &problems})
	if err != nil {
		return protocol.ExecResult{}, err
	}
	return protocol.ExecResult{ExitCode: code, Stdout: out.String(), Stderr: problems.String(), Truncated: out.Cut || problems.Cut}, nil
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
	return errors.Join(err, m.clean.Close())
}
