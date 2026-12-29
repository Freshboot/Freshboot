package changes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func compare(t *testing.T, before, after []inventory.Item) []Entry {
	t.Helper()
	slices.SortFunc(before, inventory.Compare)
	slices.SortFunc(after, inventory.Compare)
	var list bytes.Buffer
	out := inventory.NewWriter(&list)
	for _, item := range before {
		if err := out.Write(item); err != nil {
			t.Fatal(err)
		}
	}
	if err := out.Flush(); err != nil {
		t.Fatal(err)
	}
	c := Compare(&list)
	for _, item := range after {
		if err := c.Add(item); err != nil {
			t.Fatal(err)
		}
	}
	found, err := c.End()
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func text(entries []Entry) (lines []string) {
	for _, e := range entries {
		line := fmt.Sprintf("%s %s %s", e.Section, e.Change, e.Name)
		if len(e.Marks) > 0 {
			line += " " + strings.Join(e.Marks, ",")
		}
		if e.By != "" {
			line += " by " + e.By
		}
		if e.Personal {
			line += " personal"
		}
		if e.Hidden != "" {
			line += " hidden " + e.Hidden
		}
		lines = append(lines, line)
	}
	return lines
}

func expect(t *testing.T, got []Entry, want ...string) {
	t.Helper()
	if lines := text(got); !slices.Equal(lines, want) {
		t.Errorf("got\n\t%s\nwant\n\t%s", strings.Join(lines, "\n\t"), strings.Join(want, "\n\t"))
	}
}

func item(kind byte, name string, value ...string) inventory.Item {
	return inventory.Item{Kind: kind, Name: name, Value: inventory.Parts(value...)}
}

func TestCompareWindows(t *testing.T) {
	clean := []inventory.Item{
		item(inventory.Environment, "Path", `C:\Windows`),
		{Kind: inventory.File, Name: `C:\Windows\a.dll`, Size: 10, Time: 1},
		{Kind: inventory.File, Name: `C:\Windows\b.dll`, Size: 10, Time: 1},
		{Kind: inventory.File, Name: `C:\Users\User\same.txt`, Size: 3, Time: 1, Hash: strings.Repeat("a", 32)},
		item(inventory.Service, "Old", "manual", "service", "LocalSystem", "old.exe"),
	}
	now := []inventory.Item{
		item(inventory.Environment, "Path", `C:\Windows;C:\App`),
		{Kind: inventory.File, Name: `C:\Windows\a.dll`, Size: 12, Time: 2},
		{Kind: inventory.File, Name: `C:\Users\User\same.txt`, Size: 3, Time: 9, Hash: strings.Repeat("a", 32)},
		item(inventory.Folder, `C:\Program Files\App`),
		{Kind: inventory.File, Name: `C:\Program Files\App\app.exe`, Size: 100, Time: 5},
		{Kind: inventory.File, Name: `C:\Program Files\WindowsApps\Example.App_1.0.0.0_x64__abc\a.exe`, Size: 7, Time: 5},
		{Kind: inventory.File, Name: `C:\Users\User\AppData\Roaming\App\x.json`, Size: 1, Time: 5},
		{Kind: inventory.File, Name: `C:\Users\User\AppData\Local\Programs\App\x.exe`, Size: 1, Time: 5},
		item(inventory.Owner, `C:\Program Files\App\App.exe`, "The App"),
		item(inventory.Service, "Update", "automatic", "service", "LocalSystem", "u.exe"),
		item(inventory.Service, "Disk", "boot", "driver", "", "d.sys"),
		item(inventory.Task, `\App`, "enabled", "logon", "S-1-5-18", "t.exe"),
		item(inventory.Certificate, "ROOT\\AB", "CN=Example"),
		item(inventory.Handler, inventory.Parts("app:", "app"), "app.exe %1"),
		item(inventory.Firewall, "{1}", "v2.33|Action=Allow|Active=TRUE|Dir=In|LPort=80|Name=App|"),
		item(inventory.Firewall, "{2}", "v2.33|Action=Block|Active=TRUE|Dir=In|LPort=81|Name=App|"),
		item(inventory.Setting, `Software\App\Id`, "1"),
		item(inventory.Setting, `User Software\App\Id`, "1"),
	}
	expect(t, compare(t, clean, now),
		"services removed Old",
		"services added Update starts_by_itself,runs_as_system",
		"drivers added Disk driver,starts_by_itself",
		`tasks added \App starts_by_itself,runs_as_system`,
		"environment changed Path path",
		"firewall added {1} firewall_port",
		"firewall added {2}",
		`certificates added ROOT\AB certificate`,
		"handlers added app:",
		`files added C:\Program Files\App\app.exe by The App`,
		`files added C:\Program Files\WindowsApps\Example.App_1.0.0.0_x64__abc\a.exe by Example.App`,
		`files added C:\Users\User\AppData\Local\Programs\App\x.exe`,
		`files added C:\Users\User\AppData\Roaming\App\x.json personal`,
		`files changed C:\Windows\a.dll`,
		`files removed C:\Windows\b.dll`,
		`folders added C:\Program Files\App`,
		`settings added Software\App\Id`,
		`settings added User Software\App\Id personal`,
	)
}

func TestCompareLinux(t *testing.T) {
	now := []inventory.Item{
		{Kind: inventory.File, Name: "/usr/bin/app", Mode: 0o4755, Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/etc/apt/sources.list.d/app.list", Mode: 0o644, Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/home/user/.config/app/x", Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/home/user/.config/autostart/x.desktop", Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/var/lib/dpkg/status", Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/usr/share/mime/packages/app.xml", Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/usr/share/mime/mime.cache", Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/etc/hostname", Size: 5, Time: 1},
		{Kind: inventory.File, Name: "/home/user/Desktop/app.deb", Size: 5, Time: 1},
		item(inventory.Service, "app.timer", "enabled", "timer", "root", "daily"),
		item(inventory.Service, "app.service", "disabled", "service", "root", "/usr/bin/app"),
		item(inventory.Task, "/etc/cron.daily/app", "enabled", "daily", "root", "/etc/cron.daily/app"),
		item(inventory.Environment, "/etc/profile.d/app.sh", "export PATH=$PATH:/opt/app"),
	}
	found := compare(t, nil, now)
	Hide(found, nil, "FB-1", []string{"/home/user/Desktop/app.deb"})
	expect(t, found,
		"services added app.service",
		"tasks added app.timer starts_by_itself,runs_as_system",
		"tasks added /etc/cron.daily/app starts_by_itself,runs_as_system",
		"environment added /etc/profile.d/app.sh path",
		"files added /etc/apt/sources.list.d/app.list software_source",
		"files added /etc/hostname hidden freshboot",
		"files added /home/user/.config/app/x personal",
		"files added /home/user/.config/autostart/x.desktop",
		"files added /home/user/Desktop/app.deb hidden freshboot",
		"files added /usr/bin/app setuid",
		"files added /usr/share/mime/mime.cache hidden system",
		"files added /usr/share/mime/packages/app.xml",
		"files added /var/lib/dpkg/status hidden system",
	)
}

func TestNoise(t *testing.T) {
	idle := compare(t, nil, []inventory.Item{
		item(inventory.Folder, `C:\ProgramData\Notes-12`),
		{Kind: inventory.File, Name: `C:\Windows\Cache\FB-IDLE-3f2504e0-4f89-11d3-9a0c-0305e82c3301.db`, Size: 1},
		item(inventory.Service, "Sync_1a2b3", "manual", "service", "", "x.exe"),
	})
	var learned Noise
	learned.Learn(idle, "FB-IDLE")
	var saved bytes.Buffer
	if err := learned.Write(&saved); err != nil {
		t.Fatal(err)
	}
	noise, err := ReadNoise(&saved)
	if err != nil || noise.Len() != 3 {
		t.Fatalf("read %d names, %v", noise.Len(), err)
	}
	found := compare(t, nil, []inventory.Item{
		{Kind: inventory.File, Name: `C:\ProgramData\Notes-7\today.txt`, Size: 1},
		{Kind: inventory.File, Name: `C:\ProgramData\Notes\mine.txt`, Size: 1},
		{Kind: inventory.File, Name: `C:\Windows\Cache\fb-1234-AAAAAAAA-4f89-11d3-9a0c-0305e82c3301.db`, Size: 1},
		item(inventory.Service, "Sync_9f8e7", "manual", "service", "", "x.exe"),
		item(inventory.Service, "Sync", "manual", "service", "", "x.exe"),
	})
	Hide(found, noise, "FB-1234", nil)
	expect(t, found,
		"services added Sync runs_as_system",
		"services added Sync_9f8e7 runs_as_system hidden idle",
		`files added C:\ProgramData\Notes\mine.txt`,
		`files added C:\ProgramData\Notes-7\today.txt hidden idle`,
		`files added C:\Windows\Cache\fb-1234-AAAAAAAA-4f89-11d3-9a0c-0305e82c3301.db hidden idle`,
	)
}

func TestNothing(t *testing.T) {
	all := []inventory.Item{{Kind: inventory.File, Name: "/usr/bin/a", Size: 1, Time: 1}, item(inventory.Package, "a", "1")}
	expect(t, compare(t, slices.Clone(all), all))
}

func TestReport(t *testing.T) {
	r := Report{TookMs: 5, Entries: []Entry{
		{Section: Programs, Change: Added, Name: "App"},
		{Section: Files, Change: Added, Name: "/a", Size: 100, Marks: []string{Setuid}},
		{Section: Files, Change: Changed, Name: "/b", Size: 5, WasSize: 20, Personal: true},
		{Section: Files, Change: Added, Name: "/c", Size: 7, Hidden: Idle},
		{Section: Files, Change: Added, Name: "/installer", Size: 7},
	}}
	r.Hide([]string{"/installer"})
	var out bytes.Buffer
	if _, err := r.Write(&out, protocol.System{ID: "debian-13", Family: protocol.Linux}); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 6 {
		t.Fatalf("%d lines", len(lines))
	}
	var s Summary
	if err := json.Unmarshal([]byte(lines[0]), &s); err != nil {
		t.Fatal(err)
	}
	if s.Format != Format || s.Version != Version || s.Total != (Count{2, 1, 0}) || s.Sections[Files] != (Count{1, 1, 0}) ||
		s.AddedBytes != 100 || s.RemovedBytes != 15 || s.Marks[Setuid] != 1 || s.Hidden[Idle] != 1 || s.Hidden[Ours] != 1 ||
		s.Personal.Changed != 1 || s.Truncated {
		t.Fatalf("got %+v", s)
	}
}

// A machine can send whatever it wants.
func TestHostileNames(t *testing.T) {
	found := compare(t, nil, []inventory.Item{
		item(inventory.File, "/tmp/\u202egnp.exe\n"), {Kind: inventory.Service, Name: "x", Value: "one"}, {Kind: inventory.Handler, Name: "none"},
	})
	for _, e := range found {
		if strings.ContainsAny(e.Name, "\n\u202e") {
			t.Errorf("%q was kept", e.Name)
		}
	}
	if len(found) != 3 {
		t.Errorf("%d entries", len(found))
	}
}

func TestFilesOfTheSystem(t *testing.T) {
	for name, want := range map[string]string{
		"/var/log/app.log": "", "/var/log/app/today": "", "/var/log/dpkgapp": "",
		"/var/log/dpkg.log": System, "/var/log/apt/history.log": System, "/var/log/syslog.1": System,
		"/var/log/dnf5.log": System, "/var/log/Xorg.0.log": System, "/var/log/journal/1/system.journal": System,
		"/etc/mailcap": System, "/etc/mailcap.order": "", "/etc/app/mailcap": "",
		"/var/lib/AccountsService/users/user":                                  System,
		"/home/user/.local/share/akonadi/search_db/collections/postlist.glass": System, "/home/user/.local/share/akonadi.app/x": "",
		"/home/user/.cache/ksycoca6_en_x=.lock": System, "/home/user/.cache/app": "",
		"/home/user/.local/state/kickerstaterc": System, "/home/user/.local/share/flatpak/db": System, "/home/user/.local/share/flatpak/app/x": "",
		`C:\Users\User\AppData\Local\Packages\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\LocalState\x`: System,
		`C:\Users\User\AppData\Local\Packages\Microsoft.PowerShell_8wekyb3d8bbwe\LocalState\x`:        "",
		`C:\Users\User\AppData\Local\Packages\App_1\SystemAppData\Helium\User.dat`:                    System,
		`C:\ProgramData\Packages\App_1\S-1-5-21\SystemAppData\Helium`:                                 System,
		`C:\Users\User\AppData\Local\Packages\App_1\LocalCache\Roaming\Microsoft\Windows\Start Menu`:  System,
		`C:\Users\User\AppData\Local\Packages\App_1\LocalCache\Roaming\App`:                           "",
		`C:\Users\User\AppData\Local\Packages\App_1\LocalCache\Local\file`:                            "",
		`C:\Windows\System32\perfc009.dat`:                                                            System, `C:\Windows\System32\performer.dll`: "",
	} {
		found := compare(t, nil, []inventory.Item{item(inventory.File, name)})
		Hide(found, nil, "FB-1", nil)
		if found[0].Hidden != want {
			t.Errorf("%s is hidden as %q, want %q", name, found[0].Hidden, want)
		}
	}
}

func TestPackagesOfLinux(t *testing.T) {
	for name, want := range map[string]string{
		"app:amd64": "app", "app:all": "app", "lib.6.x86_64": "lib.6", "app.noarch": "app", "app:i386": "", "snap app": "", "{1234}": "",
	} {
		found := compare(t, nil, []inventory.Item{item(inventory.Package, name, "0:1.2-3")})[0]
		if found.Name != name || found.Title != want || want != "" && found.Value != "1.2-3" {
			t.Errorf("%s has the title %q and version %q", name, found.Title, found.Value)
		}
	}
}

func TestWhatWindowsDoesAfterASetup(t *testing.T) {
	for _, one := range []struct {
		kind byte
		name string
		want string
	}{
		{inventory.Setting, `Software\Policies\Microsoft\PeerDist\`, System},
		{inventory.Setting, `32 bit Software\Policies\Microsoft\Windows\IPSec\Policy\Local\`, System},
		{inventory.Setting, `Software\Policies\Microsoft\PeerDist\Service\Enable`, ""},
		{inventory.Task, `\Microsoft\Windows\Application Experience\PcaPatchDbTask`, System},
		{inventory.Task, `\Microsoft\Windows\Application Experience\Other`, ""},
		{inventory.File, `C:\Users\user\AppData\Local\PeerDistRepub\x`, System},
	} {
		found := compare(t, nil, []inventory.Item{item(one.kind, one.name)})
		Hide(found, nil, "FB-1", nil)
		if found[0].Hidden != one.want {
			t.Errorf("%s is hidden as %q, want %q", one.name, found[0].Hidden, one.want)
		}
	}
}

func TestTheServiceWindowsTurnsOnAfterASetup(t *testing.T) {
	const program = `%systemroot%\system32\svchost.exe -k LocalSystemNetworkRestricted -p`
	was := item(inventory.Service, "PcaSvc", "manual", "service", "LocalSystem", program)
	for _, one := range []struct {
		what string
		now  []inventory.Item
		want string
	}{
		{"turned on", []inventory.Item{item(inventory.Service, "PcaSvc", "automatic", "service", "LocalSystem", program)}, System},
		{"another program", []inventory.Item{item(inventory.Service, "PcaSvc", "automatic", "service", "LocalSystem", `C:\x.exe`)}, ""},
		{"turned off", []inventory.Item{item(inventory.Service, "PcaSvc", "disabled", "service", "LocalSystem", program)}, ""},
		{"removed", nil, ""},
	} {
		found := compare(t, []inventory.Item{was}, one.now)
		Hide(found, nil, "FB-1", nil)
		if len(found) != 1 || found[0].Hidden != one.want {
			t.Errorf("%s: %+v, want it hidden as %q", one.what, found, one.want)
		}
	}
}

func TestSameWithoutAHash(t *testing.T) {
	file := inventory.Item{Kind: inventory.File, Name: "/a", Size: 3, Time: 5, Hash: strings.Repeat("a", 32)}
	now := file
	now.Hash = ""
	if !same(file, now) {
		t.Error("a file with the same time changed")
	}
	now.Time++
	if same(file, now) {
		t.Error("a file with another time is the same")
	}
	long := inventory.Item{Kind: inventory.Setting, Name: "a", Value: "b"}
	longer := long
	longer.Hash = file.Hash
	if same(long, longer) {
		t.Error("a setting that got longer is the same")
	}
}
