// Package netwall is the network of every machine. Each one gets its own small
// network stack inside this program, so every connection passes our rules and
// all copies can keep the same inner address.
//
// The rules are checked on the real address at the moment of dialing, never
// only on a name. If a connection can't be checked, it is not made.
package netwall

import (
	"net"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Wall connects machines to the outside.
type Wall interface {
	// Attach takes over the network connection of a machine. Nothing gets
	// through before it, and nothing after the Link is closed.
	Attach(machine net.Conn, policy protocol.NetworkPolicy, log Log) (Link, error)
}

// Log gets every connection when it starts, now and then while it is open, and
// when it ends. The ID stays the same. It must not block.
type Log func(protocol.Connection)

// Link is the network of one machine.
type Link interface {
	// SetPolicy changes what may be reached. Open connections the new policy
	// does not allow are cut.
	SetPolicy(protocol.NetworkPolicy) error
	// SetConditions changes delay, loss and speed, for open connections too.
	SetConditions(protocol.NetworkConditions) error
	// Close cuts everything.
	Close() error
}
