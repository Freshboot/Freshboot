package apps

import (
	"context"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const downloads = `C:\Users\User\Downloads\`

func adds(apps ...helper.App) func(*fake) {
	return func(f *fake) { f.apps = append(f.apps, apps...) }
}

var joplin = helper.App{
	Kind: helper.AppMenu, ID: `user\Joplin.lnk`, Name: "Joplin", Path: `C:\Users\User\AppData\Local\Programs\Joplin\Joplin.exe`,
	Folder: `C:\Users\User\AppData\Local\Programs\Joplin`,
}

func TestInstallRunsEveryKindItsOwnWay(t *testing.T) {
	const deb, rpm = "/home/user/Downloads/app.deb", "/home/user/Downloads/app.rpm"
	for name, test := range map[string]struct {
		family, path, kind, installer string
		arguments                     []string
		answers                       []answer
		// line is a part of the command, as who runs it and what it says.
		line string
		// want is what can be opened or the message, code the kind of problem.
		want, code string
	}{
		"nsis": {
			family: protocol.Windows, path: downloads + "Joplin-Setup-3.7.27.exe", kind: "exe", installer: "nsis",
			arguments: []string{`/D=C:\My Apps\Joplin`},
			line:      `user: "` + downloads + `Joplin-Setup-3.7.27.exe" /S /D=C:\My Apps\Joplin`, want: "Joplin",
		},
		"nsis for administrators": {
			family: protocol.Windows, path: downloads + "npp.exe", kind: "exe", installer: "nsis",
			answers: []answer{{has: "npp.exe", err: helper.ErrNeedsAdmin}, {has: "npp.exe", then: adds(joplin)}},
			line:    `admin: "` + downloads + `npp.exe" /S`, want: "Joplin",
		},
		"inno that failed": {
			family: protocol.Windows, path: downloads + "a.exe", kind: "exe", installer: "inno",
			answers: []answer{{has: "a.exe", code: 4}}, line: "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART",
			want: "The installer ended with exit code 4: copying or changing something failed", code: codeInstaller,
		},
		"msi": {
			family: protocol.Windows, path: downloads + "7z.msi", kind: "msi", arguments: []string{`INSTALLDIR=C:\My Apps`},
			line: `admin: msiexec.exe /i "` + downloads + `7z.msi" /qn /norestart /l*v "C:\Windows\Temp\`, want: "Joplin",
		},
		"msi that wants a restart": {
			family: protocol.Windows, path: downloads + "7z.msi", kind: "msi",
			answers: []answer{{has: "msiexec", code: 3010, then: adds(joplin)}}, want: restartNeeded,
		},
		"msi that failed": {
			family: protocol.Windows, path: downloads + "7z.msi", kind: "msi",
			answers: []answer{{has: "msiexec", code: 1603}},
			want:    "The installer ended with exit code 1603: a step of the installation failed", code: codeInstaller,
		},
		"wix": {
			family: protocol.Windows, path: downloads + "b.exe", kind: "exe", installer: "wix",
			answers: []answer{{has: "b.exe", code: -2147023673}}, // HRESULT 0x800704C7
			line:    `b.exe" /quiet /norestart /log "`, want: "The installer ended with exit code 0x800704C7", code: codeInstaller,
		},
		"squirrel": {
			family: protocol.Windows, path: downloads + "c.exe", kind: "exe", installer: "squirrel", line: `c.exe" --silent`, want: "Joplin",
		},
		"msix without trust": {
			family: protocol.Windows, path: downloads + "d.msix", kind: "msix",
			answers: []answer{{has: "powershell.exe", code: 1, out: "Deployment failed with HRESULT: 0x800B0109, A certificate chain"}},
			want:    "Windows does not trust the certificate this package is signed with", code: codeInstaller,
		},
		"a program": {
			family: protocol.Windows, path: downloads + "tool-1.2-x64.exe", kind: "exe", installer: "program", want: "tool",
		},
		"for another processor": {
			family: protocol.Windows, path: downloads + "e.exe", kind: "exe", installer: "nsis",
			answers: []answer{{has: "e.exe", err: &protocol.Error{Code: protocol.CodeInternal, Message: "e.exe is not a valid Win32 application"}}},
			want:    "Windows can't run this file. It is damaged or made for another processor", code: codeInstaller,
		},
		"deb": {
			family: protocol.Linux, path: deb, kind: "deb", want: "Joplin",
			answers: []answer{{has: "command -v"}, {has: "install -y '" + deb + "'", then: adds(joplin)}},
			line:    "admin: LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive apt-get",
		},
		"deb with old lists": {
			family: protocol.Linux, path: deb, kind: "deb", want: "Joplin", line: "update",
			answers: []answer{
				{has: "command -v"},
				{has: "install -y", code: 100, out: "Reading state information...\nSolving dependencies...\nThe following packages have unmet dependencies:\n app : Depends: libfoo1 but it is not installable\n"},
				{has: "install -y", then: adds(joplin)},
			},
		},
		"deb with a missing package": {
			family: protocol.Linux, path: deb, kind: "deb", code: codeMissing,
			answers: []answer{{has: "command -v"}, {has: "install -y", code: 100, out: " app : Depends: libfoo1 (>= 2.0) but it is not installable\n       Depends: libbar:amd64 but it is not going to be installed\n"}},
			want:    "It needs packages that Debian 13 does not have: libfoo1 (>= 2.0), libbar",
		},
		"deb for another processor": {
			family: protocol.Linux, path: deb, kind: "deb", code: codeInstaller,
			answers: []answer{{has: "command -v"}, {has: "install -y", code: 100, out: "package architecture (arm64) does not match system (amd64)"}},
			want:    "This package is made for arm64, and this machine is amd64",
		},
		"rpm on Debian": {
			family: protocol.Linux, path: rpm, kind: "rpm", answers: []answer{{has: "command -v dnf", code: 1}},
			want: "Debian 13 does not use .rpm packages", code: codeInstaller,
		},
		"rpm with a missing package": {
			family: protocol.Linux, path: rpm, kind: "rpm", code: codeMissing,
			answers: []answer{{has: "command -v"}, {has: "dnf install", code: 1, out: "  - nothing provides libfoo.so.1()(64bit) needed by app-1.0-1.x86_64\n"}},
			want:    "It needs packages that Debian 13 does not have: libfoo.so.1()(64bit)",
		},
		"flatpak without a runtime": {
			family: protocol.Linux, path: "/a.flatpak", kind: "flatpak", code: codeMissing,
			answers: []answer{{has: "command -v"}, {has: "flatpak install", code: 1, out: "error: The application org.a/x86_64/master requires the runtime org.gnome.Platform/x86_64/49 which was not found"}},
			want:    "It needs the runtime org.gnome.Platform/x86_64/49, and Debian 13 has no source for it",
		},
		"snap without snapd": {
			family: protocol.Linux, path: "/a.snap", kind: "snap", answers: []answer{{has: "command -v snap", code: 127}},
			want: "Debian 13 has no snaps. People have to install snapd", code: codeMissing,
		},
		"classic snap": {
			family: protocol.Linux, path: "/a.snap", kind: "snap", line: "snap install --dangerous --classic '/a.snap'", want: "Joplin",
			answers: []answer{{has: "command -v"}, {has: "--classic", then: adds(joplin)}, {has: "--dangerous", code: 1, out: "requires classic confinement"}},
		},
		"AppImage": {
			family: protocol.Linux, path: "/home/user/Downloads/KeePassXC-2.8.0-x86_64.AppImage", kind: "appimage", line: "user: chmod +x", want: "KeePassXC",
		},
		"zip": {
			family: protocol.Linux, path: "/home/user/Downloads/tool-1.2-linux.zip", kind: "zip", want: "tool", line: "unzip -q -o",
			answers: []answer{{has: "find ", out: "/home/user/Downloads/tool-1.2-linux/tool\n/home/user/Downloads/tool-1.2-linux/install.sh\n"}},
		},
		"zip without a program": {
			family: protocol.Windows, path: downloads + "docs.zip", kind: "zip", want: "There is no program in this archive", code: codeInstaller,
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				if test.answers == nil {
					test.answers = []answer{{has: baseName(test.path), then: adds(joplin)}}
				}
				f, m := newFake(t, test.family, test.answers...)
				result, err := m.Install(t.Context(), test.path, protocol.InstallParams{
					File: protocol.FileRef{Name: baseName(test.path)}, Kind: test.kind, Installer: test.installer,
					Arguments: test.arguments, Mode: protocol.InstallQuiet, TimeoutSeconds: 600,
				}, func(string) {})
				got, code := result.Message, ""
				if err != nil {
					known := problem(t, err)
					got, code = known.Message, known.Code
				} else if got == "" && len(result.Apps) > 0 {
					got = result.Apps[0].Name
				}
				if !strings.HasPrefix(got, test.want) || code != test.code {
					t.Errorf("got %q %s\nwant %q %s", got, code, test.want, test.code)
				}
				if test.line != "" && !strings.Contains(strings.Join(all(f), "\n"), test.line) {
					t.Errorf("no command has %s:\n%s", test.line, strings.Join(all(f), "\n"))
				}
			})
		})
	}
}

