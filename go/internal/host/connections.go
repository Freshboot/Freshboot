package host

import (
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// maxConnections is how many go into one message.
	maxConnections = 500
	// maxWaiting is how many of one run wait for the server. The oldest are
	// dropped.
	maxWaiting = 5000
)

// connectionLog collects the connections of one run until the server has them.
type connectionLog struct {
	machine protocol.ID
	run     int
	// own is the computer name of the machine.
	own string
	// ended is behind the lock of the host.
	ended bool

	mu      sync.Mutex
	waiting []protocol.Connection
}

// add takes a connection, or newer news about one that still waits.
func (l *connectionLog) add(connection protocol.Connection) {
	// A machine that looks up its own name is its system, not the app. Without
	// a list of the system nothing is marked.
	if connection.System != nil && strings.EqualFold(connection.Name, l.own) {
		connection.System = new(true)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for i := range l.waiting {
		if l.waiting[i].ID == connection.ID {
			l.waiting[i] = connection
			return
		}
	}
	if len(l.waiting) >= maxWaiting {
		l.waiting = slices.Delete(l.waiting, 0, 1)
	}
	l.waiting = append(l.waiting, connection)
}

// flushConnections sends what came in. Without a server it waits here.
func (h *Host) flushConnections() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.logs = slices.DeleteFunc(h.logs, func(l *connectionLog) bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		for len(l.waiting) > 0 {
			some := l.waiting[:min(len(l.waiting), maxConnections)]
			if !h.send(protocol.Connections{Machine: l.machine, Run: l.run, Connections: some}) {
				break
			}
			l.waiting = l.waiting[len(some):]
		}
		if len(l.waiting) == 0 {
			l.waiting = nil
		}
		return l.ended && len(l.waiting) == 0
	})
}

// logSwitch is the log of a spare, which belongs to nobody at first.
type logSwitch struct {
	log atomic.Pointer[connectionLog]
}

func (s *logSwitch) to(log *connectionLog) { s.log.Store(log) }

func (s *logSwitch) add(connection protocol.Connection) {
	if log := s.log.Load(); log != nil {
		log.add(connection)
	}
}

// netwallCheck refuses rules that make no sense before a machine is opened with
// them.
func netwallCheck(policy protocol.NetworkPolicy) error {
	if err := netwall.Check(policy); err != nil {
		return protocol.Errorf(protocol.CodeBadRequest, "The network rules do not work: %v", err)
	}
	return nil
}
