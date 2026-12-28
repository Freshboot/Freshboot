//go:build linux

package vm

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestMain(m *testing.M) {
	process.EnterShut()
	os.Exit(m.Run())
}

// fakeQEMU answers one line for each line it gets.
func fakeQEMU(t *testing.T, answers ...string) (*monitor, chan string) {
	t.Helper()
	ours, end, err := process.Socket()
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := net.FileConn(end)
	if err != nil {
		t.Fatal(err)
	}
	_ = end.Close()
	t.Cleanup(func() { _, _ = ours.Close(), theirs.Close() })
	events := make(chan string, 8)
	go func() {
		_, _ = theirs.Write([]byte(`{"QMP": {"version": {}}}` + "\n"))
		buffer := make([]byte, 4096)
		for _, a := range answers {
			if _, err := theirs.Read(buffer); err != nil {
				return
			}
			_, _ = theirs.Write([]byte(a + "\n"))
		}
		for n := 0; !bytes.Contains(buffer[:n], []byte("quit")); {
			var err error
			if n, err = theirs.Read(buffer); err != nil {
				return
			}
		}
		_ = theirs.Close()
	}()
	return newMonitor(ours, func(name string, _ jsontext.Value) { events <- name }), events
}

func TestMonitor(t *testing.T) {
	m, events := fakeQEMU(t,
		`{"return": {}}`,
		`{"event": "STOP", "data": {}}`+"\n"+`{"return": {"status": "paused"}}`,
		`{"error": {"class": "GenericError", "desc": "no such thing"}}`,
	)
	ctx := t.Context()
	if err := m.do(ctx, "qmp_capabilities", nil, nil); err != nil {
		t.Fatal(err)
	}
	var state struct {
		Status string `json:"status"`
	}
	if err := m.do(ctx, "query-status", nil, &state); err != nil || state.Status != "paused" {
		t.Fatalf("got %q and %v", state.Status, err)
	}
	if name := <-events; name != "STOP" {
		t.Errorf("got the event %q", name)
	}
	if err := m.do(ctx, "nonsense", nil, nil); err == nil || !strings.Contains(err.Error(), "no such thing") {
		t.Errorf("the refusal was lost: %v", err)
	}
	if err := m.do(ctx, "quit", nil, nil); !errors.Is(err, errGone) {
		t.Errorf("a closed connection gives %v", err)
	}
}

func TestMonitorRefusesNonsense(t *testing.T) {
	for name, answer := range map[string]string{
		"not json":  "hello",
		"too long":  `{"return": "` + strings.Repeat("a", maxAnswer) + `"}`,
		"one extra": `{"return": {}}` + "\n" + `{"return": {}}` + "\n" + `{"return": {}}`,
	} {
		t.Run(name, func(t *testing.T) {
			m, _ := fakeQEMU(t, answer)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			_ = m.do(ctx, "query-status", nil, nil)
			<-m.closed
			if ctx.Err() != nil {
				t.Error("it went on reading")
			}
		})
	}
}

func TestMonitorTimeout(t *testing.T) {
	m, _ := fakeQEMU(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if err := m.do(ctx, "stop", nil, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("got %v", err)
	}
	// A late answer must not be taken for the next one.
	if err := m.do(t.Context(), "cont", nil, nil); !errors.Is(err, errGone) {
		t.Errorf("the monitor was used again: %v", err)
	}
}

func TestArguments(t *testing.T) {
	h := hardware{
		Profile: profiles["windows"], Name: "m_1", KVM: "/dev/fdset/6",
		Spec:     Spec{Size: protocol.MachineSize{CPUs: 4, MemoryMb: 4096}, Display: protocol.Display{Width: 1920, Height: 1080}},
		Firmware: "/fw", Vars: "/vars", Disks: []string{"/top", "/middle", "/bottom"}, Memory: "/memory",
		Monitor: 3, Network: 4, Helper: 5, incoming: true,
	}
	args := h.args()
	text := strings.Join(args, " ")
	for _, want := range []string{
		"-nodefaults", "-sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
		"mem-merge=off", "share=off,readonly=on,rom=off", "-incoming defer", "xres=1920,yres=1080",
		"-smp 4,sockets=1,cores=4,threads=1", "hv-stimer", "-vmx,-svm,-invtsc", "vmgenid,guid=auto",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("%q is missing", want)
		}
	}
	if strings.Contains(text, "share=on") || strings.Contains(text, "hv-passthrough") {
		t.Error("a copy could write to the saved memory, or can't be saved")
	}
	var disk struct {
		ReadOnly bool `json:"read-only"`
		File     struct {
			Filename string `json:"filename"`
			ReadOnly bool   `json:"read-only"`
		} `json:"file"`
		Backing *struct {
			ReadOnly bool `json:"read-only"`
			File     struct {
				Filename string `json:"filename"`
				ReadOnly bool   `json:"read-only"`
			} `json:"file"`
		} `json:"backing"`
	}
	i := slices.IndexFunc(args, func(a string) bool { return strings.Contains(a, `"node-name":"disk"`) })
	if i < 0 {
		t.Fatal("there is no disk")
	}
	if err := protocol.Decode([]byte(args[i]), &disk); err != nil {
		t.Fatal(err)
	}
	if disk.ReadOnly || disk.File.ReadOnly || disk.File.Filename != "/top" {
		t.Errorf("the top layer is wrong: %+v", disk)
	}
	if b := disk.Backing; b == nil || !b.ReadOnly || !b.File.ReadOnly || b.File.Filename != "/middle" {
		t.Errorf("the layer below is wrong: %+v", b)
	}
}

