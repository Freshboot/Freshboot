//go:build linux

package android

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/Freshboot/Freshboot/go/internal/android/control"
	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// adbTime is how long one try to reach adb may take. A phone that starts
	// takes the connection long before it answers, and a copy on a slow server
	// needs 2 seconds for the first answer.
	adbTime = 3 * time.Second
	// askEvery is the pause between questions while a phone starts.
	askEvery = 20 * time.Millisecond

	// home is what a phone shows as its files.
	home      = "/sdcard"
	downloads = home + "/Download"
)

// machine is one phone with everything that is connected to it.
type machine struct {
	phone  *phone
	wall   netwall.Link
	screen *display
	about  about
	ctx    context.Context
	stop   context.CancelFunc
	forget func()

	mu sync.Mutex
	// unique means that it has its own clock and id.
	unique bool
	// labels has the names of the apps that were installed here.
	labels map[string]string
	// location is where we told it that it is.
	location *protocol.Location
}

// Warm implements host.Machine. It also opens the list of apps and goes back to
// the home screen: the emulator gets a drawing ready the first time it is on the
// screen, and that is not in a saved phone.
func (m *machine) Warm(ctx context.Context) error {
	if err := m.become(ctx); err != nil {
		return err
	}
	_, err := m.sure(ctx, appsLine)
	return m.phone.explain(err)
}

// appsLine swipes up twice, since a second one is still slower than later ones.
const appsLine = `set -- $(wm size | tail -n 1 | tr -c '0-9\n' ' '); for i in 1 2; do ` +
	`input swipe $(($1 / 2)) $(($2 * 3 / 4)) $(($1 / 2)) $(($2 / 3)) 200; sleep 1.5; input keyevent HOME; sleep 1.5; done`

// clockLine sets the clock like the mobile network does. Android keeps the last
// time that network told it, which is in the saved phone too, and goes back to
// it when anything else sets the clock.
func clockLine(now time.Time) string {
	return "(read up _ < /proc/uptime; cmd time_detector suggest_telephony_time --slot_index 0 " +
		"--elapsed_realtime ${up%.*}${up#*.}0 --unix_epoch_time " + strconv.FormatInt(now.UnixMilli(), 10) + ")"
}

