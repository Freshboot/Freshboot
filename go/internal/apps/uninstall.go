package apps

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Uninstall removes an app the way people do in the settings, and only gives no
// error when it is gone.
func (m *Machine) Uninstall(ctx context.Context, options protocol.UninstallParams) (none protocol.UninstallResult, err error) {
	all, err := m.look(ctx)
	if err != nil {
		return none, err
	}
	at := slices.IndexFunc(all, func(app helper.App) bool {
		if app.Kind == helper.AppPackage && samePath(app.Path, options.App) {
			return true // One without an entry in the start menu.
		}
		return app.ID == options.App && (app.Kind == helper.AppMenu || app.Kind == helper.AppPackage)
	})
	if at < 0 && strings.ContainsAny(options.App, `/\`) {
		return none, failed(codeRemove, nil, "It runs without being installed, so there is nothing to uninstall")
	}
	if at < 0 {
		return none, protocol.Errorf(protocol.CodeNotFound, "This app is not installed")
	}
	app := all[at]
	m.say("info", "Uninstalling %s", app.Name)
	var gone helper.App
	var code int
	if m.windows() {
		gone, code, err = m.removeWindows(ctx, all, app)
	} else {
		gone, code, err = app, 0, m.removeLinux(ctx, app)
	}
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) && m.life.Err() == nil {
			return none, protocol.Errorf(protocol.CodeTimedOut, "The uninstaller was not done after %s and was stopped", span(options.TimeoutSeconds))
		}
		return none, err
	}
	result := protocol.UninstallResult{ExitCode: &code}
	// Some uninstallers go on in another process after they ended.
	for end := time.Now().Add(max(m.pace.settle, m.pace.idle)); ; {
		all, err = m.look(ctx)
		if err != nil {
			return none, err
		}
		there := index(all)
		_, entry := there[key(gone)]
		_, shown := there[key(app)]
		switch late := time.Now().After(end); {
		case !entry && !shown:
			if restart[code] {
				result.Message = "It is uninstalled, and Windows wants a restart before everything is gone"
			}
			m.say("info", "%s is gone", app.Name)
			return result, nil
		case late && entry:
			return none, failed(codeRemove, nil, "The uninstaller ended with exit code %s, but the app is still installed", codeText(code))
		case late:
			result.Message = "It is uninstalled, but its entry in the start menu is still there"
			return result, nil
		}
		if err := pause(ctx, m.pace.look); err != nil {
			return none, err
		}
	}
}

// owner finds what the settings of Windows list for an app in the start menu.
func (m *Machine) owner(all []helper.App, app helper.App) (helper.App, bool) {
	if app.Kind == helper.AppPackage {
		return app, true
	}
	m.mu.Lock()
	news := added(all, m.clean)
	m.mu.Unlock()
	best, most, last, count := helper.App{}, 0, helper.App{}, 0
	for _, one := range news {
		if one.Kind != helper.AppPackage || one.Hidden && !strings.Contains(app.ID, "!") {
			continue
		}
		last, count = one, count+1
		score := 0
		parts := strings.Split(one.ID, "_")
		family, _, packaged := strings.Cut(app.ID, "!")
		switch {
		case packaged && len(parts) == 5 && family == parts[0]+"_"+parts[4]:
			return one, true
		case samePath(one.Path, app.Path), inside(app.Path, one.Folder):
			score = 200
		case app.Folder != "" && !shared(app.Folder) && strings.Contains(strings.ToLower(one.Remove), strings.ToLower(app.Folder)):
			score = 150
		default:
			score = likeness(one, app.Name)
		}
		if score > most {
			best, most = one, score
		}
	}
	if most == 0 && count == 1 {
		return last, true // Nothing else was installed, so it brought this one.
	}
	return best, most > 0
}

// closeFirst asks an app that is open to close, as people do before they
// uninstall it. Many uninstallers wait for that and say nothing.
func (m *Machine) closeFirst(ctx context.Context, app, entry helper.App) error {
	open := func() (ids []string, err error) {
		all, err := m.helper.Processes(ctx)
		for _, one := range all {
			if samePath(one.Path, app.Path) || inside(one.Path, app.Folder) || inside(one.Path, entry.Folder) {
				ids = append(ids, "/PID "+strconv.Itoa(one.ID))
			}
		}
		return ids[:min(len(ids), 100)], err
	}
	ids, err := open()
	if err != nil || len(ids) == 0 {
		return err
	}
	m.say("info", "Closing %s first", app.Name)
	// Without /F it is what a click on the X does.
	_, _ = m.quietly(ctx, `C:\Windows\System32\taskkill.exe `+strings.Join(ids, " "), protocol.AsUser)
	for end := time.Now().Add(m.pace.idle); err == nil && len(ids) > 0 && time.Now().Before(end); ids, err = open() {
		if err := pause(ctx, m.pace.look); err != nil {
			return err
		}
	}
	if err == nil && len(ids) > 0 {
		m.say("warning", "%s does not close by itself, so it is ended", app.Name)
		_, _ = m.quietly(ctx, `C:\Windows\System32\taskkill.exe /F `+strings.Join(ids, " "), protocol.AsAdmin)
		err = pause(ctx, m.pace.look)
	}
	return err
}

// inno is the name of an uninstaller of Inno Setup.
var inno = regexp.MustCompile(`(?i)\\unins\d{3}\.exe$`)

// inside says if a path of Windows is somewhere in a folder.
func inside(path, folder string) bool {
	folder = strings.ToLower(strings.TrimRight(folder, `\/`))
	return folder != "" && !shared(folder) && strings.HasPrefix(strings.ToLower(path), folder+`\`)
}

func (m *Machine) removeWindows(ctx context.Context, all []helper.App, app helper.App) (entry helper.App, code int, err error) {
	entry, found := m.owner(all, app)
	if !found {
		return entry, 0, failed(codeRemove, nil, "Windows does not list %s with the installed apps, so it can't be uninstalled", app.Name)
	}
	if err := m.closeFirst(ctx, app, entry); err != nil {
		return entry, 0, err
	}
	work := job{line: entry.Remove, as: protocol.AsUser, program: programIn(entry.Remove), direct: true}
	if strings.HasPrefix(entry.ID, "machine") {
		work.as = protocol.AsAdmin
	}
	switch {
	case entry.Remove == "":
		script := "try { Remove-AppxPackage -Package " + m.single(entry.ID) + " -ErrorAction Stop } catch { [Console]::Out.WriteLine($_.Exception.Message); exit 1 }"
		work.line, work.program = powershell(script), ""
	case strings.HasPrefix(entry.Remove, "msiexec.exe "):
		work.program, work.worker = "", "msiexec.exe"
	case inno.MatchString(work.program):
		// What it lists itself still asks questions.
		work.line = quoted(work.program) + " /VERYSILENT /SUPPRESSMSGBOXES /NORESTART"
	case !entry.Quietly:
		// NSIS is the one that often does not say how to do it quietly.
		if _, err := m.quietly(ctx, `C:\Windows\System32\findstr.exe /M /C:Nullsoft `+quoted(work.program), protocol.AsAdmin); err == nil {
			work.line += " /S"
		}
	}
	code, output, err := m.do(ctx, work, func(string) {})
	if errors.Is(err, helper.ErrNeedsAdmin) {
		work.as = protocol.AsAdmin
		code, output, err = m.do(ctx, work, func(string) {})
	}
	if err != nil {
		problem := protocol.AsError(err)
		if problem.Code == codeWaiting {
			problem.Message = strings.Replace(problem.Message, "The installer", "The uninstaller", 1)
		}
		return entry, 0, err
	}
	if code != 0 && !restart[code] {
		words := codeWords("", code)
		if words != "" {
			words = ": " + words
		}
		return entry, code, failed(codeRemove, useful(output), "The uninstaller ended with exit code %s%s", codeText(code), words)
	}
	return entry, code, nil
}

// programIn is the program at the beginning of a command line for Windows.
func programIn(line string) string {
	if rest, found := strings.CutPrefix(line, `"`); found {
		program, _, _ := strings.Cut(rest, `"`)
		return program
	}
	// Some have spaces in the path and no quotes.
	if at := strings.Index(strings.ToLower(line), ".exe"); at > 0 {
		return line[:at+4]
	}
	program, _, _ := strings.Cut(line, " ")
	return program
}

