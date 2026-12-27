//go:build linux

package android

import (
	"archive/zip"
	"bytes"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

type zipped struct {
	name, content string
	mode          fs.FileMode
}

func writeZip(t *testing.T, path string, files ...zipped) {
	t.Helper()
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	out := zip.NewWriter(file)
	for _, one := range files {
		header := &zip.FileHeader{Name: one.name, Method: zip.Deflate}
		header.SetMode(one.mode)
		into, err := out.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := into.Write([]byte(one.content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestUnpack(t *testing.T) {
	dir := t.TempDir()
	archive := filepath.Join(dir, "a.zip")
	disk := append(bytes.Repeat([]byte{0}, 8<<20), "the end"...)
	writeZip(t, archive,
		zipped{"emulator/", "", fs.ModeDir | 0o755}, zipped{"emulator/bin/qemu", "program", 0o700},
		zipped{"emulator/disk.img", string(disk), 0o600}, zipped{"emulator/lib.so", "lib.so.1", fs.ModeSymlink | 0o777},
	)
	into := filepath.Join(dir, "emulator")
	var last float64
	if err := unpack(t.Context(), archive, into, func(percent float64) { last = percent }); err != nil {
		t.Fatal(err)
	}
	if last != 100 {
		t.Errorf("it ended at %v%%", last)
	}
	if got, err := os.ReadFile(filepath.Join(into, "disk.img")); err != nil || !bytes.Equal(got, disk) {
		t.Errorf("the disk is another one: %v", err)
	}
	info, err := os.Stat(filepath.Join(into, "disk.img"))
	if err != nil || info.Sys().(*syscall.Stat_t).Blocks*512 > 1<<20 {
		t.Errorf("the disk has no hole: %v", err)
	}
	if info, err := os.Stat(filepath.Join(into, "bin/qemu")); err != nil || info.Mode().Perm() != 0o755 {
		t.Errorf("the program can't run: %v", err)
	}
	if to, err := os.Readlink(filepath.Join(into, "lib.so")); err != nil || to != "lib.so.1" {
		t.Errorf("the link goes to %q: %v", to, err)
	}
}

func TestUnpackStaysInside(t *testing.T) {
	dir := t.TempDir()
	for name, entry := range map[string]string{"up": "x/../../evil", "link": "x/out/evil"} {
		archive := filepath.Join(dir, name+".zip")
		writeZip(t, archive, zipped{"x/out", "..", fs.ModeSymlink | 0o777}, zipped{entry, "evil", 0o644})
		if err := unpack(t.Context(), archive, filepath.Join(dir, name), func(float64) {}); err == nil {
			t.Errorf("%s was unpacked", entry)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "evil")); err == nil {
		t.Error("a file got out")
	}
}

func TestAPILevel(t *testing.T) {
	archive := filepath.Join(t.TempDir(), "image.zip")
	for level, good := range map[string]bool{"36": true, "37.0": true, "": false, "../36": false} {
		writeZip(t, archive, zipped{"x86_64/source.properties", "Pkg.Revision=7\nAndroidVersion.ApiLevel=" + level + "\n", 0o644})
		if got, err := apiLevel(archive); (err == nil) != good || good && got != level {
			t.Errorf("%q gives %q, %v", level, got, err)
		}
	}
}

func TestConfig(t *testing.T) {
	size := protocol.MachineSize{CPUs: 4, MemoryMb: 2560}
	tablet := installed{about: screens["tablet"], dir: "/data/systems/x"}
	tablet.Images = "system-images/android-37.0/google_apis/x86_64"
	text := tablet.config(size)
	for name, wanted := range map[string]string{
		"hw.initialOrientation": "landscape", "hw.lcd.width": "1600", "hw.lcd.height": "1000", "hw.ramSize": "2560", "hw.cpu.ncore": "4",
		"image.sysdir.1": tablet.Images + "/", "disk.cachePartition": "yes",
	} {
		if got := iniValue(text, name); got != wanted {
			t.Errorf("%s is %q", name, got)
		}
	}
	if strings.Contains(text, "%!") {
		t.Error(text)
	}
	dir := t.TempDir()
	if err := tablet.write(dir, size); err != nil {
		t.Fatal(err)
	}
	about, err := os.ReadFile(filepath.Join(dir, "phone.ini"))
	if err != nil || iniValue(string(about), "path") != filepath.Join(dir, "phone.avd") {
		t.Errorf("phone.ini is %q, %v", about, err)
	}
}

func TestFingerprint(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, emulatorFolder), 0o700); err != nil {
		t.Fatal(err)
	}
	version := func(text string) {
		if err := os.WriteFile(filepath.Join(dir, emulatorFolder, "source.properties"), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	version("Pkg.Revision=1")
	r, i, size := &Runner{processor: "one"}, installed{about: screens["phone"], dir: dir}, protocol.MachineSize{CPUs: 4, MemoryMb: 2560}
	first, err := r.fingerprint(i, size)
	if err != nil {
		t.Fatal(err)
	}
	same := func(why string, r *Runner, size protocol.MachineSize, wanted bool) {
		if got, err := r.fingerprint(i, size); err != nil || (got == first) != wanted {
			t.Errorf("%s: %q, %v", why, got, err)
		}
	}
	same("nothing changed", r, size, true)
	same("another processor", &Runner{processor: "two"}, size, false)
	same("another size", r, protocol.MachineSize{CPUs: 4, MemoryMb: 3072}, false)
	version("Pkg.Revision=2")
	same("another emulator", r, size, false)
	if _, err := r.saved(i, size); err == nil {
		t.Error("a phone that was never saved is ready")
	}
}

func TestChangeLanguage(t *testing.T) {
	// It has to end with a zero, and fill four bytes.
	for locale, want := range map[string]string{
		"de-DE": "i32 5 i32 1143825764 i32 69 i32 1",
		"de":    "i32 2 i32 25956 i32 1",
		"fr-x":  "i32 4 i32 2016244326 i32 0 i32 1",
	} {
		if line := changeLanguage(125, 1.3, locale); line != "service call activity 125 i32 1 f 1.30 i32 0 i32 0 i32 1 "+want {
			t.Errorf("%s gives %s", locale, line)
		}
	}
}

func TestCopySaved(t *testing.T) {
	dir := t.TempDir()
	saved, state := filepath.Join(dir, "saved-1"), filepath.Join(dir, "running")
	write := func(name, text string, mode fs.FileMode) {
		t.Helper()
		if err := errors.Join(os.MkdirAll(filepath.Dir(name), 0o755), os.WriteFile(name, []byte(text), mode)); err != nil {
			t.Fatal(err)
		}
	}
	// It only says what it was asked to do.
	write(filepath.Join(dir, emulatorFolder, "qemu-img"), "#!/bin/sh\necho \"$*\" >> \"$0.log\"\n[ \"$1\" != create ] || echo own > \"$6\"\n", 0o755)
	avd := filepath.Join(saved, phoneName+".avd")
	memory := strings.Repeat("m", smallFile+1)
	for name, text := range map[string]string{
		"cache.img.qcow2": "state", "userdata-qemu.img.qcow2": "data", "config.ini": "config", "initrd": "old", "x.lock": "",
		"snapshots/default_boot/ram.img": memory, "snapshots/default_boot/ram.bin": "index",
	} {
		write(filepath.Join(avd, name), text, 0o600)
	}
	i := installed{about: about{Images: "system-images/android-36/google_apis/x86_64"}, dir: dir}
	if err := i.template(t.Context(), saved); err != nil {
		t.Fatal(err)
	}
	if err := i.copySaved(saved, state); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	err := filepath.WalkDir(filepath.Join(state, phoneName+".avd"), func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		if to, err := os.Readlink(path); err == nil {
			got[entry.Name()] = "to " + to
			return nil
		}
		text, err := os.ReadFile(path)
		got[entry.Name()] = string(text)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"cache.img.qcow2": "state", "userdata-qemu.img.qcow2": "own\n", "config.ini": "config", "ram.bin": "index",
		"ram.img": "to " + filepath.Join(saved, memoryFile),
	}
	if !maps.Equal(got, want) {
		t.Errorf("a copy has %.300q", got)
	}
	about, err := os.ReadFile(filepath.Join(state, phoneName+".ini"))
	if err != nil || iniValue(string(about), "path") != filepath.Join(state, phoneName+".avd") || iniValue(string(about), "target") != "android-36" {
		t.Errorf("phone.ini is %q, %v", about, err)
	}
	disks, err := os.ReadFile(filepath.Join(dir, emulatorFolder, "qemu-img.log"))
	if err != nil || strings.Count(string(disks), "\n") != 3 || strings.Contains(string(disks), machineDisk) {
		t.Errorf("the disks were made with %q, %v", disks, err)
	}
}

func TestWriteMemory(t *testing.T) {
	theirs, ours, err := newMemory()
	if err != nil {
		t.Fatal(err)
	}
	p := &phone{memory: ours}
	const size = 1<<20 + 5
	want := make([]byte, size)
	copy(want[300<<10:], "in the middle")
	copy(want[size-3:], "end")
	if err := theirs.Truncate(size); err != nil {
		t.Fatal(err)
	}
	for _, at := range []int64{300 << 10, size - 3} {
		if _, err := theirs.WriteAt(want[at:min(at+13, size)], at); err != nil {
			t.Fatal(err)
		}
	}
	// The emulator ends before it is written.
	if err := theirs.Close(); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(t.TempDir(), "ram.img")
	if err := p.writeMemory(name); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(name)
	if err != nil || !bytes.Equal(got, want) {
		t.Errorf("%d bytes are not the same: %v", len(got), err)
	}
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	if used := info.Sys().(*syscall.Stat_t).Blocks * 512; used >= size {
		t.Errorf("empty parts use the disk: %d", used)
	}
	if err := ours.Close(); err != nil {
		t.Error(err)
	}
}