func TestAddedHasWhatAPersonInstalledToo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, m := newFake(t, protocol.Windows)
		f.apps = []helper.App{{Kind: helper.AppMenu, ID: "edge", Name: "Edge", Path: `C:\Edge\edge.exe`}}
		if err := m.Remember(t.Context()); err != nil {
			t.Fatal(err)
		}
		_, err := m.Install(t.Context(), downloads+"tool.exe", protocol.InstallParams{Kind: "exe", Installer: "program", Mode: protocol.InstallQuiet, TimeoutSeconds: 60}, func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		f.apps = append(f.apps, joplin)
		got, err := m.Added(t.Context())
		if err != nil || len(got) != 2 || got[0].Name != "tool" || got[1].Name != "Joplin" {
			t.Errorf("got %v %v", got, err)
		}
	})
}

func all(f *fake) []string { return f.lines("") }

func TestInstallReadsAndRemovesTheLog(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, m := newFake(t, protocol.Windows, answer{has: "msiexec", code: 1603})
		var log []byte
		for _, char := range "\uFEFFAction start\r\nThe service did not start\r\nCustomAction Boom returned actual error code 1603\r\nReturn value 3.\r\n" {
			log = append(log, byte(char), byte(char>>8))
		}
		f.files[folderOfLogs+`\freshboot-`] = string(log)
		_, err := m.Install(t.Context(), downloads+"a.msi", protocol.InstallParams{Kind: "msi", Mode: protocol.InstallQuiet, TimeoutSeconds: 600}, func(string) {})
		details := strings.Join(problem(t, err).Details, "\n")
		if !strings.Contains(details, "CustomAction Boom") || !strings.Contains(details, "The service did not start") {
			t.Errorf("the lines are %s", details)
		}
		if !strings.Contains(strings.Join(f.notes, "\n"), "Action start") {
			t.Error("the log of the installer is not in the log of the machine")
		}
		if len(f.lines("del /F /Q")) != 1 {
			t.Error("our log file is still in the machine")
		}
	})
}

