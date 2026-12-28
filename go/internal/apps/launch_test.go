package apps

import (
	"context"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func code(n int) *int { return &n }

// start opens Joplin in a Windows machine where it already has process 1 and
// more happens later.
func start(t *testing.T, f *fake, m *Machine) (host.Seen, error) {
	t.Helper()
	f.apps = append(f.apps, joplin)
	return m.Launch(t.Context(), protocol.LaunchParams{Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: joplin.ID}, TimeoutSeconds: 60})
}

func TestLaunchSaysWhatItSaw(t *testing.T) {
	const program = `C:\Users\User\AppData\Local\Programs\Joplin\Joplin.exe`
	mine := helper.Window{ID: "1", Title: "Joplin", Program: "Joplin.exe", Process: 10}
	for name, test := range map[string]struct {
		then func(f *fake)
		// want is the outcome, or the code of a failure.
		want, message string
	}{
		"its window": {
			then: func(f *fake) { f.later(5*time.Second, func() { f.show(mine) }) },
			want: "opened", message: "Joplin",
		},
		"the window of a child": {
			then: func(f *fake) {
				f.later(5*time.Second, func() {
					f.processes = append(f.processes, helper.Process{ID: 11, Parent: 10, Path: `C:\Temp\x.exe`})
					window := mine
					window.Process = 11
					f.show(window)
				})
			},
			want: "opened", message: "Joplin",
		},
		"it starts itself again": {
			then: func(f *fake) {
				f.later(2*time.Second, func() { f.end(helper.Ended{Process: 10, Name: "Joplin.exe", ExitCode: code(0)}) })
				f.later(4*time.Second, func() {
					f.run(helper.Process{ID: 20, Parent: 3, Path: program})
					window := mine
					window.Process = 20
					f.show(window)
				})
			},
			want: "opened", message: "Joplin",
		},
		"a window of something else": {
			then: func(f *fake) {
				f.later(5*time.Second, func() { f.show(helper.Window{ID: "9", Title: "Update", Program: "other.exe", Process: 99}) })
			},
			want: "unverified", message: `A window came up, but nothing says that it belongs to Joplin: "Update" of other.exe`,
		},
		"a program for the console": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					f.show(helper.Window{ID: "9", Title: "Joplin", Class: "CASCADIA_HOSTING_WINDOW_CLASS", Program: "WindowsTerminal.exe", Process: 99})
				})
			},
			want: "opened", message: "Joplin",
		},
		"a hidden window": {
			then: func(f *fake) { f.later(time.Second, func() { f.windows = append(f.windows, mine) }) },
			want: "no_window", message: "It runs, but it showed no window in 60 seconds",
		},
		"no window": {
			then: func(*fake) {},
			want: "no_window", message: "It runs, but it showed no window in 60 seconds",
		},
		"ends well at once": {
			then: func(f *fake) {
				f.later(time.Second, func() { f.end(helper.Ended{Process: 10, Name: "Joplin.exe", ExitCode: code(0)}) })
			},
			want: "no_window", message: "It ended right away with exit code 0 and showed no window",
		},
		"ends with a code": {
			then: func(f *fake) {
				f.later(time.Second, func() { f.end(helper.Ended{Process: 10, Name: "Joplin.exe", ExitCode: code(3)}) })
			},
			want: codeEnded, message: "It ended right away with exit code 3",
		},
		"crashes": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					f.end(helper.Ended{Process: 10, Name: "Joplin.exe", ExitCode: code(-1073741819), Crashed: true})
					f.logs = append(f.logs,
						protocol.LogEntry{Level: "error", Source: "Application Error", Text: "Faulting application name: Joplin.exe"},
						protocol.LogEntry{Level: "error", Source: "Application Error", Text: "Faulting application name: other.exe"})
				})
			},
			want: codeCrashed, message: "It crashed right away: it used memory that does not belong to it (0xC0000005)",
		},
		"crashes, and its reporter's id is given again": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					f.processes = append(f.processes, helper.Process{ID: 11, Parent: 10, Started: 200, Path: `C:\Windows\System32\WerFault.exe`})
				})
				f.later(3*time.Second, func() {
					f.end(helper.Ended{Process: 10, Name: "Joplin.exe", ExitCode: code(-1073741819), Crashed: true})
					f.processes = slices.DeleteFunc(f.processes, func(one helper.Process) bool { return one.ID == 11 })
					f.run(helper.Process{ID: 11, Parent: 3, Started: 300, Path: `C:\Windows\System32\svchost.exe`})
				})
			},
			want: codeCrashed, message: "It crashed right away: it used memory that does not belong to it (0xC0000005)",
		},
		"only a message about .NET": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					window := mine
					window.Title, window.Message = "Joplin.exe", "You must install .NET to run this application."
					f.show(window)
				})
			},
			want: codeMissing, message: "It needs a .NET version that Windows 11 does not have",
		},
		"the reason for a message is only in the log": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					window := mine
					window.Title, window.Message = "Joplin.exe", " "
					f.show(window)
					f.logs = append(f.logs, protocol.LogEntry{Level: "error", Source: ".NET Runtime", Text: "Description: A .NET application failed.\nApplication: Joplin.exe\n\nMessage: You must install .NET to run this application.\n\nArchitecture: x64\n.NET location: Not found"})
				})
			},
			want: codeMissing, message: "It needs a .NET version that Windows 11 does not have",
		},
		"a bubble on its window": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					bubble := mine
					bubble.ID, bubble.Title, bubble.Owned = "8", "Translate this page?", true
					f.show(bubble)
					f.show(mine)
				})
			},
			want: "opened", message: "Joplin",
		},
		"only a message with an error": {
			then: func(f *fake) {
				f.later(time.Second, func() {
					window := mine
					window.Title, window.Message = "Error", "It broke"
					f.show(window)
				})
			},
			want: codeMessage, message: `It only showed the message "Error: It broke"`,
		},
		"a system that can't tell": {
			then: func(f *fake) { f.blind = true },
			want: "unverified", message: "The app was started, but this system can't tell if it has a window",
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, m := newFake(t, protocol.Windows)
				f.show(helper.Window{ID: "0", Title: "Taskbar", Process: 2})
				f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: program}), nil }
				test.then(f)
				seen, err := start(t, f, m)
				got, message := string(seen.Outcome), seen.Message
				if err != nil {
					known := problem(t, err)
					got, message = known.Code, known.Message
					if strings.Contains(strings.Join(known.Details, ""), "other.exe") {
						t.Error("the details are of another program")
					}
				} else if seen.Window != nil {
					message = seen.Window.Title
				}
				if got != test.want || message != test.message {
					t.Errorf("got %s %q\nwant %s %q", got, message, test.want, test.message)
				}
				if (seen.Window != nil) != (got == "opened") {
					t.Error("only an app that opened has a window")
				}
			})
		})
	}
}

