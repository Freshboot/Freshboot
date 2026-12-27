//go:build linux

package desktop

import (
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/iso"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

func windowsDefinition(t *testing.T) (systems.Definition, map[string][]byte) {
	t.Helper()
	all := systems.Definitions()
	at := slices.IndexFunc(all, func(d systems.Definition) bool { return d.ID == "windows-11" })
	files, err := all[at].Files()
	if err != nil {
		t.Fatal(err)
	}
	return all[at], files
}

func TestAnswer(t *testing.T) {
	definition, files := windowsDefinition(t)
	text := string(files["seed/autounattend.xml"])
	for _, test := range []struct {
		from systems.Windows
		has  []string
		not  []string
	}{
		{systems.Windows{Index: 6, Language: "en-US", Key: "VK7JG-NPHTM-C97JM-9MPGT-3V66T"},
			[]string{"<Value>6</Value>", "<Key>VK7JG-", "<SkipAutoActivation>"}, nil},
		{systems.Windows{Language: "de-DE", Key: "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE", Own: true},
			[]string{"<Key>AAAAA-", "<UILanguage>de-DE<"}, []string{"InstallFrom", "SkipAutoActivation"}},
		{systems.Windows{Index: 1, Language: "en-US", Evaluation: true}, []string{"<Value>1</Value>"}, []string{"ProductKey"}},
	} {
		out, err := answer(text, &test.from, definition.Account)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range append(test.has, "<Name>user</Name>", "BypassTPMCheck") {
			if !strings.Contains(string(out), want) {
				t.Errorf("%+v: %s is missing", test.from, want)
			}
		}
		for _, wrong := range append(test.not, "{{", "<no value>") {
			if strings.Contains(string(out), wrong) {
				t.Errorf("%+v: it has %s", test.from, wrong)
			}
		}
		decoder := xml.NewDecoder(bytes.NewReader(out))
		for {
			if _, err := decoder.Token(); errors.Is(err, io.EOF) {
				break
			} else if err != nil {
				t.Fatal(err)
			}
		}
	}
}

// Windows PowerShell reads a script without a mark at its start in the code page
// of the computer, and cmd.exe needs its own line ends for labels.
func TestWindowsScripts(t *testing.T) {
	_, files := windowsDefinition(t)
	for name, content := range files {
		switch filepath.Ext(name) {
		case ".ps1", ".cmd", ".xml":
			if slices.ContainsFunc(content, func(b byte) bool { return b > 126 }) {
				t.Errorf("%s is not plain ASCII", name)
			}
		}
	}
	for _, name := range []string{"setup.ps1", "update.ps1", "finish.ps1", "seed/freshboot/specialize.cmd"} {
		if files[name] == nil {
			t.Errorf("%s is missing", name)
		}
	}
}

func TestAddDrivers(t *testing.T) {
	disc := map[string][]byte{}
	for _, driver := range windowsDrivers {
		for _, name := range []string{"driver.inf", "driver.sys", "driver.cat", "driver.pdb", "README.md"} {
			disc[driver+"/w11/amd64/"+name] = []byte(driver)
		}
	}
	write := func() string {
		var out bytes.Buffer
		if err := iso.Write(&out, "virtio-win", disc); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(t.TempDir(), "drivers.iso")
		if err := os.WriteFile(path, out.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	files := map[string][]byte{}
	if err := addDrivers(files, write()); err != nil {
		t.Fatal(err)
	}
	if len(files) != 3*len(windowsDrivers) || string(files["$WinPEDriver$/viostor/driver.sys"]) != "viostor" || files["freshboot/viogpudo/driver.inf"] == nil {
		t.Errorf("the setup gets %d files", len(files))
	}
	for name := range disc {
		if strings.HasPrefix(name, "viostor/") {
			delete(disc, name)
		}
	}
	if err := addDrivers(map[string][]byte{}, write()); err == nil {
		t.Error("a missing driver is fine")
	}
}

func TestScriptMarks(t *testing.T) {
	var log bytes.Buffer
	job := systems.NewJob(&log, &told{})
	lines := &progressLines{job: job}
	for _, line := range []string{"::version 26H2 (build 26300.9457)", "::expires 2027-03-27T12:00:00Z", "::expires soon"} {
		_, _ = lines.Write([]byte(line + "\r\n"))
		if job.Made.Version != "26H2 (build 26300.9457)" {
			t.Errorf("the version is %q", job.Made.Version)
		}
		if strings.HasPrefix(line, "::expires 2") && job.Made.ExpiresAt.Year() != 2027 {
			t.Errorf("it ends at %s", job.Made.ExpiresAt)
		}
	}
}

func TestFamilies(t *testing.T) {
	for _, d := range systems.Definitions() {
		if d.Family != protocol.Android && families[d.Family].media == nil {
			t.Errorf("nobody can build %s", d.ID)
		}
	}
}
