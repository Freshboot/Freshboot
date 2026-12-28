package apps

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Kinds of files, as the server names them.
const (
	kindExe      = "exe"
	kindMsi      = "msi"
	kindMsix     = "msix"
	kindAppx     = "appx"
	kindDeb      = "deb"
	kindRpm      = "rpm"
	kindAppImage = "appimage"
	kindFlatpak  = "flatpak"
	kindSnap     = "snap"
	kindZip      = "zip"
	kindTar      = "tar"
	kindBinary   = "binary"
)

// endings are the kinds by the end of a file name, for a file nobody looked into.
var endings = []struct{ end, kind string }{
	{".exe", kindExe},
	{".msi", kindMsi},
	{".msix", kindMsix},
	{".msixbundle", kindMsix},
	{".appx", kindAppx},
	{".appxbundle", kindAppx},
	{".deb", kindDeb},
	{".rpm", kindRpm},
	{".appimage", kindAppImage},
	{".flatpak", kindFlatpak},
	{".snap", kindSnap},
	{".zip", kindZip},
	{".tar", kindTar},
	{".tar.gz", kindTar},
	{".tgz", kindTar},
	{".tar.xz", kindTar},
	{".txz", kindTar},
	{".tar.bz2", kindTar},
	{".tar.zst", kindTar},
}

func kindOf(options protocol.InstallParams) string {
	if options.Kind != "" {
		return options.Kind
	}
	name := strings.ToLower(options.File.Name)
	for _, one := range endings {
		if strings.HasSuffix(name, one.end) {
			return one.kind
		}
	}
	if !strings.Contains(name, ".") {
		return kindBinary
	}
	return ""
}

// installs are the kinds each family can do something with.
var installs = map[string][]string{
	protocol.Windows: {kindExe, kindMsi, kindMsix, kindAppx, kindZip, kindTar},
	protocol.Linux:   {kindDeb, kindRpm, kindAppImage, kindFlatpak, kindSnap, kindZip, kindTar, kindBinary},
}

// Accepts says why a file can't be installed on a system.
func Accepts(system protocol.System, options protocol.InstallParams) error {
	if options.Mode == protocol.InstallCopy {
		return nil
	}
	kind := kindOf(options)
	if slices.Contains(installs[system.Family], kind) {
		return nil
	}
	if kind == "" {
		return protocol.Errorf(protocol.CodeNotSupported, "Freshboot does not know how to install %s", options.File.Name)
	}
	return protocol.Errorf(protocol.CodeNotSupported, "%s can't install .%s files", system.Name, kind)
}

// outcome is what an installer did.
type outcome struct {
	code *int
	// apps are what to open when the start menu says nothing about it, like a
	// program that is not installed at all.
	apps    []protocol.App
	message string
	// byHand means a person goes on from here.
	byHand bool
}

// Install installs a file that is in the machine already.
func (m *Machine) Install(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (none protocol.InstallResult, err error) {
	if options.Mode == protocol.InstallCopy {
		return protocol.InstallResult{Apps: []protocol.App{}, Message: "The file is on the desktop"}, nil
	}
	all, err := m.look(ctx)
	if err != nil {
		return none, err
	}
	before := index(all)
	done, err := m.install(ctx, path, options, progress)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) && m.life.Err() == nil {
			return none, protocol.Errorf(protocol.CodeTimedOut, "The installer was not done after %s and was stopped", span(options.TimeoutSeconds))
		}
		return none, err
	}
	result := protocol.InstallResult{ExitCode: done.code, Apps: done.apps, Message: done.message}
	if result.Apps == nil {
		result.Apps = []protocol.App{}
	}
	m.carry(done.apps)
	if done.byHand || len(result.Apps) > 0 {
		return result, nil
	}
	news, err := m.wait(ctx, before)
	if err != nil {
		return none, err
	}
	name := options.App
	if name == "" {
		name = nameOf(options.File.Name)
	}
	result.Apps = toOpen(news, name)
	services := m.describe(news)
	if len(result.Apps) == 0 && result.Message == "" {
		result.Message = "It is installed, but it added nothing to the start menu that can be opened"
		if len(services) > 0 {
			result.Message = "It is installed. It is a service and added nothing to the start menu: " + strings.Join(services[:min(len(services), 5)], ", ")
		}
	}
	return result, nil
}

func (m *Machine) install(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (outcome, error) {
	if m.windows() {
		return m.installWindows(ctx, path, options, progress)
	}
	return m.installLinux(ctx, path, options, progress)
}

// wait looks for what is new. Some installers still write their entries for a
// moment after they ended.
func (m *Machine) wait(ctx context.Context, before map[string]string) (news []helper.App, err error) {
	for end := time.Now().Add(m.pace.settle); ; {
		all, err := m.look(ctx)
		if err != nil {
			return nil, err
		}
		news = added(all, before)
		if len(toOpen(news, "")) > 0 || time.Now().After(end) {
			return news, nil
		}
		if err := pause(ctx, m.pace.look); err != nil {
			return nil, err
		}
	}
}

// describe writes what is new into the log and gives the new services.
func (m *Machine) describe(news []helper.App) (services []string) {
	for i, app := range news {
		if app.Kind == helper.AppService {
			services = append(services, app.Name)
		}
		if i < 100 {
			m.say("info", "New %s: %s", map[string]string{
				helper.AppMenu: "in the start menu", helper.AppPackage: "in the list of installed apps", helper.AppService: "service",
			}[app.Kind], strings.TrimSpace(app.Name+" "+app.Path))
		}
	}
	return services
}

func pause(ctx context.Context, long time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(long):
		return nil
	}
}

