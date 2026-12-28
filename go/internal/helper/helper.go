// Package helper talks to freshboot-helper, the small program inside Windows
// and Linux machines. It goes over a virtio serial port, never the network.
//
// Everything that comes from a machine is hostile: sizes and times are limited,
// and a path from a machine is never used on the host. Android has no helper.
//
// The program itself is package guest. It uses the messages and types of this
// one.
package helper

import (
	"context"
	"io"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// PortName is the name of the virtio serial port.
const PortName = "site.freshboot.helper"

// Client is the link to the helper of one machine.
type Client interface {
	// Connect waits for the helper and starts over: whatever an earlier
	// connection left behind is dropped on both sides. Call it again after a
	// restart of the machine.
	Connect(ctx context.Context) (Facts, error)
	// Hello connects and gives the machine its own identity. The machine is
	// ready after it.
	Hello(ctx context.Context, identity Identity) (Facts, error)
	// Facts asks again, for example to wait until somebody is signed in.
	Facts(ctx context.Context) (Facts, error)
	// PutFile writes a file and checks size and hash. It gives the path in the
	// machine. A file that is already there stays, the new one gets a number.
	PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (string, error)
	// GetFile reads a file the way an administrator can.
	GetFile(ctx context.Context, path string, into io.Writer) error
	// ListFiles lists a folder the way an administrator can. A path may start
	// with ~ for the folder of the person who is signed in.
	ListFiles(ctx context.Context, path string) (protocol.ListFilesResult, error)
	// Run runs a command until it ends or ctx does. Then it is stopped with its
	// children. Programs it left running after a normal end stay.
	Run(ctx context.Context, command Command) (exitCode int, err error)
	// Open opens a file, app or address the way the signed in person would. The
	// process is 0 when the system does not say.
	Open(ctx context.Context, target protocol.LaunchTarget, arguments []string) (process int, err error)
	// Windows lists what is on the screen. The error is ErrCantTell when the
	// system gives no way to know, and then nobody may guess.
	Windows(ctx context.Context) ([]Window, error)
	// WatchWindows sends the list now and after every change, until each
	// returns false or ctx ends.
	WatchWindows(ctx context.Context, each func([]Window) bool) error
	// Elements lists what is on the screen as text, with where it is. The host
	// checks and trims it. The error is ErrCantTell when the system can't.
	Elements(ctx context.Context) (protocol.ElementsResult, error)
	Processes(ctx context.Context) ([]Process, error)
	// Apps lists what is installed: what the start menu has and what can be
	// removed again.
	Apps(ctx context.Context) ([]App, error)
	// Watch waits until a process and its children have ended, and tells about
	// each one when it ends.
	Watch(ctx context.Context, process int, each func(Ended)) error
	Clipboard(ctx context.Context) (string, error)
	SetClipboard(ctx context.Context, text string) error
	// Type types text into the window that has the focus, also characters no
	// keyboard has. The error is ErrCantTell when the system gives no way to.
	Type(ctx context.Context, text string) error
	// SetScreenSize is for systems that don't follow the display by themselves.
	SetScreenSize(ctx context.Context, size protocol.Display) error
	// Logs sends every entry since a time to each, until it returns false.
	Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error
	// Inventory lists everything in the system, see package inventory. It takes
	// some seconds. Each item is checked, but what it says is up to the machine.
	Inventory(ctx context.Context, each func(inventory.Item) error) error
	// Update replaces the helper with another version of itself and connects to
	// it. Facts.Program says if that is needed.
	Update(ctx context.Context, program io.Reader, size int64, sha256 string) (Facts, error)
	Close() error
}

// ErrCantTell means the system has no way to answer. It is shown as unknown.
var ErrCantTell = protocol.Errorf(protocol.CodeNotSupported, "This system can't tell")

// ErrNeedsAdmin means Windows only starts this program with the rights of an
// administrator.
var ErrNeedsAdmin = protocol.Errorf("needs_admin", "This program needs the rights of an administrator")

// Identity makes a copy different from all other copies.
type Identity struct {
	// Name is the computer name: letters, digits and dashes, at most 15.
	Name string `json:"name"`
	// Time is now when it is zero.
	Time time.Time `json:"time"`
	// TimeZone is a name like Europe/Berlin.
	TimeZone string `json:"timeZone"`
	// Seed is new random data for the system.
	Seed []byte `json:"seed"`
}

// IdentityRest is how long after a new identity the helper does what nobody has
// to wait for. A copy that just opened is busy enough.
const IdentityRest = 5 * time.Second

// Facts are what the helper says about itself.
type Facts struct {
	Version string `json:"version"`
	// Program is the SHA-256 of the running helper.
	Program string `json:"program"`
	// Session is true when a person is signed in, so apps can be opened.
	Session bool   `json:"session"`
	User    string `json:"user,omitzero"`
	Home    string `json:"home,omitzero"`
}

// Command is something to run in a machine.
type Command struct {
	// Line goes to sh or cmd.exe. Empty means a shell, with a Terminal.
	Line string
	// Direct starts the program at the beginning of Line without cmd.exe, so
	// nothing in a file name means anything. Linux has quotes for that.
	Direct bool
	// As is protocol.AsUser or protocol.AsAdmin.
	As             string
	Stdin          io.Reader
	Stdout, Stderr io.Writer
	// Terminal runs it in a terminal. Everything comes out of Stdout then.
	Terminal *TerminalSize
	// Resize changes the size of the terminal while it runs.
	Resize <-chan TerminalSize
}

// TerminalSize is the size of a terminal in characters.
type TerminalSize struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

// SourceApp is the source of a line in the log of Linux that something we
// opened has printed.
const SourceApp = "app"

// Window is a top level window.
type Window struct {
	// ID stays the same as long as the window is there.
	ID      string `json:"id"`
	Title   string `json:"title"`
	Program string `json:"program"`
	// Process is 0 when the system does not say.
	Process int  `json:"process"`
	Width   int  `json:"width"`
	Height  int  `json:"height"`
	Visible bool `json:"visible"`
	// Class is what the program calls this kind of window. On Linux it is often
	// the id of the app.
	Class string `json:"class,omitzero"`
	// Message is the text when it is only a box with a message and buttons, and
	// the system can tell. A box without text it can read has a space.
	Message string `json:"message,omitzero"`
	// Owned is true for a dialog or bubble of another window in the list.
	Owned bool `json:"owned,omitzero"`
}

// Process is a running program.
type Process struct {
	ID     int    `json:"id"`
	Parent int    `json:"parent"`
	Name   string `json:"name"`
	// Started tells two processes with the same id apart, and which one is
	// older. It is only good for that.
	Started uint64 `json:"started,omitzero"`
	// Path is the program file, empty when the system does not say.
	Path string `json:"path,omitzero"`
	// Work grows while the process does something: milliseconds of processor
	// time and KB that it read and wrote.
	Work int64 `json:"work,omitzero"`
}

// Kinds of App.
const (
	// AppMenu is something the start menu opens.
	AppMenu = "menu"
	// AppPackage is something the system can remove.
	AppPackage = "package"
	AppService = "service"
)

// App is something that is installed.
type App struct {
	Kind string `json:"kind"`
	// ID opens an AppMenu with Open. The others have their name in the system.
	ID   string `json:"id"`
	Name string `json:"name"`
	// Path is the program it starts, Folder where the rest of it is. Either is
	// empty when the system does not say.
	Path   string `json:"path,omitzero"`
	Folder string `json:"folder,omitzero"`
	// File is the entry itself on Linux. The package it belongs to is the app.
	File string `json:"file,omitzero"`
	// Hidden is for what is not meant to be opened by people, like an entry that
	// removes the app.
	Hidden bool `json:"hidden,omitzero"`
	// Remove is the command that removes an AppPackage on Windows, and Quietly
	// says that it asks nothing.
	Remove  string `json:"remove,omitzero"`
	Quietly bool   `json:"quietly,omitzero"`
	// Version is only there to notice an update.
	Version string `json:"version,omitzero"`
}

// Ended says how a process ended.
type Ended struct {
	Process int    `json:"process"`
	Name    string `json:"name"`
	// ExitCode is nil when nobody saw it, or when a signal ended the process.
	ExitCode *int `json:"exitCode,omitzero"`
	Crashed  bool `json:"crashed"`
	// Reason names the signal or the Windows error.
	Reason string `json:"reason,omitzero"`
}