// become runs commands that make a phone its own one, when it finished booting.
// The first time it also gets the clock and an id. They run at the same time,
// since each waits for another program.
func (m *machine) become(ctx context.Context, lines ...string) error {
	m.mu.Lock()
	unique := m.unique
	m.mu.Unlock()
	if !unique {
		if err := m.booted(ctx); err != nil {
			return err
		}
		id := make([]byte, 8)
		if _, err := rand.Read(id); err != nil {
			return err
		}
		lines = append(lines, clockLine(time.Now()),
			"cmd settings put secure android_id "+hex.EncodeToString(id))
	}
	if _, err := m.sure(ctx, "su 0 sh -c "+quote(strings.Join(lines, " & ")+" & wait")); err != nil {
		return m.phone.explain(err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.unique = true
	return nil
}

// name is what makes a phone the one that somebody asked for.
func (m *machine) name(ctx context.Context, setup host.Setup) error {
	zone, name := setup.TimeZone, quote(setup.Name)
	if zone == "" {
		zone = "UTC"
	}
	return m.become(ctx, "cmd alarm set-timezone "+quote(zone),
		"cmd settings put global device_name "+name, "cmd settings put secure bluetooth_name "+name)
}

// booted waits until Android has started.
func (m *machine) booted(ctx context.Context) error {
	for {
		try, cancel := context.WithTimeout(ctx, adbTime)
		out, err := m.ask(try, "getprop sys.boot_completed")
		cancel()
		if err == nil && strings.TrimSpace(out) == "1" {
			return nil
		}
		if waited := m.phone.pause(ctx, askEvery); waited != nil {
			return m.phone.explain(errors.Join(waited, err))
		}
	}
}

// Ready implements host.Machine.
func (m *machine) Ready(ctx context.Context, setup host.Setup) error {
	if err := m.name(ctx, setup); err != nil {
		return err
	}
	if setup.Locale != "" && setup.Locale != savedLocale {
		if err := m.speak(ctx, setup.Locale); err != nil {
			return m.phone.explain(err)
		}
	}
	select {
	case <-m.screen.drawn:
		return nil
	case <-m.phone.done:
		return m.phone.explain(errors.New("the phone ended"))
	case <-ctx.Done():
		return fmt.Errorf("the phone shows no picture: %w", errors.Join(ctx.Err(), m.screen.why()))
	}
}

// savedLocale is the language of a phone that nobody changed.
const savedLocale = "en-US"

// localeName is what a language looks like. It goes into commands.
var localeName = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)

// Adjust implements host.Phone.
func (m *machine) Adjust(ctx context.Context, want protocol.PhoneSettings) (have protocol.PhoneSettings, err error) {
	if want.Dark != nil {
		word := "no"
		if *want.Dark {
			word = "yes"
		}
		if _, err := m.sure(ctx, "cmd uimode night "+word); err != nil {
			return have, err
		}
	}
	if want.FontScale != nil {
		if *want.FontScale < 0.5 || *want.FontScale > 2 {
			return have, protocol.Errorf(protocol.CodeBadRequest, "Text can be half to twice as large")
		}
		if _, err := m.sure(ctx, fmt.Sprintf("cmd settings put system font_scale %.2f", *want.FontScale)); err != nil {
			return have, err
		}
	}
	if want.Locale != nil {
		if err := m.speak(ctx, *want.Locale); err != nil {
			return have, err
		}
	}
	if want.Location != nil {
		_, err := m.phone.control.SetGps(ctx, &control.GpsState{
			PassiveUpdate: true, Latitude: want.Location.Latitude, Longitude: want.Location.Longitude, Satellites: 8,
		})
		if err != nil {
			return have, err
		}
		m.mu.Lock()
		m.location = want.Location
		m.mu.Unlock()
	}
	return m.adjusted(ctx)
}

// adjusted asks the phone how it is.
func (m *machine) adjusted(ctx context.Context) (have protocol.PhoneSettings, err error) {
	out, err := m.sure(ctx, "cmd uimode night; cmd settings get system font_scale; getprop persist.sys.locale; getprop ro.product.locale")
	if err != nil {
		return have, err
	}
	lines := append(strings.Split(out, "\n"), "", "", "", "")
	dark, scale, locale := strings.Contains(lines[0], "yes"), 1.0, cmp.Or(strings.TrimSpace(lines[2]), strings.TrimSpace(lines[3]))
	if number, err := strconv.ParseFloat(strings.TrimSpace(lines[1]), 64); err == nil {
		scale = number
	}
	have.Dark, have.FontScale = &dark, &scale
	if localeName.MatchString(locale) {
		have.Locale = &locale
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	have.Location = m.location
	return have, nil
}

// findLanguages prints the number of the call that changes the settings for
// everything. No command does that, so it comes from the code of Android.
const findLanguages = "dexdump /system/framework/framework.jar 2>/dev/null | " +
	"grep -A6 \"'TRANSACTION_updatePersistentConfiguration'\" | grep -m 1 value | tr -dc 0-9"

// changeLanguage makes that call. It takes a Configuration, which starts with
// the size of the text and two numbers of the mobile network. Then come the
// languages, and that somebody chose them. Everything that is not there stays
// how it is. The size is there because Android keeps the one that it shows, and
// a new one may not be on the screen yet.
func changeLanguage(call int, scale float64, locale string) string {
	line := fmt.Sprintf("service call activity %d i32 1 f %.2f i32 0 i32 0 i32 1 i32 %d", call, scale, len(locale))
	text := append([]byte(locale), 0, 0, 0, 0)
	for ; len(text) >= 4; text = text[4:] {
		line += fmt.Sprintf(" i32 %d", binary.LittleEndian.Uint32(text))
	}
	return line + " i32 1"
}

// speak changes the language of the phone.
func (m *machine) speak(ctx context.Context, locale string) error {
	if !localeName.MatchString(locale) {
		return protocol.Errorf(protocol.CodeBadRequest, "A language looks like en-US")
	}
	now, err := m.adjusted(ctx)
	if err != nil {
		return err
	}
	if _, err := m.sure(ctx, "su 0 "+changeLanguage(m.about.Languages, *now.FontScale, locale)); err != nil {
		return err
	}
	for {
		have, err := m.adjusted(ctx)
		if err != nil {
			return err
		}
		if have.Locale != nil && strings.EqualFold(*have.Locale, locale) {
			return nil
		}
		if err := m.phone.pause(ctx, askEvery); err != nil {
			return fmt.Errorf("the phone does not take the language %s: %w", locale, err)
		}
	}
}

// Screen implements host.Machine.
func (m *machine) Screen() screen.Source { return m.screen }

// Network implements host.Machine.
func (m *machine) Network() netwall.Link { return m.wall }

// Used implements host.Machine.
func (m *machine) Used() host.Room {
	memory, disk := m.phone.Used()
	return host.Room{MemoryMb: int(memory >> 20), DiskMb: int(disk >> 20)}
}

// call runs a command and gives its exit code.
func (m *machine) call(ctx context.Context, c shell) (int, error) {
	a, err := m.phone.adb(ctx)
	if err != nil {
		return 0, err
	}
	return a.run(ctx, c)
}

// ask gives the output of a command, whatever its exit code is.
func (m *machine) ask(ctx context.Context, line string) (string, error) {
	var out host.Output
	_, err := m.call(ctx, shell{line: line, out: &out, errors: &out})
	return out.String(), err
}

// sure runs a command that has to work.
func (m *machine) sure(ctx context.Context, line string) (string, error) {
	var out host.Output
	code, err := m.call(ctx, shell{line: line, out: &out, errors: &out})
	if err == nil && code != 0 {
		err = fmt.Errorf("the phone says: %s", helper.Clean(strings.TrimSpace(out.String()), 500))
	}
	return out.String(), err
}

// is tells if a test of the shell is true, like -d for a folder.
func (m *machine) is(ctx context.Context, test, path string) (bool, error) {
	code, err := m.call(ctx, shell{line: "[ " + test + " " + quote(path) + " ]"})
	return code == 0, err
}

// fullPath checks a path that somebody asks for.
func fullPath(name string) (string, error) {
	if rest, ok := strings.CutPrefix(name, "~"); ok && (rest == "" || rest[0] == '/') {
		name = home + rest
	}
	if !path.IsAbs(name) || strings.ContainsRune(name, 0) || len(name) > 4096 {
		return "", protocol.Errorf(protocol.CodeBadRequest, "The path has to be complete")
	}
	return path.Clean(name), nil
}

var errNoFile = protocol.Errorf(protocol.CodeNotFound, "There is no such file or folder")

// PutFile implements host.Machine. A phone has no desktop, so everything is in
// its downloads.
func (m *machine) PutFile(ctx context.Context, file protocol.FileRef, _ string, content io.Reader) (string, error) {
	if !goodName(file.Name) {
		return "", protocol.Errorf(protocol.CodeBadRequest, "This is not a good name for a file")
	}
	to, err := m.freeName(ctx, file.Name)
	if err != nil {
		return "", err
	}
	a, err := m.phone.adb(ctx)
	if err != nil {
		return "", err
	}
	hash := sha256.New()
	counted := &io.LimitedReader{R: content, N: file.Size + 1}
	err = a.push(ctx, to, io.TeeReader(counted, hash))
	if err == nil && (counted.N != 1 || !strings.EqualFold(hex.EncodeToString(hash.Sum(nil)), file.SHA256)) {
		err = protocol.Errorf(protocol.CodeBadRequest, "The file is not the one that was announced")
	}
	if err != nil {
		clean, cancel := context.WithTimeout(m.ctx, inputTime)
		defer cancel()
		_, _ = m.ask(clean, "rm -f "+quote(to))
		return "", err
	}
	return to, nil
}

// goodName refuses everything that is more than a name.
func goodName(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 240 &&
		!strings.ContainsAny(name, "/\\:\n\x00") && helper.Clean(name, 240) == name
}

// freeName gives a path in the downloads that is not used. When the name is
// taken it adds a number, like browsers do.
func (m *machine) freeName(ctx context.Context, name string) (string, error) {
	end := path.Ext(name)
	start := strings.TrimSuffix(name, end)
	for number := range 100 {
		to := path.Join(downloads, name)
		if number > 0 {
			to = path.Join(downloads, fmt.Sprintf("%s (%d)%s", start, number, end))
		}
		if taken, err := m.is(ctx, "-e", to); err != nil || !taken {
			return to, err
		}
	}
	return "", protocol.Errorf(protocol.CodeConflict, "There are too many files with this name")
}

// GetFile implements host.Machine.
func (m *machine) GetFile(ctx context.Context, name string, into io.Writer) error {
	name, err := fullPath(name)
	if err != nil {
		return err
	}
	if there, err := m.is(ctx, "-e", name); err != nil {
		return err
	} else if !there {
		return errNoFile
	}
	if file, err := m.is(ctx, "-f", name); err != nil {
		return err
	} else if !file {
		return protocol.Errorf(protocol.CodeBadRequest, "This is not a file")
	}
	a, err := m.phone.adb(ctx)
	if err != nil {
		return err
	}
	return a.pull(ctx, name, into)
}

// Bits of a mode.
const (
	modeKind   = 0o170000
	modeFolder = 0o040000
	modeLink   = 0o120000
)

// ListFiles implements host.Machine.
func (m *machine) ListFiles(ctx context.Context, name string) (none protocol.ListFilesResult, err error) {
	name, err = fullPath(name)
	if err != nil {
		return none, err
	}
	if folder, err := m.is(ctx, "-d", name); err != nil {
		return none, err
	} else if !folder {
		return none, errNoFile
	}
	a, err := m.phone.adb(ctx)
	if err != nil {
		return none, err
	}
	// With the slash it also works for a link to a folder.
	files, more, err := a.list(ctx, strings.TrimSuffix(name, "/")+"/")
	if err != nil {
		return none, err
	}
	links := map[string]bool{}
	for _, file := range files {
		if file.mode&modeKind == modeLink {
			links, err = m.folderLinks(ctx, name)
			break
		}
	}
	result := protocol.ListFilesResult{Files: []protocol.FileInfo{}, More: more}
	for _, file := range files {
		result.Files = append(result.Files, protocol.FileInfo{
			Name: helper.Clean(file.name, 1024), Folder: file.mode&modeKind == modeFolder || links[file.name],
			Size: max(0, file.size), ChangedAt: file.changed.UTC(),
		})
	}
	return result, err
}

// folderLinks gives the links to folders in a folder, so they can be opened
// like one.
func (m *machine) folderLinks(ctx context.Context, name string) (map[string]bool, error) {
	out, err := m.ask(ctx, "cd "+quote(name)+" && find -L . -mindepth 1 -maxdepth 1 -type d 2>/dev/null")
	links := map[string]bool{}
	for line := range strings.Lines(out) {
		links[strings.TrimPrefix(strings.TrimSuffix(line, "\n"), "./")] = true
	}
	return links, err
}

// as puts a command under the account it is for. An app developer knows the
// first one from adb shell, and the second one is root.
func as(who, line string) string {
	if who == protocol.AsAdmin {
		return "su 0 sh -c " + quote(line)
	}
	return line
}

// Run implements host.Machine.
func (m *machine) Run(ctx context.Context, command protocol.ExecParams) (protocol.ExecResult, error) {
	var out, problems host.Output
	code, err := m.call(ctx, shell{line: as(command.As, command.Command), out: &out, errors: &problems})
	if err != nil {
		return protocol.ExecResult{}, err
	}
	return protocol.ExecResult{ExitCode: code, Stdout: out.String(), Stderr: problems.String(), Truncated: out.Cut || problems.Cut}, nil
}

// Terminal implements host.Machine.
func (m *machine) Terminal(ctx context.Context, terminal host.Terminal) (int, error) {
	text := func(size helper.TerminalSize) string { return fmt.Sprintf("%dx%d,0x0", size.Rows, size.Cols) }
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	sizes := make(chan string)
	go func() {
		defer close(sizes)
		for {
			select {
			case size, open := <-terminal.Resize:
				if !open {
					return
				}
				select {
				case sizes <- text(size):
				case <-ctx.Done():
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	line := ""
	if terminal.As == protocol.AsAdmin {
		line = "su 0"
	}
	return m.call(ctx, shell{line: line, in: terminal.In, out: terminal.Out, size: text(terminal.Size), resize: sizes})
}

// Clipboard implements host.Machine.
func (m *machine) Clipboard(ctx context.Context) (string, error) {
	got, err := m.phone.control.GetClipboard(ctx, &emptypb.Empty{})
	if err != nil {
		return "", err
	}
	if len(got.GetText()) > helper.MaxClipboard {
		return "", protocol.Errorf(protocol.CodeTooLarge, "There is too much in the clipboard")
	}
	return got.GetText(), nil
}

// SetClipboard implements host.Machine.
func (m *machine) SetClipboard(ctx context.Context, text string) error {
	if len(text) > helper.MaxClipboard {
		return protocol.Errorf(protocol.CodeTooLarge, "This is too much for the clipboard")
	}
	_, err := m.phone.control.SetClipboard(ctx, &control.ClipData{Text: text})
	return err
}

// Logs implements host.Machine.
func (m *machine) Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error {
	line := "logcat -d -b main,system,crash -v epoch"
	if !since.IsZero() {
		line += fmt.Sprintf(" -T %d.%03d", since.Unix(), since.Nanosecond()/1e6)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	read, write := io.Pipe()
	ended := make(chan error, 1)
	go func() {
		_, err := m.call(ctx, shell{line: line, out: write})
		_ = write.Close()
		ended <- err
	}()
	lines := bufio.NewReaderSize(read, helper.MaxLogText)
	for {
		// The rest of a line that is too long comes as lines nobody knows.
		text, err := lines.ReadSlice('\n')
		if entry, ok := logLine(bytes.TrimRight(text, "\r\n")); ok && !entry.At.Before(since) && !each(entry) {
			_ = read.Close()
			cancel()
			<-ended //nolint:errcheck // We ended it.
			return nil
		}
		if err != nil && !errors.Is(err, bufio.ErrBufferFull) {
			return <-ended
		}
	}
}

// logcatLine is a line like "1767225600.123  1000  1000 I Tag     : text".
var logcatLine = regexp.MustCompile(`^\s*(\d{1,12})\.(\d{3})\s+\d+\s+\d+\s+([VDIWEF])\s(.*?)\s*: (.*)$`)

func logLine(line []byte) (entry protocol.LogEntry, ok bool) {
	parts := logcatLine.FindSubmatch(line)
	if parts == nil {
		return entry, false
	}
	seconds, _ := strconv.ParseInt(string(parts[1]), 10, 64)
	millis, _ := strconv.ParseInt(string(parts[2]), 10, 64)
	entry = protocol.LogEntry{
		At: time.Unix(seconds, millis*1e6).UTC(), Level: "info",
		Source: helper.Clean(string(parts[4]), 100), Text: helper.Clean(string(parts[5]), helper.MaxLogText),
	}
	switch parts[3][0] {
	case 'E', 'F':
		entry.Level = "error"
	case 'W':
		entry.Level = "warning"
	case 'V', 'D':
		entry.Level = "debug"
	}
	return entry, true
}

// Done implements host.Machine.
func (m *machine) Done() <-chan struct{} { return m.phone.done }

// Err implements host.Machine.
func (m *machine) Err() error {
	err := m.phone.Err()
	if errors.Is(err, errOff) {
		return host.ErrTurnedOff
	}
	return err
}

// off turns the phone off, so everything is on the disk. The emulator hangs for
// good when it is told to while it still sends picture or sound to somebody. It
// takes a moment to see that they left, and has no way to say so.
func (m *machine) off(ctx context.Context) error {
	_ = m.screen.Close()
	if err := m.phone.pause(ctx, leaveTime); err != nil {
		return m.phone.explain(err)
	}
	return m.phone.off(ctx)
}

// Close implements host.Machine.
func (m *machine) Close() error {
	m.stop()
	_ = m.screen.Close()
	err := m.phone.Close()
	// It only has a closed connection left, and says so.
	_ = m.wall.Close()
	m.forget()
	return err
}
