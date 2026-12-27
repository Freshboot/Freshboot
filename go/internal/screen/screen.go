// Package screen takes the picture and sound of a machine and turns them into
// what browsers show and what is recorded.
//
// A Source is one kind of machine screen, like QEMU's D-Bus display or the
// Android emulator. A Session is the one pipeline behind it for all viewers.
package screen

import (
	"context"
	"image"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Source is the screen, sound and input of one machine.
type Source interface {
	// Listen starts sending news to a listener, first the size and the whole
	// picture. There is one listener at a time.
	Listen(Listener) error
	// Input passes on one of the Input types from package protocol.
	Input(event any) error
	SetSize(protocol.SetSize) error
	SetClipboard(text string) error
	Close() error
}

// Listener gets what a machine shows. Calls come one at a time and must return
// fast, since the machine may wait for them.
type Listener interface {
	Size(width, height, rotation int)
	// Update says which parts changed. The picture is only valid during the
	// call.
	Update(picture Picture, changed []image.Rectangle)
	Cursor(protocol.CursorShape)
	// Audio is 48 kHz stereo. At is on the clock pictures use too.
	Audio(at time.Duration, samples []int16)
	Clipboard(text string)
}

// Picture is a view of the screen's memory, 4 bytes a pixel: blue, green, red
// and one that is not used.
type Picture struct {
	Pixels        []byte
	Stride        int
	Width, Height int
}

// Viewer is the stream to one browser. Messages are frames from package
// protocol.
type Viewer interface {
	Receive(ctx context.Context) ([]byte, error)
	Send(ctx context.Context, frame []byte) error
}

// Session shows one Source to many viewers and records it.
type Session interface {
	// Serve runs until the viewer leaves, ctx ends or the session closes. A slow
	// viewer gets fewer pictures and never slows the machine or anyone else.
	Serve(ctx context.Context, viewer Viewer) error
	// Input is for commands from the API, through the same path as viewers.
	Input(event any) error
	// Screenshot gives the current picture as PNG.
	Screenshot(ctx context.Context) ([]byte, error)
	// Record starts writing to a file that also plays after a crash. It ends
	// with the returned function or with Close.
	Record(path string) (stop func() error, err error)
	Close() error
}
