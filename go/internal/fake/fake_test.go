package fake

import (
	"bytes"
	"context"
	"errors"
	"image/png"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

// recorder keeps the events of a host.
type recorder struct {
	t      *testing.T
	mu     sync.Mutex
	events []protocol.Event
}

func (r *recorder) send(event protocol.Event) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, event)
	return true
}

func (r *recorder) expect(want ...protocol.StateName) {
	r.t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	var got []protocol.StateName
	for _, event := range r.events {
		if state, ok := event.(protocol.State); ok {
			got = append(got, state.State)
		}
	}
	if !slices.Equal(got, want) {
		r.t.Errorf("states are %v, want %v", got, want)
	}
}

func start(t *testing.T, data string) (*host.Host, *recorder) {
	log := slog.New(slog.DiscardHandler)
	h, err := New("test", data, screen.Options{Log: log}, nil, log)
	if err != nil {
		t.Fatal(err)
	}
	r := &recorder{t: t}
	h.Start(r.send)
	t.Cleanup(h.Stop)
	return h, r
}

func open(t *testing.T, h *host.Host, system protocol.SystemID) {
	t.Helper()
	all := systems.Catalog()
	at := slices.IndexFunc(all, func(s protocol.System) bool { return s.ID == system })
	_, err := h.OpenMachine(t.Context(), protocol.OpenParams{
		Machine: "m", System: system, Size: all[at].Sizes[0], Display: protocol.Display{Width: 1280, Height: 800},
		Network: protocol.NetworkPolicy{Mode: protocol.NetworkInternet},
	})
	if err != nil {
		t.Fatal(err)
	}
}

func code(err error) string {
	known := new(protocol.Error)
	if errors.As(err, &known) {
		return known.Code
	}
	return ""
}

func TestInstallAndLaunch(t *testing.T) {
	const (
		starting   = protocol.Starting
		ready      = protocol.Ready
		copying    = protocol.Copying
		installing = protocol.Installing
		opening    = protocol.Opening
	)
	for file, want := range map[string]struct {
		states  []protocol.StateName
		install string
		launch  string
	}{
		"demo.deb":         {[]protocol.StateName{starting, ready, copying, installing, ready, opening, protocol.Opened}, "", ""},
		"slow.deb":         {[]protocol.StateName{starting, ready, copying, installing, ready, opening, protocol.Opened}, "", ""},
		"no-window.deb":    {[]protocol.StateName{starting, ready, copying, installing, ready, opening, protocol.NoWindow}, "", ""},
		"fail-install.exe": {[]protocol.StateName{starting, ready, copying, installing, protocol.Failed}, "installer_failed", ""},
		"wait-install.exe": {[]protocol.StateName{starting, ready, copying, installing, protocol.Failed}, "installer_waiting", ""},
		"store.aab":        {[]protocol.StateName{starting, ready, protocol.Failed}, protocol.CodeNotSupported, ""},
		"crash-later.exe":  {[]protocol.StateName{starting, ready, copying, installing, ready, opening, protocol.Opened, protocol.Failed}, "", ""},
		"fail-launch.exe":  {[]protocol.StateName{starting, ready, copying, installing, ready, opening, protocol.Failed}, "", "app_ended"},
	} {
		t.Run(file, func(t *testing.T) {
			data := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				h, r := start(t, data)
				open(t, h, "debian-13")
				time.Sleep(openTime + time.Millisecond)
				result, err := h.Install(t.Context(), protocol.InstallParams{Machine: "m", File: protocol.FileRef{Name: file}, TimeoutSeconds: 60})
				if code(err) != want.install {
					t.Fatalf("install: %v", err)
				}
				if err == nil {
					target := protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: result.Apps[0].ID}
					_, err = h.Launch(t.Context(), protocol.LaunchParams{Machine: "m", Target: target, TimeoutSeconds: 30})
					if code(err) != want.launch {
						t.Fatalf("launch: %v", err)
					}
					time.Sleep(crashTime + time.Second)
				}
				r.expect(want.states...)
			})
		})
	}
}

