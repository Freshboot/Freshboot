package systems

import (
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestTraffic(t *testing.T) {
	dir := t.TempDir()
	var got []protocol.Connection
	log := func(connection protocol.Connection) { got = append(got, connection) }

	unmarked, err := MarkTraffic(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	unmarked(protocol.Connection{Name: "deb.debian.org"})
	if got[0].System != nil {
		t.Error("a system without a list can't say what is its own")
	}

	var idle Traffic
	// A copy that stayed quiet proves nothing about what comes later.
	if _, err := idle.Save(dir); err != nil {
		t.Fatal(err)
	}
	quiet, err := MarkTraffic(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	quiet(protocol.Connection{Name: "deb.debian.org"})
	if got[1].System != nil {
		t.Error("an empty list says nothing")
	}
	idle.Add(protocol.Connection{Name: "Deb.Debian.org", Address: "203.0.113.1"})
	idle.Add(protocol.Connection{Address: "203.0.113.2"})
	idle.Add(protocol.Connection{Name: "a\nexample.com"})
	if count, err := idle.Save(dir); err != nil || count != 2 {
		t.Fatalf("saved %d things: %v", count, err)
	}

	marked, err := MarkTraffic(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		connection protocol.Connection
		own        bool
	}{
		{protocol.Connection{Name: "deb.debian.org", Address: "203.0.113.9"}, true},
		{protocol.Connection{Address: "203.0.113.2"}, true},
		{protocol.Connection{Name: "other.test", Address: "203.0.113.2"}, false},
		{protocol.Connection{Name: "example.com"}, false},
	} {
		marked(c.connection)
		if last := got[len(got)-1]; last.System == nil || *last.System != c.own {
			t.Errorf("%s %s: got %v", c.connection.Name, c.connection.Address, last.System)
		}
	}
}
