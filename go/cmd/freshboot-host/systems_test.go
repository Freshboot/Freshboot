//go:build linux

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

// TestSystem tries a system that was built. scripts/test-system.sh runs it.
//
//	FRESHBOOT_TEST_SYSTEM    its id, like debian-13
//	FRESHBOOT_TEST_BUILT     data folder with the system
//	FRESHBOOT_TEST_PICTURES  folder that gets screenshots
//	FRESHBOOT_TEST_APP       a .deb or .rpm with an app that keeps something in the keyring
func TestSystem(t *testing.T) {
	id := protocol.SystemID(os.Getenv("FRESHBOOT_TEST_SYSTEM"))
	if id == "" || strings.HasPrefix(string(id), "android-") {
		t.Skip("needs scripts/test-system.sh")
	}
	b := &builtSystem{server: newServer(t), definition: definitionOf(t, id)}
	b.run(os.Getenv("FRESHBOOT_TEST_BUILT"))
	b.first()
	t.Run("a new machine", b.with(b.isClean))
	t.Run("a new size", b.with(b.changesSize))
	t.Run("an old copy", b.with(b.staysCalm))
	t.Run("sound", b.with(b.hasSound))
	t.Run("keys", b.with(b.takesKeys))
	t.Run("apps", b.with(b.opensApps))
	if b.definition.Family == "linux" {
		t.Run("a keyring", b.with(b.hasOpenKeyring))
	}
	t.Run("fast", b.fast)
}

// What the tests run in a machine.
type commands struct {
	memory, busy, work, noise, typed, readTyped string
	later                                       func(days int) string
}

var commandsOf = map[string]commands{
	"linux": {
		memory: "free -m | sed -n 2,3p",
		busy:   "top -b -n 2 -d 5 | tail -n +8 | grep -A6 'PID USER' | tail -n 6",
		later:  func(days int) string { return fmt.Sprintf("date -s '+%d days' > /dev/null", days) },
		// Hundredths of a second that are not idle, of all processors.
		work: "w() { awk '/^cpu / { print $2+$3+$4+$7+$8 }' /proc/stat; }; a=$(w); sleep 30; echo $((($(w)-a)/100))",
		// A noise that no silence looks like.
		noise:     "head -c 600000 /dev/urandom > /tmp/noise && (pw-play --raw --format s16 --rate 48000 --channels 2 /tmp/noise || pacat --rate 48000 --channels 2 --format s16le /tmp/noise || paplay --raw /tmp/noise)",
		typed:     "echo Hello > /tmp/typed",
		readTyped: "cat /tmp/typed 2>/dev/null || true",
	},
	"windows": {
		memory: powershell(`$o = Get-CimInstance Win32_OperatingSystem; [int]($o.FreePhysicalMemory / 1024), [int]($o.TotalVisibleMemorySize / 1024) -join ' MB free of '`),
		busy: powershell(`$old = @{}; Get-Process | ForEach-Object { $old[$_.Id] = $_.CPU }; Start-Sleep 5; ` +
			`Get-Process | ForEach-Object { [pscustomobject]@{ Seconds = [math]::Round($_.CPU - $old[$_.Id], 2); Name = $_.Name } } | Sort-Object Seconds -Descending | Select-Object -First 6 | Out-String`),
		later: func(days int) string {
			return powershell(fmt.Sprintf(`[void](Set-Date (Get-Date).AddDays(%d))`, days))
		},
		work: powershell(`function Get-Work { (Get-Process | Where-Object Id -ne 0 | Measure-Object CPU -Sum).Sum }; ` +
			`$before = Get-Work; Start-Sleep 30; [int]((Get-Work) - $before)`),
		noise: powershell(`$n = 600000; $d = New-Object byte[] $n; (New-Object Random).NextBytes($d); $m = New-Object IO.MemoryStream; $w = New-Object IO.BinaryWriter $m; ` +
			`$t = [Text.Encoding]::ASCII; $w.Write($t.GetBytes('RIFF')); $w.Write([int]($n + 36)); $w.Write($t.GetBytes('WAVEfmt ')); $w.Write([int]16); $w.Write([int16]1); $w.Write([int16]2); ` +
			`$w.Write([int]48000); $w.Write([int]192000); $w.Write([int16]4); $w.Write([int16]16); $w.Write($t.GetBytes('data')); $w.Write([int]$n); $w.Write($d); $m.Position = 0; ` +
			`(New-Object Media.SoundPlayer $m).PlaySync()`),
		typed:     `cmd /c "echo Hello> C:\Users\Public\typed"`,
		readTyped: `if exist C:\Users\Public\typed type C:\Users\Public\typed`,
	},
}