func TestInstallerThatWaitsForAClick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const path = downloads + "setup.exe"
		f, m := newFake(t, protocol.Windows, answer{has: "setup.exe", took: time.Hour})
		f.later(5*time.Second, func() {
			f.processes = []helper.Process{{ID: 7, Path: path}, {ID: 8, Parent: 7, Path: `C:\Temp\is-1.tmp`, Work: 1000}}
			f.show(helper.Window{ID: "1", Title: "Another app", Process: 99})
			f.show(helper.Window{ID: "2", Title: "Setup", Process: 8, Message: "Really?"})
		})
		said := ""
		began := time.Now()
		_, err := m.Install(t.Context(), path, protocol.InstallParams{Kind: "exe", Installer: "nsis", Mode: protocol.InstallQuiet, TimeoutSeconds: 1800}, func(message string) { said = message })
		known := problem(t, err)
		if known.Code != codeWaiting || !strings.Contains(known.Message, `"Setup: Really?"`) {
			t.Errorf("got %s %s", known.Code, known.Message)
		}
		if !strings.Contains(said, "waits for a click") {
			t.Errorf("nobody was told before: %q", said)
		}
		if took := time.Since(began); took < 2*time.Minute || took > 3*time.Minute {
			t.Errorf("it took %v", took)
		}
	})
}

