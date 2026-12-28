package host

import (
	"context"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

var setupFile = protocol.FileRef{Name: "setup.deb", SHA256: "aa", Path: "/first"}

func TestInstallTakesTheFileThatWasCopiedEarly(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a", func(p *protocol.OpenParams) {
			p.File = &protocol.PutFirst{File: setupFile, Folder: protocol.FolderDownloads}
		})
		time.Sleep(time.Second)
		install := protocol.InstallParams{Machine: "a", Mode: protocol.InstallQuiet, TimeoutSeconds: 60, File: setupFile}
		// The server gives every request its own address of the file.
		install.File.Path = "/second"
		for range 2 {
			if _, err := l.Install(t.Context(), install); err != nil {
				t.Fatal(err)
			}
		}
		// The second time the first copy may be changed or gone.
		if got, want := l.of("a").puts, []string{"downloads/setup.deb", "downloads/setup.deb"}; !slices.Equal(got, want) {
			t.Errorf("copied %v, want %v", got, want)
		}
		l.expect("a", "starting, ready, copying, installing, ready, copying, installing, ready")
	})
}

func TestInstallPutsAFileForAPersonOnTheDesktop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a", func(p *protocol.OpenParams) {
			p.File = &protocol.PutFirst{File: setupFile, Folder: protocol.FolderDownloads}
		})
		time.Sleep(time.Second)
		_, err := l.Install(t.Context(), protocol.InstallParams{Machine: "a", Mode: protocol.InstallCopy, TimeoutSeconds: 60, File: setupFile})
		if err != nil {
			t.Fatal(err)
		}
		if got := l.of("a").puts; !slices.Equal(got, []string{"downloads/setup.deb", "desktop/setup.deb"}) {
			t.Errorf("copied %v", got)
		}
		// Nothing was installed, so nothing says so.
		l.expect("a", "starting, ready, copying, ready")
		told := slices.ContainsFunc(l.heard(), func(event protocol.Event) bool {
			state, ok := event.(protocol.State)
			return ok && state.Message == "The file is on the desktop"
		})
		if !told {
			t.Error("nobody is told where the file is")
		}
	})
}

func TestInstallRefusesAWrongFileBeforeCopying(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		l.of("a").refuse = protocol.Errorf(protocol.CodeNotSupported, "This is for Windows")
		if _, err := l.Install(t.Context(), protocol.InstallParams{Machine: "a", File: setupFile}); code(err) != protocol.CodeNotSupported {
			t.Error(err)
		}
		if len(l.of("a").puts) > 0 {
			t.Error("the file was copied")
		}
		l.expect("a", "starting, ready, failed "+protocol.CodeNotSupported)
	})
}

func TestAnAppIsWatchedAfterItOpened(t *testing.T) {
	window := &protocol.Window{Title: "App", Program: "app"}
	crash := func(ctx context.Context, _ func(protocol.Window)) error {
		select {
		case <-time.After(10 * time.Minute):
			return &protocol.Error{Code: "app_crashed", Message: "It crashed", Details: []string{"signal 11"}}
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		launch := func(id protocol.ID, seen Seen) {
			t.Helper()
			l.start(id)
			time.Sleep(time.Second)
			l.of(id).seen = seen
			if _, err := l.Launch(t.Context(), protocol.LaunchParams{Machine: id, TimeoutSeconds: 60}); err != nil {
				t.Fatal(err)
			}
		}
		launch("crash", Seen{Outcome: protocol.Opened, Window: window, After: crash})
		launch("late", Seen{Outcome: protocol.NoWindow, Message: "No window yet", After: func(_ context.Context, opened func(protocol.Window)) error {
			time.Sleep(time.Minute)
			opened(*window)
			return nil
		}})
		launch("removed", Seen{Outcome: protocol.Opened, Window: window, After: crash})
		if _, err := l.Uninstall(t.Context(), protocol.UninstallParams{Machine: "removed", TimeoutSeconds: 60}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(11 * time.Minute)
		const opened = "starting, ready, opening, "
		l.expect("crash", opened+"opened, failed app_crashed")
		l.expect("late", opened+"no_window, opened")
		l.expect("removed", opened+"opened, ready")
		for _, event := range l.heard() {
			if state, ok := event.(protocol.State); ok && state.State == protocol.Failed {
				if state.Step != protocol.StepRunning || !*state.Usable || !slices.Equal(state.Details, []string{"signal 11"}) {
					t.Errorf("the failure is %+v", state)
				}
			}
		}
		// The logs of a failure are kept while the machine still has them.
		kept := l.artifacts.list()
		if !slices.ContainsFunc(kept, func(one protocol.Artifact) bool { return one.Machine == "crash" && one.Kind == protocol.ArtifactLog }) {
			t.Error("no log was kept with the failure")
		}
	})
}

func TestClosingRightAfterAnAppOpenedKeepsItsPicture(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		l.of("a").seen = Seen{Outcome: protocol.Opened, Window: &protocol.Window{Title: "App", Program: "app"}}
		if _, err := l.Launch(t.Context(), protocol.LaunchParams{Machine: "a", TimeoutSeconds: 60}); err != nil {
			t.Fatal(err)
		}
		l.close("a")
		synctest.Wait()
		var moments []string
		for _, one := range l.artifacts.list() {
			if one.Kind == protocol.ArtifactScreenshot {
				moments = append(moments, one.Moment)
			}
		}
		slices.Sort(moments)
		if want := []string{protocol.MomentClosing, string(protocol.Opened)}; !slices.Equal(moments, want) {
			t.Errorf("the pictures are %v, want %v", moments, want)
		}
	})
}

func TestUninstallThatFailsChangesNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		l.of("a").uninst = protocol.Errorf("still_there", "It is still there")
		if _, err := l.Uninstall(t.Context(), protocol.UninstallParams{Machine: "a", TimeoutSeconds: 60}); code(err) != "still_there" {
			t.Error(err)
		}
		l.expect("a", "starting, ready")
	})
}

func TestTheLogHasWhatTheInstallerWrote(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		note := l.of("a").setup.Note
		for range maxNotes + 100 {
			note(protocol.LogEntry{At: protocol.Now(), Level: "info", Source: "installer", Text: "line"})
		}
		l.Host.mu.Lock()
		defer l.Host.mu.Unlock()
		if n := len(l.machines["a"].run.notes); n != maxNotes {
			t.Errorf("%d lines are kept", n)
		}
	})
}