// powershell gives a command that needs no quotes, whatever is in the script.
func powershell(script string) string {
	var wide []byte
	for _, unit := range utf16.Encode([]rune("$ProgressPreference = 'SilentlyContinue'; " + script)) {
		wide = binary.LittleEndian.AppendUint16(wide, unit)
	}
	return "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + base64.StdEncoding.EncodeToString(wide)
}

func (b *builtSystem) commands() commands { return commandsOf[b.definition.Family] }

func definitionOf(t *testing.T, id protocol.SystemID) systems.Definition {
	t.Helper()
	all := systems.Definitions()
	at := slices.IndexFunc(all, func(d systems.Definition) bool { return d.ID == id })
	if at < 0 {
		t.Fatalf("there is no %s", id)
	}
	return all[at]
}

type builtSystem struct {
	*server
	definition systems.Definition
	number     int
}

// first opens one and waits for longer. Another host program built the system,
// so it may be saved again before.
func (b *builtSystem) first() {
	b.Helper()
	first := b.next()
	for end := time.Now().Add(15 * time.Minute); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		if states := b.heard(first, 1); len(states) > 0 && states[len(states)-1].State != protocol.Queued {
			break
		}
	}
	b.until(first, 1, protocol.Ready)
	b.close(first)
}

// with gives each test its own machine.
func (b *builtSystem) with(test func(protocol.ID)) func(*testing.T) {
	return func(t *testing.T) {
		before := b.T
		b.T = t
		defer func() { b.T = before }()
		machine := b.next()
		b.until(machine, 1, protocol.Ready)
		defer b.close(machine)
		test(machine)
	}
}

func (b *builtSystem) next() protocol.ID {
	b.Helper()
	b.number++
	machine := protocol.ID(fmt.Sprintf("try-%d", b.number))
	b.open(machine, func(params *protocol.OpenParams) {
		params.System, params.Size = b.definition.ID, b.definition.Sizes[0]
	})
	return machine
}

func (b *builtSystem) screenshot(machine protocol.ID) []byte {
	b.Helper()
	shot := must[protocol.ArtifactResult](b.server, "machine.screenshot", protocol.MachineParams{Machine: machine}).Artifact
	var start int64
	content := b.fetch(protocol.StreamTarget{Kind: protocol.StreamArtifact, Artifact: shot.ID, Offset: &start})
	must[protocol.None](b.server, "artifact.delete", protocol.ArtifactParams{Artifact: shot.ID})
	return content
}

// picture takes a screenshot and keeps it for a person to look at.
func (b *builtSystem) picture(machine protocol.ID, name string) (width, height int) {
	b.Helper()
	content := b.screenshot(machine)
	if folder := os.Getenv("FRESHBOOT_TEST_PICTURES"); folder != "" {
		if err := os.WriteFile(filepath.Join(folder, string(b.definition.ID)+"-"+name+".png"), content, 0o644); err != nil { //nolint:gosec // For everyone to look at.
			b.Error(err)
		}
	}
	shown, err := png.DecodeConfig(bytes.NewReader(content))
	if err != nil {
		b.Fatal(err)
	}
	return shown.Width, shown.Height
}