// packageName is what a name from a machine has to look like in a command.
var packageName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9+._:-]{0,200}$`)

func (m *Machine) removeLinux(ctx context.Context, app helper.App) error {
	const flatpaks, snaps = "/var/lib/flatpak/", "/var/lib/snapd/"
	var name, line string
	switch {
	case strings.HasPrefix(app.File, flatpaks):
		name = app.ID
		line = "flatpak uninstall --system -y --noninteractive "
	case strings.HasPrefix(app.File, snaps):
		name, _, _ = strings.Cut(app.ID, "_")
		line = "snap remove "
	default:
		find := "if command -v dpkg-query > /dev/null; then dpkg-query -S " + m.single(app.File) + " | sed -n '1s/[:,].*//p'; else rpm -qf --qf '%{NAME}\\n' " + m.single(app.File) + " | head -n 1; fi"
		answer, err := m.quietly(ctx, english+"sh -c "+m.single(find), protocol.AsUser)
		name = strings.TrimSpace(answer)
		if err != nil || name == "" || strings.Contains(name, " ") {
			return failed(codeRemove, nil, "No package has this app, so there is nothing that can uninstall it")
		}
		line = "if command -v apt-get > /dev/null; then DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 remove -y " + name + "; else dnf remove -y " + name + "; fi"
	}
	if !packageName.MatchString(name) {
		return failed(codeRemove, nil, "This is not the name of a package")
	}
	if !strings.HasPrefix(line, "if ") {
		line += name
	}
	code, output, err := m.do(ctx, job{line: "export LC_ALL=C.UTF-8; " + line, as: protocol.AsAdmin}, func(string) {})
	if err != nil {
		return err
	}
	if code != 0 {
		return failed(codeRemove, useful(output), "%s could not be uninstalled (exit code %d)", app.Name, code)
	}
	return nil
}
