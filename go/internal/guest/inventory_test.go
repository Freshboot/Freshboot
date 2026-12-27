package guest

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

func TestWalkListsFilesInOrder(t *testing.T) {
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
	var items []inventory.Item
	err := walk(t.Context(), root, func(item inventory.Item) error {
		items = append(items, item)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 6 || !slices.IsSortedFunc(items, inventory.Compare) {
		t.Errorf("the list is %+v", items)
	}
	for _, item := range items {
		if item.Kind == inventory.File && (item.Size == 0 || item.Time == 0) {
			t.Errorf("something is missing: %+v", item)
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
