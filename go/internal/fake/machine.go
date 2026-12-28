package fake

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	openTime    = 200 * time.Millisecond
	androidTime = 3 * time.Second
	slowTimes   = 10

	maxPretend   = 15_000
	pretendBatch = 4000
	pretendPause = 1500 * time.Millisecond
)

// runner opens machines that are nothing but a screen and some notes.
type runner struct{}

// Fits implements host.Runner.
func (runner) Fits(protocol.System, protocol.MachineSize) error { return nil }

// Prepare implements host.Runner.
func (runner) Prepare(context.Context, protocol.System, protocol.MachineSize) error { return nil }

func (runner) Old(protocol.System, protocol.MachineSize) bool { return false }

func (runner) Renew(context.Context, protocol.System, protocol.MachineSize) error { return nil }

// Open implements host.Runner. It takes a quarter of the whole time.
func (runner) Open(ctx context.Context, spec host.Spec) (host.Machine, error) {
	m := &machine{spec: spec, whole: openTime, done: make(chan struct{})}
	if spec.System.Family == protocol.Android {
		m.whole = androidTime
	}
	m.screen = newDisplay(spec.System, spec.Display, m.copied)
	return m, sleep(ctx, m.whole/4)
}

// machine is one that is not there.
type machine struct {
	spec   host.Spec
	whole  time.Duration
	screen *display
	done   chan struct{}
	once   sync.Once

	mu        sync.Mutex
	clipboard string
	files     []protocol.FileInfo
	log       []protocol.LogEntry
	settings  protocol.PhoneSettings
	apps      []protocol.App
	// gone are the apps that were uninstalled.
	gone []protocol.App
	// say adds a line to the log the host keeps.
	say func(protocol.LogEntry)
}

// Warm implements host.Machine.
func (m *machine) Warm(ctx context.Context) error { return sleep(ctx, m.whole*3/4) }

// Ready implements host.Machine.
func (m *machine) Ready(ctx context.Context, setup host.Setup) error {
	m.note("system", "This machine is called "+setup.Name)
	m.say = setup.Note
	return sleep(ctx, m.whole*3/4)
}

// Screen implements host.Machine.
func (m *machine) Screen() screen.Source { return m.screen }

// Network implements host.Machine.
func (m *machine) Network() netwall.Link { return network{} }

// network takes every setting and does nothing with it.
type network struct{}

func (network) SetPolicy(protocol.NetworkPolicy) error         { return nil }
func (network) SetConditions(protocol.NetworkConditions) error { return nil }
func (network) Close() error                                   { return nil }

// Used implements host.Machine.
func (m *machine) Used() host.Room { return host.Room{} }

func (m *machine) note(source, text string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.log = append(m.log, protocol.LogEntry{At: protocol.Now(), Level: "info", Source: source, Text: text})
}

// pace makes slow files slow.
func pace(name string, normal time.Duration) time.Duration {
	if strings.Contains(name, "slow") {
		return normal * slowTimes
	}
	return normal
}

// PutFile implements host.Machine. It only notes the name.
func (m *machine) PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (string, error) {
	if _, err := io.Copy(io.Discard, content); err != nil {
		return "", err
	}
	if err := sleep(ctx, pace(file.Name, openTime)); err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.files = append(m.files, protocol.FileInfo{Name: file.Name, Size: file.Size, ChangedAt: protocol.Now()})
	return m.home(folder) + file.Name, nil
}

