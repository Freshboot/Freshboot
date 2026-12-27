// Package vm runs QEMU. It saves a running system once and opens clean copies
// of it in a fraction of a second.
//
// It knows nothing about the network rules, the screen or the helper. It only
// hands out the sockets those packages work on.
package vm

import (
	"context"
	"net"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Engine starts machines. It is safe to use from many goroutines.
type Engine interface {
	// Build boots a system from its disk the slow way, to install it or to get
	// it ready for saving. Changes are written to the disk of the image.
	Build(ctx context.Context, image Image, spec Spec) (VM, error)
	// Save stops a machine from Build and keeps its memory and devices. The
	// machine is gone after it.
	Save(ctx context.Context, running VM) (Saved, error)
	// Open starts a new copy of a saved system. It returns once the copy runs.
	// Nothing the copy does changes the saved system.
	Open(ctx context.Context, saved Saved, spec Spec) (VM, error)
	// Fits says why a saved system can't be opened here, like another QEMU
	// version or processor. Such a system is saved again, not installed again.
	Fits(saved Saved) error
}

// Image is an installed system that is not running.
type Image struct {
	System protocol.SystemID
	// Dir holds the disk and firmware files.
	Dir string
	// Profile names the virtual hardware. The copy must get the same.
	Profile string
}

// Saved is an image with the state it was saved in.
type Saved struct {
	Image
	Size    protocol.MachineSize
	SavedAt time.Time
}

// Spec is what one machine gets.
type Spec struct {
	Machine protocol.ID
	// Dir is an empty folder only for this machine. It is deleted on Close.
	Dir     string
	Size    protocol.MachineSize
	Display protocol.Display
}

// VM is one running QEMU process.
type VM interface {
	// Network carries Ethernet frames, see package netwall.
	Network() net.Conn
	// Helper is the serial port to the helper, see package helper.
	Helper() net.Conn
	// Display is the D-Bus connection of the screen, see package screen.
	Display() net.Conn
	// Done is closed when the process has ended, for whatever reason.
	Done() <-chan struct{}
	// Err says why it ended. It is nil after Close.
	Err() error
	// Close kills the process and deletes everything it had. It returns when
	// both are done, and may be called twice.
	Close() error
}
