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
	// Input passes on one of the Input types from package protocol. What the
	// machine has no way to take is ignored.
	Input(event any) error
	SetSize(protocol.SetSize) error
	SetClipboard(text string) error
	Close() error
}

// Listener gets what a machine shows. Calls must return fast, since the machine
// may wait for them. Sound may come at the same time as the rest.
type Listener interface {
	Size(width, height, rotation int)
	// Update says which parts may have changed. The picture is only valid
	// during the call.
	Update(picture Picture, changed []image.Rectangle)
	// Cursor is a new look of the pointer. One without a size is hidden.
	Cursor(protocol.CursorShape)
	// Pointer is where the machine says its pointer is.
	Pointer(x, y int)
	// Audio is 48 kHz stereo. At is when the first sample was played, on the
	// clock of Now.
	Audio(at time.Duration, samples []int16)
	Clipboard(text string)
}

// Picture is a view of the screen's memory, 4 bytes a pixel: blue, green, red
// and one that is not used.
type Picture struct {
	Pixels        []byte
	Stride        int
	Width, Height int
	// RedFirst says that red and blue are the other way round.
	RedFirst bool
}

// Viewer is the stream to one browser. Messages are frames from package
// protocol.
type Viewer interface {
	Receive(ctx context.Context) ([]byte, error)
	Send(ctx context.Context, frame []byte) error
}

var started = time.Now()

// Now is the clock that pictures and sound share.
func Now() time.Duration { return time.Since(started) }

func micros(at time.Duration) uint64 { return uint64(max(0, at).Microseconds()) }
