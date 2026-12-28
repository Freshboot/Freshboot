package systems

import (
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// TrafficFile is in the folder of a build. It has the names and addresses that
// a new machine contacts by itself, one on a line.
const TrafficFile = "traffic.txt"

// maxTraffic is far more than an idle system contacts.
const maxTraffic = 2000

// contacted is the name of where a connection goes, or its address.
func contacted(connection protocol.Connection) string {
	if connection.Name != "" {
		return strings.ToLower(connection.Name)
	}
	return connection.Address
}

// Traffic collects what an idle copy of a system contacts.
type Traffic struct {
	mu   sync.Mutex
	seen map[string]bool
}

// Add takes a connection of that copy.
func (t *Traffic) Add(connection protocol.Connection) {
	to := contacted(connection)
	// A line break would make two names of one.
	if strings.ContainsAny(to, "\r\n") {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.seen == nil {
		t.seen = map[string]bool{}
	}
	if len(t.seen) < maxTraffic {
		t.seen[to] = true
	}
}

// Save writes the list into the folder of the build and says how long it is.
func (t *Traffic) Save(dir string) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	lines := ""
	for _, to := range slices.Sorted(maps.Keys(t.seen)) {
		lines += to + "\n"
	}
	return len(t.seen), os.WriteFile(filepath.Join(dir, TrafficFile), []byte(lines), 0o600)
}

// MarkTraffic gives a log that also says of each connection if the system of
// this build makes it by itself. Without a list, also an empty one, it says
// nothing.
func MarkTraffic(dir string, log func(protocol.Connection)) (func(protocol.Connection), error) {
	text, err := os.ReadFile(filepath.Join(dir, TrafficFile))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if len(text) == 0 {
		return log, nil
	}
	own := map[string]bool{}
	for line := range strings.Lines(string(text)) {
		own[strings.TrimSuffix(line, "\n")] = true
	}
	return func(connection protocol.Connection) {
		connection.System = new(own[contacted(connection)])
		log(connection)
	}, nil
}