func TestInstallerThatWorksIsNotWaiting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const path = downloads + "setup.exe"
		f, m := newFake(t, protocol.Windows, answer{has: "setup.exe", took: 10 * time.Minute, then: adds(joplin)})
		f.show(helper.Window{ID: "2", Title: "Setup", Process: 7})
		f.windows = nil
		f.later(time.Second, func() {
			f.processes = []helper.Process{{ID: 7, Path: path}}
			f.show(helper.Window{ID: "2", Title: "Installing", Process: 7})
		})
		for i := range 60 {
			f.later(time.Duration(i+2)*10*time.Second, func() { f.processes[0].Work += 1000 })
		}
		result, err := m.Install(t.Context(), path, protocol.InstallParams{Kind: "exe", Installer: "nsis", Mode: protocol.InstallQuiet, TimeoutSeconds: 1800}, func(string) {})
		if err != nil || len(result.Apps) != 1 {
			t.Errorf("got %+v %v", result, err)
		}
	})
}

func TestInstallHasALimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		_, m := newFake(t, protocol.Windows, answer{has: "setup.exe", took: time.Hour})
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
		defer cancel()
		_, err := m.Install(ctx, downloads+"setup.exe", protocol.InstallParams{Kind: "exe", Installer: "nsis", Mode: protocol.InstallQuiet, TimeoutSeconds: 300}, func(string) {})
		if known := problem(t, err); known.Code != protocol.CodeTimedOut || !strings.Contains(known.Message, "5 minutes") {
			t.Errorf("got %s %s", known.Code, known.Message)
		}
	})
}

func TestInstallByHandOpensTheFile(t *testing.T) {
	for name, test := range map[string]struct {
		mode, installer string
		shows           bool
		want            string
	}{
		"as asked":             {protocol.InstallManual, "nsis", true, byHandMessage},
		"an unknown installer": {protocol.InstallQuiet, "", true, "Freshboot does not know this installer, so it is open for you"},
		"nothing comes up":     {protocol.InstallManual, "nsis", false, ""},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, m := newFake(t, protocol.Windows)
				f.open = func() (int, error) {
					if test.shows {
						f.show(helper.Window{ID: "1", Title: "Windows protected your PC"})
					}
					return 1, nil
				}
				result, err := m.Install(t.Context(), downloads+"Setup.exe", protocol.InstallParams{Kind: "exe", Installer: test.installer, Mode: test.mode, TimeoutSeconds: 600}, func(string) {})
				if test.want == "" {
					_ = problem(t, err)
				} else if err != nil || !strings.HasPrefix(result.Message, test.want) || len(result.Apps) > 0 {
					t.Errorf("got %+v %v", result, err)
				}
				if len(f.opened) != 1 || f.opened[0].Path != downloads+"Setup.exe" {
					t.Errorf("opened %v", f.opened)
				}
			})
		})
	}
}

