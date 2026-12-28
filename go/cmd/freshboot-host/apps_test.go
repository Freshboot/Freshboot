//go:build linux

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// realApps installs and opens the programs of e2e/apps/programs. The suite in
// e2e/apps does the same with every system and with public apps.
func realApps(t *testing.T, data string) {
	folder := os.Getenv("FRESHBOOT_TEST_PROGRAMS")
	if folder == "" {
		t.Skip("needs FRESHBOOT_TEST_PROGRAMS")
	}
	s := newServer(t)
	s.run(data)
	s.ready("one")
	const title = "Freshboot Demo"
	for i, test := range []struct {
		file, kind string
		// install and open are parts of what a person reads when it went wrong.
		install, open string
		line          string
		state         protocol.StateName
	}{
		{file: "demo.deb", kind: "deb", state: protocol.Opened},
		{file: "demo-portable.tar.gz", kind: "tar", state: protocol.Opened},
		{file: "demo-missing.deb", kind: "deb", install: "does not have: libfreshboot-nowhere2 (>= 2.0)", state: protocol.Failed},
		{file: "demo-no-window.deb", kind: "deb", open: "no window", state: protocol.NoWindow},
		{file: "demo-ends.deb", kind: "deb", open: "exit code 3", line: "settings.json is missing", state: protocol.Failed},
		{file: "demo-crash.deb", kind: "deb", open: "crashed", state: protocol.Failed},
	} {
		run := i + 1
		if i > 0 {
			must[protocol.WipeResult](s, "machine.wipe", protocol.MachineParams{Machine: "one"})
			s.until("one", run, protocol.Ready)
		}
		content, err := os.ReadFile(filepath.Join(folder, test.file))
		if err != nil {
			t.Fatal(err)
		}
		s.mu.Lock()
		s.files["app"] = content
		s.mu.Unlock()
		hash := sha256.Sum256(content)
		installed, err := request[protocol.InstallResult](s, "machine.install", protocol.InstallParams{
			Machine: "one", Mode: protocol.InstallQuiet, Kind: test.kind, App: title, TimeoutSeconds: 120,
			File: protocol.FileRef{Name: test.file, Size: int64(len(content)), SHA256: hex.EncodeToString(hash[:]), Path: protocol.FilesPath + "app"},
		})
		if test.install != "" {
			if err == nil || !strings.Contains(err.Error(), test.install) {
				t.Errorf("%s: the installation says %v", test.file, err)
			}
		} else if err != nil || len(installed.Apps) != 1 {
			t.Errorf("%s: installed %+v, %v", test.file, installed, err)
			continue
		} else {
			app := installed.Apps[0]
			_, _ = request[protocol.LaunchResult](s, "machine.launch", protocol.LaunchParams{
				Machine: "one", Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: app.ID}, TimeoutSeconds: 5,
			})
		}
		state := s.until("one", run, test.state)
		if !strings.Contains(state.Message, test.open) || !strings.Contains(strings.Join(state.Details, "\n"), test.line) {
			t.Errorf("%s: it says %q with %q", test.file, state.Message, state.Details)
		}
		if state.State == protocol.Opened && (state.Window == nil || state.Window.Title != title) {
			t.Errorf("%s: it opened %+v", test.file, state.Window)
		}
		if test.file != "demo.deb" {
			continue
		}
		must[protocol.UninstallResult](s, "machine.uninstall", protocol.UninstallParams{Machine: "one", App: installed.Apps[0].ID, TimeoutSeconds: 60})
		left := must[protocol.AppsResult](s, "machine.apps", protocol.MachineParams{Machine: "one"})
		if slices.ContainsFunc(left.Apps, func(app protocol.App) bool { return app.Name == title }) {
			t.Errorf("after it was uninstalled there is %+v", left.Apps)
		}
	}
}