// as runs a command that has to work within a minute.
func (b *builtSystem) as(machine protocol.ID, as, command string) string {
	b.Helper()
	result := must[protocol.ExecResult](b.server, "machine.exec", protocol.ExecParams{Machine: machine, Command: command, As: as, TimeoutSeconds: 55})
	if result.ExitCode != 0 {
		b.Fatalf("%q ended with %d: %.2000s%.2000s", command, result.ExitCode, result.Stdout, result.Stderr)
	}
	return strings.TrimSpace(result.Stdout)
}

func (b *builtSystem) isClean(machine protocol.ID) {
	b.picture(machine, "new")
	for _, check := range b.definition.Checks {
		b.as(machine, check.As, check.Run)
	}
	if b.definition.Family == "windows" {
		// The clock was ahead before the save.
		b.as(machine, protocol.AsAdmin, powershell(`if (Get-WinEvent -FilterHashtable @{ LogName = 'Application', 'System'; StartTime = (Get-Date).AddHours(1) } -ErrorAction SilentlyContinue) { exit 1 }; if (Get-ChildItem "$env:ProgramData\Microsoft\Windows\WER\Report*\*\Report.wer" -ErrorAction SilentlyContinue | Where-Object LastWriteTime -gt (Get-Date)) { exit 2 }; exit 0`))
	}
	// What only comes after a while.
	time.Sleep(40 * time.Second)
	b.picture(machine, "later")
	b.Logf("memory: %s", b.as(machine, protocol.AsAdmin, b.commands().memory))
	b.Logf("busy: %s", b.as(machine, protocol.AsAdmin, b.commands().busy))
}

// staysCalm looks at copies of a system that was saved 5 and 40 days ago. The
// clock jumps when one opens, and what waited for a time would start in each.
// After a week Windows has small things to do in many places, about 30 seconds.
func (b *builtSystem) staysCalm(machine protocol.ID) {
	time.Sleep(30 * time.Second)
	for _, old := range []struct{ days, most int }{{5, 12}, {35, 45}} {
		b.as(machine, protocol.AsAdmin, b.commands().later(old.days))
		work, err := strconv.Atoi(b.as(machine, protocol.AsAdmin, b.commands().work))
		if err != nil {
			b.Fatal(err)
		}
		b.Logf("%d days later it worked for %d of 30 seconds", old.days, work)
		if work > old.most {
			b.Errorf("the most: %s", b.as(machine, protocol.AsAdmin, b.commands().busy))
		}
	}
}

// watch opens the screen like a browser.
func (b *builtSystem) watch(machine protocol.ID, audio bool) *websocket.Conn {
	b.Helper()
	conn := b.stream(protocol.StreamTarget{Kind: protocol.StreamScreen, Machine: machine})
	start, _ := protocol.Encode(protocol.ViewerControl{Type: "start", Modes: []string{"tiles"}, Audio: audio})
	b.write(conn, append([]byte{protocol.FrameViewer}, start...))
	return conn
}

func (b *builtSystem) write(conn *websocket.Conn, message []byte) {
	b.Helper()
	if err := conn.Write(b.Context(), websocket.MessageBinary, message); err != nil {
		b.Fatal(err)
	}
}

func (b *builtSystem) changesSize(machine protocol.ID) {
	conn := b.watch(machine, false)
	size := []byte{protocol.FrameSetSize}
	for _, n := range []uint16{1600, 900, 100} {
		size = binary.BigEndian.AppendUint16(size, n)
	}
	began := time.Now()
	b.write(conn, size)
	for {
		if width, height := b.picture(machine, "size"); width == 1600 && height == 900 {
			break
		}
		if time.Since(began) > 10*time.Second {
			b.Fatal("the screen keeps its size")
		}
		time.Sleep(100 * time.Millisecond)
	}
	b.Logf("the new size took %d ms", time.Since(began).Milliseconds())
	time.Sleep(3 * time.Second)
	b.picture(machine, "size")
}

func (b *builtSystem) hasSound(machine protocol.ID) {
	conn := b.watch(machine, true)
	b.as(machine, protocol.AsUser, b.commands().noise)
	ctx, cancel := context.WithTimeout(b.Context(), patience)
	defer cancel()
	for loud := 0; loud < 10; {
		_, data, err := conn.Read(ctx)
		if err != nil {
			b.Fatalf("only %d loud packets came: %v", loud, err)
		}
		if data[0] == protocol.FrameAudio && len(data) > 100 {
			loud++
		}
	}
}

