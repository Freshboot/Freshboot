package systems

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestFolder(t *testing.T) {
	folder := Folder{Data: t.TempDir()}
	find := func(id protocol.SystemID) *protocol.System {
		t.Helper()
		all, err := folder.List()
		if err != nil {
			t.Fatal(err)
		}
		if at := slices.IndexFunc(all, func(s protocol.System) bool { return s.ID == id }); at >= 0 {
			return &all[at]
		}
		return nil
	}
	if s := find("debian-13"); s == nil || s.State != protocol.SystemNotBuilt {
		t.Fatalf("got %+v before anything was built", s)
	}
	known, other := *find("debian-13"), protocol.System{ID: "my-linux", Name: "My Linux", Family: protocol.Linux}
	for _, system := range []protocol.System{known, other} {
		dir := Dir(folder.Data, system.ID)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if s := find(system.ID); s != nil && s.State == protocol.SystemReady {
			t.Errorf("%s is ready before its file was written", system.ID)
		}
		system.State = protocol.SystemReady
		if err := Write(folder.Data, system); err != nil {
			t.Fatal(err)
		}
		s := find(system.ID)
		if s == nil || s.State != protocol.SystemReady {
			t.Fatalf("got %+v after it was written", s)
		}
		if gone, err := folder.Delete(*s); err != nil || gone.State != protocol.SystemNotBuilt {
			t.Errorf("deleting gave %+v, %v", gone, err)
		}
		if _, err := os.Stat(dir); err == nil {
			t.Errorf("%s is still there", dir)
		}
	}
	if err := os.MkdirAll(Dir(folder.Data, "debian-13"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(Dir(folder.Data, "debian-13"), infoFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if s := find("debian-13"); s.State != protocol.SystemFailed || s.Error == nil {
		t.Errorf("got %+v for a broken file", s)
	}
	// Somebody copied a folder and gave it another name.
	if err := os.MkdirAll(Dir(folder.Data, "my-linux"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := Write(folder.Data, other); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(Dir(folder.Data, "my-linux"), filepath.Join(folder.Data, "systems", "copy")); err != nil {
		t.Fatal(err)
	}
	if find("my-linux") != nil {
		t.Error("a folder with another name counts")
	}
}
