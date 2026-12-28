// Package apps installs, opens and removes apps in Windows and Linux machines,
// and says what became of them. It works through the helper and never says that
// something worked before it saw that.
//
// A person has to be able to trust the answer, so nothing here helps an app in a
// way its users would not get: what they would have to install first is missing
// here too, and the answer names it.
package apps

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Codes of problems with apps.
const (
	codeInstaller = "installer_failed"
	// codeWaiting is an installer that waits for a click nobody makes.
	codeWaiting = "installer_waiting"
	codeMissing = "missing_dependency"
	codeLaunch  = "launch_failed"
	codeEnded   = "app_ended"
	codeCrashed = "app_crashed"
	codeMessage = "app_message"
	codePage    = "page_failed"
	codeRemove  = "uninstall_failed"
)

// sourceInstaller is the source of our lines about an install in the log.
const sourceInstaller = "installer"

// Helper is what this needs of the helper of a machine.
type Helper interface {
	GetFile(ctx context.Context, path string, into io.Writer) error
	Run(ctx context.Context, command helper.Command) (exitCode int, err error)
	Open(ctx context.Context, target protocol.LaunchTarget, arguments []string) (process int, err error)
	Windows(ctx context.Context) ([]helper.Window, error)
	WatchWindows(ctx context.Context, each func([]helper.Window) bool) error
	Processes(ctx context.Context) ([]helper.Process, error)
	Apps(ctx context.Context) ([]helper.App, error)
	Watch(ctx context.Context, process int, each func(helper.Ended)) error
	Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error
}

// Machine is the apps of one machine.
type Machine struct {
	helper Helper
	// life ends with the machine. An installer that waits for a person goes on
	// after the install was given up.
	life   context.Context
	system protocol.System
	note   func(protocol.LogEntry)
	pace   pace

	mu sync.Mutex
	// clean is what was there when the machine was new, by its key.
	clean map[string]string
	// latest is the list from the last look.
	latest []helper.App
	// portable are apps that run without being installed.
	portable []protocol.App
}

// pace has the times to wait, shorter in tests.
type pace struct {
	look time.Duration
	// idle is how long an installer does nothing before we say that it waits, and
	// patience how long it may go on like that.
	idle, patience time.Duration
	// settle is how long new entries in the start menu may take after the end
	// of an installer.
	settle time.Duration
	// box is how long a message box may stay the only window, and handover how
	// long the window of an app may take whose first process has ended.
	box, handover time.Duration
	// report is how long the system gets to write down a crash.
	report time.Duration
}

var usualPace = pace{
	look: time.Second, idle: 15 * time.Second, patience: 2 * time.Minute, settle: 6 * time.Second,
	box: 3 * time.Second, handover: 15 * time.Second, report: 3 * time.Second,
}

// New makes one. Life ends with the machine, and note adds a line to its log.
func New(life context.Context, link Helper, system protocol.System, note func(protocol.LogEntry)) *Machine {
	return &Machine{helper: link, life: life, system: system, note: note, pace: usualPace}
}

func (m *Machine) windows() bool { return m.system.Family == protocol.Windows }

func (m *Machine) say(level, format string, args ...any) {
	m.note(protocol.LogEntry{
		At: protocol.Now(), Level: level, Source: sourceInstaller,
		Text: helper.Clean(fmt.Sprintf(format, args...), helper.MaxLogText),
	})
}

// key names an installed thing in a list. The value next to it changes when it
// is installed again.
func key(app helper.App) string { return app.Kind + " " + app.ID }

func index(all []helper.App) map[string]string {
	list := make(map[string]string, len(all))
	for _, app := range all {
		list[key(app)] = app.Version + " " + app.Path
	}
	return list
}

// Remember notes what a new machine has. Without it the first install does.
func (m *Machine) Remember(ctx context.Context) error {
	_, err := m.look(ctx)
	return err
}

// look lists everything that is installed.
func (m *Machine) look(ctx context.Context) ([]helper.App, error) {
	all, err := m.helper.Apps(ctx)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.latest = all
	if m.clean == nil {
		m.clean = index(all)
	}
	return all, nil
}

// added gives what is not in a list from before, or is another version now.
func added(all []helper.App, before map[string]string) []helper.App {
	return slices.DeleteFunc(slices.Clone(all), func(app helper.App) bool {
		old, known := before[key(app)]
		return known && old == app.Version+" "+app.Path
	})
}

