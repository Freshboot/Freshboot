package guest

import (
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
	items, err := walk(t.Context(), root)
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

func TestNewFoldersHaveNoHash(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "app", "file")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("abc"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	if fresh := madeAfterStart(info); fresh != (runtime.GOOS == "windows") {
		t.Errorf("a new folder is fresh: %t", fresh)
	}
	items, folders := readFolder(folder{path: filepath.Dir(path), fresh: true}, info)
	if len(items) != 1 || len(folders) != 0 || items[0].Hash != "" {
		t.Errorf("%+v, %+v", items, folders)
	}
	if runtime.GOOS == "windows" {
		if info, err := os.Stat(os.Getenv("SystemRoot")); err != nil || madeAfterStart(info) {
			t.Errorf("the folder of Windows is new, %v", err)
		}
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
