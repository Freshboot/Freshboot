package guest

import (
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

func TestWalk(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"b/two.txt", "b/one.txt", "a.txt", "b.txt", "strange\nname"} {
		if runtime.GOOS == "windows" {
			name = strings.ReplaceAll(name, "\n", " ")
		}
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	items, err := new(disk).walk(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 6 {
		t.Errorf("the list is %+v", items)
	}
	for _, item := range items {
		if item.Kind == inventory.File && (item.Size == 0 || item.Time == 0) {
			t.Errorf("something is missing: %+v", item)
		}
	}
}

func TestReadsOnlyWhatChanged(t *testing.T) {
	root := t.TempDir()
	write := func(name, content string) {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("Same/file", "one")
	write("Other/file", "one")
	write("Swapped/file", "one")
	d := &disk{}
	if _, err := d.walk(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	d.folders = d.read
	folderOf := func(name string) string { return strings.ToLower(filepath.Join(root, name)) }

	// The system does not say that the first two changed, so they are not read.
	write("Same/file", "longer")
	write("Other/file", "longer")
	write("Other/new", "longer")
	write("Swapped/file", "longer")
	write("New/below/file", "longer")
	d.changed = map[string]map[string]bool{
		folderOf(""):      {"new": true, "swapped": true},
		folderOf("Other"): {"new": true},
	}
	items, err := d.walk(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	sizes := map[string]int64{}
	for _, item := range items {
		if item.Kind == inventory.File {
			name, _ := filepath.Rel(root, item.Name)
			sizes[filepath.ToSlash(name)] = item.Size
		}
	}
	want := map[string]int64{"Same/file": 3, "Other/file": 6, "Other/new": 6, "Swapped/file": 6, "New/below/file": 6}
	if !maps.Equal(sizes, want) {
		t.Errorf("the sizes are %v", sizes)
	}
	if len(d.read) != 6 {
		t.Errorf("%d folders are kept", len(d.read))
	}
}

func TestNewFoldersHaveNoHash(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "file")
	if err := os.WriteFile(path, []byte("abc"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(root)
	if err != nil {
		t.Fatal(err)
	}
	items, _ := new(disk).readFolder(folder{path: root, fresh: true}, info)
	if len(items) != 1 || items[0].Hash != "" {
		t.Errorf("%+v", items)
	}
}

func TestHashFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(path, []byte("abc"), 0o600); err != nil {
		t.Fatal(err)
	}
	if hash := hashFile(path); len(hash) != 2*inventory.HashSize || !strings.HasPrefix(hash, "ba7816bf") {
		t.Errorf("the hash is %q", hash)
	}
	if hash := hashFile(path + "x"); hash != "" {
		t.Errorf("a file that is gone has the hash %q", hash)
	}
}