func TestInstallByHandAndUninstall(t *testing.T) {
	data := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		h, r := start(t, data)
		open(t, h, "debian-13")
		time.Sleep(openTime + time.Millisecond)
		install := func(mode string) protocol.InstallResult {
			t.Helper()
			result, err := h.Install(t.Context(), protocol.InstallParams{Machine: "m", Mode: mode, File: protocol.FileRef{Name: "demo.deb"}, TimeoutSeconds: 60})
			if err != nil {
				t.Fatal(err)
			}
			return result
		}
		for _, mode := range []string{protocol.InstallManual, protocol.InstallCopy} {
			if result := install(mode); result.Message == "" || len(result.Apps) > 0 {
				t.Errorf("%s gives %+v", mode, result)
			}
		}
		app := install(protocol.InstallQuiet).Apps[0]
		if added, err := h.Apps(t.Context(), protocol.MachineParams{Machine: "m"}); err != nil || len(added.Apps) != 1 || added.Apps[0] != app {
			t.Errorf("added %+v %v", added, err)
		}
		remove := protocol.UninstallParams{Machine: "m", App: app.ID, TimeoutSeconds: 60}
		if _, err := h.Uninstall(t.Context(), remove); err != nil {
			t.Error(err)
		}
		if _, err := h.Uninstall(t.Context(), remove); code(err) != protocol.CodeNotFound {
			t.Errorf("a second time: %v", err)
		}
		const ready, copying, installing = protocol.Ready, protocol.Copying, protocol.Installing
		r.expect(protocol.Starting, ready, copying, installing, ready, copying, ready, copying, installing, ready)
	})
}

func TestStartTimes(t *testing.T) {
	data := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		h, r := start(t, data)
		open(t, h, "android-17-phone")
		time.Sleep(androidTime - time.Millisecond)
		r.expect(protocol.Starting)
		if _, err := h.Exec(t.Context(), protocol.ExecParams{Machine: "m", Command: "ls"}); code(err) != protocol.CodeNotReady {
			t.Errorf("a command ran before the machine was ready: %v", err)
		}
		time.Sleep(2 * time.Millisecond)
		r.expect(protocol.Starting, protocol.Ready)
	})
}

func TestBuildNeedsALicenseAndEndsReady(t *testing.T) {
	data := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		h, _ := start(t, data)
		// A host saves its systems when it starts, and until then they can't be deleted.
		synctest.Wait()
		if _, err := h.DeleteSystem(t.Context(), protocol.SystemParams{System: "windows-11"}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: "windows-11"}); code(err) != "license_needed" {
			t.Errorf("built without a license: %v", err)
		}
		accepted := []protocol.Accepted{{License: "windows", By: "ada", At: protocol.Now()}}
		if _, err := h.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: "windows-11", Accepted: accepted}); err != nil {
			t.Fatal(err)
		}
		expect := func(want string) {
			t.Helper()
			list, err := h.ListSystems(t.Context(), protocol.None{})
			at := slices.IndexFunc(list.Systems, func(s protocol.System) bool { return s.ID == "windows-11" })
			if err != nil || list.Systems[at].State != want {
				t.Errorf("the system is %s: %v", list.Systems[at].State, err)
			}
		}
		time.Sleep(100 * time.Millisecond)
		expect(protocol.SystemBuilding)
		time.Sleep(5 * time.Second)
		expect(protocol.SystemReady)
	})
}

