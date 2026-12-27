// Package netwall is the network of every machine. Each one gets its own small
// network stack inside this program, so every connection passes our rules and
// all copies can keep the same inner address.
//
// The rules are checked on the real address at the moment of dialing, never
// only on a name. If a connection can't be checked, it is not made.
//
// The way of a connection: QEMU or the emulator sends Ethernet frames (frame.go),
// a pipe makes them slow or lost if wanted (pipe.go), the link sorts out what is
// not a normal connection (link.go), the stack turns the rest into connections,
// and each one is checked, dialed from the host and logged (flow.go).
package netwall

import (
	"context"
	"net"
	"net/netip"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"gvisor.dev/gvisor/pkg/tcpip"
)

// Every machine sees the same network. The machine has one address, and
// everything else it can talk to by itself is the gateway.
var (
	innerNet   = netip.MustParsePrefix("10.213.77.0/24")
	gatewayIP  = netip.MustParseAddr("10.213.77.1")
	guestIP    = netip.MustParseAddr("10.213.77.2")
	gatewayMAC = tcpip.LinkAddress("\x52\x46\x42\x00\x00\x01")
)

// Wall connects machines to the outside.
type Wall interface {
	// Attach takes over the network connection of a machine. Nothing gets
	// through before it, and nothing after the Link is closed. It starts with
	// the conditions of the policy.
	Attach(machine net.Conn, policy protocol.NetworkPolicy, log Log) (Link, error)
}

// Log gets every connection when it starts, now and then while it is open, and
// when it ends. The ID stays the same. It must not block.
//
// A blocked target that is tried again and again is only logged once in a while.
type Log func(protocol.Connection)

// Link is the network of one machine.
type Link interface {
	// SetPolicy changes what may be reached, and the conditions to those of the
	// policy. Open connections the new policy does not allow are cut.
	SetPolicy(protocol.NetworkPolicy) error
	// SetConditions changes delay, loss and speed, for open connections too.
	SetConditions(protocol.NetworkConditions) error
	// Close cuts everything.
	Close() error
}

type wall struct {
	own       *hostAddresses
	resolvers *resolvers
	// dial opens the real connection. The address was already checked. Tests
	// put their own servers behind public addresses with it.
	dial func(ctx context.Context, network string, address netip.AddrPort) (net.Conn, error)
}

// New makes the wall for all machines of this host.
func New() Wall { return newWall() }

func newWall() *wall {
	// The addresses are never names, so what is dialed is what was checked.
	dialer := net.Dialer{Timeout: 20 * time.Second}
	return &wall{
		own:       &hostAddresses{read: net.InterfaceAddrs},
		resolvers: &resolvers{file: "/etc/resolv.conf"},
		dial: func(ctx context.Context, network string, address netip.AddrPort) (net.Conn, error) {
			return dialer.DialContext(ctx, network, address.String())
		},
	}
}
