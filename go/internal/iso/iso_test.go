package iso

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestWrite(t *testing.T) {
	files := map[string][]byte{"meta-data": nil, "user-data": []byte("#cloud-config\n"), "Two words 1.bin": bytes.Repeat([]byte("abc"), 5000)}
	for i := range 60 { // More than fit in one sector.
		files[strings.Repeat("x", 40)+fmt.Sprint(i)] = []byte{byte(i)}
	}
	path := filepath.Join(t.TempDir(), "test.iso")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := Write(file, "cidata", files); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if info, _ := os.Stat(path); info.Size()%sector != 0 {
		t.Errorf("the image has %d bytes", info.Size())
	}
	if label, err := exec.CommandContext(t.Context(), "blkid", "-o", "value", "-s", "LABEL", path).Output(); err == nil && string(label) != "cidata\n" {
		t.Errorf("the label is %q", label)
	}
	if _, err := exec.LookPath("isoinfo"); err != nil {
		t.Skip("needs isoinfo to read it again")
	}
	for name, content := range files {
		got, err := exec.CommandContext(t.Context(), "isoinfo", "-J", "-i", path, "-x", "/"+name).Output()
		if err != nil || !bytes.Equal(got, content) {
			t.Errorf("%s came back with %d bytes, %v", name, len(got), err)
		}
	}
}

func TestNames(t *testing.T) {
	for _, name := range []string{"", "a/b", strings.Repeat("a", 65)} {
		if Write(&bytes.Buffer{}, "x", map[string][]byte{name: nil}) == nil {
			t.Errorf("%q was taken", name)
		}
	}
}