func TestLaunchKeepsWatching(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, m := newFake(t, protocol.Windows)
		f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: joplin.Path}), nil }
		f.later(2*time.Second, func() { f.show(helper.Window{ID: "1", Title: "Joplin", Process: 10}) })
		seen, err := start(t, f, m)
		if err != nil || seen.Outcome != protocol.Opened {
			t.Fatal(seen, err)
		}
		f.later(10*time.Minute, func() {
			f.end(helper.Ended{Process: 10, Name: "Joplin.exe", ExitCode: code(-1073741819), Crashed: true})
		})
		known := problem(t, seen.After(t.Context(), func(protocol.Window) { t.Error("it opened again") }))
		if known.Code != codeCrashed || !strings.HasPrefix(known.Message, "It crashed after 10 minutes") {
			t.Errorf("got %s %s", known.Code, known.Message)
		}
	})
}

func TestLaunchKeepsWaitingForAWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, m := newFake(t, protocol.Windows)
		f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: joplin.Path}), nil }
		seen, err := start(t, f, m)
		if err != nil || seen.Outcome != protocol.NoWindow {
			t.Fatal(seen, err)
		}
		f.later(time.Minute, func() { f.show(helper.Window{ID: "1", Title: "Joplin", Process: 10}) })
		// A person closes it, which is no failure.
		f.later(2*time.Minute, func() { f.end(helper.Ended{Process: 10, ExitCode: code(0)}) })
		title := ""
		if err := seen.After(t.Context(), func(window protocol.Window) { title = window.Title }); err != nil || title != "Joplin" {
			t.Errorf("got %q %v", title, err)
		}
	})
}

