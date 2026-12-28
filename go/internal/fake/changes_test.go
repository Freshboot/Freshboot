package fake

import (
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestChanges(t *testing.T) {
	for _, family := range []string{protocol.Windows, protocol.Linux, protocol.Android} {
		m := &machine{}
		m.spec.System.Family = family
		shown := func() (count int) {
			report, err := m.Changes(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			for _, e := range report.Entries {
				if e.Hidden == "" {
					count++
				}
				if e.Change != changes.Added && e.Change != changes.Changed {
					t.Errorf("%s: %+v", family, e)
				}
			}
			return count
		}
		if count := shown(); count != 0 {
			t.Errorf("a new %s has %d changes", family, count)
		}
		m.apps = []protocol.App{{ID: "demo.exe", Name: "demo"}}
		installed := shown()
		m.apps, m.gone = nil, m.apps
		if left := shown(); installed == 0 || left >= installed {
			t.Errorf("%s: %d after the install and %d after the uninstall", family, installed, left)
		}
	}
}