func (m *machine) home(folder string) string {
	name := map[string]string{protocol.FolderDesktop: "Desktop", protocol.FolderDownloads: "Downloads"}[folder]
	switch m.spec.System.Family {
	case protocol.Windows:
		return `C:\Users\User\` + name + `\`
	case protocol.Android:
		return "/sdcard/Download/"
	}
	return "/home/user/" + name + "/"
}

// GetFile implements host.Machine.
func (m *machine) GetFile(_ context.Context, path string, into io.Writer) error {
	_, err := fmt.Fprintf(into, "This is %s from a fake %s.\n", path, m.spec.System.Name)
	return err
}

// ListFiles implements host.Machine. The folder does not matter.
func (m *machine) ListFiles(context.Context, string) (protocol.ListFilesResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return protocol.ListFilesResult{Files: append([]protocol.FileInfo(nil), m.files...)}, nil
}

// Accepts implements host.Machine.
func (m *machine) Accepts(options protocol.InstallParams) error {
	if strings.HasSuffix(options.File.Name, ".aab") {
		return protocol.Errorf(protocol.CodeNotSupported, "An .aab file is only for app stores, no phone can install it")
	}
	return nil
}

// Install implements host.Machine.
func (m *machine) Install(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (result protocol.InstallResult, err error) {
	result.Apps = []protocol.App{}
	name := options.File.Name
	switch options.Mode {
	case protocol.InstallCopy:
		result.Message = "The file is on the desktop"
		return result, nil
	case protocol.InstallManual:
		m.screen.open(appName(name))
		result.Message = "The installer is open. Go through it like your users do, then open the app"
		return result, nil
	}
	progress("Unpacking " + name)
	if strings.Contains(name, "wait-install") {
		progress(`The installer waits for a click in the window "Setup"`)
		if err := sleep(ctx, pace(name, time.Second)); err != nil {
			return result, err
		}
		return result, protocol.Errorf("installer_waiting", `The installer waits for a click in the window "Setup" and does not go on by itself. It is still open on the screen`)
	}
	if err := sleep(ctx, pace(name, 400*time.Millisecond)); err != nil {
		return result, err
	}
	for _, line := range []string{"Running: " + path + " /S", "Copying files", "Copying is done"} {
		m.say(protocol.LogEntry{At: protocol.Now(), Level: "info", Source: "installer", Text: line})
	}
	if strings.Contains(name, "fail-install") {
		problem := protocol.Errorf("installer_failed", "The installer ended with exit code 1603: a step of the installation failed")
		problem.Details = []string{"Action start 10:20:01: InstallFiles.", "Error 1921. Service 'Example' could not be stopped.", "Action ended 10:20:02: InstallFiles. Return value 3."}
		return result, problem
	}
	m.note("installer", "Installed "+path)
	code := 0
	app := protocol.App{ID: name, Name: appName(name)}
	m.mu.Lock()
	m.apps = append(slices.DeleteFunc(m.apps, func(one protocol.App) bool { return one.ID == app.ID }), app)
	m.mu.Unlock()
	result.ExitCode, result.Apps = &code, []protocol.App{app}
	return result, nil
}

// Apps implements host.Machine.
func (m *machine) Apps(context.Context) ([]protocol.App, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.apps), nil
}

// Uninstall implements host.Machine.
func (m *machine) Uninstall(ctx context.Context, options protocol.UninstallParams) (result protocol.UninstallResult, err error) {
	if err := sleep(ctx, pace(options.App, 200*time.Millisecond)); err != nil {
		return result, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	at := slices.IndexFunc(m.apps, func(one protocol.App) bool { return one.ID == options.App })
	switch {
	case at < 0:
		return result, protocol.Errorf(protocol.CodeNotFound, "This app is not installed")
	case strings.Contains(options.App, "fail-uninstall"):
		return result, protocol.Errorf("uninstall_failed", "The uninstaller ended with exit code 1")
	}
	m.gone = append(m.gone, m.apps[at])
	m.apps = slices.Delete(m.apps, at, at+1)
	code := 0
	return protocol.UninstallResult{ExitCode: &code}, nil
}

func appName(file string) string {
	name, _, _ := strings.Cut(file, ".")
	return name
}

// Launch implements host.Machine.
func (m *machine) Launch(ctx context.Context, options protocol.LaunchParams) (seen host.Seen, err error) {
	name := options.Target.ID + options.Target.Path + options.Target.URL
	if err := sleep(ctx, pace(name, 200*time.Millisecond)); err != nil {
		return seen, err
	}
	if strings.Contains(name, "fail-launch") {
		problem := protocol.Errorf("app_ended", "It ended right away with exit code 1")
		problem.Details = []string{"Error: Cannot find module 'example'"}
		return seen, problem
	}
	at := protocol.Now()
	m.spec.Log(protocol.Connection{
		ID: 1, At: at, EndedAt: at, Protocol: "tcp", Address: "203.0.113.80", Port: 443,
		Name: "example.com", BytesUp: 512, BytesDown: 20480, Allowed: true, System: new(false),
	})
	m.spec.Log(protocol.Connection{
		ID: 2, At: at, EndedAt: at, Protocol: "tcp", Address: "192.168.1.1", Port: 80, Reason: "Private addresses are blocked",
		System: new(false),
	})
	m.spec.Log(protocol.Connection{
		ID: 3, At: at, EndedAt: at, Protocol: "tcp", Address: "203.0.113.90", Port: 443,
		Name: "updates.fake.example", BytesUp: 90, BytesDown: 700, Allowed: true, System: new(true),
	})
	// An app for two versions of a test: what only this one contacts.
	if strings.Contains(name, "telemetry") {
		m.spec.Log(protocol.Connection{
			ID: 4, At: at, EndedAt: at, Protocol: "tcp", Address: "203.0.113.81", Port: 443,
			Name: "telemetry.example.com", BytesUp: 2048, BytesDown: 128, Allowed: true, System: new(false),
		})
	}
	if strings.Contains(name, "no-window") {
		return host.Seen{
			Outcome: protocol.NoWindow,
			Message: fmt.Sprintf("The app runs but showed no window for %d seconds", options.TimeoutSeconds),
		}, nil
	}
	m.screen.open(appName(name))
	return host.Seen{Outcome: protocol.Opened, Window: &protocol.Window{Title: appName(name), Program: name}, After: m.after(name)}, nil
}

// crashTime is how long an app that crashes later stays open.
const crashTime = 2 * time.Second

func (m *machine) after(name string) func(context.Context, func(protocol.Window)) error {
	return func(ctx context.Context, _ func(protocol.Window)) error {
		if !strings.Contains(name, "crash-later") {
			return nil
		}
		if err := sleep(ctx, crashTime); err != nil {
			return err
		}
		return protocol.Errorf("app_crashed", "It crashed after 2 seconds: it used memory that does not belong to it (0xC0000005)")
	}
}

// Windows implements host.Machine.
func (m *machine) Windows(context.Context) ([]protocol.ScreenWindow, error) {
	app, area := m.screen.window()
	if app == "" {
		return []protocol.ScreenWindow{}, nil
	}
	return []protocol.ScreenWindow{{Title: app, Program: app, Width: area.Dx(), Height: area.Dy()}}, nil
}

// Elements implements host.Machine with what display draws.
func (m *machine) Elements(context.Context) (protocol.ElementsResult, error) {
	return protocol.ElementsResult{Elements: m.screen.elements()}, nil
}

// Run implements host.Machine.
func (m *machine) Run(_ context.Context, command protocol.ExecParams) (protocol.ExecResult, error) {
	code, output := pretend(command.Command)
	m.note("command", command.Command)
	var many int
	if _, err := fmt.Sscanf(command.Command, "connect %d", &many); err == nil {
		m.connectMany(min(many, maxPretend))
	}
	return protocol.ExecResult{ExitCode: code, Stdout: output}, nil
}

// connectMany says it made many connections, to try long lists. The host only
// holds so many until the server has them.
func (m *machine) connectMany(count int) {
	at := protocol.Now()
	for i := range count {
		if i > 0 && i%pretendBatch == 0 {
			time.Sleep(pretendPause)
		}
		connection := protocol.Connection{
			ID: uint64(100 + i), At: at, EndedAt: at, Protocol: "tcp", Address: "203.0.113.7", Port: 443,
			Name: fmt.Sprintf("site-%d.example.com", i), BytesUp: 100, BytesDown: 1000, Allowed: true,
			System: new(false),
		}
		if i%10 == 9 {
			connection.Allowed, connection.Reason = false, "Blocked for this test"
		}
		m.spec.Log(connection)
	}
}

// pretend runs a command. "exit 3" ends with code 3, everything else works.
func pretend(command string) (code int, output string) {
	if _, err := fmt.Sscanf(command, "exit %d", &code); err == nil {
		return code, ""
	}
	if text, found := strings.CutPrefix(command, "echo "); found {
		return 0, text + "\n"
	}
	return 0, "A fake machine ran: " + command + "\n"
}

// Terminal implements host.Machine with a shell that only pretends.
func (m *machine) Terminal(ctx context.Context, terminal host.Terminal) (int, error) {
	const prompt = "user@fake:~$ "
	if _, err := io.WriteString(terminal.Out, prompt); err != nil {
		return 0, err
	}
	var line []byte
	data := make([]byte, 1024)
	for {
		n, err := terminal.In.Read(data)
		if err != nil {
			return 0, errors.Join(ctx.Err(), err)
		}
		var out []byte
		for _, char := range data[:n] {
			switch {
			case char == '\r' || char == '\n':
				command := string(line)
				line = nil
				if command == "exit" {
					_, err := terminal.Out.Write(out)
					return 0, err
				}
				_, output := pretend(command)
				out = append(out, "\r\n"+strings.ReplaceAll(output, "\n", "\r\n")+prompt...)
			case char == 0x7f && len(line) > 0:
				line = line[:len(line)-1]
				out = append(out, "\b \b"...)
			case char >= 0x20 && char != 0x7f && len(line) < 4096:
				line = append(line, char)
				out = append(out, char)
			}
		}
		if _, err := terminal.Out.Write(out); err != nil {
			return 0, err
		}
	}
}

func (m *machine) copied(text string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.clipboard = text
}

// SetClipboard implements host.Machine.
func (m *machine) SetClipboard(_ context.Context, text string) error {
	m.copied(text)
	return nil
}

// Clipboard implements host.Machine.
func (m *machine) Clipboard(context.Context) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.clipboard, nil
}

// Adjust implements host.Phone.
func (m *machine) Adjust(_ context.Context, want protocol.PhoneSettings) (protocol.PhoneSettings, error) {
	if m.spec.System.Family != protocol.Android {
		return want, protocol.Errorf(protocol.CodeNotSupported, "Only phones and tablets have these settings")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	dark, scale, locale := false, 1.0, "en-US"
	have := &m.settings
	have.Dark = cmp.Or(want.Dark, have.Dark, &dark)
	have.FontScale = cmp.Or(want.FontScale, have.FontScale, &scale)
	have.Locale = cmp.Or(want.Locale, have.Locale, &locale)
	have.Location = cmp.Or(want.Location, have.Location)
	return *have, nil
}

// Logs implements host.Machine.
func (m *machine) Logs(_ context.Context, since time.Time, each func(protocol.LogEntry) bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, entry := range m.log {
		if !entry.At.Before(since) && !each(entry) {
			break
		}
	}
	return nil
}

// Done implements host.Machine.
func (m *machine) Done() <-chan struct{} { return m.done }

// Err implements host.Machine.
func (m *machine) Err() error { return nil }

// Close implements host.Machine.
func (m *machine) Close() error {
	m.once.Do(func() { close(m.done) })
	return nil
}