// Apps that a system has, by what they are for.
var usualApps = map[protocol.SystemID]map[string]string{
	"debian-13":    {"browser": "firefox-esr", "files": "thunar", "terminal": "xfce4-terminal", "store": "synaptic"},
	"fedora-45":    {"browser": "org.mozilla.firefox", "files": "org.kde.dolphin", "terminal": "org.kde.konsole", "store": "org.kde.discover"},
	"ubuntu-26.04": {"browser": "firefox_firefox", "files": "org.gnome.Nautilus", "terminal": "org.gnome.Ptyxis", "store": "snap-store_snap-store"},
	"windows-11": {
		"browser": "MSEdge", "files": "Microsoft.Windows.Explorer", "terminal": "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App",
		"store": "Microsoft.WindowsStore_8wekyb3d8bbwe!App",
	},
}

func (b *builtSystem) launch(machine protocol.ID, app string) {
	b.Helper()
	began := time.Now()
	seen := must[protocol.LaunchResult](b.server, "machine.launch", protocol.LaunchParams{
		Machine: machine, Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: app}, TimeoutSeconds: 50,
	})
	b.Logf("%s is %s after %d ms", app, seen.Outcome, time.Since(began).Milliseconds())
	if seen.Outcome != protocol.Opened {
		b.Errorf("%s is %s", app, seen.Outcome)
	}
}

func (b *builtSystem) takesKeys(machine protocol.ID) {
	b.launch(machine, usualApps[b.definition.ID]["terminal"])
	// The shell starts after its window, and a machine that is that busy can stop
	// for longer than the queue of the keyboard lasts.
	time.Sleep(10 * time.Second)
	must[protocol.None](b.server, "machine.input", protocol.InputParams{Machine: machine, Events: []protocol.InputEvent{
		{Type: "text", Text: b.commands().typed}, {Type: "key", Key: "Enter", Action: "press"},
	}})
	b.eventually(machine, protocol.AsUser, b.commands().readTyped, "Hello")
	b.picture(machine, "terminal")
}

func (b *builtSystem) opensApps(machine protocol.ID) {
	for _, name := range []string{"files", "browser", "store"} {
		b.launch(machine, usualApps[b.definition.ID][name])
		time.Sleep(10 * time.Second)
		b.picture(machine, name)
	}
}

// hasOpenKeyring installs an app that keeps a secret and looks for the window
// that asks for a password.
func (b *builtSystem) hasOpenKeyring(machine protocol.ID) {
	content, err := os.ReadFile(os.Getenv("FRESHBOOT_TEST_APP"))
	if err != nil {
		b.Skip("needs FRESHBOOT_TEST_APP")
	}
	hash := sha256.Sum256(content)
	b.mu.Lock()
	b.files["app"] = content
	b.mu.Unlock()
	kind := packageKinds[filepath.Ext(os.Getenv("FRESHBOOT_TEST_APP"))]
	if kind.install == "" {
		b.Fatal("FRESHBOOT_TEST_APP is not a .deb or .rpm")
	}
	put := must[protocol.PutFileResult](b.server, "machine.put_file", protocol.PutFileParams{
		Machine: machine, Folder: protocol.FolderDesktop,
		File: protocol.FileRef{Name: "app" + filepath.Ext(os.Getenv("FRESHBOOT_TEST_APP")), Size: int64(len(content)), SHA256: hex.EncodeToString(hash[:]), Path: protocol.FilesPath + "app"},
	})
	b.install(machine, fmt.Sprintf(kind.install, put.Path))
	// The default collection is where apps keep their secrets.
	const secrets = "busctl --user get-property org.freedesktop.secrets /org/freedesktop/secrets/aliases/default org.freedesktop.Secret.Collection Items"
	before := b.as(machine, protocol.AsUser, secrets)
	app := b.as(machine, protocol.AsAdmin, fmt.Sprintf(kind.desktopFile, put.Path))
	b.launch(machine, strings.TrimSuffix(filepath.Base(app), ".desktop"))
	time.Sleep(10 * time.Second)
	// Chrome keeps nothing before its terms are accepted, with the button
	// that Enter presses.
	must[protocol.None](b.server, "machine.input", protocol.InputParams{Machine: machine, Events: []protocol.InputEvent{
		{Type: "key", Key: "Enter", Action: "press"},
	}})
	time.Sleep(10 * time.Second)
	b.picture(machine, "keyring")
	// The windows of GNOME and KDE that ask for a password.
	b.as(machine, protocol.AsUser, "! pgrep -f '[g]cr-prompter|[k]secretprompter'")
	if after := b.as(machine, protocol.AsUser, secrets); after == before {
		b.Error("the app kept nothing in the keyring")
	}
}