func TestAcceptsSaysNoBeforeTheCopy(t *testing.T) {
	windows := protocol.System{Name: "Windows 11", Family: protocol.Windows}
	linux := protocol.System{Name: "Debian 13", Family: protocol.Linux}
	for _, test := range []struct {
		system     protocol.System
		file, mode string
		want       string
	}{
		{windows, "a.MSI", protocol.InstallQuiet, ""},
		{windows, "a.deb", protocol.InstallQuiet, "Windows 11 can't install .deb files"},
		{windows, "a.deb", protocol.InstallCopy, ""},
		{linux, "a.tar.gz", protocol.InstallManual, ""},
		{linux, "program", protocol.InstallQuiet, ""},
		{linux, "a.pdf", protocol.InstallQuiet, "Freshboot does not know how to install a.pdf"},
	} {
		err := Accepts(test.system, protocol.InstallParams{File: protocol.FileRef{Name: test.file}, Mode: test.mode})
		if (err == nil) != (test.want == "") || err != nil && err.Error() != test.want {
			t.Errorf("%s on %s: %v", test.file, test.system.Name, err)
		}
	}
}

func TestToOpenHasTheAppFirst(t *testing.T) {
	menu := func(name, path string) helper.App {
		return helper.App{Kind: helper.AppMenu, ID: name + ".lnk", Name: name, Path: path}
	}
	got := toOpen([]helper.App{
		menu("Foo Settings", `C:\Foo\settings.exe`),
		menu("Uninstall Foo", `C:\Foo\unins000.exe`),
		menu("Foo Website", `C:\Foo\foo.url`),
		menu("Foo", `C:\Foo\foo.exe`),
		menu("Foo", `C:\Foo\foo.exe`),
		{Kind: helper.AppService, ID: "foosvc", Name: "Foo Service"},
		{Kind: helper.AppMenu, ID: strings.Repeat("x", 2000), Name: "Too long"},
	}, "foo")
	if len(got) != 2 || got[0].Name != "Foo" || got[1].Name != "Foo Settings" {
		t.Errorf("got %v", got)
	}
}

func TestNamesOfFiles(t *testing.T) {
	for file, want := range map[string]string{
		"Joplin-Setup-3.7.27.exe": "Joplin", "npp.8.9.9.1.Installer.x64.exe": "npp", "VSCodiumUserSetup-x64-1.1.exe": "VSCodiumUserSetup",
		"KeePassXC-2.8.0-x86_64.AppImage": "KeePassXC", "my-app_1.0_amd64.deb": "my-app", "tool": "tool", "-.exe": "-",
	} {
		if got := nameOf(file); got != want {
			t.Errorf("%s is %s, want %s", file, got, want)
		}
	}
}

func TestSortPrograms(t *testing.T) {
	programs, installers := sortPrograms([]string{
		`C:\d\app\sub\helper.exe`, `C:\d\app\app-setup.exe`, `C:\d\app\tool.exe`, `C:\d\app\chrome_crashpad_handler.exe`,
		`C:\elsewhere\tool.exe`, `C:\d\app\run.bat`, "",
	}, `C:\d\app\`, "Tool")
	if len(programs) != 2 || programs[0].Name != "tool" || len(installers) != 1 {
		t.Errorf("got %v and %v", programs, installers)
	}
}

func TestArgumentsStayWhole(t *testing.T) {
	got := words([]string{"/S", `NAME=My "App"`, `a b\`, "", `/D=C:\My Apps`})
	want := ` /S NAME="My \"App\"" "a b\\" "" /D=C:\My Apps`
	if got != want {
		t.Errorf("got %s\nwant %s", got, want)
	}
	m := &Machine{system: protocol.System{Family: protocol.Linux}}
	if got := m.single(`it's; rm`); got != `'it'\''s; rm'` {
		t.Error(got)
	}
}

func TestUsefulLeavesOutTheTalk(t *testing.T) {
	got := useful("Reading state information...\nSolving dependencies...\nThe following packages have unmet dependencies:\n app : Depends: libfoo1 but it is not installable\nE: Unable to correct problems\n")
	want := []string{"The following packages have unmet dependencies:", "app : Depends: libfoo1 but it is not installable", "E: Unable to correct problems"}
	if !slices.Equal(got, want) {
		t.Errorf("got %q", got)
	}
}
