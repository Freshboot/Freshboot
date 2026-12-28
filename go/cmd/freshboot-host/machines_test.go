//go:build linux

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image/png"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/desktop"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

// These tests run the real program with real machines. scripts/test-host.sh
// sets all of this up.
//
//	FRESHBOOT_TEST_BIN    folder with freshboot-host and the helper for Linux
//	FRESHBOOT_TEST_QEMU   folder of our QEMU
//	FRESHBOOT_TEST_DISK   Debian cloud image, with the usual kernel
//	FRESHBOOT_TEST_SEED   CD image made from testdata/seed with the helper
//	FRESHBOOT_TEST_DATA   data folder. The system in it is used when there is one
//	FRESHBOOT_TEST_OPENS  how many to open in a row
//	FRESHBOOT_TEST_P95    the most the slow ones may take, in ms
//	FRESHBOOT_TEST_PROGRAMS  folder made by e2e/apps/programs/build.sh
const testSystem protocol.SystemID = "test-linux"

var testSize = protocol.MachineSize{CPUs: 2, MemoryMb: 1024}

// TestMain lets a copy of this program become QEMU, like the real one does.
func TestMain(m *testing.M) {
	started()
	os.Exit(m.Run())
}

func setting(name string, otherwise int) int {
	if n, err := strconv.Atoi(os.Getenv("FRESHBOOT_TEST_" + name)); err == nil {
		return n
	}
	return otherwise
}

func TestMachines(t *testing.T) {
	data := os.Getenv("FRESHBOOT_TEST_DATA")
	if data == "" {
		t.Skip("needs scripts/test-host.sh")
	}
	buildSystem(t, data)
	t.Run("one machine", func(t *testing.T) { oneMachine(t, data) })
	t.Run("apps", func(t *testing.T) { realApps(t, data) })
	t.Run("two copies", func(t *testing.T) { twoCopies(t, data) })
	t.Run("too many", func(t *testing.T) { tooMany(t, data) })
	t.Run("the server restarts", func(t *testing.T) { serverRestarts(t, data) })
	t.Run("the host is killed", func(t *testing.T) { killed(t, data) })
	t.Run("the host is stopped", func(t *testing.T) { stopped(t, data) })
	t.Run("a restart inside", func(t *testing.T) { restartInside(t, data) })
	t.Run("fast", func(t *testing.T) { fast(t, data) })
}

