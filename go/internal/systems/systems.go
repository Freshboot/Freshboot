// Package systems knows the systems Freshboot can build and builds them.
//
// A system is a folder in catalog with a system.json, see Definition. How the
// systems of a family are made is up to a Maker. The Builder does the rest:
// downloads, steps, progress, the log, going on after a crash, and the switch
// from an old system to a new one.
package systems

import (
	"context"
	"errors"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// Builder makes systems on this host. It only does the work: the host program
// decides when, keeps the state of each system and tells the server.
type Builder interface {
	// List gives every system this host knows, built or not.
	List() ([]protocol.System, error)
	// Build returns the system once a test copy of it was opened and checked. A
	// build that fails or is cancelled never touches a system that works.
	// Machines may use the old one until they close.
	Build(ctx context.Context, order Order, watch Watch) (protocol.System, error)
	// Wait keeps an order that has to wait for room, so a restart doesn't
	// forget it. Forget is for when somebody cancels it before Build.
	Wait(order Order) error
	Forget(system protocol.SystemID)
	// Unfinished are builds that ended with the host program, or never began.
	// Build goes on where they were.
	Unfinished() []Order
	// Written is how much of the disk the build of a system takes so far, in MB.
	Written(system protocol.SystemID) int
	// Delete returns the system as it is without its files.
	Delete(system protocol.System) (protocol.System, error)
	// Log reads a part of what the last build of a system wrote.
	Log(system protocol.SystemID, from int64) (protocol.SystemsLogResult, error)
}

// Order says what to build.
type Order struct {
	System protocol.SystemID `json:"system"`
	// Refresh updates the system that is there. Without it everything starts
	// with a new download.
	Refresh  bool                `json:"refresh"`
	Accepted []protocol.Accepted `json:"accepted"`
	// Source is nil when nobody cares where it comes from.
	Source *protocol.BuildSource `json:"source,omitzero"`
}

// Watch hears about a build while it runs.
type Watch interface {
	Progress(protocol.BuildProgress)
	// Screen is called with the screen of the machine that is being set up, and
	// with nil when it is gone.
	Screen(screen.Source)
}

// ErrCancelled is the cause of the context when a person stopped a build. When
// it ended for another reason, the next start goes on with it.
var ErrCancelled = errors.New("the build was cancelled")