func span(seconds int) string {
	if seconds >= 120 && seconds%60 == 0 {
		return fmt.Sprintf("%d minutes", seconds/60)
	}
	return fmt.Sprintf("%d seconds", seconds)
}

// nameOf guesses the name of an app from its file: "Joplin-Setup-3.7.27.exe" is
// Joplin.
func nameOf(file string) string {
	name := stem(file)
	for i, char := range name {
		if i > 0 && strings.ContainsRune("-_ .", char) {
			rest := strings.TrimLeft(name[i:], "-_ .v")
			first := strings.ToLower(strings.FieldsFunc(rest+" ", func(r rune) bool { return strings.ContainsRune("-_ .", r) })[0])
			if first == "" || first[0] >= '0' && first[0] <= '9' || slices.Contains([]string{"setup", "installer", "install", "win", "windows", "linux", "x64", "x86", "amd64"}, first) {
				return name[:i]
			}
		}
	}
	return name
}

// capped keeps the last part of an output.
type capped struct {
	bytes.Buffer
	most int
}

func (c *capped) Write(data []byte) (int, error) {
	n, _ := c.Buffer.Write(data)
	if c.Len() > 2*c.most {
		c.Next(c.Len() - c.most)
	}
	return n, nil
}

func (c *capped) text() string {
	c.Next(max(0, c.Len()-c.most))
	return strings.ToValidUTF8(c.String(), "")
}

// maxOutput is how much of the output of an installer is kept.
const maxOutput = 1 << 20

// job is one run of an installer.
type job struct {
	line string
	as   string
	// program finds its process, to see when it waits for a person.
	program string
	// worker is a program that does its work somewhere else.
	worker string
	direct bool
}

// do runs an installer to its end and gives the exit code with everything it
// printed. One that shows a window and does nothing any more is given up, but
// it goes on, so a person can still click.
func (m *Machine) do(ctx context.Context, work job, progress func(string)) (code int, output string, err error) {
	m.say("info", "Running as %s: %s", work.as, work.line)
	out := &capped{most: maxOutput}
	type end struct {
		code int
		err  error
	}
	ended := make(chan end, 1)
	run, stop := context.WithCancel(m.life)
	began := time.Now()
	go func() {
		defer stop()
		code, err := m.helper.Run(run, helper.Command{Line: work.line, As: work.as, Direct: work.direct, Stdout: out, Stderr: out})
		ended <- end{code, err}
	}()
	watch := &attention{Machine: m, job: work, since: began, before: map[string]bool{}}
	if windows, err := m.helper.Windows(ctx); err == nil {
		for _, window := range windows {
			watch.before[window.ID] = true
		}
	}
	look := time.NewTicker(m.pace.look)
	defer look.Stop()
	for {
		select {
		case <-ctx.Done():
			stop()
			<-ended
			return 0, "", ctx.Err()
		case end := <-ended:
			if end.err != nil {
				return 0, "", end.err
			}
			text := out.text()
			if printed := strings.TrimSpace(text); printed != "" {
				m.keep(printed)
			}
			m.say("info", "It ended after %.1f seconds with exit code %s", time.Since(began).Seconds(), codeText(end.code))
			return end.code, text, nil
		case <-look.C:
			title, waits := watch.look(ctx)
			switch {
			case !waits:
			case time.Since(watch.since) > m.pace.idle+m.pace.patience:
				m.say("error", "It waits for a click in the window %q", title)
				return 0, "", failed(codeWaiting, nil, "The installer waits for a click in the window %q and does not go on by itself. It is still open on the screen", title)
			default:
				progress(fmt.Sprintf("The installer waits for a click in the window %q", title))
			}
		}
	}
}

// keep puts lines of an installer into the log.
func (m *Machine) keep(text string) {
	const most = 4000
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	if len(lines) > most {
		m.say("info", "The first %d lines are left out", len(lines)-most)
		lines = lines[len(lines)-most:]
	}
	at := protocol.Now()
	for _, line := range lines {
		if line = strings.TrimRight(helper.Clean(line, helper.MaxLogText), " \t"); line != "" {
			m.note(protocol.LogEntry{At: at, Level: "info", Source: sourceInstaller, Text: line})
		}
	}
}

// attention notices when an installer only waits for a person.
type attention struct {
	*Machine
	job    job
	before map[string]bool
	work   int64
	shown  string
	since  time.Time
}