func TestLaunchOnLinux(t *testing.T) {
	const image = "/home/user/Downloads/KeePassXC.AppImage"
	open := func(t *testing.T, f *fake, m *Machine) (host.Seen, error) {
		return m.Launch(t.Context(), protocol.LaunchParams{Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: image}, TimeoutSeconds: 60})
	}
	t.Run("a signal", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f, m := newFake(t, protocol.Linux)
			f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: image}), nil }
			f.later(time.Second, func() {
				f.end(helper.Ended{Process: 10, Name: "KeePassXC.AppImage", Reason: "SIGSEGV", Crashed: true})
			})
			_, err := open(t, f, m)
			if known := problem(t, err); known.Code != codeCrashed || known.Message != "It crashed right away: it used memory that does not belong to it (SIGSEGV)" {
				t.Errorf("got %+v", known)
			}
		})
	})
	t.Run("a missing library", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f, m := newFake(t, protocol.Linux)
			f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: image}), nil }
			f.later(time.Second, func() {
				f.end(helper.Ended{Process: 10, Name: "KeePassXC.AppImage", ExitCode: code(127)})
				f.logs = append(f.logs, protocol.LogEntry{Level: "info", Source: "KeePassXC.AppI", Text: "nothing of ours"},
					protocol.LogEntry{Level: "info", Source: "KeePassXC.AppIm", Text: "keepassxc: error while loading shared libraries: libcrypto.so.3: cannot open shared object file"})
			})
			_, err := open(t, f, m)
			if known := problem(t, err); known.Code != codeMissing || known.Message != "It needs the library libcrypto.so.3, and Debian 13 does not have it" || len(known.Details) != 1 {
				t.Errorf("got %+v", known)
			}
			if want := (protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: image}); !slices.Equal(f.opened, []protocol.LaunchTarget{want}) {
				t.Errorf("the helper was told to open %+v", f.opened)
			}
		})
	})
	t.Run("a missing library, and it ended before the log knew its name", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f, m := newFake(t, protocol.Linux)
			f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: image}), nil }
			f.later(time.Second, func() {
				f.end(helper.Ended{Process: 10, Name: "KeePassXC.AppImage", ExitCode: code(127)})
				f.logs = append(f.logs, protocol.LogEntry{Level: "info", Source: "KeePassXC.AppI", Text: "nothing of ours"},
					protocol.LogEntry{Level: "info", Source: helper.SourceApp, Text: "keepassxc: error while loading shared libraries: libcrypto.so.3: cannot open shared object file"})
			})
			_, err := open(t, f, m)
			if known := problem(t, err); known.Code != codeMissing || known.Message != "It needs the library libcrypto.so.3, and Debian 13 does not have it" || len(known.Details) != 1 {
				t.Errorf("got %+v", known)
			}
			if want := (protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: image}); !slices.Equal(f.opened, []protocol.LaunchTarget{want}) {
				t.Errorf("the helper was told to open %+v", f.opened)
			}
		})
	})
	t.Run("it can't start", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f, m := newFake(t, protocol.Linux)
			f.open = func() (int, error) {
				return 0, &protocol.Error{Code: protocol.CodeInternal, Message: "fork/exec: exec format error"}
			}
			_, err := open(t, f, m)
			if known := problem(t, err); known.Code != codeLaunch || !strings.Contains(known.Message, "another processor") {
				t.Errorf("got %+v", known)
			}
		})
	})
	t.Run("a window without a process", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f, m := newFake(t, protocol.Linux)
			f.apps = []helper.App{{Kind: helper.AppMenu, ID: "org.gnome.Gedit", Name: "Text", Path: "/usr/bin/gedit"}}
			f.open = func() (int, error) { return 0, nil }
			f.later(time.Second, func() { f.show(helper.Window{ID: "1", Title: "Untitled", Class: "org.gnome.gedit"}) })
			seen, err := m.Launch(t.Context(), protocol.LaunchParams{Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: "org.gnome.Gedit"}, TimeoutSeconds: 60})
			if err != nil || seen.Outcome != protocol.Opened {
				t.Errorf("got %+v %v", seen, err)
			}
		})
	})
}