// install runs what may take longer than one command is given.
func (b *builtSystem) install(machine protocol.ID, command string) {
	b.Helper()
	b.as(machine, protocol.AsAdmin, fmt.Sprintf("systemd-run -q --unit=test-install --remain-after-exit sh -c %q", command))
	const state = "systemctl show -p SubState --value test-install"
	for end := time.Now().Add(5 * time.Minute); ; time.Sleep(5 * time.Second) {
		switch now := b.as(machine, protocol.AsAdmin, state); {
		case now == "exited":
			return
		case now != "running" || time.Now().After(end):
			b.Fatalf("%q is %s: %s", command, now, b.as(machine, protocol.AsAdmin, "journalctl -u test-install | tail -n 20"))
		}
	}
}

// packageKinds says how a package is installed, and which .desktop file it brought.
var packageKinds = map[string]struct{ install, desktopFile string }{
	".deb": {
		"apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y '%s'",
		"dpkg -L $(dpkg-deb -f '%s' Package) | grep '/applications/.*desktop$' | head -n 1",
	},
	".rpm": {"dnf install -y '%s'", "rpm -qlp '%s' | grep '/applications/.*desktop$' | head -n 1"},
}

// fast opens many in a row, like the test of the same name with the small
// system. It clicks at once and waits for what that does to the screen.
func (b *builtSystem) fast(t *testing.T) {
	b.T = t
	var opened, answered []int64
	for range setting("OPENS", 20) {
		began := time.Now()
		machine := b.next()
		opened = append(opened, b.until(machine, 1, protocol.Ready).Timing.TotalMs)
		before := b.middle(machine)
		must[protocol.None](b.server, "machine.input", protocol.InputParams{Machine: machine, Events: []protocol.InputEvent{
			{Type: "click", X: new(640), Y: new(400), Button: "right", Count: 1},
		}})
		for bytes.Equal(before, b.middle(machine)) {
			if time.Since(began) > patience {
				b.Fatal("a click does nothing")
			}
		}
		answered = append(answered, time.Since(began).Milliseconds())
		b.close(machine)
		b.until(machine, 1, protocol.Closed)
	}
	for _, all := range []struct {
		name string
		ms   []int64
	}{{"open", opened}, {"a menu after a click", answered}} {
		slices.Sort(all.ms)
		t.Logf("%s: half %d ms | p95 %d ms | slowest %d ms", all.name, all.ms[len(all.ms)/2], p95(all.ms), all.ms[len(all.ms)-1])
	}
	if took, most := p95(opened), int64(setting("P95", 1000)); took > most {
		t.Errorf("p95 is %d ms and may be %d ms", took, most)
	}
}

// middle gives the pixels where the menu of a click in the middle opens, above
// the click or below it.
func (b *builtSystem) middle(machine protocol.ID) []byte {
	b.Helper()
	shown, err := png.Decode(bytes.NewReader(b.screenshot(machine)))
	if err != nil {
		b.Fatal(err)
	}
	part := image.NewRGBA(image.Rect(660, 280, 760, 520))
	draw.Draw(part, part.Rect, shown, part.Rect.Min, draw.Src)
	return part.Pix
}
