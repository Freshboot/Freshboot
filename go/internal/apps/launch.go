package apps

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// launch watches one app from the moment it is opened.
type launch struct {
	*Machine
	app  helper.App
	url  bool
	name string
	// began is a little earlier than the start, for the logs.
	began time.Time
	limit time.Duration
	// before are the windows that were there already.
	before map[string]bool
	// members are all processes of the app that were ever seen, also when the one
	// that started them is gone. Both have the start times.
	members map[int]uint64
	// running are the processes from before.
	running map[int]uint64

	mu       sync.Mutex
	watching map[int]bool
	left     int
	ended    []helper.Ended
	changed  chan struct{}
}

// Launch opens something and says what was seen after that.
func (m *Machine) Launch(ctx context.Context, options protocol.LaunchParams) (none host.Seen, err error) {
	l := &launch{
		Machine: m, began: time.Now().Add(-time.Second), limit: time.Duration(max(1, options.TimeoutSeconds)) * time.Second,
		before: map[string]bool{}, members: map[int]uint64{}, running: map[int]uint64{}, watching: map[int]bool{}, changed: make(chan struct{}, 1),
	}
	target := l.subject(ctx, options.Target)
	windows, err := m.helper.Windows(ctx)
	cantTell := errors.Is(err, helper.ErrCantTell)
	if err != nil && !cantTell {
		return none, err
	}
	for _, window := range windows {
		l.before[window.ID] = window.Visible
	}
	processes, err := m.helper.Processes(ctx)
	if err != nil {
		return none, err
	}
	for _, one := range processes {
		l.running[one.ID] = one.Started
	}
	page := make(chan error, 1)
	if l.url {
		go func() { page <- m.page(ctx, options.Target.URL) }()
	}
	process, err := m.helper.Open(ctx, target, options.Arguments)
	if err != nil {
		return none, l.notStarted(err)
	}
	life, stop := context.WithCancel(m.life)
	l.follow(life, process)
	seen, err := l.wait(ctx, life, cantTell)
	if err == nil && l.url && seen.Outcome == protocol.Opened {
		seen, err = l.withPage(ctx, seen, page)
	}
	if err != nil {
		stop()
		return none, err
	}
	seen.After = func(ctx context.Context, opened func(protocol.Window)) error {
		defer stop()
		if l.url {
			return nil // The browser is not what is tested.
		}
		return l.after(ctx, life, seen.Outcome, opened)
	}
	return seen, nil
}

