package guest

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// TestMain lets this program stand in for apps, see testProgram.
func TestMain(m *testing.M) {
	if name := os.Getenv("FRESHBOOT_TEST_PROGRAM"); name != "" {
		testProgram(name)
		return
	}
	os.Exit(m.Run())
}

func testProgram(name string) {
	switch name {
	case "crash":
		crash()
	case "become":
		becomeShell()
	case "copy":
		_, _ = io.Copy(os.Stdout, os.Stdin)
	case "sleep":
		time.Sleep(time.Minute)
	}
}

// testSystem is the system of the machine, which can be another one than here.
var testSystem = cmp.Or(os.Getenv("FRESHBOOT_TEST_SYSTEM"), runtime.GOOS)

// onSystem gives the command for the system of the machine.
func onSystem(linux, windows string) string {
	if testSystem == "windows" {
		return windows
	}
	return linux
}

// cable leads from the port to one client at a time, like QEMU does.
type cable struct {
	port net.Conn
	mu   sync.Mutex
	end  net.Conn
}

func (c *cable) receive() {
	chunk := make([]byte, 64<<10)
	for {
		n, err := c.port.Read(chunk)
		if err != nil {
			return
		}
		c.mu.Lock()
		end := c.end
		c.mu.Unlock()
		if end != nil {
			_, _ = end.Write(chunk[:n])
		}
	}
}

// plug cuts off the client before and gives the end for a new one.
func (c *cable) plug() net.Conn {
	ours, theirs := net.Pipe()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.end != nil {
		_ = c.end.Close()
	}
	c.end = ours
	go func() { _, _ = io.Copy(c.port, ours) }()
	return theirs
}

type machine struct {
	*helper.Link
	cable   *cable
	service *Service
}

// newMachine runs both parts of the helper in this process, linked to a client
// over what stands in for the serial port.
func newMachine(t *testing.T, withSession bool) *machine {
	t.Helper()
	conn, port := testPort(t)
	line := &cable{port: conn}
	go line.receive()
	ctx, cancel := context.WithCancel(context.Background())
	service := NewService(port)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = service.Run(ctx)
	}()
	if withSession {
		ours, theirs := net.Pipe()
		go func() { _ = ServeSession(ctx, theirs) }()
		go func() { _ = service.Attach(ctx, ours, false) }()
		for !service.facts().Session {
			time.Sleep(time.Millisecond)
		}
	}
	m := &machine{Link: helper.New(line.plug()), cable: line, service: service}
	t.Cleanup(func() {
		cancel()
		_ = m.Close()
		_ = conn.Close()
		<-done
	})
	return m
}

func connected(t *testing.T) *machine {
	t.Helper()
	m := newMachine(t, true)
	if _, err := m.Connect(within(t, 10*time.Second)); err != nil {
		t.Fatal(err)
	}
	return m
}

func within(t *testing.T, limit time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), limit)
	t.Cleanup(cancel)
	return ctx
}

func (m *machine) run(t *testing.T, line string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code, err := m.Run(within(t, 30*time.Second), helper.Command{
		Line: line, As: protocol.AsUser, Stdout: &stdout, Stderr: &stderr,
	})
	if err != nil {
		t.Fatalf("%s: %v", line, err)
	}
	return code, stdout.String(), stderr.String()
}

func reference(name string, content []byte) protocol.FileRef {
	sum := sha256.Sum256(content)
	return protocol.FileRef{Name: name, Size: int64(len(content)), SHA256: hex.EncodeToString(sum[:])}
}

func problem(err error) string {
	if err == nil {
		return "no error"
	}
	return protocol.AsError(err).Code
}

// testHome gives the machine empty folders of its own where the system allows
// it. On Windows the real ones are used, and the test cleans up its files.
func testHome(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
}

func TestFacts(t *testing.T) {
	m := newMachine(t, false)
	facts, err := m.Connect(within(t, 10*time.Second))
	if err != nil || facts.Session || len(facts.Program) != 64 {
		t.Fatalf("%+v, %v", facts, err)
	}
	if _, err := m.Clipboard(t.Context()); problem(err) != protocol.CodeNotReady {
		t.Errorf("clipboard with nobody signed in: %v", err)
	}
	m = connected(t)
	facts, err = m.Facts(t.Context())
	if err != nil || !facts.Session || facts.User == "" || facts.Home == "" {
		t.Fatalf("%+v, %v", facts, err)
	}
}