// Added lists what can be opened and was not there when the machine was new.
func (m *Machine) Added(ctx context.Context) ([]protocol.App, error) {
	all, err := m.look(ctx)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	clean, apps := m.clean, slices.Clone(m.portable)
	m.mu.Unlock()
	apps = append(apps, toOpen(added(all, clean), "")...)
	return apps[:min(len(apps), maxOffered)], nil
}

// carry remembers apps that no menu of the system has.
func (m *Machine) carry(apps []protocol.App) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, app := range apps {
		if len(m.portable) < maxOffered && !slices.Contains(m.portable, app) {
			m.portable = append(m.portable, app)
		}
	}
}

// The most an answer has: apps, and bytes of their ids and names.
const (
	maxOffered = 100
	maxID      = 1024
	maxName    = 500
)

// toOpen picks what people can open, the best match for a name first.
func toOpen(all []helper.App, name string) []protocol.App {
	type offer struct {
		app   protocol.App
		score int
	}
	offers := []offer{}
	seen := map[string]bool{}
	offered := func(app helper.App, id string) {
		// The same app is often in the start menu and on the desktop.
		same := strings.ToLower(app.Name + "|" + app.Path)
		if seen[same] || len(id) > maxID {
			return
		}
		seen[same] = true
		offers = append(offers, offer{protocol.App{ID: id, Name: helper.Clean(app.Name, maxName)}, likeness(app, name)})
	}
	for _, app := range all {
		if app.Kind == helper.AppMenu && !app.Hidden && !isExtra(app) {
			offered(app, app.ID)
		}
	}
	if len(offers) == 0 {
		// Some only say which program they are in the list of installed ones.
		for _, app := range all {
			if app.Kind == helper.AppPackage && !app.Hidden && app.Path != "" && !isExtra(helper.App{Path: app.Path}) {
				offered(app, app.Path)
			}
		}
	}
	slices.SortStableFunc(offers, func(a, b offer) int { return cmp.Compare(b.score, a.score) })
	apps := []protocol.App{}
	for _, one := range offers[:min(len(offers), maxOffered)] {
		apps = append(apps, one.app)
	}
	return apps
}

// extras are words in the names of what installers add next to the app.
var extras = []string{
	"uninstall", "unins0", "deinstall", "readme", "release notes", "license", "documentation", "website", "web site",
	"crashpad", "crash report", "crashhandler", "vc_redist", "vcredist",
}

// isExtra is true for entries that are not the app itself.
func isExtra(app helper.App) bool {
	name, program := strings.ToLower(app.Name), strings.ToLower(baseName(app.Path))
	return slices.ContainsFunc(extras, func(word string) bool { return strings.Contains(name, word) || strings.Contains(program, word) }) ||
		strings.HasPrefix(program, "unins") || strings.HasPrefix(name, "remove ")
}

// baseName is the last part of a path of any system.
func baseName(path string) string { return path[strings.LastIndexAny(path, `/\`)+1:] }

// folderOf is a path of any system without its last part.
func folderOf(path string) string { return path[:max(0, strings.LastIndexAny(path, `/\`))] }

// stem is a file name without its ending.
func stem(name string) string {
	if at := strings.LastIndexByte(name, '.'); at > 0 {
		return name[:at]
	}
	return name
}

// letters are the lower case letters and digits of a name.
func letters(name string) string {
	return strings.Map(func(char rune) rune {
		if unicode.IsLetter(char) || unicode.IsDigit(char) {
			return unicode.ToLower(char)
		}
		return -1
	}, name)
}

// likeness says how well an app fits a name, 0 is not at all.
func likeness(app helper.App, name string) int {
	wanted := letters(name)
	if wanted == "" {
		return 0
	}
	best := 0
	for i, has := range []string{app.Name, stem(baseName(app.Path)), app.ID} {
		has = letters(has)
		switch {
		case has == "":
		case has == wanted:
			best = max(best, 100-i)
		case strings.HasPrefix(wanted, has) || strings.HasPrefix(has, wanted):
			// The closer in length, the better: "Foo" fits "Foo 2.1 x64" better
			// than "Foo Settings" does.
			best = max(best, 80-i-min(40, abs(len(has)-len(wanted))))
		case strings.Contains(has, wanted) || strings.Contains(wanted, has):
			best = max(best, 30-i)
		}
	}
	return best
}

func abs(n int) int { return max(n, -n) }

// failed is a problem with the lines of a log that say the most about it.
func failed(code string, details []string, format string, args ...any) error {
	problem := protocol.Errorf(code, format, args...)
	problem.Message = helper.Clean(problem.Message, 2000)
	problem.Details = details
	return problem
}
