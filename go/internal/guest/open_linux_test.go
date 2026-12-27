package guest

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestStarter(t *testing.T) {
	folder := t.TempDir()
	for name, test := range map[string]struct {
		text string
		bus  bool
	}{
		"org.example.Bus.desktop":    {"[Desktop Entry]\nName=A\nDBusActivatable = true\n", true},
		"org.example.Not.desktop":    {"[Desktop Entry]\nName=A\n[Desktop Action b]\nDBusActivatable=true\n", false},
		"no-name-of-a-bus.desktop":   {"[Desktop Entry]\nDBusActivatable=true\n", false},
		"org.example.Broken.desktop": {"DBusActivatable", false},
	} {
		path := filepath.Join(folder, name)
		if err := os.WriteFile(path, []byte(test.text), 0o600); err != nil {
			t.Fatal(err)
		}
		want := []string{"gio", "launch", path}
		if test.bus {
			want = []string{"gapplication", "launch", "org.example.Bus"}
		}
		if got := starter(path); !slices.Equal(got, want) {
			t.Errorf("%s is opened with %q", name, got)
		}
	}
}
