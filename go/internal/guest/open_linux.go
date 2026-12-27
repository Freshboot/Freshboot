package guest

import (
	"bufio"
	"bytes"
	"cmp"
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// openTag is set for everything we open. Desktops start apps in many ways and
// don't say which process it became, but it keeps this variable.
const openTag = "FRESHBOOT_OPENED"

func openTarget(target protocol.LaunchTarget, arguments []string) (int, error) {
	switch target.Kind {
	case protocol.LaunchURL:
		return launch([]string{"xdg-open", target.URL})
	case protocol.LaunchApp:
		entry, err := findApp(target.ID)
		if err != nil {
			return 0, err
		}
		return launch(append(starter(entry), arguments...))
	}
	path := target.Path
	if !filepath.IsAbs(path) {
		return 0, protocol.Errorf(protocol.CodeBadRequest, "The path has to be complete")
	}
	info, err := os.Stat(path)
	if err != nil {
		return 0, fileError(err)
	}
	switch {
	case strings.HasSuffix(path, ".desktop") && info.Mode().IsRegular():
		return launch(append(starter(path), arguments...))
	case info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0:
		return start(path, arguments)
	case len(arguments) > 0:
		return 0, protocol.Errorf(protocol.CodeBadRequest, "Only a program takes arguments, and this is not marked as one")
	}
	return launch([]string{"xdg-open", path})
}

// starter gives the program that opens a .desktop file. Many apps are started
// by the message bus. gio doesn't wait for them, and the bus forgets what it
// asked for when it is gone before a slow app is there.
func starter(entry string) []string {
	id := strings.TrimSuffix(filepath.Base(entry), ".desktop")
	if desktopEntry(entry)["DBusActivatable"] == "true" && strings.Contains(id, ".") {
		return []string{"gapplication", "launch", id}
	}
	return []string{"gio", "launch", entry}
}

// desktopEntry reads what a .desktop file says about its app.
func desktopEntry(path string) map[string]string {
	values := map[string]string{}
	file, err := os.Open(path)
	if err != nil {
		return values
	}
	defer func() { _ = file.Close() }()
	for lines := bufio.NewScanner(file); lines.Scan(); {
		line := strings.TrimSpace(lines.Text())
		if strings.HasPrefix(line, "[") && line != "[Desktop Entry]" {
			break
		}
		if name, value, found := strings.Cut(line, "="); found {
			values[strings.TrimSpace(name)] = strings.TrimSpace(value)
		}
	}
	return values
}

// start runs a program directly.
func start(path string, arguments []string) (int, error) {
	command := opener(path, arguments, "")
	if err := command.Start(); err != nil {
		return 0, err
	}
	go func() { _ = command.Wait() }()
	return command.Process.Pid, nil
}

func opener(path string, arguments []string, tag string) *exec.Cmd {
	command := exec.Command(path, arguments...) //nolint:noctx // It outlives the request.
	command.Env = environment()
	if tag != "" {
		command.Env = append(command.Env, openTag+"="+tag)
	}
	command.Dir, _ = os.UserHomeDir()
	// What an app prints ends up in the journal like this.
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return command
}

// launch runs a program of the desktop that opens things, and finds what came
// out of it.
func launch(line []string) (int, error) {
	tag := rand.Text()
	command := opener(line[0], line[1:], tag)
	if err := command.Start(); err != nil {
		return 0, err
	}
	ended := make(chan error, 1)
	go func() { ended <- command.Wait() }()

	done := false
	for range 30 {
		select {
		case err := <-ended:
			if err != nil {
				return 0, protocol.Errorf("launch_failed", "%s could not open this: %v", line[0], err)
			}
			done = true
		case <-time.After(50 * time.Millisecond):
		}
		if app := findTagged(tag, command.Process.Pid); app != 0 {
			return app, nil
		}
		if done {
			// An app that was already running took over, or the system starts it
			// later. Nobody says which one.
			time.Sleep(100 * time.Millisecond)
			return findTagged(tag, command.Process.Pid), nil
		}
	}
	return 0, nil
}

// findTagged gives the first process with the tag that is not part of the
// opening itself.
func findTagged(tag string, launcher int) int {
	all, err := snapshot()
	if err != nil {
		return 0
	}
	tagged := []byte(openTag + "=" + tag)
	first := process{}
	for _, one := range all {
		if one.ID == launcher || one.Name == "gio" || one.Name == "gapplication" || strings.HasPrefix(one.Name, "gio-launch") ||
			strings.HasPrefix(one.Name, "xdg-") || strings.HasPrefix(one.Name, "exo-") || strings.HasPrefix(one.Name, "kde-") {
			continue
		}
		environ, err := os.ReadFile("/proc/" + strconv.Itoa(one.ID) + "/environ")
		if err != nil || !bytes.Contains(environ, tagged) {
			continue
		}
		// A helper of the launcher, like xdg-mime in a script.
		if one.Parent == launcher && isShortTool(one.Name) {
			continue
		}
		if first.ID == 0 || one.started < first.started || one.started == first.started && one.ID < first.ID {
			first = one
		}
	}
	return first.ID
}

func isShortTool(name string) bool {
	switch name {
	case "sh", "dash", "sed", "grep", "awk", "mawk", "gawk", "cut", "dbus-send", "gdbus", "qtpaths", "env", "readlink", "cat":
		return true
	}
	return false
}

// findApp finds the .desktop file of an app, in the order desktops look.
func findApp(id string) (string, error) {
	name := strings.TrimSuffix(id, ".desktop")
	if name != filepath.Base(name) || helper.Clean(name, 255) != name {
		return "", protocol.Errorf(protocol.CodeBadRequest, "This is not the id of an app")
	}
	home, _ := os.UserHomeDir()
	folders := []string{cmp.Or(os.Getenv("XDG_DATA_HOME"), filepath.Join(home, ".local/share"))}
	folders = append(folders, filepath.SplitList(cmp.Or(os.Getenv("XDG_DATA_DIRS"), "/usr/local/share:/usr/share"))...)
	for _, folder := range folders {
		// An app in a folder below has the folder in its id: kde-app.desktop.
		for rest := name + ".desktop"; ; {
			path := filepath.Join(folder, "applications", rest)
			if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() { //nolint:gosec // The name has no folder in it.
				return path, nil
			}
			before, after, more := strings.Cut(filepath.Base(rest), "-")
			if !more {
				break
			}
			rest = filepath.Join(filepath.Dir(rest), before, after)
		}
	}
	return "", protocol.Errorf(protocol.CodeNotFound, "There is no app %q", id)
}
