package fake

import (
	"bytes"
	"errors"
	"image/png"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// recorder keeps the events of a host and checks every state it reports.
type recorder struct {
	t      *testing.T
	mu     sync.Mutex
	events []protocol.Event
}

func (r *recorder) send(event protocol.Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, event)
	if state, ok := event.(protocol.State); ok {
		if err := state.Check(); err != nil {
			r.t.Error(err)
		}
	}
}

func (r *recorder) states() []protocol.StateName {
	r.mu.Lock()
	defer r.mu.Unlock()
	var names []protocol.StateName
	for _, event := range r.events {
		if state, ok := event.(protocol.State); ok {
			names = append(names, state.State)
		}
	}
	return names
}

func (r *recorder) expect(want ...protocol.StateName) {
	r.t.Helper()
	if got := r.states(); !slices.Equal(got, want) {
		r.t.Errorf("states are %v, want %v", got, want)
	}
}

func start(t *testing.T) (*Host, *recorder) {
	h := New("test", screen.Options{})
	r := &recorder{t: t}
	h.Start(t.Context(), r.send)
	return h, r
}

func open(t *testing.T, h *Host, system protocol.SystemID, limits protocol.Limits) {
	t.Helper()
	_, err := h.OpenMachine(t.Context(), protocol.OpenParams{
		Machine: "m", System: system, Size: protocol.MachineSize{CPUs: 2, MemoryMb: 2048},
		Display: protocol.Display{Width: 1280, Height: 800}, Limits: limits,
	})
	if err != nil {
		t.Fatal(err)
	}
}

func code(err error) string {
	var known *protocol.Error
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
		"fail-launch.exe":  {[]protocol.StateName{starting, ready, copying, installing, ready, opening, protocol.Failed}, "", "app_ended"},
	} {
		t.Run(file, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, r := start(t)
				open(t, h, "debian-13", protocol.Limits{})
				time.Sleep(openTime + time.Millisecond)
				result, err := h.Install(t.Context(), protocol.InstallParams{Machine: "m", File: protocol.FileRef{Name: file}})
				if code(err) != want.install {
					t.Fatalf("install: %v", err)
				}
				if err == nil {
					target := protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: result.Apps[0].ID}
					_, err = h.Launch(t.Context(), protocol.LaunchParams{Machine: "m", Target: target})
					if code(err) != want.launch {
						t.Fatalf("launch: %v", err)
					}
				}
				r.expect(want.states...)
			})
		})
	}
}

func TestStartTimes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, r := start(t)
		open(t, h, "android-17-phone", protocol.Limits{})
		time.Sleep(androidTime - time.Millisecond)
		r.expect(protocol.Starting)
		if _, err := h.Exec(t.Context(), protocol.ExecParams{Machine: "m", Command: "ls"}); code(err) != protocol.CodeNotReady {
			t.Errorf("a command ran before the machine was ready: %v", err)
		}
		time.Sleep(2 * time.Millisecond)
		r.expect(protocol.Starting, protocol.Ready)
	})
}

func TestWipeInTheMiddleOfAnInstall(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, r := start(t)
		open(t, h, "debian-13", protocol.Limits{})
		time.Sleep(openTime + time.Millisecond)
		ended := make(chan error)
		go func() {
			_, err := h.Install(t.Context(), protocol.InstallParams{Machine: "m", File: protocol.FileRef{Name: "slow.deb"}})
			ended <- err
		}()
		time.Sleep(10 * time.Millisecond)
		wiped, err := h.WipeMachine(t.Context(), protocol.MachineParams{Machine: "m"})
		if err != nil || wiped.Run != 2 {
			t.Errorf("wipe: %+v, %v", wiped, err)
		}
		if err := <-ended; code(err) != protocol.CodeCancelled {
			t.Errorf("the install went on: %v", err)
		}
		time.Sleep(openTime + time.Millisecond)
		r.expect(protocol.Starting, protocol.Ready, protocol.Copying, protocol.Closing, protocol.Closed, protocol.Starting, protocol.Ready)
		files, err := h.ListFiles(t.Context(), protocol.ListFilesParams{Machine: "m"})
		if err != nil || len(files.Files) != 0 {
			t.Errorf("something is left after a wipe: %+v, %v", files, err)
		}
	})
}

func TestLimits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, r := start(t)
		open(t, h, "debian-13", protocol.Limits{IdleSeconds: 600})
		time.Sleep(5 * time.Minute)
		if _, err := h.Exec(t.Context(), protocol.ExecParams{Machine: "m", Command: "ls"}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(7 * time.Minute)
		r.expect(protocol.Starting, protocol.Ready)
		time.Sleep(4 * time.Minute)
		r.expect(protocol.Starting, protocol.Ready, protocol.Closing, protocol.Closed)
		r.mu.Lock()
		defer r.mu.Unlock()
		warnings := 0
		for _, event := range r.events {
			if _, ok := event.(protocol.ClosingSoon); ok {
				warnings++
			}
		}
		if warnings != 1 {
			t.Errorf("%d warnings before closing", warnings)
		}
	})
}

func TestBuildNeedsALicenseAndEndsReady(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, _ := start(t)
		windows := protocol.SystemParams{System: "windows-11"}
		if _, err := h.DeleteSystem(t.Context(), windows); err != nil {
			t.Fatal(err)
		}
		if _, err := h.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: "windows-11"}); code(err) != "license_needed" {
			t.Errorf("built without a license: %v", err)
		}
		accepted := []protocol.Accepted{{License: "windows", By: "ada", At: protocol.Now()}}
		if _, err := h.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: "windows-11", Accepted: accepted}); err != nil {
			t.Fatal(err)
		}
		state := func() string {
			h.mu.Lock()
			defer h.mu.Unlock()
			return h.system("windows-11").State
		}
		time.Sleep(100 * time.Millisecond)
		if got := state(); got != protocol.SystemBuilding {
			t.Errorf("the system is %s", got)
		}
		time.Sleep(5 * time.Second)
		if got := state(); got != protocol.SystemReady {
			t.Errorf("the system is %s", got)
		}
	})
}

func TestScreenShowsKeysAndPointer(t *testing.T) {
	for _, system := range New("test", screen.Options{}).systems {
		d := newDisplay(system, protocol.Display{Width: 800, Height: 600}, screen.Options{}, func() {}, func(string) {})
		empty := d.picture(0)
		d.input(protocol.KeyInput{Code: protocol.KeyCodes["KeyA"], Down: true})
		d.input(protocol.PointerInput{X: 100, Y: 100})
		if used := d.picture(0); bytes.Equal(empty.Pix, used.Pix) {
			t.Errorf("%s: input does not show", system.ID)
		}
	}
}

func TestScreenshot(t *testing.T) {
	h, _ := start(t)
	open(t, h, "debian-13", protocol.Limits{})
	time.Sleep(openTime + 50*time.Millisecond)
	taken, err := h.Screenshot(t.Context(), protocol.MachineParams{Machine: "m"})
	if err != nil {
		t.Fatal(err)
	}
	picture, err := png.Decode(bytes.NewReader(h.artifacts[0].content))
	if err != nil || picture.Bounds().Dx() != 1280 || taken.Artifact.Size == 0 {
		t.Errorf("the screenshot is broken: %v", err)
	}
	if _, err := h.CloseMachine(t.Context(), protocol.MachineParams{Machine: "m"}); err != nil {
		t.Error(err)
	}
}
