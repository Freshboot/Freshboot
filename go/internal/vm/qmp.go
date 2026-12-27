//go:build linux

package vm

import (
	"bufio"
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"net"
	"sync"
	"syscall"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// maxAnswer is the longest line QEMU may send. The description of a processor
// is the longest we ask for, with about 20 kB.
const maxAnswer = 1 << 20

// monitor talks to QEMU over its machine protocol (QMP).
type monitor struct {
	conn   *net.UnixConn
	events func(name string, data jsontext.Value)

	mu      sync.Mutex // one command at a time
	answers chan answer
	closed  chan struct{}
}

type answer struct {
	Return jsontext.Value `json:"return"`
	Error  *struct {
		Desc string `json:"desc"`
	} `json:"error"`
	Event string         `json:"event"`
	Data  jsontext.Value `json:"data"`
}

var errGone = errors.New("QEMU does not answer any more")

// newMonitor starts to listen. Events are given to a function that must not
// block.
func newMonitor(conn *net.UnixConn, events func(string, jsontext.Value)) *monitor {
	m := &monitor{conn: conn, events: events, answers: make(chan answer, 1), closed: make(chan struct{})}
	go m.read()
	return m
}

func (m *monitor) read() {
	defer close(m.closed)
	lines := bufio.NewScanner(m.conn)
	lines.Buffer(make([]byte, 0, 4096), maxAnswer)
	for lines.Scan() {
		var a answer
		if err := protocol.Decode(lines.Bytes(), &a); err != nil {
			return
		}
		switch {
		case a.Event != "":
			m.events(a.Event, a.Data)
		case a.Return != nil || a.Error != nil:
			select {
			case m.answers <- a:
			default:
				return // An answer nobody asked for.
			}
		}
	}
}

// do sends a command and decodes its answer into result, which may be nil.
// Files are passed along with it.
func (m *monitor) do(ctx context.Context, command string, arguments, result any, files ...int) error {
	message := map[string]any{"execute": command}
	if arguments != nil {
		message["arguments"] = arguments
	}
	line, err := protocol.Encode(message)
	if err != nil {
		return err
	}
	var rights []byte
	if len(files) > 0 {
		rights = syscall.UnixRights(files...)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, _, err := m.conn.WriteMsgUnix(append(line, '\n'), rights, nil); err != nil {
		return errGone
	}
	select {
	case a := <-m.answers:
		if a.Error != nil {
			return fmt.Errorf("QEMU refused %s: %s", command, a.Error.Desc)
		}
		if result != nil {
			return protocol.Decode(a.Return, result)
		}
		return nil
	case <-m.closed:
		return errGone
	case <-ctx.Done():
		// The answer may still come and would be taken for the next one.
		_ = m.conn.Close()
		return ctx.Err()
	}
}