// buildSystem makes the test system and saves it.
func buildSystem(t *testing.T, data string) {
	started := time.Now()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	store := systems.NewStore(data)
	runner, err := desktop.New(t.Context(), desktop.Config{
		Qemu: os.Getenv("FRESHBOOT_TEST_QEMU"), Data: data, Systems: store, Helpers: os.Getenv("FRESHBOOT_TEST_BIN"), Log: log,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer runner.Close()
	system := protocol.System{
		ID: testSystem, Name: "Test Linux", Family: protocol.Linux, Version: "13", Form: protocol.Desktop,
		State: protocol.SystemReady, Sizes: []protocol.MachineSize{testSize}, Licenses: []protocol.ID{},
	}
	if _, done, err := store.Use(testSystem); err == nil {
		done()
	} else {
		dir := filepath.Join(data, "systems", string(testSystem), "test")
		if err := os.RemoveAll(dir); err != nil {
			t.Fatal(err)
		}
		install(t, runner.Engine(), dir)
		if err := store.Put(system, "test"); err != nil {
			t.Fatal(err)
		}
		t.Logf("installed the system in %v", time.Since(started).Round(time.Second))
	}
	if err := runner.Prepare(t.Context(), system, testSize); err != nil {
		_, _ = store.Delete(system)
		t.Fatal(err)
	}
	t.Logf("the system was ready after %v", time.Since(started).Round(time.Second))
}

func install(t *testing.T, engine *vm.Engine, dir string) {
	image, err := engine.Create(t.Context(), vm.Image{Dir: dir, System: testSystem, Profile: "linux", DiskGB: 10}, os.Getenv("FRESHBOOT_TEST_DISK"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := engine.Build(t.Context(), image, vm.Spec{
		Machine: "build", Size: protocol.MachineSize{CPUs: 4, MemoryMb: 2048}, Display: protocol.Display{Width: 1280, Height: 800},
		Media: []string{os.Getenv("FRESHBOOT_TEST_SEED")},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = v.Close() }()
	link, err := netwall.New().Attach(v.Network(), protocol.NetworkPolicy{Mode: protocol.NetworkInternet}, func(protocol.Connection) {})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = link.Close() }()
	select {
	case <-v.Done():
		if !errors.Is(v.Err(), vm.ErrOff) {
			t.Fatal(v.Err())
		}
	case <-time.After(10 * time.Minute):
		t.Fatal("the system did not install in time")
	}
}

// left lists what machines left behind on this computer.
func left(t *testing.T, data string) []string {
	t.Helper()
	var all []string
	folders, err := os.ReadDir(filepath.Join(data, "machines"))
	if err != nil {
		t.Fatal(err)
	}
	for _, folder := range folders {
		all = append(all, "folder "+folder.Name())
	}
	processes, _ := filepath.Glob("/proc/[0-9]*")
	for _, process := range processes {
		command, _ := os.ReadFile(process + "/cmdline")
		program, _, _ := strings.Cut(string(command), "\x00")
		if strings.Contains(program, "qemu-system") || strings.HasSuffix(program, "ffmpeg") {
			all = append(all, "process "+strings.ReplaceAll(string(command[:min(len(command), 200)]), "\x00", " "))
		}
	}
	return all
}

func nothingLeft(t *testing.T, data string) {
	t.Helper()
	var all []string
	for range 100 {
		if all = left(t, data); len(all) == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("still there: %q", all)
}

// eventually asks again until a command prints what it should.
func (s *server) eventually(machine protocol.ID, as, command, wanted string) {
	s.Helper()
	got := ""
	for range 100 {
		if got = s.execAs(machine, as, command); got == wanted {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	shot := must[protocol.ArtifactResult](s, "machine.screenshot", protocol.MachineParams{Machine: machine}).Artifact
	var start int64
	picture := filepath.Join(os.TempDir(), "freshboot-test.png")
	_ = os.WriteFile(picture, s.fetch(protocol.StreamTarget{Kind: protocol.StreamArtifact, Artifact: shot.ID, Offset: &start}), 0o600)
	s.Fatalf("%q gives %q and not %q, see %s", command, got, wanted, picture)
}

func oneMachine(t *testing.T, data string) {
	s := newServer(t)
	hello := s.run(data)
	for _, check := range hello.Checks {
		if check.Status == protocol.CheckError {
			t.Errorf("a check failed: %+v", check)
		}
	}
	state := s.ready("one")
	if state.Timing == nil || state.Timing.Parts["identity"] == 0 || state.Timing.Parts["screen"] == 0 {
		t.Errorf("the times are %+v", state.Timing)
	}

	// The picture, as a screenshot and as a viewer sees it.
	shot := must[protocol.ArtifactResult](s, "machine.screenshot", protocol.MachineParams{Machine: "one"}).Artifact
	var start int64
	picture, err := png.Decode(bytes.NewReader(s.fetch(protocol.StreamTarget{Kind: protocol.StreamArtifact, Artifact: shot.ID, Offset: &start})))
	if err != nil {
		t.Fatal(err)
	}
	colors := map[any]bool{}
	for y := range picture.Bounds().Dy() {
		for x := range picture.Bounds().Dx() {
			colors[picture.At(x, y)] = true
		}
	}
	if picture.Bounds().Dx() != 1280 || picture.Bounds().Dy() != 800 || len(colors) < 3 {
		// Sometimes the terminal is not there. This tells why.
		why := s.execAs("one", protocol.AsAdmin, "cat /home/user/terminal.log; ps ax | grep -v ']$'; dmesg | grep -i 'killed\\|segfault' || true")
		t.Errorf("the picture is %v with %d colors\n%s", picture.Bounds(), len(colors), why)
	}
	must[protocol.None](s, "artifact.delete", protocol.ArtifactParams{Artifact: shot.ID})
	look(s, "one")

	// Typed into the terminal on the screen, read back through the helper.
	// The window gets the keys a moment after the click, so it may need a second try.
	x, y := 200, 200
	const typed = "cat /tmp/typed 2>/dev/null || true"
	for range 5 {
		must[protocol.None](s, "machine.input", protocol.InputParams{Machine: "one", Events: []protocol.InputEvent{
			{Type: "click", X: &x, Y: &y, Button: "left", Count: 1}, {Type: "key", Key: "Enter", Action: "press"},
			{Type: "text", Text: "echo Hello from the keyboard > /tmp/typed"}, {Type: "key", Key: "Enter", Action: "press"},
		}})
		time.Sleep(200 * time.Millisecond)
		if s.exec("one", typed) != "" {
			break
		}
	}
	s.eventually("one", protocol.AsAdmin, typed, "Hello from the keyboard")
	// No key types these, so the helper does.
	must[protocol.None](s, "machine.input", protocol.InputParams{Machine: "one", Events: []protocol.InputEvent{
		{Type: "text", Text: "echo Grüße 日本 😀 > /tmp/typed"}, {Type: "key", Key: "Enter", Action: "press"},
	}})
	s.eventually("one", protocol.AsAdmin, typed, "Grüße 日本 😀")

	// A file goes in and comes out again.
	content := bytes.Repeat([]byte("Freshboot\n"), 300_000)
	hash := sha256.Sum256(content)
	s.mu.Lock()
	s.files["app"] = content
	s.mu.Unlock()
	put := must[protocol.PutFileResult](s, "machine.put_file", protocol.PutFileParams{
		Machine: "one", Folder: protocol.FolderDesktop,
		File: protocol.FileRef{Name: "my app.txt", Size: int64(len(content)), SHA256: hex.EncodeToString(hash[:]), Path: protocol.FilesPath + "app"},
	})
	if got := s.fetch(protocol.StreamTarget{Kind: protocol.StreamFile, Machine: "one", Path: put.Path}); !bytes.Equal(got, content) {
		t.Errorf("%s came back with %d bytes", put.Path, len(got))
	}
	shell(s, "one")

	// An app that really shows a window.
	seen := must[protocol.LaunchResult](s, "machine.launch", protocol.LaunchParams{
		Machine: "one", Target: protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: "/usr/bin/xterm"}, TimeoutSeconds: 10,
	})
	if seen.Outcome != protocol.Opened {
		t.Errorf("the app is %s", seen.Outcome)
	}

	// A wipe gives a machine that never saw any of this.
	name := s.exec("one", "hostname")
	if run := must[protocol.WipeResult](s, "machine.wipe", protocol.MachineParams{Machine: "one"}); run.Run != 2 {
		t.Errorf("the new run is %d", run.Run)
	}
	s.until("one", 2, protocol.Ready)
	if got := s.exec("one", "ls /tmp/typed '"+put.Path+"' 2>/dev/null; hostname"); got == name || strings.Contains(got, "\n") {
		t.Errorf("after the wipe there is %q, and the name was %q", got, name)
	}
	s.close("one")
	s.until("one", 2, protocol.Closed)
	nothingLeft(t, data)
}

// look opens the screen like a browser does and waits for a picture.
func look(s *server, machine protocol.ID) {
	s.Helper()
	conn := s.stream(protocol.StreamTarget{Kind: protocol.StreamScreen, Machine: machine})
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	start, _ := protocol.Encode(protocol.ViewerControl{Type: "start", Modes: []string{"tiles"}})
	if err := conn.Write(ctx, websocket.MessageBinary, append([]byte{protocol.FrameViewer}, start...)); err != nil {
		s.Fatal(err)
	}
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			s.Fatalf("no picture came: %v", err)
		}
		if data[0] == protocol.FrameTiles && len(data) > 1000 {
			return
		}
	}
}

// shell uses the terminal of the web page.
func shell(s *server, machine protocol.ID) {
	s.Helper()
	conn := s.stream(protocol.StreamTarget{Kind: protocol.StreamTerminal, Machine: machine, As: protocol.AsUser, Cols: 100, Rows: 30})
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageBinary, []byte("stty size; exit 7\r")); err != nil {
		s.Fatal(err)
	}
	var out []byte
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			s.Fatalf("the terminal broke: %v after %q", err, out)
		}
		if kind == websocket.MessageBinary {
			out = append(out, data...)
			continue
		}
		var end protocol.TerminalMessage
		if err := protocol.Decode(data, &end); err != nil || end.ExitCode == nil || *end.ExitCode != 7 || !bytes.Contains(out, []byte("30 100")) {
			s.Errorf("the terminal ended with %s after %q", data, out)
		}
		return
	}
}

func twoCopies(t *testing.T, data string) {
	s := newServer(t)
	s.run(data)
	s.open("left", nil)
	s.open("right", func(params *protocol.OpenParams) {
		params.TimeZone = "Asia/Tokyo"
		params.Display = protocol.Display{Width: 1600, Height: 900}
	})
	const facts = "hostname; cat /etc/machine-id; head -c 16 /dev/urandom | base64; cat /proc/sys/kernel/random/uuid; date +%Z; date +%s"
	names := []string{"name", "machine id", "random data", "random id", "time zone"}
	var both [2][]string
	for i, machine := range []protocol.ID{"left", "right"} {
		s.until(machine, 1, protocol.Ready)
		before := time.Now().Unix()
		both[i] = strings.Split(s.exec(machine, facts), "\n")
		if len(both[i]) != 6 {
			t.Fatalf("got %q", both[i])
		}
		if clock, _ := strconv.ParseInt(both[i][5], 10, 64); clock < before-1 || clock > time.Now().Unix()+1 {
			t.Errorf("the clock of %s says %d at %d", machine, clock, before)
		}
	}
	for i, name := range names {
		if both[0][i] == both[1][i] {
			t.Errorf("both have the %s %q", name, both[0][i])
		}
	}
	if !strings.HasPrefix(both[0][0], "FB-") || both[0][4] != "CST" && both[0][4] != "CDT" || both[1][4] != "JST" {
		t.Errorf("got %q", both)
	}
	const mode = "xrandr | grep -o 'current [0-9]* x [0-9]*'"
	s.eventually("right", protocol.AsUser, mode, "current 1600 x 900")
	s.eventually("left", protocol.AsUser, mode, "current 1280 x 800")
}

func tooMany(t *testing.T, data string) {
	s := newServer(t)
	s.run(data, "--memory", "2700") // Room for two.
	machines := []protocol.ID{"a", "b", "c", "d"}
	for _, machine := range machines {
		s.open(machine, nil)
	}
	s.until("a", 1, protocol.Ready)
	s.until("b", 1, protocol.Ready)
	for place, machine := range machines[2:] {
		states := s.heard(machine, 1)
		if now := states[len(states)-1]; now.State != protocol.Queued || now.Place != place+1 || now.Reason != "no_memory" || now.Message == "" {
			t.Errorf("%s is %+v", machine, now)
		}
	}
	s.close("a")
	s.until("c", 1, protocol.Ready)
	s.close("b")
	s.until("d", 1, protocol.Ready)
}

func serverRestarts(t *testing.T, data string) {
	s := newServer(t)
	s.run(data, "--server-lost-after", "4s")
	s.ready("one")
	s.exec("one", "touch /run/still-here")
	s.disconnect()
	s.hello()
	list := must[protocol.MachineListResult](s, "machine.list", protocol.None{})
	if len(list.Machines) != 1 || len(list.Machines[0].States) < 2 {
		t.Fatalf("after the server came back there is %+v", list)
	}
	s.exec("one", "ls /run/still-here")

	// Now it stays away for too long.
	s.away(6 * time.Second)
	s.hello()
	list = must[protocol.MachineListResult](s, "machine.list", protocol.None{})
	if len(list.Machines) != 1 {
		t.Fatalf("after a long time there is %+v", list)
	}
	states := list.Machines[0].States
	if end := states[len(states)-1]; end.State != protocol.Closed || states[len(states)-2].Reason != protocol.CloseServerLost {
		t.Errorf("the machine ended with %+v", states)
	}
	nothingLeft(t, data)
}

func killed(t *testing.T, data string) {
	s := newServer(t)
	s.run(data)
	_, noVideo := exec.LookPath("ffmpeg")
	s.open("one", func(params *protocol.OpenParams) { params.Record = noVideo == nil })
	s.until("one", 1, protocol.Ready)
	s.ready("two")
	s.exec("one", "head -c 100000000 /dev/urandom > /var/tmp/data; sync")
	time.Sleep(2 * time.Second) // Something to record.
	if len(left(t, data)) < 4 {
		t.Errorf("only %q runs", left(t, data))
	}
	s.kill()
	time.Sleep(time.Second)
	for _, one := range left(t, data) {
		if strings.HasPrefix(one, "process") {
			t.Errorf("without the host there is still %s", one)
		}
	}
	s.run(data)
	nothingLeft(t, data)
	if list := must[protocol.MachineListResult](s, "machine.list", protocol.None{}); len(list.Machines) != 0 {
		t.Errorf("after the new start there is %+v", list)
	}
	if noVideo == nil {
		kept := must[protocol.ArtifactListResult](s, "artifact.list", protocol.None{}).Artifacts
		at := slices.IndexFunc(kept, func(one protocol.Artifact) bool { return one.Kind == protocol.ArtifactRecording })
		if at < 0 || kept[at].Size == 0 || !kept[at].Incomplete {
			t.Fatalf("the recording is gone or says it is whole, there is %+v", kept)
		}
		must[protocol.None](s, "artifact.delete", protocol.ArtifactParams{Artifact: kept[at].ID})
	}
	s.ready("three")
}

func stopped(t *testing.T, data string) {
	s := newServer(t)
	s.run(data)
	s.ready("one")
	if err := s.program.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	s.until("one", 1, protocol.Closed)
	select {
	case <-s.ended:
	case <-time.After(10 * time.Second):
		t.Fatal("the program did not end")
	}
	if code := s.program.ProcessState.ExitCode(); code != 0 {
		t.Errorf("the program ended with %d", code)
	}
	nothingLeft(t, data)
}

// restartInside restarts the system in a machine, like an installer may do.
func restartInside(t *testing.T, data string) {
	s := newServer(t)
	s.run(data)
	s.ready("one")
	const boot = "; cat /proc/sys/kernel/random/boot_id"
	name, before, _ := strings.Cut(s.exec("one", "touch /var/tmp/kept; hostname"+boot), "\n")
	turn := func(command string) { // The answer may not make it out.
		_, _ = request[protocol.ExecResult](s, "machine.exec", protocol.ExecParams{
			Machine: "one", As: protocol.AsAdmin, TimeoutSeconds: 20, Command: command,
		})
	}
	// Twice --force, or the shutdown can wait 90 s for startx and login of the
	// test desktop, which ignore being asked to end. The disk is still synced.
	turn("systemctl reboot --force --force")
	wanted := name + "\n/var/tmp/kept\n"
	got := ""
	for end := time.Now().Add(3 * patience); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
		result, err := request[protocol.ExecResult](s, "machine.exec", protocol.ExecParams{
			Machine: "one", As: protocol.AsAdmin, TimeoutSeconds: 5, Command: "hostname; ls /var/tmp/kept" + boot,
		})
		// The old system answers until it is down, and on the way down it can
		// answer with only a part or nothing. All three lines say it is up.
		if err == nil && strings.Count(result.Stdout, "\n") == 3 && !strings.Contains(result.Stdout, before) {
			got = result.Stdout
			break
		}
	}
	if !strings.HasPrefix(got, wanted) {
		t.Errorf("after the restart there is %q", got)
	}
	turn("systemctl poweroff --force --force")
	if s.until("one", 1, protocol.Closed); !slices.ContainsFunc(s.heard("one", 1), func(state protocol.State) bool {
		return state.State == protocol.Closing && state.Reason == protocol.CloseTurnedOff
	}) {
		t.Errorf("turning it off gives %+v", s.heard("one", 1))
	}
	nothingLeft(t, data)
}

