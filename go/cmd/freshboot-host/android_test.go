//go:build linux

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

// TestPhone tries an Android system that was built. scripts/test-system.sh runs
// it, with the same settings as TestSystem.
//
//	FRESHBOOT_TEST_APPS   folder with apps. Each has to install and open
//	FRESHBOOT_TEST_WALL   addresses that no phone may reach, like 10.0.0.1:80
//	FRESHBOOT_TEST_SPARE  the most an open may take with a spare, in ms
func TestPhone(t *testing.T) {
	id := protocol.SystemID(os.Getenv("FRESHBOOT_TEST_SYSTEM"))
	if !strings.HasPrefix(string(id), "android-") {
		t.Skip("needs scripts/test-system.sh with an Android system")
	}
	data := os.Getenv("FRESHBOOT_TEST_BUILT")
	b := &builtSystem{server: newServer(t), definition: definitionOf(t, id)}
	b.run(data, "--spares", sparesOf(id, 0))
	b.first()
	t.Run("a new phone", b.with(b.isCleanPhone))
	t.Run("the wall", b.with(b.staysInside))
	t.Run("a bad network", b.with(b.hasBadNetwork))
	t.Run("fingers and buttons", b.with(b.takesFingers))
	t.Run("sound", b.with(b.phoneHasSound))
	t.Run("the clipboard", b.with(b.copiesText))
	t.Run("settings", b.with(b.changesSettings))
	t.Run("apps", b.with(b.installsApps))
	t.Run("two phones", b.twoPhones)
	t.Run("fast", func(t *testing.T) { b.fastPhones(t, "without a spare", setting("P95", 5000)) })
	t.Run("fast with a spare", func(t *testing.T) {
		b.kill() // Only one host can use the folder.
		b := &builtSystem{server: newServer(t), definition: b.definition}
		b.run(data, "--spares", sparesOf(id, 1))
		b.first()
		b.fastPhones(t, "with a spare", setting("SPARE", 1000))
	})
}

// sparesOf keeps spares of one system only, so the others don't slow it down.
func sparesOf(id protocol.SystemID, count int) string {
	var all []string
	for _, d := range systems.Definitions() {
		if d.ID != id {
			all = append(all, string(d.ID)+"=0")
		}
	}
	return strings.Join(append(all, fmt.Sprintf("%s=%d", id, count)), ",")
}

// Kinds of input, see ReadViewerFrame.
const (
	inputTouch  byte = 4
	inputDevice byte = 6
)

func (b *builtSystem) phone(machine protocol.ID, command string) string {
	b.Helper()
	return b.as(machine, protocol.AsUser, command)
}

func (b *builtSystem) isCleanPhone(machine protocol.ID) {
	b.picture(machine, "new")
	for _, check := range b.definition.Checks {
		b.as(machine, check.As, check.Run)
	}
	// The emulator gives a phone more than it should have when it thinks that is
	// too little. The room on the host is counted with what the definition says.
	var memory int
	_, _ = fmt.Sscanf(b.phone(machine, "head -1 /proc/meminfo"), "MemTotal: %d", &memory)
	if wanted := b.definition.Sizes[0].MemoryMb; memory == 0 || memory>>10 > wanted {
		b.Errorf("it has %d MB of memory, not %d", memory>>10, wanted)
	}
	b.hasTime(machine)
	b.Logf("the clock is %s and it is called %s", b.phone(machine, "date"), b.phone(machine, "settings get global device_name"))
	time.Sleep(20 * time.Second)
	// Android looks at the clock again after it asked a time server.
	b.as(machine, protocol.AsAdmin, "cmd network_time_update_service force_refresh")
	b.hasTime(machine)
	b.picture(machine, "later")
	b.Logf("busy: %s", b.phone(machine, "top -b -n 1 -m 5 | tail -5"))
}

// hasTime compares the clock of a phone with ours.
func (b *builtSystem) hasTime(machine protocol.ID) {
	b.Helper()
	var seconds int64
	_, _ = fmt.Sscan(b.phone(machine, "date +%s"), &seconds)
	if off := time.Since(time.Unix(seconds, 0)); off.Abs() > 5*time.Second {
		b.Errorf("the clock is off by %v", off)
	}
}

// web asks a server for an empty page. Android has no curl. It gives nothing
// when there is no answer.
func web(host, port string) string {
	return "(printf 'GET /generate_204 HTTP/1.1\\r\\nHost: " + host + "\\r\\nConnection: close\\r\\n\\r\\n' | toybox nc -w 5 " + host + " " + port + " 2>/dev/null | head -1 | cut -d ' ' -f 2)"
}

