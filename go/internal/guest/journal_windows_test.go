package guest

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestJournal(t *testing.T) {
	// It is on in Windows 11, but not in every Windows Server.
	drive := strings.TrimSuffix(inventoryRoot, `\`)
	if out, err := exec.Command("fsutil", "usn", "createjournal", "m=33554432", "a=8388608", drive).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	root, err := os.MkdirTemp(inventoryRoot, "Freshboot-journal")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.RemoveAll(root) }()
	path := func(name string) string { return filepath.Join(root, name) }
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(path(name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"Quiet", "Old", "Gone"} {
		if err := os.Mkdir(path(name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write(`Quiet\file`, "one")
	write(`Old\file`, "one")
	at, err := journalNow()
	if err != nil {
		t.Fatal(err)
	}

	write("Added", "one")
	write(`Old\file`, "two")
	write(`Gone\file`, "one")
	if err := os.RemoveAll(path("Gone")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path("Old"), path("Renamed")); err != nil {
		t.Fatal(err)
	}
	changed, err := at.changes()
	if err != nil {
		t.Fatal(err)
	}
	names := changed[strings.ToLower(root)]
	for name, made := range map[string]bool{"added": true, "renamed": true, "old": false, "gone": false} {
		if got, there := names[name]; !there || got != made {
			t.Errorf("%s is there: %t, was made: %t", name, there, got)
		}
	}
	if made, there := changed[strings.ToLower(path("Renamed"))]["file"]; !there || made {
		t.Errorf("a change in a folder with a new name: %t, made: %t", there, made)
	}
	for _, name := range []string{"Quiet", "Gone", "Old"} {
		if names := changed[strings.ToLower(path(name))]; names != nil {
			t.Errorf("%s has %v", name, names)
		}
	}
	if _, err := (position{at.journal + 1, at.next}).changes(); err == nil {
		t.Error("another journal was read")
	}
}