func TestLaunchOfAPage(t *testing.T) {
	for name, test := range map[string]struct {
		curl    answer
		outcome protocol.StateName
		message string
	}{
		"loads":        {answer{has: "curl", out: "200"}, protocol.Opened, ""},
		"an error":     {answer{has: "curl", out: "500"}, protocol.Unverified, "The browser is open, but the page answers with HTTP 500"},
		"nobody there": {answer{has: "curl", code: 7}, "", "The page did not load: nothing answers at site.test"},
		"no curl":      {answer{has: "curl", code: 127}, protocol.Opened, ""},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, m := newFake(t, protocol.Linux, test.curl)
				f.later(3*time.Second, func() { f.show(helper.Window{ID: "1", Title: "Site", Program: "firefox-esr", Process: 5}) })
				seen, err := m.Launch(t.Context(), protocol.LaunchParams{Target: protocol.LaunchTarget{Kind: protocol.LaunchURL, URL: "https://site.test/a"}, TimeoutSeconds: 60})
				message := seen.Message
				if err != nil {
					message = problem(t, err).Message
				}
				if seen.Outcome != test.outcome || message != test.message {
					t.Errorf("got %s %q", seen.Outcome, message)
				}
				if f.lines("curl")[0] != "user: curl -gsSL --max-time 20 -o /dev/null -w '%{http_code}' --url 'https://site.test/a'" {
					t.Error(f.lines("curl"))
				}
			})
		})
	}
}

func TestLaunchWaitsForThePage(t *testing.T) {
	const browser = "Mozilla Firefox"
	for name, title := range map[string]string{"with a title": "Site - " + browser, "without one": browser} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, m := newFake(t, protocol.Linux, answer{has: "curl", out: "200"})
				f.later(time.Second, func() { f.show(helper.Window{ID: "1", Title: browser, Program: "firefox-esr", Process: 5}) })
				f.later(4*time.Second, func() { f.windows[0].Title = title })
				seen, err := m.Launch(t.Context(), protocol.LaunchParams{Target: protocol.LaunchTarget{Kind: protocol.LaunchURL, URL: "https://site.test/"}, TimeoutSeconds: 60})
				if err != nil || seen.Outcome != protocol.Opened || seen.Window.Title != title {
					t.Errorf("got %+v %v", seen, err)
				}
			})
		})
	}
}

func TestLaunchEndsWithTheMachine(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f, m := newFake(t, protocol.Windows)
		f.open = func() (int, error) { return f.run(helper.Process{ID: 10, Path: joplin.Path}), nil }
		f.apps = []helper.App{joplin}
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := m.Launch(ctx, protocol.LaunchParams{Target: protocol.LaunchTarget{Kind: protocol.LaunchApp, ID: joplin.ID}, TimeoutSeconds: 60}); err == nil {
			t.Error("it says something about an app nobody watched")
		}
	})
}