const google = "www.gstatic.com"

// staysInside tries the wall from inside the phone, by address, as the user of
// an app and as root.
func (b *builtSystem) staysInside(machine protocol.ID) {
	if got := b.phone(machine, web(google, "80")); got != "204" {
		b.Errorf("the internet answers with %q", got)
	}
	targets := append(strings.Fields(os.Getenv("FRESHBOOT_TEST_WALL")), "169.254.169.254:80", "10.0.2.2:80", "10.0.2.3:53", "10.213.77.1:80")
	// All at once, since each one that is walled off takes its whole time.
	line := ""
	for _, target := range targets {
		host, port, _ := strings.Cut(target, ":")
		line += "(got=$" + web(host, port) + "; toybox nc -z -w 5 " + host + " " + port + " >/dev/null 2>&1 && got=\"$got open\"; " +
			"ping -c 1 -W 2 " + host + " >/dev/null 2>&1 && got=\"$got ping\"; echo " + target + " is ${got:-closed}) & "
	}
	for _, as := range []string{protocol.AsUser, protocol.AsAdmin} {
		got := strings.Split(b.as(machine, as, line+"wait"), "\n")
		for _, target := range targets {
			if !slices.Contains(got, target+" is closed") {
				b.Errorf("%s as %s: %q", target, as, got)
			}
		}
	}
	b.Logf("its addresses: %s", b.phone(machine, "ip -4 -brief address; ip route"))
}

func (b *builtSystem) hasBadNetwork(machine protocol.ID) {
	set := func(conditions protocol.NetworkConditions) {
		must[protocol.None](b.server, "machine.network", protocol.NetworkParams{Machine: machine, Conditions: &conditions})
	}
	took := func() time.Duration {
		began := time.Now()
		if got := b.phone(machine, web(google, "80")); got != "204" {
			return 0
		}
		return time.Since(began)
	}
	fast := took()
	set(protocol.NetworkConditions{DelayMs: 800})
	slow := took()
	if fast == 0 || slow < 1500*time.Millisecond {
		b.Errorf("it takes %v, and %v on a slow network", fast, slow)
	}
	set(protocol.NetworkConditions{Offline: true})
	if took() != 0 {
		b.Error("it gets answers when it is offline")
	}
	set(protocol.NetworkConditions{})
	// Android sometimes leaves a name server alone for some seconds after it was silent.
	for try := 1; took() == 0; try++ {
		if try == 3 {
			b.Error("it does not come back")
			break
		}
	}
}

func (b *builtSystem) input(machine protocol.ID, conn *websocket.Conn, kind byte, data ...byte) {
	b.Helper()
	b.write(conn, append([]byte{protocol.FrameInput, kind}, data...))
}