func TestFiles(t *testing.T) {
	testHome(t)
	m := connected(t)
	content := make([]byte, 300<<10)
	_, _ = rand.Read(content)
	name := "freshboot " + rand.Text()[:8] + ".tar"
	file := reference(name, content)

	first, err := m.PutFile(t.Context(), file, protocol.FolderDownloads, bytes.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(first) }()
	second, err := m.PutFile(t.Context(), file, protocol.FolderDownloads, bytes.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(second) }()
	if filepath.Base(first) != name || filepath.Base(second) != strings.TrimSuffix(name, ".tar")+" (1).tar" {
		t.Errorf("put to %s and %s", first, second)
	}
	var back bytes.Buffer
	if err := m.GetFile(t.Context(), second, &back); err != nil || !bytes.Equal(back.Bytes(), content) {
		t.Errorf("got %d bytes back, %v", back.Len(), err)
	}

	bad := file
	bad.SHA256 = strings.Repeat("0", 64)
	if _, err := m.PutFile(t.Context(), bad, protocol.FolderDownloads, bytes.NewReader(content)); problem(err) != protocol.CodeBadRequest {
		t.Errorf("wrong hash: %v", err)
	}
	if _, err := m.PutFile(t.Context(), file, protocol.FolderDownloads, bytes.NewReader(content[1:])); problem(err) != protocol.CodeBadRequest {
		t.Errorf("too short: %v", err)
	}
	for _, evil := range []string{"", "..", "../up", `..\up`, "a/b", "C:x", "a\x00b", strings.Repeat("a", 300)} {
		file.Name = evil
		if _, err := m.PutFile(t.Context(), file, protocol.FolderDownloads, bytes.NewReader(content)); problem(err) != protocol.CodeBadRequest {
			t.Errorf("name %q: %v", evil, err)
		}
	}

	list, err := m.ListFiles(t.Context(), filepath.Dir(first))
	if err != nil {
		t.Fatal(err)
	}
	for _, one := range list.Files {
		if strings.HasPrefix(one.Name, ".freshboot-") {
			t.Errorf("%s was left behind", one.Name)
		}
	}
	if !slices.ContainsFunc(list.Files, func(one protocol.FileInfo) bool {
		return one.Name == name && one.Size == int64(len(content)) && !one.Folder
	}) {
		t.Errorf("the list does not have the file: %+v", list)
	}
	if home, err := m.ListFiles(t.Context(), "~"); err != nil || len(home.Files) == 0 {
		t.Errorf("home: %+v, %v", home, err)
	}
	if err := m.GetFile(t.Context(), first+".gone", io.Discard); problem(err) != protocol.CodeNotFound {
		t.Errorf("missing file: %v", err)
	}
	if err := m.GetFile(t.Context(), filepath.Dir(first), io.Discard); problem(err) != protocol.CodeBadRequest {
		t.Errorf("folder as a file: %v", err)
	}
	if _, err := m.ListFiles(t.Context(), "relative"); problem(err) != protocol.CodeBadRequest {
		t.Errorf("relative path: %v", err)
	}
}

func TestRun(t *testing.T) {
	t.Parallel()
	m := connected(t)
	code, stdout, stderr := m.run(t, onSystem("echo out; echo err >&2; exit 3", "echo out& echo err>&2& exit 3"))
	if code != 3 || strings.TrimSpace(stdout) != "out" || strings.TrimSpace(stderr) != "err" {
		t.Errorf("got %d, %q, %q", code, stdout, stderr)
	}
	if code, stdout, _ = m.run(t, `echo "grüße! & more"`); code != 0 || !strings.Contains(stdout, "grüße! & more") {
		t.Errorf("got %d, %q", code, stdout)
	}

	var echoed bytes.Buffer
	text := strings.Repeat("a line of input\n", 20000)
	code, err := m.Run(within(t, 30*time.Second), helper.Command{
		Line: onSystem("cat", "findstr x*"), As: protocol.AsAdmin, Stdin: strings.NewReader(text), Stdout: &echoed,
	})
	if got := strings.ReplaceAll(echoed.String(), "\r", ""); err != nil || code != 0 || got != text {
		t.Errorf("input came back with %d of %d bytes, %d, %v", len(got), len(text), code, err)
	}
	if _, err := m.Run(t.Context(), helper.Command{Line: "echo", As: "root"}); problem(err) != protocol.CodeBadRequest {
		t.Errorf("wrong account: %v", err)
	}
}

