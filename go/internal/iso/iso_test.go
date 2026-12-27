package iso

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestWrite(t *testing.T) {
	files := map[string][]byte{"meta-data": nil, "user-data": []byte("#cloud-config\n"), "$Some$/drivers/net kvm/a.inf": []byte("a"), "$Some$/drivers/b.sys": []byte("bb"), "$Some$/c": nil,
		"Two words 1.bin": bytes.Repeat([]byte("abc"), 5000)}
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
	readAgain(t, path, files)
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

func readAgain(t *testing.T, path string, files map[string][]byte) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	disc, err := Open(file)
	if err != nil {
		t.Fatal(err)
	}
	if disc.Label != "cidata" {
		t.Errorf("the label is %q", disc.Label)
	}
	for name, content := range files {
		if got, err := disc.ReadFile(strings.ToUpper(name), 1<<20); err != nil || !bytes.Equal(got, content) {
			t.Errorf("%s has %d bytes, %v", name, len(got), err)
		}
	}
	for _, name := range []string{"nothing", "$Some$", "meta-data/x", "$Some$/drivers/a.inf"} {
		if _, err := disc.File(name); err == nil {
			t.Errorf("%s is there", name)
		}
	}
	if names, err := disc.Files("$some$/drivers"); err != nil || len(names) != 1 || names[0] != "b.sys" {
		t.Errorf("the folder has %q, %v", names, err)
	}
}

// TestUDF reads an image that genisoimage made with UDF, which is what images of
// Windows have.
func TestUDF(t *testing.T) {
	program, err := exec.LookPath("genisoimage")
	if err != nil {
		t.Skip("needs genisoimage")
	}
	folder, image := t.TempDir(), filepath.Join(t.TempDir(), "udf.iso")
	large := bytes.Repeat([]byte("0123456789abcdef"), 1<<18)
	for name, content := range map[string][]byte{"sources/install.wim": large, "sources/Größe.txt": []byte("x"), "setup.exe": []byte("MZ")} {
		path := filepath.Join(folder, name)
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o750), os.WriteFile(path, content, 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	// Only UDF, so Joliet can't be what is read.
	if out, err := exec.CommandContext(t.Context(), program, "-quiet", "-udf", "-V", "WINDOWS", "-o", image, folder).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	file, err := os.Open(image)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	disc, err := Open(file)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := disc.ReadFile("Sources/INSTALL.WIM", 1<<23); err != nil || !bytes.Equal(got, large) {
		t.Errorf("the large file has %d bytes, %v", len(got), err)
	}
	if names, err := disc.Files("sources"); err != nil || len(names) != 2 || !slices.Contains(names, "Größe.txt") {
		t.Errorf("the folder has %q, %v", names, err)
	}
	if _, err := disc.File("sources/boot.wim"); err == nil {
		t.Error("a file that is not there opens")
	}
}

// TestPlain reads names without Joliet, like on the CD with the drivers.
func TestPlain(t *testing.T) {
	program, err := exec.LookPath("genisoimage")
	if err != nil {
		t.Skip("needs genisoimage")
	}
	folder, image := t.TempDir(), filepath.Join(t.TempDir(), "plain.iso")
	name := "NetKVM/w8.1/A long name.inf"
	if err := errors.Join(os.MkdirAll(filepath.Join(folder, "NetKVM/w8.1"), 0o750), os.WriteFile(filepath.Join(folder, name), []byte("x"), 0o600)); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(t.Context(), program, "-quiet", "-iso-level", "4", "-R", "-V", "drivers", "-o", image, folder).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	content, err := os.ReadFile(image)
	if err != nil {
		t.Fatal(err)
	}
	disc, err := Open(bytes.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := disc.ReadFile(name, 10); err != nil || string(got) != "x" || disc.Label != "drivers" {
		t.Errorf("%q has %q, %v", disc.Label, got, err)
	}
}

func TestOpenNothing(t *testing.T) {
	for _, content := range [][]byte{nil, make([]byte, 1<<20), bytes.Repeat([]byte("\x02CD001"), 1<<17)} {
		if _, err := Open(bytes.NewReader(content)); err == nil {
			t.Error("that is no CD")
		}
	}
}

func FuzzOpen(f *testing.F) {
	var image bytes.Buffer
	if err := Write(&image, "x", map[string][]byte{"a/b": []byte("c"), "d": nil}); err != nil {
		f.Fatal(err)
	}
	f.Add(image.Bytes())
	f.Fuzz(func(_ *testing.T, content []byte) {
		if disc, err := Open(bytes.NewReader(content)); err == nil {
			_, _ = disc.ReadFile("a/b", 1<<20)
			_, _ = disc.Files("a")
		}
	})
}

func TestNames(t *testing.T) {
	for _, name := range []string{"", "a//b", "/b", "a:b", strings.Repeat("a", 65)} {
		if Write(&bytes.Buffer{}, "x", map[string][]byte{name: nil}) == nil {
			t.Errorf("%q was taken", name)
		}
	}
}