func (b *builtSystem) takesFingers(machine protocol.ID) {
	conn := b.watch(machine, false)
	width, height := b.picture(machine, "home")
	touch := func(finger, phase byte, x, y int) {
		at := binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint16(nil, uint16(x)), uint16(y))
		b.input(machine, conn, inputTouch, append([]byte{finger, phase}, at...)...)
	}
	button := func(which byte) {
		b.input(machine, conn, inputDevice, which, 1)
		time.Sleep(50 * time.Millisecond)
		b.input(machine, conn, inputDevice, which, 0)
	}
	focus := func() string {
		return b.phone(machine, "dumpsys window displays | grep -m1 mCurrentFocus")
	}
	// Up from the bottom opens the list of apps.
	before := b.screenshot(machine)
	touch(0, protocol.TouchDown, width/2, height*3/4)
	for step := range 20 {
		touch(0, protocol.TouchMove, width/2, height*3/4-step*height/40)
		time.Sleep(10 * time.Millisecond)
	}
	touch(0, protocol.TouchUp, width/2, height/4)
	time.Sleep(1500 * time.Millisecond)
	b.picture(machine, "apps")
	if bytes.Equal(before, b.screenshot(machine)) {
		b.Error("a finger does nothing")
	}
	b.phone(machine, "am start -W -a android.settings.SETTINGS")
	settings := focus()
	button(protocol.DeviceHome)
	time.Sleep(time.Second)
	if now := focus(); now == settings || !strings.Contains(now, "launcher") {
		b.Errorf("the home button leads to %s", now)
	}
	button(protocol.DeviceRecents)
	time.Sleep(time.Second)
	b.picture(machine, "recents")
	button(protocol.DeviceBack)
	time.Sleep(time.Second)

	// Several fingers at once, as Android sees them.
	b.phone(machine, "settings put system pointer_location 1; am start -W -a android.settings.SETTINGS")
	for finger := range byte(3) {
		touch(finger, protocol.TouchDown, width/4*(int(finger)+1), height/2)
	}
	time.Sleep(500 * time.Millisecond)
	b.picture(machine, "fingers")
	for finger := range byte(3) {
		touch(finger, protocol.TouchUp, width/4*(int(finger)+1), height/2)
	}
	b.phone(machine, "settings put system pointer_location 0")

	// Turned on its side, a finger still lands where it is put.
	turns := func(rotation int) {
		for end := time.Now().Add(patience); !strings.Contains(b.phone(machine, "dumpsys window displays | grep -m1 mCurrentRotation="), fmt.Sprintf("ROTATION_%d", rotation*90)); time.Sleep(200 * time.Millisecond) {
			if time.Now().After(end) {
				b.Errorf("Android does not turn to %d degrees: %s", rotation*90, b.phone(machine, "dumpsys window displays | grep -i rotation"))
				return
			}
		}
	}
	button(protocol.DeviceRotate)
	turns(1)
	time.Sleep(time.Second)
	if w, h := b.picture(machine, "turned"); w != height || h != width {
		b.Errorf("on its side the screen is %d x %d", w, h)
	}
	b.lands(machine, "turned", func(x, y int) {
		touch(0, protocol.TouchDown, x, y)
		time.Sleep(50 * time.Millisecond)
		touch(0, protocol.TouchUp, x, y)
	})
	for range 3 {
		button(protocol.DeviceRotate)
		time.Sleep(time.Second)
	}
	turns(0)
	time.Sleep(time.Second)
	if w, h := b.picture(machine, "home again"); w != width || h != height {
		b.Errorf("after four turns the screen is %d x %d", w, h)
	}

	button(protocol.DevicePower)
	time.Sleep(time.Second)
	if state := b.phone(machine, "dumpsys power | grep -m1 mWakefulness="); strings.Contains(state, "Awake") {
		b.Errorf("the power button does nothing: %s", state)
	}
	button(protocol.DevicePower)
	time.Sleep(time.Second)
	if state := b.phone(machine, "dumpsys power | grep -m1 mWakefulness="); !strings.Contains(state, "Awake") {
		b.Errorf("it stays off: %s", state)
	}
	volume := func() string { return b.phone(machine, "dumpsys audio | grep streamVolume") }
	// The first time only shows the slider.
	loud, tries := volume(), 0
	for ; tries < 10 && volume() == loud; tries++ {
		button(protocol.DeviceVolumeDown)
		time.Sleep(time.Second)
	}
	if tries == 10 {
		b.Error("the volume stays the same")
	}
}

// lands taps the field for searching in the settings, wherever it is.
func (b *builtSystem) lands(machine protocol.ID, name string, tap func(x, y int)) {
	b.phone(machine, "am start -W --activity-clear-task -a android.settings.SETTINGS")
	var left, top, right, bottom int
	out := b.shows(machine, `text="search`)
	for node := range strings.SplitSeq(out, "<node ") {
		if strings.Contains(node, `text="search`) {
			_, bounds, _ := strings.Cut(node, `bounds="`)
			if n, _ := fmt.Sscanf(bounds, "[%d,%d][%d,%d]", &left, &top, &right, &bottom); n == 4 {
				break
			}
		}
	}
	if right == 0 {
		b.Errorf("%s: the settings have no search field: %.3000s", name, out)
		return
	}
	before := b.phone(machine, "dumpsys window displays | grep -m1 mCurrentFocus")
	tap((left+right)/2, (top+bottom)/2)
	for range 30 {
		time.Sleep(100 * time.Millisecond)
		if b.phone(machine, "dumpsys window displays | grep -m1 mCurrentFocus") != before {
			b.picture(machine, "search "+name)
			return
		}
	}
	b.picture(machine, "search "+name)
	b.Errorf("%s: a finger at %d %d does not land in the search field", name, (left+right)/2, (top+bottom)/2)
}

// shows waits until an app has something in its window, in small letters.
func (b *builtSystem) shows(machine protocol.ID, what string) string {
	b.Helper()
	out := ""
	for end := time.Now().Add(patience); time.Now().Before(end); {
		// It fails while the window still changes.
		out = strings.ToLower(b.phone(machine, "rm -f /data/local/tmp/ui.xml; uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1; cat /data/local/tmp/ui.xml 2>/dev/null || true"))
		if strings.Contains(out, what) {
			return out
		}
	}
	b.picture(machine, "missing")
	b.Logf("what hangs: %s", b.phone(machine, "logcat -d -b events -s am_anr:* | tail -5"))
	b.Errorf("%q is not on the screen: %.2000s", what, out)
	return out
}

