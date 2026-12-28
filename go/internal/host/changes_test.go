package host

import (
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// moments are why each list of changes was made.
func (l *lab) moments() (all []string) {
	for _, event := range l.heard() {
		if ready, ok := event.(protocol.ArtifactReady); ok && ready.Artifact.Kind == protocol.ArtifactChanges {
			all = append(all, ready.Artifact.Moment)
		}
	}
	return all
}

func TestChangesAfterAnInstall(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		began := time.Now()
		install := protocol.InstallParams{Machine: "a", Mode: protocol.InstallQuiet, TimeoutSeconds: 60, File: setupFile}
		if _, err := l.Install(t.Context(), install); err != nil {
			t.Fatal(err)
		}
		if took := time.Since(began); took > 10*time.Second {
			t.Errorf("the install waited for the list, it took %v", took)
		}
		time.Sleep(6 * time.Second)
		if _, err := l.Uninstall(t.Context(), protocol.UninstallParams{Machine: "a", TimeoutSeconds: 60}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		// This one waits for the one that goes on.
		asked, err := l.Changes(t.Context(), protocol.MachineParams{Machine: "a"})
		if err != nil {
			t.Fatal(err)
		}
		// The installer that we copied is not a change.
		if asked.Added != 1 || asked.Artifact.Moment != "" || asked.Artifact.Size == 0 {
			t.Errorf("got %+v", asked)
		}
		if got := l.moments(); !slices.Equal(got, []string{protocol.MomentInstalled, protocol.MomentUninstalled, ""}) {
			t.Errorf("made lists for %q", got)
		}
	})
}

func TestAnotherInstallEndsTheList(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		for _, mode := range []string{protocol.InstallQuiet, protocol.InstallManual, protocol.InstallCopy} {
			if _, err := l.Install(t.Context(), protocol.InstallParams{Machine: "a", Mode: mode, TimeoutSeconds: 60, File: setupFile}); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(time.Minute)
		// The first one was cut off, and a file for a person changes nothing.
		if got := l.moments(); !slices.Equal(got, []string{protocol.MomentInstalled}) {
			t.Errorf("made lists for %q", got)
		}
	})
}