func TestFingerprint(t *testing.T) {
	e := &Engine{host: fingerprint{QEMU: "11.1.4 a", Processor: "b"}}
	small, large := protocol.MachineSize{CPUs: 2, MemoryMb: 2048}, protocol.MachineSize{CPUs: 4, MemoryMb: 4096}
	image := Image{Dir: t.TempDir(), System: "debian-13", Profile: "linux", DiskGB: 10}
	if err := e.Fits(image, small); !errors.Is(err, ErrNotSaved) {
		t.Errorf("nothing was saved, but got %v", err)
	}
	if err := os.MkdirAll(image.saved(small), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeJSON(filepath.Join(image.saved(small), savedFile), saved{Fits: e.fingerprint(image, small)}); err != nil {
		t.Fatal(err)
	}
	if err := e.Fits(image, small); err != nil {
		t.Errorf("it should fit: %v", err)
	}
	if err := e.Fits(image, large); !errors.Is(err, ErrNotSaved) {
		t.Errorf("another size gives %v", err)
	}
	for name, other := range map[string]fingerprint{
		"QEMU":      {QEMU: "11.1.5 a", Processor: "b"},
		"processor": {QEMU: "11.1.4 a", Processor: "c"},
	} {
		if err := (&Engine{host: other}).Fits(image, small); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("another %s gives %v", name, err)
		}
	}
	changed := &Engine{host: e.host, config: Config{Contents: map[string]string{"linux": "new"}}}
	if err := changed.Fits(image, small); err == nil || !strings.Contains(err.Error(), "helper") {
		t.Errorf("another helper gives %v", err)
	}
	windows := image
	windows.Profile = "windows"
	if err := e.Fits(windows, small); err == nil {
		t.Error("other hardware fits")
	}
}

func TestSparseCopy(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "from"), filepath.Join(dir, "to")
	data := make([]byte, 3*chunk+100)
	copy(data[5*page:], "hello")
	copy(data[chunk-3:], "over the edge")
	copy(data[len(data)-4:], "last")
	if err := os.WriteFile(from, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := copyFile(t.Context(), to, from); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(to)
	if err != nil || !bytes.Equal(got, data) {
		t.Errorf("the copy is different (%v)", err)
	}
	info, err := os.Stat(to)
	if err != nil {
		t.Fatal(err)
	}
	if used := info.Sys().(*syscall.Stat_t).Blocks * 512; used > 64<<10 {
		t.Errorf("it uses %d bytes on the disk", used)
	}
	if info.Mode().Perm() != readable {
		t.Errorf("its mode is %v", info.Mode())
	}
	if err := copyFile(t.Context(), to, from); err == nil {
		t.Error("it wrote over a file")
	}
}

func TestLoadImage(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadImage(dir); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("an empty folder gives %v", err)
	}
	want := Image{Dir: dir, System: "debian-13", Profile: "linux", DiskGB: 10}
	if err := writeJSON(filepath.Join(dir, infoFile), want); err != nil {
		t.Fatal(err)
	}
	if got, err := LoadImage(dir); err != nil || got != want {
		t.Errorf("got %+v and %v", got, err)
	}
	if err := writeJSON(filepath.Join(dir, infoFile), Image{System: "debian-13", Profile: "gone", DiskGB: 10}); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadImage(dir); err == nil {
		t.Error("an unknown profile was taken")
	}
}

func TestBusiest(t *testing.T) {
	used := make([]int, 12)
	used[1], used[4], used[5], used[9], used[11] = busyPages, 500, busyPages-1, 512, 40
	if got := busiest(used); !slices.Equal(got, []uint32{9, 4, 11, 1}) {
		t.Errorf("got %v", got)
	}
	for i := range used {
		used[i] = 512
	}
	if got := busiest(used); len(got) != len(used)/busyShare {
		t.Errorf("copies %d of %d parts", len(got), len(used))
	}
}

func TestEmptyParts(t *testing.T) {
	memory := make([]byte, 4*partSize)
	memory[partSize-1], memory[2*partSize] = 1, 1
	if got, err := emptyParts(bytes.NewReader(memory)); err != nil || !slices.Equal(got, []uint32{1, 3}) {
		t.Errorf("got %v and %v", got, err)
	}
}

func TestCountParts(t *testing.T) {
	const list = `Node 0, zone      DMA      1      1      1      1      1      1      1      1      2      2      1
Node 0, zone   Normal    277    621  12911   7053   4127   2169   1101    577    353      1     56
`
	if got := countParts(list); got != 2+2+1+2*56 {
		t.Errorf("got %d", got)
	}
}