func (b *builtSystem) phoneHasSound(machine protocol.ID) {
	conn := b.watch(machine, true)
	b.phone(machine, "am start -a android.intent.action.SET_TIMER --ei android.intent.extra.alarm.LENGTH 1 --ez android.intent.extra.alarm.SKIP_UI true")
	ctx, cancel := context.WithTimeout(b.Context(), patience)
	defer cancel()
	for loud := 0; loud < 10; {
		_, data, err := conn.Read(ctx)
		if err != nil {
			b.picture(machine, "no sound")
			b.Fatalf("only %d loud packets came: %v", loud, err)
		}
		if data[0] == protocol.FrameAudio && len(data) > 60 {
			loud++
		}
	}
}

func (b *builtSystem) copiesText(machine protocol.ID) {
	const text = "Grüße 日本 😀 from the test"
	got := must[protocol.ClipboardResult](b.server, "machine.clipboard", protocol.ClipboardParams{Machine: machine, Text: new(text)})
	if got.Text != text {
		b.Errorf("the clipboard has %q", got.Text)
	}
	// Into a field of an app, with keys, and as text that no key types.
	b.phone(machine, "am start -W -a android.settings.APP_SEARCH_SETTINGS")
	b.shows(machine, `class="android.widget.edittext"`)
	must[protocol.None](b.server, "machine.input", protocol.InputParams{Machine: machine, Events: []protocol.InputEvent{{Type: "text", Text: "Hello, it's 5%"}}})
	b.shows(machine, "hello, it")
	must[protocol.None](b.server, "machine.input", protocol.InputParams{Machine: machine, Events: []protocol.InputEvent{{Type: "text", Text: " Grüße 日本"}}})
	b.shows(machine, "5% grüße 日本")
	b.picture(machine, "typed")
}

func (b *builtSystem) changesSettings(machine protocol.ID) {
	want := protocol.PhoneSettings{
		Dark: new(true), FontScale: new(1.3), Locale: new("de-DE"), Location: &protocol.Location{Latitude: 52.52, Longitude: 13.405},
	}
	began := time.Now()
	have := must[protocol.PhoneSettings](b.server, "machine.phone", protocol.PhoneParams{Machine: machine, Settings: want})
	b.Logf("the settings took %d ms", time.Since(began).Milliseconds())
	if have.Dark == nil || !*have.Dark || have.FontScale == nil || *have.FontScale != 1.3 || have.Locale == nil || *have.Locale != "de-DE" || have.Location == nil {
		got, _ := protocol.Encode(have)
		b.Errorf("it has %s", got)
	}
	b.phone(machine, "am start -W -a android.settings.SETTINGS")
	b.shows(machine, "netzwerk")
	b.picture(machine, "settings")
	b.Logf("location: %s", b.phone(machine, "dumpsys location | grep -m3 'last location'"))
	must[protocol.LaunchResult](b.server, "machine.launch", protocol.LaunchParams{
		Machine: machine, Target: protocol.LaunchTarget{Kind: protocol.LaunchURL, URL: "https://example.com/"}, TimeoutSeconds: 30,
	})
	time.Sleep(3 * time.Second)
	b.picture(machine, "link")
}

func (b *builtSystem) installsApps(machine protocol.ID) {
	files, _ := filepath.Glob(filepath.Join(os.Getenv("FRESHBOOT_TEST_APPS"), "*"))
	if len(files) == 0 {
		b.Skip("needs FRESHBOOT_TEST_APPS")
	}
	for _, file := range files {
		name := filepath.Base(file)
		content, err := os.ReadFile(file)
		if err != nil {
			b.Fatal(err)
		}
		hash := sha256.Sum256(content)
		b.mu.Lock()
		b.files["app"] = content
		b.mu.Unlock()
		app := protocol.FileRef{Name: name, Size: int64(len(content)), SHA256: hex.EncodeToString(hash[:]), Path: protocol.FilesPath + "app"}
		began := time.Now()
		done, err := request[protocol.InstallResult](b.server, "machine.install", protocol.InstallParams{Machine: machine, File: app, Mode: protocol.InstallQuiet, Arguments: []string{}, TimeoutSeconds: 300})
		if strings.HasSuffix(name, ".aab") {
			b.Logf("%s: %v", name, err)
			if err == nil || !strings.Contains(err.Error(), ".apk") {
				b.Errorf("%s was not refused: %+v %v", name, done, err)
			}
			continue
		}
		if err != nil {
			b.Errorf("%s: %v", name, err)
			continue
		}
		b.Logf("%s: installed in %d ms: %+v", name, time.Since(began).Milliseconds(), done)
		if len(done.Apps) != 1 {
			b.Errorf("%s gave %+v", name, done.Apps)
			continue
		}
		seen := must[protocol.LaunchResult](b.server, "machine.launch", protocol.LaunchParams{
			Machine: machine, Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: done.Apps[0].ID}, TimeoutSeconds: 50,
		})
		if seen.Outcome != protocol.Opened {
			b.Errorf("%s is %+v", name, seen)
		}
		time.Sleep(3 * time.Second)
		b.picture(machine, name)
		b.phone(machine, "pm uninstall "+done.Apps[0].ID)
	}
}