// p95 is the time that 95 of 100 stay under. The times are sorted.
func p95(all []int64) int64 { return all[(len(all)*95+99)/100-1] }

func fast(t *testing.T, data string) {
	s := newServer(t)
	s.run(data)
	times := map[string][]int64{}
	for i := range setting("OPENS", 10) {
		machine := protocol.ID(fmt.Sprintf("fast-%d", i))
		timing := s.ready(machine).Timing
		times["total"] = append(times["total"], timing.TotalMs)
		for part, took := range timing.Parts {
			times[part] = append(times[part], took)
		}
		if i < 5 {
			// Not a part of opening: how fast new memory is afterwards. Slow on some servers that are virtual machines.
			began := time.Now()
			s.exec(machine, "head -c 16M /dev/zero > /dev/shm/new")
			times["16 MB"] = append(times["16 MB"], time.Since(began).Milliseconds())
		}
		s.close(machine)
		s.until(machine, 1, protocol.Closed)
	}
	for part, all := range times {
		slices.Sort(all)
		t.Logf("%-8s half %4d ms | p95 %4d ms | slowest %4d ms", part, all[len(all)/2], p95(all), all[len(all)-1])
	}
	if took, most := p95(times["total"]), int64(setting("P95", 1000)); took > most {
		t.Errorf("p95 is %d ms and may be %d ms", took, most)
	}
	nothingLeft(t, data)
}
