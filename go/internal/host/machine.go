package host

import (
	"context"
	"io"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// Machine is one running copy of a system. QEMU with the helper and the Android
// emulator both fit it.
//
// A machine does what it is told and says what it saw. Which state that is, and
// telling the server, is the job of the host.
type Machine interface {
	// Ready returns when the helper answered and set the identity, or when the
	// phone finished booting. The screen works before that.
	Ready(ctx context.Context) error
	Screen() screen.Source
	Network() netwall.Link

	PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (path string, err error)
	GetFile(ctx context.Context, path string, into io.Writer) error
	ListFiles(ctx context.Context, path string) (protocol.ListFilesResult, error)
	// Install installs a file that PutFile copied.
	Install(ctx context.Context, path string, options protocol.InstallParams) (protocol.InstallResult, error)
	// Launch opens something and says what was seen after it. The window is
	// only set when one was really seen.
	Launch(ctx context.Context, options protocol.LaunchParams) (Seen, error)
	Run(ctx context.Context, command protocol.ExecParams) (protocol.ExecResult, error)
	Clipboard(ctx context.Context) (string, error)
	SetClipboard(ctx context.Context, text string) error
	Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error

	// Done is closed when the machine is gone, for whatever reason.
	Done() <-chan struct{}
	// Err says why it is gone. It is nil after Close.
	Err() error
	// Close ends the machine and deletes everything it had. It returns when
	// nothing is left.
	Close() error
}

// Seen is what was seen after an app was opened.
type Seen struct {
	// Outcome is protocol.Opened, NoWindow or Unverified.
	Outcome protocol.StateName
	// Window is set with Opened, and only then.
	Window *protocol.Window
	// Message explains the other two.
	Message string
}