func TestEmptyHostBuildsSlowlyAndFedoraFailsOnce(t *testing.T) {
	data := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		log := slog.New(slog.DiscardHandler)
		h, err := NewEmpty("test", data, screen.Options{Log: log}, nil, log)
		if err != nil {
			t.Fatal(err)
		}
		r := &recorder{t: t}
		h.Start(r.send)
		t.Cleanup(h.Stop)
		find := func(id protocol.SystemID) protocol.System {
			t.Helper()
			list, err := h.ListSystems(t.Context(), protocol.None{})
			at := slices.IndexFunc(list.Systems, func(s protocol.System) bool { return s.ID == id })
			if err != nil || at < 0 {
				t.Fatalf("no system %s: %v", id, err)
			}
			return list.Systems[at]
		}
		build := func(id protocol.SystemID) {
			t.Helper()
			if _, err := h.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: id}); err != nil {
				t.Fatal(err)
			}
		}
		if state := find("debian-13").State; state != protocol.SystemNotBuilt {
			t.Fatalf("an empty host has a system that is %s", state)
		}

		build("debian-13")
		time.Sleep(19 * time.Second)
		if running := find("debian-13").Build; running == nil || !running.Screen || len(running.Plan) != running.Steps {
			t.Errorf("after 19 seconds the build is %+v", running)
		}
		time.Sleep(3 * time.Second)
		if state := find("debian-13").State; state != protocol.SystemReady {
			t.Errorf("after 22 seconds the system is %s", state)
		}

		build("fedora-45")
		time.Sleep(25 * time.Second)
		failed := find("fedora-45")
		if failed.State != protocol.SystemFailed || failed.Error == nil || failed.Error.Code != "install_failed" {
			t.Fatalf("the first build of Fedora is %+v", failed)
		}
		text, err := h.SystemLog(t.Context(), protocol.SystemsLogParams{System: "fedora-45"})
		if err != nil || !strings.Contains(text.Text, failed.Error.Message) {
			t.Errorf("the log does not say why: %q, %v", text.Text, err)
		}
		build("fedora-45")
		time.Sleep(25 * time.Second)
		if state := find("fedora-45").State; state != protocol.SystemReady {
			t.Errorf("the second build of Fedora is %s", state)
		}
	})
}

func TestScreenShowsKeysAndPointer(t *testing.T) {
	for _, system := range systems.Catalog() {
		d := newDisplay(system, protocol.Display{Width: 800, Height: 600}, func(string) {})
		empty := d.picture(0)
		d.input(protocol.KeyInput{Code: protocol.KeyCodes["KeyA"], Down: true})
		d.input(protocol.PointerInput{X: 100, Y: 100})
		if used := d.picture(0); bytes.Equal(empty.Pix, used.Pix) {
			t.Errorf("%s: input does not show", system.ID)
		}
	}
}

func TestScreenshot(t *testing.T) {
	data := t.TempDir()
	h, _ := start(t, data)
	open(t, h, "debian-13")
	taken, err := h.Screenshot(t.Context(), protocol.MachineParams{Machine: "m"})
	for range 100 {
		if code(err) != protocol.CodeNotReady {
			break
		}
		time.Sleep(50 * time.Millisecond)
		taken, err = h.Screenshot(t.Context(), protocol.MachineParams{Machine: "m"})
	}
	if err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(filepath.Join(data, "artifacts", string(taken.Artifact.ID)))
	if err != nil {
		t.Fatal(err)
	}
	picture, err := png.Decode(bytes.NewReader(content))
	if err != nil || picture.Bounds().Dx() != 1280 || taken.Artifact.Size != int64(len(content)) {
		t.Errorf("the screenshot is broken: %v", err)
	}
}

func TestTerminal(t *testing.T) {
	m, err := runner{}.Open(t.Context(), host.Spec{System: systems.Catalog()[1]})
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	code, err := m.Terminal(context.Background(), host.Terminal{In: strings.NewReader("echx\x7fo hello\rexit\r"), Out: &out})
	if err != nil || code != 0 || !strings.Contains(out.String(), "\r\nhello\r\n") {
		t.Errorf("the terminal ended with %d, %v: %q", code, err, out.String())
	}
	if _, err := m.Terminal(context.Background(), host.Terminal{In: strings.NewReader("ls"), Out: io.Discard}); err == nil {
		t.Error("a terminal without a person goes on")
	}
}

