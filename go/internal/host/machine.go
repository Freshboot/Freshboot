package host

import (
	"context"
	"errors"
	"io"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// Runner opens machines of one family of systems. Package desktop runs Windows
// and Linux, package fake only pretends.
type Runner interface {
	// Fits says why the next copy of a system would take long to open. Nil means
	// it is ready to be copied.
	Fits(system protocol.System, size protocol.MachineSize) error
	// Prepare makes copies of a system open fast. It may take minutes and as
	// much memory as a machine when Fits gives an error, and little otherwise.
	Prepare(ctx context.Context, system protocol.System, size protocol.MachineSize) error
	// Old says if copies open slower because the system was prepared long ago.
	Old(system protocol.System, size protocol.MachineSize) bool
	// Renew prepares an old system again. Until it is done, or when ctx ends
	// before, copies are made like before.
	Renew(ctx context.Context, system protocol.System, size protocol.MachineSize) error
	// Open returns as soon as the copy runs. The copy is closed when ctx ends
	// before that.
	Open(ctx context.Context, spec Spec) (Machine, error)
}

// Spec is the copy a Runner opens.
type Spec struct {
	// Name is unique on this host and safe as the name of a folder.
	Name    protocol.ID
	System  protocol.System
	Size    protocol.MachineSize
	Display protocol.Display
	Network protocol.NetworkPolicy
	// Log gets the connections. It never blocks.
	Log netwall.Log
}

// Setup makes a copy its own machine.
type Setup struct {
	// Name is the computer name.
	Name     string
	TimeZone string
	Locale   string
	Display  protocol.Display
	// Note adds a line to the log of the machine, like one of an installer.
	Note func(protocol.LogEntry)
}

// Machine is one running copy of a system. QEMU with the helper and the Android
// emulator both fit it.
//
// A machine does what it is told and says what it saw. Which state that is, and
// telling the server, is the job of the host.
type Machine interface {
	// Warm waits until a spare is ready to be used, without making it anyone's
	// machine yet.
	Warm(ctx context.Context) error
	// Ready returns when the helper answered and set the identity, or when the
	// phone finished booting. The screen works before that.
	Ready(ctx context.Context, setup Setup) error
	Screen() screen.Source
	Network() netwall.Link
	// Used is what the machine takes right now and gives back at its end.
	Used() Room

	PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (path string, err error)
	GetFile(ctx context.Context, path string, into io.Writer) error
	ListFiles(ctx context.Context, path string) (protocol.ListFilesResult, error)
	// Accepts says why a file can't be installed here, before it is copied.
	Accepts(options protocol.InstallParams) error
	// Install installs a file that PutFile copied. Progress may be called with
	// what the installer does.
	Install(ctx context.Context, path string, options protocol.InstallParams, progress func(message string)) (protocol.InstallResult, error)
	// Launch opens something and says what was seen after it. The window is
	// only set when one was really seen.
	Launch(ctx context.Context, options protocol.LaunchParams) (Seen, error)
	// Apps lists what can be opened and was not there when the machine was new.
	Apps(ctx context.Context) ([]protocol.App, error)
	// Uninstall removes an app and only gives no error when it is gone.
	Uninstall(ctx context.Context, options protocol.UninstallParams) (protocol.UninstallResult, error)
	// Changes finds what is different from a clean copy of the system. It takes
	// some seconds, while everything else goes on.
	Changes(ctx context.Context) (*changes.Report, error)
	Run(ctx context.Context, command protocol.ExecParams) (protocol.ExecResult, error)
	// Terminal runs a shell until it ends or ctx does.
	Terminal(ctx context.Context, terminal Terminal) (exitCode int, err error)
	Clipboard(ctx context.Context) (string, error)
	SetClipboard(ctx context.Context, text string) error
	Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error

	// Windows lists the windows on the screen. The error says that the system
	// can't tell.
	Windows(ctx context.Context) ([]protocol.ScreenWindow, error)
	// Elements is what is on the screen as text. The host cuts it down.
	Elements(ctx context.Context) (protocol.ElementsResult, error)

	// Done is closed when the machine is gone, for whatever reason.
	Done() <-chan struct{}
	// Err says why it is gone: ErrTurnedOff, nil after Close, or what broke.
	Err() error
	// Close ends the machine and deletes everything it had. It returns when
	// nothing is left.
	Close() error
}

// Phone is a Machine that is a phone or a tablet.
type Phone interface {
	Machine
	// Adjust changes what is there and gives all settings after that.
	Adjust(ctx context.Context, settings protocol.PhoneSettings) (protocol.PhoneSettings, error)
}

// ErrTurnedOff is the end of a machine whose system shut itself down.
var ErrTurnedOff = errors.New("the machine turned itself off")

// Terminal is one shell with the person in front of it.
type Terminal struct {
	// As is protocol.AsUser or protocol.AsAdmin.
	As     string
	Size   helper.TerminalSize
	Resize <-chan helper.TerminalSize
	In     io.Reader
	Out    io.Writer
}

// Seen is what was seen after an app was opened.
type Seen struct {
	// Outcome is protocol.Opened, NoWindow or Unverified.
	Outcome protocol.StateName
	// Window is set with Opened, and only then.
	Window *protocol.Window
	// Message explains the other two, with the Details of a log.
	Message string
	Details []string
	// After keeps watching the app until it ends or ctx does. It calls opened
	// when a window comes later, and its error says how the app broke. Nil when
	// nothing can be watched.
	After func(ctx context.Context, opened func(protocol.Window)) error
}

// Room is memory and disk space, in MB.
type Room struct{ MemoryMb, DiskMb int }
