//go:build linux

package computer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestMemory(t *testing.T) {
	tests := []struct {
		name        string
		files       map[string]string
		total, free int
	}{
		{"no limit", map[string]string{"/proc/self/cgroup": "0::/"}, 16000, 9000},
		{"container", map[string]string{
			"/proc/self/cgroup":             "0::/",
			"/sys/fs/cgroup/memory.max":     "8388608000",
			"/sys/fs/cgroup/memory.current": "6291456000",
			"/sys/fs/cgroup/memory.stat":    "anon 1048576000\nfile 5242880000\nshmem 1048576000\n",
		}, 8000, 6000},
		{"a limit further up", map[string]string{
			"/proc/self/cgroup":                                        "0::/system.slice/freshboot.service",
			"/sys/fs/cgroup/system.slice/memory.max":                   "4194304000",
			"/sys/fs/cgroup/system.slice/memory.current":               "1048576000",
			"/sys/fs/cgroup/system.slice/freshboot.service/memory.max": "max",
		}, 4000, 3000},
		{"more than allowed", map[string]string{
			"/proc/self/cgroup":             "0::/",
			"/sys/fs/cgroup/memory.max":     "1048576000",
			"/sys/fs/cgroup/memory.current": "2097152000",
		}, 1000, 0},
		{"old control groups", map[string]string{"/proc/self/cgroup": "4:memory:/docker/abc"}, 16000, 9000},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			meter := Meter{root: t.TempDir()}
			test.files["/proc/meminfo"] = "MemTotal:       16384000 kB\nMemFree:          100 kB\nMemAvailable:    9216000 kB\n"
			for path, text := range test.files {
				path = filepath.Join(meter.root, path)
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if total, free := meter.memory(); total != test.total || free != test.free {
				t.Errorf("got %d of %d free, not %d of %d", free, total, test.free, test.total)
			}
		})
	}
}

func TestProcessor(t *testing.T) {
	got := readProcessor("processor\t: 0\nmodel name\t: AMD  Ryzen 5 3600\nflags\t\t: fpu svm hypervisor\n\nprocessor\t: 1\n")
	if got != (processor{model: "AMD Ryzen 5 3600", virtual: true, kvm: true}) {
		t.Errorf("got %+v", got)
	}
	if got := readProcessor(""); got.model == "" || got.kvm {
		t.Errorf("got %+v without any facts", got)
	}
}

func TestNoKVM(t *testing.T) {
	said := map[string]bool{}
	for _, on := range []processor{{}, {virtual: true}, {kvm: true}} {
		got := tryKVM(filepath.Join(t.TempDir(), "kvm"), on)
		if got.OK || got.Message == "" || said[got.Message] {
			t.Errorf("got %+v for %+v", got, on)
		}
		said[got.Message] = true
	}
	if got := tryKVM("/dev/null", processor{kvm: true}); got.OK {
		t.Error("a file that is not KVM works")
	}
}

func TestLook(t *testing.T) {
	facts := Look("1.2.3", &Meter{Data: t.TempDir()}, "no-such-ffmpeg")
	if facts.MemoryMb <= 0 || facts.DiskMb <= 0 || facts.CPU.Cores <= 0 || facts.Hostname == "" {
		t.Errorf("got %+v", facts)
	}
	seen := map[protocol.ID]string{}
	for _, check := range facts.Checks {
		if check.Message == "" || seen[check.ID] != "" {
			t.Errorf("got %+v", check)
		}
		seen[check.ID] = check.Status
	}
	if seen["video"] != protocol.CheckWarning || len(seen) != 10 {
		t.Errorf("got %v", seen)
	}
}

func TestClock(t *testing.T) {
	root := t.TempDir()
	folder := filepath.Join(root, "sys/devices/system/clocksource/clocksource0")
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ current, available, status, says string }{
		{"tsc", "tsc hpet acpi_pm", protocol.CheckOK, "without a detour"},
		{"kvm-clock", "kvm-clock tsc acpi_pm", protocol.CheckWarning, "Write tsc to"},
		{"hpet", "hpet acpi_pm", protocol.CheckWarning, "no tsc"},
	} {
		for name, text := range map[string]string{"current_clocksource": test.current, "available_clocksource": test.available} {
			if err := os.WriteFile(filepath.Join(folder, name), []byte(text+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if status, says := clock(&Meter{root: root}); status != test.status || !strings.Contains(says, test.says) {
			t.Errorf("%s gives %s, %s", test.current, status, says)
		}
	}
}