func TestLookWaitAndRead(t *testing.T) {
	data := t.TempDir()
	h, _ := start(t, data)
	open(t, h, "debian-13")
	machine := protocol.MachineParams{Machine: "m"}
	seen, err := h.Look(t.Context(), protocol.LookParams{Machine: "m", MaxEdge: 640})
	for range 100 {
		if code(err) != protocol.CodeNotReady {
			break
		}
		time.Sleep(50 * time.Millisecond)
		seen, err = h.Look(t.Context(), protocol.LookParams{Machine: "m", MaxEdge: 640})
	}
	if err != nil {
		t.Fatal(err)
	}
	picture, err := png.Decode(bytes.NewReader(seen.Image))
	if err != nil || picture.Bounds().Dx() != 640 || seen.ImageHeight != 400 || seen.Width != 1280 || seen.Height != 800 {
		t.Fatalf("the look is wrong: %v, %dx%d of %dx%d", err, seen.ImageWidth, seen.ImageHeight, seen.Width, seen.Height)
	}
	result, err := h.Install(t.Context(), protocol.InstallParams{Machine: "m", File: protocol.FileRef{Name: "demo.deb"}, TimeoutSeconds: 60})
	if err != nil {
		t.Fatal(err)
	}
	// A wait for any new window sees the one that comes while it waits.
	waited := make(chan protocol.WaitResult, 1)
	go func() {
		got, err := h.Wait(t.Context(), protocol.WaitParams{Machine: "m", Until: protocol.UntilWindow, TimeoutSeconds: 30})
		if err != nil {
			t.Error(err)
		}
		waited <- got
	}()
	time.Sleep(time.Second)
	target := protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: result.Apps[0].ID}
	if _, err := h.Launch(t.Context(), protocol.LaunchParams{Machine: "m", Target: target, TimeoutSeconds: 30}); err != nil {
		t.Fatal(err)
	}
	if got := <-waited; !got.Happened || got.Window.Title != "demo" {
		t.Fatalf("the window was not seen: %+v", got)
	}
	windows, err := h.Windows(t.Context(), machine)
	if err != nil || len(windows.Windows) != 1 || windows.Windows[0].Title != "demo" {
		t.Fatalf("windows: %v %+v", err, windows)
	}
	none, err := h.Wait(t.Context(), protocol.WaitParams{Machine: "m", Until: protocol.UntilWindow, Title: "nothing", TimeoutSeconds: 1})
	if err != nil || none.Happened {
		t.Fatalf("saw a window that is not there: %v %+v", err, none)
	}
	// The clock is all that changes, so the screen counts as still.
	still, err := h.Wait(t.Context(), protocol.WaitParams{Machine: "m", Until: protocol.UntilStill, TimeoutSeconds: 10})
	if err != nil || !still.Happened {
		t.Fatalf("the screen never got still: %v", err)
	}
	read, err := h.Elements(t.Context(), machine)
	if err != nil || !slices.ContainsFunc(read.Elements, func(one protocol.Element) bool { return one.Role == "button" && one.Name == "OK" }) {
		t.Fatalf("elements: %v %+v", err, read)
	}
	x, y, to := 100, 100, 300
	if _, err := h.Input(t.Context(), protocol.InputParams{Machine: "m", Events: []protocol.InputEvent{
		{Type: protocol.InputDrag, X: &x, Y: &y, ToX: &to, ToY: &y, Button: "left"},
		{Type: protocol.InputClick, X: &x, Y: &y, Button: "left", Count: 1, HoldMs: 100},
	}}); err != nil {
		t.Fatal(err)
	}
	_, err = h.Input(t.Context(), protocol.InputParams{Machine: "m", Events: []protocol.InputEvent{{Type: protocol.InputButton, Name: "back"}}})
	if code(err) != protocol.CodeNotSupported {
		t.Fatalf("a computer has no back button: %v", err)
	}
}
