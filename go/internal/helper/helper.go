// Package helper talks to freshboot-helper, the small program inside Windows
// and Linux machines. It goes over a virtio serial port, never the network.
//
// Everything that comes from a machine is hostile: sizes and times are limited,
// and a path from a machine is never used on the host. Android has no helper.
package helper

import (
	"context"
	"io"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Client is the link to the helper of one machine.
type Client interface {
	// Hello waits for the helper, gives the machine its own identity and
	// forgets everything from before the copy. The machine is ready after it.
	Hello(ctx context.Context, identity Identity) (Facts, error)
	// PutFile writes a file and checks size and hash. It gives the path in the
	// machine.
	PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (string, error)
	GetFile(ctx context.Context, path string, into io.Writer) error
	ListFiles(ctx context.Context, path string) (protocol.ListFilesResult, error)
	// Run runs a command until it ends or ctx does.
	Run(ctx context.Context, command Command) (exitCode int, err error)
	// Open opens a file, app or address the way the signed in person would. The
	// process is 0 when the system does not say.
	Open(ctx context.Context, target protocol.LaunchTarget, arguments []string) (process int, err error)
	// Windows lists what is on the screen. The error is ErrCantTell when the
	// system gives no way to know, and then nobody may guess.
	Windows(ctx context.Context) ([]Window, error)
	Processes(ctx context.Context) ([]Process, error)
	// Watch waits until a process and its children have ended.
	Watch(ctx context.Context, process int) (Ended, error)
	Clipboard(ctx context.Context) (string, error)
	SetClipboard(ctx context.Context, text string) error
	// Logs sends every entry since a time to each, until it returns false.
	Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error
	Close() error
}

// ErrCantTell means the system has no way to answer. It is shown as unknown.
var ErrCantTell = protocol.Errorf(protocol.CodeNotSupported, "This system can't tell")

// Identity makes a copy different from all other copies.
type Identity struct {
	Name     string    `json:"name"`
	Time     time.Time `json:"time"`
	TimeZone string    `json:"timeZone"`
	// Seed is new random data for the system.
	Seed []byte `json:"seed"`
}

// Facts are what the helper says about itself.
type Facts struct {
	Version string `json:"version"`
	// Session is true when a person is signed in, so apps can be opened.
	Session bool `json:"session"`
}

// Command is something to run in a machine.
type Command struct {
	Line string
	// As is protocol.AsUser or protocol.AsAdmin.
	As             string
	Stdin          io.Reader
	Stdout, Stderr io.Writer
}

// Window is a top level window.
type Window struct {
	Title         string `json:"title"`
	Program       string `json:"program"`
	Process       int    `json:"process"`
	Width, Height int
	Visible       bool `json:"visible"`
}

// Process is a running program.
type Process struct {
	ID     int    `json:"id"`
	Parent int    `json:"parent"`
	Name   string `json:"name"`
}

// Ended says how a process ended.
type Ended struct {
	ExitCode int  `json:"exitCode"`
	Crashed  bool `json:"crashed"`
}