// look gives the window an installer has open, and whether it did nothing for a
// while.
func (a *attention) look(ctx context.Context) (title string, waits bool) {
	if a.job.program == "" && a.job.worker == "" {
		return "", false // A command of the system that shows nothing.
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	processes, err := a.helper.Processes(ctx)
	if err != nil {
		return "", false
	}
	windows, err := a.helper.Windows(ctx)
	if err != nil {
		return "", false // A system that can't tell. The time limit is left.
	}
	members := family(processes, nil, func(one helper.Process) bool {
		return samePath(one.Path, a.job.program) || a.job.worker != "" && strings.EqualFold(one.Name, a.job.worker)
	})
	var work int64
	for _, one := range processes {
		if _, ours := members[one.ID]; ours {
			work += one.Work
		}
	}
	shown := ""
	for _, window := range windows {
		if _, ours := members[window.Process]; ours && window.Visible && !a.before[window.ID] {
			title = window.Title
			if strings.TrimSpace(window.Message) != "" {
				title = strings.TrimSpace(window.Title + ": " + window.Message)
			}
			shown += window.ID + title
		}
	}
	// A window that is only open takes a little time too.
	const little = 150
	if abs(int(work-a.work)) > little || shown != a.shown || shown == "" {
		a.since = time.Now()
	}
	a.work, a.shown = work, shown
	return helper.Clean(title, maxName), shown != "" && time.Since(a.since) > a.pace.idle
}

// family gives the processes that fit, with everything they started.
// Known are the ones from an earlier look, also those that are gone. It maps
// ids to start times, because systems soon give an id to somebody else.
func family(all []helper.Process, known map[int]uint64, fits func(helper.Process) bool) map[int]uint64 {
	members := maps.Clone(known)
	if members == nil {
		members = map[int]uint64{}
	}
	for _, one := range all {
		if started, was := members[one.ID]; was && started != 0 && one.Started != 0 && started != one.Started {
			delete(members, one.ID)
		}
		if _, was := members[one.ID]; one.ID != 0 && (was || fits(one)) {
			members[one.ID] = max(members[one.ID], one.Started)
		}
	}
	for grown := true; grown; {
		grown = false
		for _, one := range all {
			if _, was := members[one.ID]; was {
				continue
			}
			if parent, ours := members[one.Parent]; ours && one.ID != one.Parent && one.Started >= parent {
				members[one.ID] = one.Started
				grown = true
			}
		}
	}
	return members
}

func samePath(a, b string) bool { return a != "" && strings.EqualFold(a, b) }

// read gets a text file out of the machine, only its end when it is long.
func (m *Machine) read(ctx context.Context, path string) string {
	out := &capped{most: 8 << 20}
	if err := m.helper.GetFile(ctx, path, out); err != nil {
		return ""
	}
	data := out.Bytes()
	if len(data) > out.most {
		// UTF-16 has two bytes for each character, and its mark is gone.
		start := len(data) - out.most
		start += start % 2
		wide := len(data) > 3 && data[len(data)-1] == 0
		data = data[start:]
		if wide {
			data = append([]byte{0xFF, 0xFE}, data...)
		}
	}
	return decoded(data)
}

// open opens the file for a person, who goes on from there.
func (m *Machine) open(ctx context.Context, path, message string) (outcome, error) {
	m.say("info", "Opening %s for a person", path)
	before := map[string]bool{}
	windows, err := m.helper.Windows(ctx)
	cantTell := errors.Is(err, helper.ErrCantTell)
	if err != nil && !cantTell {
		return outcome{}, err
	}
	for _, window := range windows {
		before[window.ID] = true
	}
	// Windows only comes back from this after a warning was answered.
	asked := make(chan error, 1)
	go func() {
		_, err := m.helper.Open(m.life, protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: path}, nil)
		asked <- err
	}()
	if cantTell {
		if err := <-asked; err != nil {
			return outcome{}, m.nothingOpens(path, err)
		}
		return outcome{byHand: true, message: message}, nil
	}
	look := time.NewTicker(m.pace.look / 4)
	defer look.Stop()
	for end := time.Now().Add(m.pace.idle * 2); time.Now().Before(end); {
		select {
		case <-ctx.Done():
			return outcome{}, ctx.Err()
		case err := <-asked:
			if err != nil {
				return outcome{}, m.nothingOpens(path, err)
			}
			asked = nil
		case <-look.C:
			windows, err := m.helper.Windows(ctx)
			if err != nil {
				return outcome{}, err
			}
			for _, window := range windows {
				if window.Visible && !before[window.ID] {
					m.say("info", "It shows the window %q", window.Title)
					return outcome{byHand: true, message: message}, nil
				}
			}
		}
	}
	return outcome{}, failed(codeInstaller, nil, "%s was opened like with a double click, but it showed no window", baseName(path))
}

func (m *Machine) nothingOpens(path string, err error) error {
	m.say("error", "It could not be opened: %v", err)
	return failed(codeInstaller, nil, "A double click on %s opens nothing on %s: %v", baseName(path), m.system.Name, err)
}