func TestOutputIsStreamed(t *testing.T) {
	t.Parallel()
	m := connected(t)
	reader, writer := io.Pipe()
	ctx, cancel := context.WithCancel(within(t, 30*time.Second))
	ended := make(chan error, 1)
	go func() {
		_, err := m.Run(ctx, helper.Command{
			Line: onSystem("echo first; sleep 60", "echo first& ping -n 60 127.0.0.1 >nul"), As: protocol.AsUser, Stdout: writer,
		})
		ended <- err
	}()
	first := make([]byte, 5)
	if _, err := io.ReadFull(reader, first); err != nil || string(first) != "first" {
		t.Fatalf("%q, %v", first, err)
	}
	go func() { _, _ = io.Copy(io.Discard, reader) }()
	cancel()
	if err := <-ended; problem(err) != protocol.CodeCancelled {
		t.Errorf("got %v", err)
	}
}

// waitGone waits until no process has this in its command line.
func waitGone(t *testing.T, id int) {
	t.Helper()
	for range 100 {
		all, err := snapshot()
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(all, func(one helper.Process) bool { return one.ID == id }) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("process %d is still there", id)
}

// startSleeper runs a command that starts a program and prints its process.
func startSleeper(ctx context.Context, t *testing.T, m *machine, wait bool) (int, <-chan error) {
	t.Helper()
	reader, writer := io.Pipe()
	line := onSystem("sleep 60 & echo $!", `powershell -NoProfile -Command "(Start-Process ping -ArgumentList '-n 60 127.0.0.1' -WindowStyle Hidden -PassThru).Id"`)
	if wait {
		line += onSystem("; wait", " & ping -n 60 127.0.0.1 >nul")
	}
	ended := make(chan error, 1)
	go func() {
		_, err := m.Run(ctx, helper.Command{Line: line, As: protocol.AsUser, Stdout: writer})
		ended <- err
	}()
	var text []byte
	one := make([]byte, 1)
	for {
		if _, err := reader.Read(one); err != nil {
			t.Fatal(err)
		}
		if one[0] == '\n' {
			break
		}
		text = append(text, one[0])
	}
	go func() { _, _ = io.Copy(io.Discard, reader) }()
	id, err := strconv.Atoi(strings.TrimSpace(string(text)))
	if err != nil {
		t.Fatalf("no process id in %q", text)
	}
	return id, ended
}

func TestTimeLimitStopsChildrenToo(t *testing.T) {
	t.Parallel()
	m := connected(t)
	child, ended := startSleeper(within(t, 8*time.Second), t, m, true)
	if err := <-ended; problem(err) != protocol.CodeTimedOut {
		t.Errorf("got %v", err)
	}
	waitGone(t, child)
}

// Installers often start the app and end.
func TestProgramLeftRunning(t *testing.T) {
	t.Parallel()
	m := connected(t)
	child, ended := startSleeper(within(t, 20*time.Second), t, m, false)
	if err := <-ended; err != nil {
		t.Errorf("the command did not end: %v", err)
	}
	all, err := m.Processes(t.Context())
	if err != nil || !slices.ContainsFunc(all, func(one helper.Process) bool { return one.ID == child }) {
		t.Errorf("the program was stopped (%v)", err)
	}
	killProcess(child)
}

func TestTerminal(t *testing.T) {
	t.Parallel()
	m := connected(t)
	reader, writer := io.Pipe()
	typed, typing := io.Pipe()
	resize := make(chan helper.TerminalSize)
	ended := make(chan int, 1)
	go func() {
		code, err := m.Run(within(t, 60*time.Second), helper.Command{
			As: protocol.AsUser, Stdin: typed, Stdout: writer, Terminal: &helper.TerminalSize{Cols: 80, Rows: 24}, Resize: resize,
		})
		if err != nil {
			t.Error(err)
		}
		_ = writer.Close()
		ended <- code
	}()
	var shown bytes.Buffer
	waitFor := func(text string) {
		t.Helper()
		chunk := make([]byte, 4096)
		for !strings.Contains(shown.String(), text) {
			n, err := reader.Read(chunk)
			shown.Write(chunk[:n])
			if err != nil {
				t.Fatalf("no %q in %q", text, shown.String())
			}
		}
		shown.Reset()
	}
	resize <- helper.TerminalSize{Cols: 123, Rows: 45}
	// A shell can drop what is typed before it is ready, or while a program ends.
	typeUntil := func(line string, done func()) {
		stop, stopped := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(stopped)
			for {
				_, _ = io.WriteString(typing, line)
				select {
				case <-stop:
					return
				case <-time.After(time.Second):
				}
			}
		}()
		done()
		close(stop)
		<-stopped
	}
	typeUntil(onSystem("stty size\r", "mode con\r"), func() { waitFor("123") })
	go func() { _, _ = io.Copy(io.Discard, reader) }()
	typeUntil("exit 7\r", func() {
		if code := <-ended; code != 7 {
			t.Errorf("ended with %d", code)
		}
		_ = typed.Close() // Nobody reads it any more.
	})
}