// subject finds out what is known about the app before it is opened, and gives
// what the helper has to open.
func (l *launch) subject(ctx context.Context, target protocol.LaunchTarget) protocol.LaunchTarget {
	switch target.Kind {
	case protocol.LaunchURL:
		l.url, l.name = true, "The browser"
		return target
	case protocol.LaunchPath:
		l.app = helper.App{Path: target.Path}
	default:
		l.Machine.mu.Lock()
		all := l.latest
		l.Machine.mu.Unlock()
		if all == nil {
			all, _ = l.look(ctx)
		}
		l.app = helper.App{ID: target.ID}
		if at := slices.IndexFunc(all, func(app helper.App) bool { return app.Kind == helper.AppMenu && app.ID == target.ID }); at >= 0 {
			l.app = all[at]
		} else if strings.ContainsAny(target.ID, `/\`) {
			// A program that is not installed is named by its file.
			l.app = helper.App{Path: target.ID}
			target = protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: target.ID}
		}
	}
	if l.app.Folder == "" {
		l.app.Folder = folderOf(l.app.Path)
	}
	if shared(l.app.Folder) {
		l.app.Folder = ""
	}
	l.name = cmp.Or(l.app.Name, nameOf(baseName(l.app.Path)), l.app.ID)
	return target
}

// shared is true for folders with programs of more than one app.
func shared(folder string) bool {
	folder = strings.ToLower(strings.TrimRight(strings.ReplaceAll(folder, `\`, "/"), "/"))
	if strings.HasPrefix(folder, "c:/windows") || strings.Count(folder, "/") < 2 || strings.HasPrefix(folder, "/usr/bin") {
		return true
	}
	last := folder[strings.LastIndexByte(folder, '/')+1:]
	return slices.Contains([]string{"bin", "sbin", "lib", "lib64", "libexec", "downloads", "desktop", "programs", "tmp", "temp", "games"}, last)
}

// within says if a program is in the folder of the app.
func (l *launch) within(path string) bool {
	if samePath(path, l.app.Path) {
		return true
	}
	if l.app.Folder == "" || path == "" {
		return false
	}
	folder := strings.ToLower(strings.TrimRight(l.app.Folder, `/\`))
	rest, found := strings.CutPrefix(strings.ToLower(path), folder)
	return found && rest != "" && strings.ContainsRune(`/\`, rune(rest[0]))
}

// notStarted says why the system did not open it.
func (l *launch) notStarted(err error) error {
	problem := protocol.AsError(err)
	switch {
	case l.life.Err() != nil, errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	case problem.Code == protocol.CodeNotFound, problem.Code == protocol.CodeBadRequest:
		return err
	}
	text := problem.Message
	switch lower := strings.ToLower(text); {
	case strings.Contains(lower, "exec format error"), strings.Contains(lower, "not a valid win32"), strings.Contains(lower, "not compatible with the version of windows"):
		return failed(codeLaunch, nil, "%s can't start it. It is damaged or made for another processor", l.system.Name)
	case strings.Contains(lower, "side-by-side"):
		return failed(codeLaunch, nil, "Windows can't start it, a Visual C++ library it was made with is missing")
	case strings.Contains(lower, "permission denied"):
		return failed(codeLaunch, nil, "%s does not allow this file to run", l.system.Name)
	}
	return failed(codeLaunch, nil, "%s did not open it: %s", l.system.Name, text)
}

// follow hears how a process and everything it starts end.
func (l *launch) follow(life context.Context, process int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if process == 0 || l.watching[process] {
		return
	}
	l.watching[process] = true
	if _, known := l.members[process]; !known {
		l.members[process] = 0 // The next look tells the time.
	}
	l.left++
	go func() {
		err := l.helper.Watch(life, process, func(ended helper.Ended) {
			l.mu.Lock()
			defer l.mu.Unlock()
			if len(l.ended) < 10_000 {
				l.ended = append(l.ended, ended)
			}
		})
		if life.Err() != nil {
			return
		}
		if err != nil {
			l.say("warning", "Nobody could see how %s ended: %v", l.name, err)
		}
		l.mu.Lock()
		l.left--
		l.mu.Unlock()
		select {
		case l.changed <- struct{}{}:
		default:
		}
	}()
}

// over is true when everything that was followed has ended.
func (l *launch) over() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.watching) > 0 && l.left == 0
}

// broken gives the end that says that the app broke: a crash of any of its
// processes, or an exit code of the ones that were opened.
func (l *launch) broken() (worst helper.Ended, found bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, ended := range l.ended {
		if ended.Crashed && l.watching[ended.Process] {
			return ended, true
		}
	}
	for _, ended := range l.ended {
		if l.watching[ended.Process] && ended.ExitCode != nil && *ended.ExitCode != 0 && !byPerson[uint32(*ended.ExitCode)] { //nolint:gosec // The same bits.
			return ended, true
		}
	}
	// One that was started by a script is known by its crash.
	for _, ended := range l.ended {
		if ended.Crashed {
			return ended, true
		}
	}
	return worst, false
}

// byPerson are exit codes of a console window that somebody closed.
var byPerson = map[uint32]bool{0xC000013A: true}

// lastCode is the exit code of what was opened, or nil.
func (l *launch) lastCode() *int {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, ended := range slices.Backward(l.ended) {
		if l.watching[ended.Process] {
			return ended.ExitCode
		}
	}
	return nil
}

// grow adds what the app started, and follows it when it started again as
// another process.
func (l *launch) grow(ctx, life context.Context) error {
	all, err := l.helper.Processes(ctx)
	if err != nil {
		return err
	}
	l.mu.Lock()
	known := maps.Clone(l.members)
	nobody := l.left == 0
	l.mu.Unlock()
	mine := family(all, known, func(one helper.Process) bool { return !l.url && l.within(one.Path) })
	next := 0
	for _, one := range all {
		_, ours := mine[one.ID]
		_, below := mine[one.Parent]
		before, was := l.running[one.ID]
		if ours && !below && (!was || before != one.Started) && next == 0 {
			next = one.ID
		}
	}
	l.mu.Lock()
	l.members = mine
	l.mu.Unlock()
	if nobody && next != 0 {
		l.follow(life, next)
	}
	return nil
}

var browsers = []string{"edge", "firefox", "chrom", "epiphany", "falkon", "konqueror", "brave", "opera", "vivaldi"}

// noPage is true for the title of a browser that shows no page yet.
func noPage(title string) bool {
	title = strings.ToLower(strings.TrimSpace(title))
	return title == "" || title == "firefox" || title == "mozilla firefox" || strings.HasPrefix(title, "new tab") || strings.HasPrefix(title, "untitled") || strings.HasPrefix(title, "about:blank")
}

// belongs says if a window is one of the app. Nothing is guessed here: without
// a tie to the app the answer is no.
func (l *launch) belongs(window helper.Window) bool {
	l.mu.Lock()
	_, member := l.members[window.Process]
	l.mu.Unlock()
	if member && window.Process != 0 {
		return true
	}
	program, class := strings.ToLower(window.Program), strings.ToLower(window.Class)
	if l.url {
		return slices.ContainsFunc(browsers, func(name string) bool { return strings.Contains(program, name) || strings.Contains(class, name) })
	}
	file := baseName(l.app.Path)
	if l.windows() {
		// A console program has the window of the terminal, with its path on it or
		// the name it has in the start menu.
		console := class == "consolewindowclass" || class == "cascadia_hosting_window_class"
		return console && (file != "" && strings.Contains(strings.ToLower(window.Title), strings.ToLower(file)) ||
			l.app.Name != "" && strings.EqualFold(window.Title, l.app.Name))
	}
	// The class is the id of the app in the menu, or the name of its program.
	id := strings.ToLower(l.app.ID)
	return class != "" && (class == id || class == strings.ToLower(file) || id != "" && class == id[strings.LastIndexByte(id, '.')+1:])
}

// wait looks until it is clear what became of the app.
func (l *launch) wait(ctx, life context.Context, cantTell bool) (none host.Seen, err error) {
	began := time.Now()
	look, stop := context.WithCancel(ctx)
	defer stop()
	lists := make(chan []helper.Window, 1)
	lost := make(chan error, 1)
	if !cantTell {
		go func() { lost <- l.helper.WatchWindows(look, newest(lists)) }()
	}
	var windows []helper.Window
	var boxAt, strangeAt, overAt, blankAt time.Time
	tick := time.NewTicker(l.pace.look)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return none, ctx.Err()
		case err := <-lost:
			if err == nil {
				err = errors.New("the list of windows ended")
			}
			return none, err
		case windows = <-lists:
		case <-l.changed:
		case <-tick.C:
		}
		if err := l.grow(ctx, life); err != nil {
			return none, err
		}
		var box, stranger, old, blank *helper.Window
		for _, window := range windows {
			mine := l.belongs(window)
			switch {
			case !window.Visible:
			case l.before[window.ID]:
				if mine {
					old = &window
				}
			case mine && l.url && noPage(window.Title):
				blank = &window
			case mine && window.Owned:
				// The window it belongs to is there as well and says more.
			case mine && window.Message == "":
				return opened(window), nil
			case mine:
				box = &window
			default:
				stranger = &window
			}
		}
		now := time.Now()
		if blank != nil {
			// The page may have no title.
			if blankAt = since(blankAt, now); now.Sub(blankAt) >= l.pace.handover {
				return opened(*blank), nil
			}
			continue
		}
		over := l.over()
		if over {
			// The answer of the last look may be older than the end.
			if overAt = since(overAt, now); overAt.Equal(now) {
				continue
			}
			if ended, found := l.broken(); found {
				when := "right away"
				if took := now.Sub(began); took > 10*time.Second {
					when = "after " + roughly(took)
				}
				return none, l.explain(ctx, ended, when)
			}
			if old != nil {
				l.follow(life, old.Process)
				return opened(*old), nil // It was open already and took over.
			}
		} else {
			overAt = time.Time{}
		}
		if box != nil {
			boxAt = since(boxAt, now)
			if now.Sub(boxAt) >= l.pace.box {
				return l.onlyBox(ctx, *box)
			}
		}
		if stranger != nil {
			strangeAt = since(strangeAt, now)
			if now.Sub(strangeAt) >= l.pace.handover {
				window := short(*stranger)
				return host.Seen{
					Outcome: protocol.Unverified,
					Message: fmt.Sprintf("A window came up, but nothing says that it belongs to %s: %q of %s", l.name, window.Title, cmp.Or(window.Program, "an unknown program")),
				}, nil
			}
		}
		switch {
		case over && now.Sub(overAt) >= l.pace.handover, over && cantTell:
			if old != nil && l.url {
				return opened(*old), nil
			}
			return l.quietEnd(ctx), nil
		case old != nil && l.url && now.Sub(began) >= l.pace.box:
			return opened(*old), nil // A new tab in the same window.
		case cantTell && now.Sub(began) >= min(l.limit, l.pace.handover):
			return host.Seen{Outcome: protocol.Unverified, Message: "The app was started, but this system can't tell if it has a window"}, nil
		case now.Sub(began) >= l.limit:
			l.mu.Lock()
			known := l.left > 0
			l.mu.Unlock()
			seen := host.Seen{Outcome: protocol.NoWindow, Message: fmt.Sprintf("It was opened, but it showed no window in %s", span(int(l.limit.Seconds())))}
			if known {
				seen.Message = fmt.Sprintf("It runs, but it showed no window in %s", span(int(l.limit.Seconds())))
			}
			seen.Details = l.printed(ctx)
			return seen, nil
		}
	}
}

// newest keeps only the last list in a channel.
func newest(lists chan []helper.Window) func([]helper.Window) bool {
	return func(windows []helper.Window) bool {
		select {
		case <-lists:
		default:
		}
		lists <- windows
		return true
	}
}

func since(at, now time.Time) time.Time {
	if at.IsZero() {
		return now
	}
	return at
}

func opened(window helper.Window) host.Seen {
	seen := short(window)
	return host.Seen{Outcome: protocol.Opened, Window: &seen}
}

// short is what is told about a window, which may have any title.
func short(window helper.Window) protocol.Window {
	return protocol.Window{Title: helper.Clean(window.Title, maxName), Program: helper.Clean(window.Program, maxName)}
}

// onlyBox is an app that shows nothing but a message.
func (l *launch) onlyBox(ctx context.Context, box helper.Window) (host.Seen, error) {
	text := helper.Clean(strings.TrimSpace(box.Message), protocol.MaxDetail)
	box.Title = short(box).Title
	lines, words := l.trouble(ctx)
	if words = cmp.Or(recognize(box.Title+"\n"+text, l.system.Name), words); words != "" {
		return host.Seen{}, failed(codeMissing, detailsOf(text, lines), "%s", words)
	}
	said := fmt.Sprintf("It only showed the message %q", strings.TrimSpace(box.Title+": "+text))
	if text == "" {
		said = fmt.Sprintf("It only showed a message with the title %q", box.Title)
	}
	if lower := strings.ToLower(box.Title + " " + text); strings.Contains(lower, "error") || strings.Contains(lower, "could not") || strings.Contains(lower, "failed") || len(lines) > 0 {
		return host.Seen{}, failed(codeMessage, detailsOf(text, lines), "%s", said)
	}
	return host.Seen{Outcome: protocol.Unverified, Message: said}, nil
}

func detailsOf(text string, lines []string) []string {
	if text != "" {
		lines = append([]string{text}, lines...)
	}
	return lines[:min(len(lines), protocol.MaxDetails)]
}

// quietEnd is an app that ended without a problem and without a window.
func (l *launch) quietEnd(ctx context.Context) host.Seen {
	message := "It ended right away and showed no window"
	if code := l.lastCode(); code != nil {
		message = fmt.Sprintf("It ended right away with exit code %s and showed no window", codeText(*code))
	}
	return host.Seen{Outcome: protocol.NoWindow, Message: message, Details: l.printed(ctx)}
}

// explain says how an app broke, with what the system wrote about it.
func (l *launch) explain(ctx context.Context, ended helper.Ended, when string) error {
	// Windows and systemd write a crash down after it happened.
	if err := pause(ctx, l.pace.report); err != nil {
		return err
	}
	lines, words := l.trouble(ctx)
	if len(lines) == 0 {
		lines = l.printed(ctx)
	}
	if words != "" {
		return failed(codeMissing, lines, "%s", words)
	}
	how, code := "ended", codeEnded
	if ended.Crashed {
		how, code = "crashed", codeCrashed
	}
	words = ended.Reason
	if ended.ExitCode != nil {
		if known := statusCodes[uint32(*ended.ExitCode)]; known != "" { //nolint:gosec // The same bits.
			words = known + " (" + codeText(*ended.ExitCode) + ")"
		} else if words == "" {
			words = "exit code " + codeText(*ended.ExitCode)
		}
	} else if known := signals[ended.Reason]; known != "" {
		words = known + " (" + ended.Reason + ")"
	}
	if !ended.Crashed && ended.ExitCode != nil && statusCodes[uint32(*ended.ExitCode)] == "" { //nolint:gosec // The same bits.
		return failed(code, lines, "It %s %s with exit code %s", how, when, codeText(*ended.ExitCode))
	}
	if words == "" {
		return failed(code, lines, "It %s %s", how, when)
	}
	return failed(code, lines, "It %s %s: %s", how, when, words)
}

// entries reads the logs of the system from the start of the app on.
func (l *launch) entries(ctx context.Context, each func(entry protocol.LogEntry)) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	const most = 20_000
	count := 0
	_ = l.helper.Logs(ctx, l.began, func(entry protocol.LogEntry) bool {
		if count++; count > most {
			return false
		}
		each(entry)
		return true
	})
}

// crashSources write about programs that broke.
var crashSources = []string{"Application Error", ".NET Runtime", "SideBySide", "systemd-coredump", "kernel"}

// about says if a line of the log is about the app.
func (l *launch) about(entry protocol.LogEntry) (mine, own bool) {
	program := strings.ToLower(baseName(l.app.Path))
	names := []string{}
	if program != "" {
		names = append(names, program)
	}
	l.mu.Lock()
	for _, ended := range l.ended {
		if name := strings.ToLower(ended.Name); len(name) > 2 && !slices.Contains(names, name) && len(names) < 50 {
			names = append(names, name)
		}
	}
	l.mu.Unlock()
	source, text := strings.ToLower(entry.Source), strings.ToLower(entry.Text)
	if source == helper.SourceApp && !l.windows() {
		return true, true
	}
	for _, name := range names {
		// Linux only keeps 15 characters.
		if source != "" && (source == name || source == name[:min(15, len(name))]) {
			return true, true
		}
	}
	if !slices.Contains(crashSources, entry.Source) {
		return false, false
	}
	return slices.ContainsFunc(names, func(name string) bool { return strings.Contains(text, name[:min(15, len(name))]) }), false
}

// trouble gives the lines about a problem with the app, the most useful ones,
// and the reason in words when all of them together tell a known one.
func (l *launch) trouble(ctx context.Context) (lines []string, words string) {
	var text strings.Builder
	l.entries(ctx, func(entry protocol.LogEntry) {
		mine, own := l.about(entry)
		if mine && text.Len() < maxOutput && (own || entry.Level == "error" || entry.Level == "warning" || entry.Source == "kernel") {
			text.WriteString(entry.Text + "\n")
		}
	})
	return useful(text.String()), recognize(text.String(), l.system.Name)
}

// printed gives the last lines the app wrote itself.
func (l *launch) printed(ctx context.Context) []string {
	var lines []string
	l.entries(ctx, func(entry protocol.LogEntry) {
		if _, own := l.about(entry); own {
			if lines = append(lines, helper.Clean(entry.Text, protocol.MaxDetail)); len(lines) > protocol.MaxDetails/2 {
				lines = lines[1:]
			}
		}
	})
	return lines
}

// after keeps watching. It ends with the app.
func (l *launch) after(ctx, life context.Context, outcome protocol.StateName, showed func(protocol.Window)) error {
	look, stop := context.WithCancel(ctx)
	defer stop()
	lists := make(chan []helper.Window, 1)
	if outcome != protocol.Opened {
		go func() { _ = l.helper.WatchWindows(look, newest(lists)) }()
	}
	// The end is told by itself. This only finds an app that started again.
	tick := time.NewTicker(5 * l.pace.look)
	defer tick.Stop()
	began := time.Now()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case windows := <-lists:
			if err := l.grow(ctx, life); err != nil {
				return err
			}
			for _, window := range windows {
				if outcome != protocol.Opened && window.Visible && !window.Owned && !l.before[window.ID] && window.Message == "" && l.belongs(window) {
					outcome = protocol.Opened
					showed(short(window))
				}
			}
			continue
		case <-l.changed:
		case <-tick.C:
		}
		if !l.over() {
			continue
		}
		if ended, found := l.broken(); found {
			return l.explain(ctx, ended, "after "+roughly(time.Since(began)))
		}
		// Another process of the app may go on.
		if err := l.grow(ctx, life); err != nil {
			return err
		}
		if l.over() {
			l.say("info", "%s has ended", l.name)
			return nil
		}
	}
}

func roughly(took time.Duration) string {
	if took < 2*time.Minute {
		return fmt.Sprintf("%d seconds", max(1, int(took.Seconds())))
	}
	return fmt.Sprintf("%d minutes", int(took.Minutes()))
}
