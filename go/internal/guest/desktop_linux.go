package guest

import (
	"context"
	"crypto/rand"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/godbus/dbus/v5"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	busName = "site.freshboot.Helper"
	busPath = "/site/freshboot/Helper"
	// busWait is how long a desktop may take to answer. In a copy that just
	// opened it draws its first picture, which takes some seconds on a slow server.
	busWait = 20 * time.Second
)

// desktop is one kind of desktop. X11 has one way for all of them. Wayland has
// none, so each needs its own, and the ones without it can't tell.
type desktop interface {
	windows() ([]helper.Window, error)
	clipboard() (string, error)
	setClipboard(text string) error
	typeText(text string) error
	setScreenSize(size protocol.Display) error
}

func currentDesktop() desktop {
	if os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("DISPLAY") != "" {
		return x11{}
	}
	for name := range strings.SplitSeq(os.Getenv("XDG_CURRENT_DESKTOP"), ":") {
		switch name {
		case "GNOME":
			return gnome{}
		case "KDE":
			return kde{}
		}
	}
	return noDesktop{}
}

func listWindows() ([]helper.Window, error) {
	windows, err := currentDesktop().windows()
	if err != nil {
		return nil, err
	}
	for i := range windows {
		window := &windows[i]
		// The program behind the process is the same everywhere, window classes
		// are not.
		window.Class = helper.Clean(window.Program, 256)
		if window.Process > 0 {
			if name := programName(window.Process); name != "" {
				window.Program = name
			}
		}
		window.Title = helper.Clean(window.Title, 1000)
		window.Program = helper.Clean(window.Program, 256)
	}
	return windows, nil
}

func clipboard() (string, error)                { return currentDesktop().clipboard() }
func setClipboard(text string) error            { return currentDesktop().setClipboard(text) }
func typeText(text string) error                { return currentDesktop().typeText(text) }
func setScreenSize(size protocol.Display) error { return currentDesktop().setScreenSize(size) }

// noDesktop is every Wayland desktop we have no way to ask. X11 programs could
// be seen there, but a list with only some windows would be a guess.
type noDesktop struct{}

func (noDesktop) windows() ([]helper.Window, error)    { return nil, helper.ErrCantTell }
func (noDesktop) clipboard() (string, error)           { return "", helper.ErrCantTell }
func (noDesktop) setClipboard(string) error            { return helper.ErrCantTell }
func (noDesktop) typeText(string) error                { return helper.ErrCantTell }
func (noDesktop) setScreenSize(protocol.Display) error { return errFollowsDisplay }

var errFollowsDisplay = protocol.Errorf(protocol.CodeNotSupported,
	"This desktop takes its size from the display")

// callBus calls a method on the session bus. A desktop without this object is
// one that can't tell.
func callBus(name, path, method string, into []any, args ...any) error {
	bus, err := dbus.SessionBus()
	if err != nil {
		return helper.ErrCantTell
	}
	ctx, cancel := context.WithTimeout(context.Background(), busWait)
	defer cancel()
	call := bus.Object(name, dbus.ObjectPath(path)).CallWithContext(ctx, method, dbus.FlagNoAutoStart, args...)
	if call.Err != nil {
		problem := new(dbus.Error)
		if errors.As(call.Err, problem) {
			switch problem.Name {
			case "org.freedesktop.DBus.Error.ServiceUnknown", "org.freedesktop.DBus.Error.NameHasNoOwner",
				"org.freedesktop.DBus.Error.UnknownMethod", "org.freedesktop.DBus.Error.UnknownObject",
				"org.freedesktop.DBus.Error.UnknownInterface":
				return helper.ErrCantTell
			}
		}
		return call.Err
	}
	return call.Store(into...)
}

func decodeWindows(text string) ([]helper.Window, error) {
	if len(text) > helper.MaxMessage/2 {
		return nil, helper.ErrCantTell
	}
	windows := []helper.Window{}
	return windows, protocol.Decode([]byte(text), &windows)
}

// gnome asks our small extension, see the folder gnome. The Introspect
// interface of GNOME Shell only answers the desktop portal and knows no
// processes.
type gnome struct{ noDesktop }

func (gnome) windows() ([]helper.Window, error) {
	var text string
	if err := callBus("org.gnome.Shell", busPath, busName+".Windows", []any{&text}); err != nil {
		return nil, err
	}
	return decodeWindows(text)
}

func (gnome) clipboard() (text string, err error) {
	return text, callBus("org.gnome.Shell", busPath, busName+".GetClipboard", []any{&text})
}

func (gnome) setClipboard(text string) error {
	return callBus("org.gnome.Shell", busPath, busName+".SetClipboard", nil, text)
}

func (gnome) typeText(text string) error {
	typed := false
	if err := callBus("org.gnome.Shell", busPath, busName+".Type", []any{&typed}, text); err != nil {
		return err
	}
	if !typed {
		return helper.ErrCantTell
	}
	return nil
}

// kde lets KWin run a short script that sends the list back to us.
type kde struct{ noDesktop }

//go:embed kwin/windows.js
var kwinScript string

// reports has the answers KWin scripts still have to give, by their token.
var reports = struct {
	sync.Mutex
	waiting map[string]chan string
}{waiting: map[string]chan string{}}

type reporter struct{}

// Report is called by the script over the bus.
func (reporter) Report(token, windows string) *dbus.Error {
	reports.Lock()
	defer reports.Unlock()
	if answer := reports.waiting[token]; answer != nil {
		delete(reports.waiting, token)
		answer <- windows
	}
	return nil
}

func (kde) windows() ([]helper.Window, error) {
	bus, err := dbus.SessionBus()
	if err != nil {
		return nil, helper.ErrCantTell
	}
	if err := bus.Export(reporter{}, busPath, busName); err != nil {
		return nil, err
	}
	token := "freshboot-" + rand.Text()
	answer := make(chan string, 1)
	reports.Lock()
	reports.waiting[token] = answer
	reports.Unlock()
	defer func() {
		reports.Lock()
		delete(reports.waiting, token)
		reports.Unlock()
	}()

	path := filepath.Join(runtimeDir(), token+".js")
	script := fmt.Sprintf("const DESTINATION = %q;\nconst TOKEN = %q;\n%s", bus.Names()[0], token, kwinScript)
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		return nil, err
	}
	defer func() { _ = os.Remove(path) }()
	const kwin, scripting = "org.kde.KWin", "org.kde.kwin.Scripting"
	var number int32
	if err := callBus(kwin, "/Scripting", scripting+".loadScript", []any{&number}, path, token); err != nil {
		return nil, err
	}
	defer func() {
		var unloaded bool
		_ = callBus(kwin, "/Scripting", scripting+".unloadScript", []any{&unloaded}, token)
	}()
	if number < 0 {
		return nil, helper.ErrCantTell
	}
	if err := callBus(kwin, fmt.Sprintf("/Scripting/Script%d", number), "org.kde.kwin.Script.run", nil); err != nil {
		return nil, err
	}
	select {
	case text := <-answer:
		return decodeWindows(text)
	case <-time.After(busWait):
		return nil, protocol.Errorf(protocol.CodeTimedOut, "The desktop did not say which windows are open")
	}
}

func (kde) clipboard() (text string, err error) {
	return text, callBus("org.kde.klipper", "/klipper", "org.kde.klipper.klipper.getClipboardContents", []any{&text})
}

func (kde) setClipboard(text string) error {
	return callBus("org.kde.klipper", "/klipper", "org.kde.klipper.klipper.setClipboardContents", nil, text)
}

func runtimeDir() string {
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		return dir
	}
	return os.TempDir()
}