// The saved machine can stop anywhere, also in the middle of a file.
func TestNewConnectionAfterACut(t *testing.T) {
	testHome(t)
	m := connected(t)
	content := make([]byte, 8<<20)
	_, _ = rand.Read(content)
	name := "freshboot-cut-" + rand.Text()[:8]
	slow, feed := io.Pipe()
	put := make(chan error, 1)
	go func() {
		_, err := m.PutFile(t.Context(), reference(name, content), protocol.FolderDownloads, slow)
		put <- err
	}()
	_, _ = feed.Write(content[:3<<20])
	child, _ := startSleeper(t.Context(), t, m, true)

	// Half of a frame of the old connection, then a new client on the same port.
	end := m.cable.plug()
	if _, err := m.cable.port.Write([]byte{0, 0, 0, 1, 0, 0, 0, 3, 0, 1, 0, 0, 42, 42, 0xF7}); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	fresh := helper.New(end)
	if _, err := fresh.Connect(within(t, 10*time.Second)); err != nil {
		t.Fatal(err)
	}
	t.Logf("connected again in %v", time.Since(started))
	if _, err := fresh.Processes(t.Context()); err != nil {
		t.Fatal(err)
	}
	waitGone(t, child)

	facts, err := fresh.Facts(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for range 100 {
		list, err := fresh.ListFiles(t.Context(), filepath.Join(facts.Home, "Downloads"))
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(list.Files, func(one protocol.FileInfo) bool {
			return strings.HasPrefix(one.Name, ".freshboot-") || one.Name == name
		}) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Error("the half copied file is still there")
}

func TestBigFileDoesNotBlock(t *testing.T) {
	testHome(t)
	m := connected(t)
	size := int64(500 << 20)
	hash := sha256.New()
	_, _ = io.CopyN(hash, zeros{}, size)
	file := protocol.FileRef{Name: "freshboot-big-" + rand.Text()[:8], Size: size, SHA256: hex.EncodeToString(hash.Sum(nil))}
	done := make(chan struct{})
	started := time.Now()
	go func() {
		defer close(done)
		path, err := m.PutFile(t.Context(), file, protocol.FolderDownloads, io.LimitReader(zeros{}, size))
		if err != nil {
			t.Error(err)
		}
		_ = os.Remove(path)
	}()
	var worst time.Duration
	questions := 0
	for copying := true; copying; questions++ {
		select {
		case <-done:
			copying = false
		case <-time.After(5 * time.Millisecond):
			asked := time.Now()
			if _, err := m.Facts(t.Context()); err != nil {
				t.Fatal(err)
			}
			worst = max(worst, time.Since(asked))
		}
	}
	t.Logf("500 MB in %v, %d questions, the slowest took %v", time.Since(started), questions, worst)
	if worst > 100*time.Millisecond {
		t.Errorf("a question waited %v", worst)
	}
}

type zeros struct{}

func (zeros) Read(into []byte) (int, error) { clear(into); return len(into), nil }

func TestWatch(t *testing.T) {
	needsWatch(t)
	t.Parallel()
	m := connected(t)
	watch := func(id int) map[string]helper.Ended {
		t.Helper()
		seen := map[string]helper.Ended{}
		if err := m.Watch(within(t, 60*time.Second), id, func(ended helper.Ended) {
			key := "child"
			if ended.Process == id {
				key = "root"
			}
			seen[key] = ended
		}); err != nil {
			t.Fatal(err)
		}
		return seen
	}
	own, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	id, stop := startProgram(t, own, "sleep")
	time.AfterFunc(500*time.Millisecond, stop)
	if root := watch(id)["root"]; root.Crashed || root.Process != id || root.Name == "" {
		t.Errorf("stopped program: %+v", root)
	}
	id, _ = startProgram(t, own, "crash")
	root := watch(id)["root"]
	if !root.Crashed || root.Reason == "" {
		t.Errorf("crashed program: %+v", root)
	}
	t.Logf("crash: %+v", root)
	waitGone(t, id) // Even while we have it open.
	id = startShell(t, onSystem("sleep 1; (exit 5); sleep 1; exit 4", "ping -n 3 127.0.0.1 >nul & exit 4"))
	seen := watch(id)
	if root := seen["root"]; root.ExitCode == nil || *root.ExitCode != 4 || root.Crashed {
		t.Errorf("program with a code: %+v", root)
	}
	if child, ok := seen["child"]; !ok || child.ExitCode == nil {
		t.Errorf("the child was not seen: %+v", seen)
	}
	if err := m.Watch(t.Context(), 1<<29, func(helper.Ended) {}); problem(err) != protocol.CodeNotFound {
		t.Errorf("a process that does not exist: %v", err)
	}
}

func TestLogs(t *testing.T) {
	needsLogs(t)
	t.Parallel()
	m := connected(t)
	since := time.Now().Add(-time.Second)
	text := "hello from " + rand.Text()
	writeLog(t, text)
	for range 40 {
		found := false
		if err := m.Logs(within(t, 30*time.Second), since, func(entry protocol.LogEntry) bool {
			if entry.At.Before(since.Add(-time.Second)) {
				t.Errorf("an old entry: %+v", entry)
			}
			found = found || strings.Contains(entry.Text, text)
			return !found
		}); err != nil {
			t.Fatal(err)
		}
		if found {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Error("the entry is not in the logs")
}

// The log that is kept when a machine closes asks for everything.
func TestLogsFromTheBeginning(t *testing.T) {
	needsLogs(t)
	t.Parallel()
	m := connected(t)
	writeLog(t, "anything at all")
	lines := 0
	err := m.Logs(within(t, 30*time.Second), time.Time{}, func(protocol.LogEntry) bool {
		lines++
		return lines < 10
	})
	if err != nil || lines == 0 {
		t.Errorf("%d lines, %v", lines, err)
	}
}

func TestClipboard(t *testing.T) {
	needsDesktop(t)
	m := connected(t)
	for _, text := range []string{"grüße\nand a second line ✓", strings.Repeat("0123456789abcdef", 40<<10), "short again"} {
		if err := m.SetClipboard(t.Context(), text); err != nil {
			t.Fatal(err)
		}
		got, err := m.Clipboard(t.Context())
		if err != nil || got != text {
			t.Errorf("%d bytes became %d, %v", len(text), len(got), err)
		}
	}
	if err := m.SetClipboard(t.Context(), strings.Repeat("a", helper.MaxClipboard+1)); problem(err) != protocol.CodeTooLarge {
		t.Errorf("too much text: %v", err)
	}
}

func TestType(t *testing.T) {
	needsDesktop(t)
	m := connected(t)
	file := filepath.Join(t.TempDir(), "typed.txt")
	path, arguments := typingProgram(file)
	window := openAndSee(t, m, "Typing", path, arguments...)
	defer killProcess(window.Process)
	eventually := func(want string) {
		t.Helper()
		var got []byte
		for range 200 {
			got, _ = os.ReadFile(file)
			if string(got) == want {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("typed %q, want %q", got, want)
	}
	// The window may need a moment until it gets the keys.
	for range 40 {
		if err := m.Type(t.Context(), "x\n"); err != nil {
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
		if got, _ := os.ReadFile(file); len(got) > 0 {
			break
		}
	}
	time.Sleep(300 * time.Millisecond)
	got, _ := os.ReadFile(file)
	want := string(got)
	for _, text := range []string{"Grüße, ça va?\n", "日本語 Ελλάδα žluťoučký kůň\n", "😀👍🏽 ok ✓\n", "é", "é", "é\n"} {
		if err := m.Type(t.Context(), text); err != nil {
			t.Fatal(err)
		}
		want += text
	}
	eventually(want)
	if err := m.Type(t.Context(), strings.Repeat("a", helper.MaxTyped+1)); problem(err) != protocol.CodeTooLarge {
		t.Errorf("too much text: %v", err)
	}
}

// openAndSee opens a program and waits for a window that was not there before,
// with this title if there is one.
func openAndSee(t *testing.T, m *machine, title, path string, arguments ...string) helper.Window {
	t.Helper()
	// X11 gives the number of a closed window to the next one.
	type known struct {
		id      string
		process int
	}
	before := map[known]bool{}
	first := true
	opened := make(chan int, 1)
	var found helper.Window
	err := m.WatchWindows(within(t, 60*time.Second), func(windows []helper.Window) bool {
		for _, window := range windows {
			if first {
				before[known{window.ID, window.Process}] = true
			} else if !before[known{window.ID, window.Process}] && window.Visible && window.Title != "" && (title == "" || window.Title == title) &&
				window.Width >= 50 && window.Height >= 20 { // It can be tiny until the program sets its size.
				found = window
				return false
			}
		}
		if first {
			first = false
			go func() {
				process, err := m.Open(t.Context(), protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: path}, arguments)
				if err != nil {
					t.Error(err)
				}
				opened <- process
			}()
		}
		return true
	})
	if err != nil {
		t.Fatalf("no window: %v", err)
	}
	t.Logf("opened process %d and saw %+v", <-opened, found)
	if found.Process == 0 || found.Program == "" {
		t.Errorf("the window is not described: %+v", found)
	}
	return found
}

// programWithWindow can be another one on desktops that don't have the usual one.
func programWithWindow(t *testing.T) (string, []string) {
	t.Helper()
	if line := strings.Fields(os.Getenv("FRESHBOOT_TEST_WINDOW")); len(line) > 0 {
		return line[0], line[1:]
	}
	return windowProgram(t)
}

func TestWindowIsSeen(t *testing.T) {
	needsDesktop(t)
	m := connected(t)
	path, arguments := programWithWindow(t)
	window := openAndSee(t, m, "", path, arguments...)
	killProcess(window.Process)
	for range 100 {
		windows, err := m.Windows(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(windows, func(one helper.Window) bool { return one.ID == window.ID }) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Error("the window is still in the list")
}

func TestOpenRefuses(t *testing.T) {
	t.Parallel()
	m := connected(t)
	for _, target := range []protocol.LaunchTarget{
		{Kind: "script"}, {Kind: protocol.LaunchApp}, {Kind: protocol.LaunchPath, Path: "relative"},
		{Kind: protocol.LaunchURL, URL: "file:///etc/passwd"}, {Kind: protocol.LaunchURL, URL: "https://"},
	} {
		if _, err := m.Open(t.Context(), target, nil); problem(err) != protocol.CodeBadRequest {
			t.Errorf("%+v: %v", target, err)
		}
	}
	missing := onSystem("/no/such/file", `C:\no\such\file`)
	if _, err := m.Open(t.Context(), protocol.LaunchTarget{Kind: protocol.LaunchPath, Path: missing}, nil); problem(err) != protocol.CodeNotFound {
		t.Errorf("missing file: %v", err)
	}
}

func TestIdentityRefuses(t *testing.T) {
	t.Parallel()
	m := newMachine(t, false)
	good := helper.Identity{Name: "FB-7K2Q", TimeZone: "Europe/Berlin", Seed: make([]byte, 32)}
	for name, change := range map[string]func(*helper.Identity){
		"no name":        func(one *helper.Identity) { one.Name = "" },
		"path as a name": func(one *helper.Identity) { one.Name = "../x" },
		"long name":      func(one *helper.Identity) { one.Name = strings.Repeat("A", 16) },
		"path as a zone": func(one *helper.Identity) { one.TimeZone = "../../etc/passwd" },
		"no zone":        func(one *helper.Identity) { one.TimeZone = "" },
		"old time":       func(one *helper.Identity) { one.Time = time.Unix(1, 0) },
		"no seed":        func(one *helper.Identity) { one.Seed = nil },
	} {
		identity := good
		change(&identity)
		if _, err := m.Hello(within(t, 10*time.Second), identity); problem(err) != protocol.CodeBadRequest {
			t.Errorf("%s: %v", name, err)
		}
	}
}