func (b *builtSystem) twoPhones(t *testing.T) {
	before := b.T
	b.T = t
	defer func() { b.T = before }()
	both := []protocol.ID{b.next(), b.next()}
	facts := map[string][]string{}
	for _, machine := range both {
		b.until(machine, 1, protocol.Ready)
		for name, command := range map[string]string{
			"id": "settings get secure android_id", "name": "settings get global device_name", "random": "head -c 16 /dev/urandom | base64",
			"boot": "cat /proc/sys/kernel/random/uuid",
		} {
			facts[name] = append(facts[name], b.phone(machine, command))
		}
		if got := b.phone(machine, web(google, "80")); got != "204" {
			b.Errorf("the internet answers %s with %q", machine, got)
		}
	}
	for name, two := range facts {
		if two[0] == two[1] {
			b.Errorf("both have the same %s: %s", name, two[0])
		}
	}
	for _, machine := range both {
		b.close(machine)
		b.until(machine, 1, protocol.Closed)
	}
}

// fastPhones opens many in a row. After each it swipes and waits for what that
// does to the screen.
func (b *builtSystem) fastPhones(t *testing.T, name string, most int) {
	b.T = t
	var opened, answered []int64
	again := 0
	parts := map[string][]int64{}
	spare := !strings.HasPrefix(name, "without")
	for number := range setting("OPENS", 20) {
		// The next spare starts when the last one was taken. The machine that
		// first opened came before any spare was ready.
		for end := time.Now().Add(2 * time.Minute); spare && b.said.times("a spare machine is ready") < number+1; time.Sleep(50 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("no spare gets ready")
			}
		}
		began := time.Now()
		machine := b.next()
		timing := b.until(machine, 1, protocol.Ready).Timing
		opened = append(opened, timing.TotalMs)
		for part, took := range timing.Parts {
			parts[part] = append(parts[part], took)
		}
		before, err := png.Decode(bytes.NewReader(b.screenshot(machine)))
		if err != nil {
			t.Fatal(err)
		}
		size := before.Bounds().Size()
		conn, old := b.watch(machine, false), b.middle(machine)
		swipe := func() {
			for step := range 12 {
				phase := protocol.TouchMove
				switch step {
				case 0:
					phase = protocol.TouchDown
				case 11:
					phase = protocol.TouchUp
				}
				at := binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint16(nil, uint16(size.X/2)), uint16(size.Y*3/4-step*size.Y/30))
				b.input(machine, conn, inputTouch, append([]byte{0, phase}, at...)...)
				time.Sleep(10 * time.Millisecond)
			}
		}
		swipe()
		for tries, last := 1, time.Now(); bytes.Equal(old, b.middle(machine)); {
			if time.Since(last) < 3*time.Second {
				continue
			}
			if tries == 3 {
				b.picture(machine, "no answer")
				t.Fatalf("a finger does nothing: %s", b.phone(machine, "dumpsys window displays | grep -m1 mCurrentFocus; dumpsys input | grep -A12 -E 'RecentQueue|PendingEvent'"))
			}
			// The home screen can miss a swipe while it still gets ready.
			tries, last, again = tries+1, time.Now(), again+1
			swipe()
		}
		answered = append(answered, time.Since(began).Milliseconds())
		b.close(machine)
		b.until(machine, 1, protocol.Closed)
	}
	t.Logf("%s, swipes that did nothing: %d, each took %d ms", name, again, opened)
	parts["open"], parts["the screen after a swipe"] = opened, answered
	for part, all := range parts {
		slices.Sort(all)
		t.Logf("%s, %s: half %d ms | p95 %d ms | slowest %d ms", name, part, all[len(all)/2], p95(all), all[len(all)-1])
	}
	if took := p95(opened); took > int64(most) {
		t.Errorf("p95 is %d ms and may be %d ms", took, most)
	}
}