func TestUninstall(t *testing.T) {
	listed := helper.App{
		Kind: helper.AppPackage, ID: `user\joplin`, Name: "Joplin 3.7.27", Folder: joplin.Folder,
		Remove: `"` + joplin.Folder + `\Uninstall Joplin.exe" /currentuser`,
	}
	gone := func(f *fake) { f.apps = nil }
	codium := helper.App{Kind: helper.AppMenu, ID: "codium", Name: "VSCodium", Folder: `C:\Users\user\VSCodium`, Path: `C:\Users\user\VSCodium\VSCodium.exe`}
	linux := helper.App{Kind: helper.AppMenu, ID: "gedit", Name: "gedit", File: "/usr/share/applications/gedit.desktop"}
	for name, test := range map[string]struct {
		family  string
		has     []helper.App
		app     string
		answers []answer
		line    string
		want    string
	}{
		"nsis": {
			family: protocol.Windows, has: []helper.App{joplin, listed}, app: joplin.ID,
			answers: []answer{{has: "findstr"}, {has: "Uninstall Joplin.exe", then: gone}}, line: `user: "` + joplin.Folder + `\Uninstall Joplin.exe" /currentuser /S`,
		},
		"inno, while it is open": {
			family: protocol.Windows, app: codium.ID,
			has: []helper.App{codium, {Kind: helper.AppPackage, ID: `user\codium`, Name: "VSCodium (User)", Folder: codium.Folder, Quietly: true, Remove: `"` + codium.Folder + `\unins000.exe" /SILENT`}},
			answers: []answer{
				{has: "taskkill.exe /PID 7", then: func(f *fake) { f.processes = nil }},
				{has: "/VERYSILENT /SUPPRESSMSGBOXES", then: func(f *fake) {
					if len(f.processes) == 0 {
						gone(f)
					}
				}},
			},
		},
		"inno, and it does not close": {
			family: protocol.Windows, app: codium.ID,
			has: []helper.App{codium, {Kind: helper.AppPackage, ID: `user\codium`, Name: "VSCodium (User)", Folder: codium.Folder, Quietly: true, Remove: `"` + codium.Folder + `\unins000.exe" /SILENT`}},
			answers: []answer{
				{has: "taskkill.exe /F /PID 7", then: func(f *fake) { f.processes = nil }},
				{has: "/VERYSILENT /SUPPRESSMSGBOXES", then: func(f *fake) {
					if len(f.processes) == 0 {
						gone(f)
					}
				}},
			},
		},
		"another name": {
			family: protocol.Windows, app: "7zFM",
			has: []helper.App{
				{Kind: helper.AppMenu, ID: "7zFM", Name: "7-Zip File Manager", Path: `C:\Program Files\7-Zip\7zFM.exe`},
				{Kind: helper.AppPackage, ID: `machine\{1}`, Name: "7-Zip 26.06 (x64 edition)", Remove: "msiexec.exe /X{1} /qn"},
			},
			answers: []answer{{has: "/X{1}", then: gone}}, line: "admin: msiexec.exe /X{1} /qn",
		},
		"still there": {
			family: protocol.Windows, has: []helper.App{joplin, listed}, app: joplin.ID,
			want: "The uninstaller ended with exit code 0, but the app is still installed",
		},
		"it fails": {
			family: protocol.Windows, has: []helper.App{joplin, listed}, app: joplin.ID,
			answers: []answer{{has: "findstr", code: 1}, {has: "Uninstall", code: 1602}},
			want:    "The uninstaller ended with exit code 1602: it was cancelled",
		},
		"not listed": {
			family: protocol.Windows, has: []helper.App{joplin}, app: joplin.ID,
			want: "Windows does not list Joplin with the installed apps, so it can't be uninstalled",
		},
		"a program": {
			family: protocol.Windows, app: downloads + "tool.exe", want: "It runs without being installed, so there is nothing to uninstall",
		},
		"nobody knows it": {family: protocol.Windows, app: "x", want: "This app is not installed"},
		"a package": {
			family: protocol.Linux, has: []helper.App{linux}, app: "gedit",
			answers: []answer{{has: "remove -y gedit", then: gone}, {has: "dpkg-query", out: "gedit\n"}}, line: "admin: export",
		},
		"a bad name": {
			family: protocol.Linux, has: []helper.App{linux}, app: "gedit",
			answers: []answer{{has: "dpkg-query", out: "a;reboot\n"}}, want: "This is not the name of a package",
		},
		"flatpak": {
			family: protocol.Linux, app: "org.a",
			has:     []helper.App{{Kind: helper.AppMenu, ID: "org.a", Name: "A", File: "/var/lib/flatpak/exports/share/applications/org.a.desktop"}},
			answers: []answer{{has: "flatpak uninstall --system -y --noninteractive org.a", then: gone}},
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, m := newFake(t, test.family, test.answers...)
				if err := m.Remember(t.Context()); err != nil {
					t.Fatal(err)
				}
				f.apps = test.has
				f.processes = []helper.Process{{ID: 7, Path: codium.Path}}
				_, err := m.Uninstall(t.Context(), protocol.UninstallParams{App: test.app, TimeoutSeconds: 300})
				if test.want == "" && err != nil || test.want != "" && problem(t, err).Message != test.want {
					t.Errorf("got %v\nwant %s\n%s", err, test.want, strings.Join(all(f), "\n"))
				}
				if test.line != "" && !strings.Contains(strings.Join(all(f), "\n"), test.line) {
					t.Errorf("no command has %s:\n%s", test.line, strings.Join(all(f), "\n"))
				}
			})
		})
	}
}
