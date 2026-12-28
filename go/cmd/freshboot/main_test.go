package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/version"
)

// server answers like Freshboot does, only what a test tells it to.
type server struct {
	*httptest.Server
	mu    sync.Mutex
	asked []string
	heard []*http.Request
}

func serve(t *testing.T, routes map[string]http.HandlerFunc) *server {
	t.Helper()
	s := &server{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := r.Method + " " + r.URL.Path
		s.mu.Lock()
		s.asked = append(s.asked, route)
		s.heard = append(s.heard, r)
		s.mu.Unlock()
		if handle := routes[route]; handle != nil {
			handle(w, r)
			return
		}
		answer(http.StatusNotFound, map[string]any{"error": map[string]string{"code": "not_found", "message": "There is no " + route}})(w, r)
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *server) count(route string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, one := range s.asked {
		if one == route {
			n++
		}
	}
	return n
}

func answer(status int, body any) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
}

type tool struct {
	app      *app
	out, err bytes.Buffer
	env      map[string]string
	signals  chan os.Signal
}

func newTool(t *testing.T, url string) *tool {
	t.Helper()
	s := &tool{signals: make(chan os.Signal, 2), env: map[string]string{
		"FRESHBOOT_CONFIG": filepath.Join(t.TempDir(), "set tings", "config.json"),
		"FRESHBOOT_URL":    url,
		"FRESHBOOT_TOKEN":  "fbk_secret",
	}}
	s.app = &app{
		in: strings.NewReader(""), out: &output{to: &s.out}, errOut: &output{to: &s.err},
		env: func(name string) string { return s.env[name] }, signals: s.signals,
		openBrowser: func(string) error { return errors.New("no browser in tests") },
	}
	return s
}

func (s *tool) run(args ...string) int { return s.app.run(context.Background(), args) }

func (s *tool) expect(t *testing.T, code int, args ...string) {
	t.Helper()
	if got := s.run(args...); got != code {
		t.Fatalf("freshboot %s ended with %d, not %d\n%s%s", strings.Join(args, " "), got, code, s.out.String(), s.err.String())
	}
}

func TestArguments(t *testing.T) {
	line := []string{"ls", "-la", "/opt/my app", "it's", ""}
	if got, want := commandLine("linux", line), `ls -la '/opt/my app' 'it'\''s' ''`; got != want {
		t.Errorf("for Linux %s, want %s", got, want)
	}
	for arg, want := range map[string]string{
		`C:\Program`:          `C:\Program`,
		`C:\Program Files\x`:  `^"C:\Program Files\x^"`,
		`a&b|c`:               `^"a^&b^|c^"`,
		`%PATH%`:              `^"^%PATH^%^"`,
		`say "hi"`:            `^"say \^"hi\^"^"`,
		`C:\a folder\`:        `^"C:\a folder\\^"`,
		`x\"y`:                `^"x\\\^"y^"`,
		`(1) <2> ^3 !4! "5`:   `^"^(1^) ^<2^> ^^3 ^!4^! \^"5^"`,
		``:                    `^"^"`,
		`--name=value,1:2@.3`: `--name=value,1:2@.3`,
	} {
		if got := commandLine("windows", []string{"x", arg}); got != "x "+want {
			t.Errorf("for Windows %q became %s, want x %s", arg, got, want)
		}
	}
	// One argument is a line for the shell as it is.
	if got := commandLine("windows", []string{`dir "C:\a" | findstr x`}); got != `dir "C:\a" | findstr x` {
		t.Errorf("one argument changed to %s", got)
	}
}

func TestPlaces(t *testing.T) {
	for _, here := range []string{`C:\Users\a\file.txt`, `c:relative`, `./m_a:b`, `plain`, `\\server\share`} {
		if onMachine.MatchString(here) {
			t.Errorf("%s is a file here, not on a machine", here)
		}
	}
	if found := onMachine.FindStringSubmatch(`m_Ab-9:C:\x y\z.txt`); found == nil || found[1] != "m_Ab-9" || found[2] != `C:\x y\z.txt` {
		t.Errorf("read a place on a machine as %v", found)
	}
	for path, want := range map[string]string{
		`C:\Users\a\report.pdf`: "report.pdf", "/var/log/syslog": "syslog",
		"/etc/": "", `..`: "", `a\..`: "", "C:": "",
	} {
		if got := lastName(path); got != want {
			t.Errorf("the name of %s is %q, want %q", path, got, want)
		}
	}
}

func TestAddresses(t *testing.T) {
	for typed, want := range map[string]string{
		"freshboot.example.com":           "https://freshboot.example.com",
		" https://freshboot.example.com/": "https://freshboot.example.com",
		"localhost:8400":                  "http://localhost:8400",
		"127.0.0.1:8400":                  "http://127.0.0.1:8400",
		"[::1]:8400":                      "http://[::1]:8400",
		"http://10.0.0.5:8400/fresh/":     "http://10.0.0.5:8400/fresh",
	} {
		if got, err := serverAddress(typed); err != nil || got != want {
			t.Errorf("%q became %q %v, want %q", typed, got, err, want)
		}
	}
	for _, typed := range []string{"", "ftp://x", "https://name:secret@x", "https://x/?a=1"} {
		if got, err := serverAddress(typed); err == nil {
			t.Errorf("%q was taken as %q", typed, got)
		}
	}
}

func TestSavedKeyStaysWithItsServer(t *testing.T) {
	s := newTool(t, "")
	delete(s.env, "FRESHBOOT_TOKEN")
	if err := s.app.saveConfig(config{Server: "https://one.example.com", Token: "fbk_one"}); err != nil {
		t.Fatal(err)
	}
	c, err := s.app.client()
	if err != nil || c.token != "fbk_one" {
		t.Fatalf("the saved key was not used: %v", err)
	}
	s.env["FRESHBOOT_URL"] = "https://other.example.com"
	if _, err := s.app.client(); err == nil || !strings.Contains(err.Error(), "freshboot login https://other.example.com") {
		t.Errorf("another server got the saved key: %v", err)
	}
	info, err := os.Stat(s.env["FRESHBOOT_CONFIG"])
	if err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("others can read the settings: %v %v", info.Mode(), err)
	}
}

func TestWhatGoesWrong(t *testing.T) {
	refuse := func(status int, message string) http.HandlerFunc {
		return answer(status, map[string]any{"error": map[string]string{"code": "x", "message": message}})
	}
	for _, one := range []struct {
		status int
		code   int
		says   string
	}{
		{401, exitError1, "freshboot login"},
		{403, exitError1, "Your role is too low"},
		{500, exitServer, "Its log says more"},
	} {
		s := newTool(t, serve(t, map[string]http.HandlerFunc{
			"GET /api/v1/systems": refuse(one.status, "Your role is too low"),
		}).URL)
		s.expect(t, one.code, "systems")
		if !strings.Contains(s.err.String(), one.says) {
			t.Errorf("for %d it said %s", one.status, s.err.String())
		}
	}

	gone := newTool(t, "http://127.0.0.1:1")
	gone.expect(t, exitServer, "systems")
	if !strings.Contains(gone.err.String(), "could not reach") {
		t.Errorf("said %s", gone.err.String())
	}

	// A redirect would take the key to a place nobody typed.
	other := serve(t, nil)
	moved := newTool(t, serve(t, map[string]http.HandlerFunc{
		"GET /api/v1/systems": func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, other.URL+"/api/v1/systems", http.StatusFound)
		},
	}).URL)
	moved.expect(t, exitError1, "systems")
	if other.count("GET /api/v1/systems") != 0 || !strings.Contains(moved.err.String(), "Use that address") {
		t.Errorf("followed a redirect: %s", moved.err.String())
	}

	for _, args := range [][]string{
		{"nothing"},
		{"systems", "--nothing"},
		{"run", "m_a"},
		{"test"},
		{"test", "--on", "debian-13", "--install", "maybe"},
		{"test", "--on", "debian-13", "--keep", "1s"},
		{"cp", "a", "b"},
		{"click", "m_a", "x", "1"},
	} {
		s := newTool(t, "http://127.0.0.1:1")
		s.expect(t, exitUsage, args...)
		if s.err.Len() == 0 {
			t.Errorf("%v: nothing was said", args)
		}
	}
}

func TestVersions(t *testing.T) {
	before := version.Version
	t.Cleanup(func() { version.Version = before })
	version.Version = "1.2.3"
	for theirs, warns := range map[string]bool{"1.2.9": false, "1.3.0": true, "2.2.3": true, "dev": false, "": false} {
		s := newTool(t, serve(t, map[string]http.HandlerFunc{
			"GET /api/v1/systems": func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("X-Freshboot-Version", theirs)
				answer(200, map[string]any{"items": []any{}, "next": nil})(w, r)
			},
		}).URL)
		s.expect(t, exitOK, "systems")
		if got := strings.Contains(s.err.String(), "/downloads"); got != warns {
			t.Errorf("for a server %q: warned %v, %s", theirs, got, s.err.String())
		}
	}
}

func TestPagesAndTerminalSigns(t *testing.T) {
	s := newTool(t, serve(t, map[string]http.HandlerFunc{
		"GET /api/v1/systems": func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("cursor") == "" {
				answer(200, map[string]any{"items": []any{map[string]any{"id": "one", "name": "Evil\x1b]0;title\x07"}}, "next": "one"})(w, r)
				return
			}
			answer(200, map[string]any{"items": []any{map[string]any{"id": "two", "name": "B"}}, "next": nil})(w, r)
		},
	}).URL)
	s.expect(t, exitOK, "systems")
	if out := s.out.String(); !strings.Contains(out, "two") || strings.ContainsAny(out, "\x1b\x07") {
		t.Errorf("printed %q", out)
	}
}

// reader is gone after the first write, like head.
type reader struct{}

func (reader) Write([]byte) (int, error) { return 0, errors.New("the pipe is closed") }

func TestBrokenPipe(t *testing.T) {
	s := newTool(t, serve(t, map[string]http.HandlerFunc{
		"GET /api/v1/systems": answer(200, map[string]any{"items": []any{map[string]any{"id": "one"}}, "next": nil}),
	}).URL)
	s.app.out = &output{to: reader{}}
	s.expect(t, exitOK, "systems")
	if s.err.Len() != 0 {
		t.Errorf("complained: %s", s.err.String())
	}
}

// opening is a test with one machine that takes forever.
func opening(t *testing.T, routes map[string]http.HandlerFunc) *server {
	t.Helper()
	made := map[string]any{"id": "t_a", "name": "Machines", "machines": []any{
		map[string]any{"id": "m_a", "system": map[string]any{"id": "debian-13"}, "state": map[string]any{"state": "starting"}},
	}}
	all := map[string]http.HandlerFunc{
		"POST /api/v1/tests": answer(200, made),
		"GET /api/v1/tests/t_a/wait": func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(10 * time.Millisecond)
			answer(200, map[string]any{"done": false, "outcome": "working", "test": made, "machines": []any{
				map[string]any{"id": "m_a", "outcome": "working", "message": nil},
			}})(w, r)
		},
		"POST /api/v1/tests/t_a/close": answer(200, made),
	}
	for route, handle := range routes {
		all[route] = handle
	}
	return serve(t, all)
}

func TestCtrlC(t *testing.T) {
	for _, one := range []struct {
		name     string
		terminal bool
		ci       string
		typed    string
		closes   int
	}{
		{name: "a person says yes", terminal: true, typed: "y\n", closes: 1},
		{name: "a person says no", terminal: true, typed: "\n", closes: 0},
		{name: "in CI", terminal: true, ci: "true", typed: "n\n", closes: 1},
		{name: "nobody to ask", closes: 1},
	} {
		t.Run(one.name, func(t *testing.T) {
			var s *tool
			var once sync.Once
			server := opening(t, nil)
			s = newTool(t, server.URL)
			s.app.inTTY, s.app.in = one.terminal, strings.NewReader(one.typed)
			s.env["CI"] = one.ci
			go func() {
				for server.count("GET /api/v1/tests/t_a/wait") == 0 {
					time.Sleep(time.Millisecond)
				}
				once.Do(func() { s.signals <- os.Interrupt })
			}()
			s.expect(t, exitInterrupted, "test", "--on", "debian-13", "--wait")
			if got := server.count("POST /api/v1/tests/t_a/close"); got != one.closes {
				t.Errorf("closed %d times, %s", got, s.err.String())
			}
		})
	}
}

func TestOneTestForOneCommand(t *testing.T) {
	var keys []string
	server := opening(t, map[string]http.HandlerFunc{
		"POST /api/v1/tests": func(w http.ResponseWriter, r *http.Request) {
			keys = append(keys, r.Header.Get("Idempotency-Key"))
			if len(keys) == 1 {
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			answer(200, map[string]any{"id": "t_a", "name": "Machines"})(w, r)
		},
	})
	s := newTool(t, server.URL)
	s.expect(t, exitOK, "test", "--on", "debian-13")
	if len(keys) != 2 || keys[0] == "" || !slices.Equal(keys[:1], keys[1:]) {
		t.Errorf("sent the keys %q", keys)
	}
}

func TestTooSlow(t *testing.T) {
	s := newTool(t, opening(t, nil).URL)
	s.app.out = &output{to: &s.out}
	junit := filepath.Join(t.TempDir(), "my results.xml")
	s.expect(t, exitTimedOut, "test", "--on", "debian-13", "--timeout", "50ms", "--junit", junit, "--json")
	data, err := os.ReadFile(junit)
	if err != nil || !strings.Contains(string(data), `<failure type="timed_out"`) {
		t.Errorf("wrote %s %v", data, err)
	}
	var result struct{ Outcome string }
	if err := json.Unmarshal(s.out.Bytes(), &result); err != nil || result.Outcome != "timed_out" {
		t.Errorf("answered %s %v", s.out.String(), err)
	}
}

func TestCompletionAndHelp(t *testing.T) {
	for _, shell := range []string{"bash", "zsh", "fish", "powershell"} {
		s := newTool(t, "")
		s.expect(t, exitOK, "completion", shell)
		if !strings.Contains(s.out.String(), "freshboot") {
			t.Errorf("no completion for %s", shell)
		}
	}
	s := newTool(t, "")
	root, _ := s.app.commands()
	for _, command := range root.Commands() {
		if command.Example == "" && len(command.Commands()) == 0 {
			t.Errorf("freshboot %s has no example", command.Name())
		}
		if command.Short == "" {
			t.Errorf("freshboot %s says nothing about itself", command.Name())
		}
	}
}

func TestWhereABuildCameFrom(t *testing.T) {
	var said map[string]any
	ready := map[string]any{"id": "b_a", "app": map[string]any{"id": "a_a", "name": "Notes"}, "number": 2, "state": "ready", "source": "link"}
	server := serve(t, map[string]http.HandlerFunc{
		"POST /api/v1/builds": func(w http.ResponseWriter, r *http.Request) {
			said = nil
			_ = json.NewDecoder(r.Body).Decode(&said)
			answer(200, ready)(w, r)
		},
		"GET /api/v1/builds/b_a": answer(200, ready),
	})
	s := newTool(t, server.URL)
	s.expect(t, exitOK, "push", "https://example.com/app.deb", "--repo", "a/b", "--pull-request", "7",
		"--branch", "fix", "--back-link", "https://example.com/7")
	ci, _ := json.Marshal(said["ci"])
	if want := `{"branch":"fix","pullRequest":7,"repo":"a/b","url":"https://example.com/7"}`; string(ci) != want {
		t.Errorf("sent %s, want %s", ci, want)
	}
	s.expect(t, exitOK, "push", "https://example.com/app.deb")
	if said["ci"] != nil {
		t.Errorf("sent %v for a build from no CI job", said["ci"])
	}
	s.expect(t, exitUsage, "push", "https://example.com/app.deb", "--branch", "fix")
	s.expect(t, exitUsage, "test", "b_a", "--on", "debian-13", "--repo", "a/b")
	s.expect(t, exitUsage, "share", "t_a", "--anyone")
}

func TestPullRequestBuildsAreNotTheNewest(t *testing.T) {
	seven := 7
	mine := map[string]any{"id": "b_mine", "number": 1, "state": "ready", "version": "1.0"}
	tried := map[string]any{"id": "b_tried", "number": 2, "state": "ready", "version": "pr7", "ci": map[string]any{"pullRequest": seven}}
	builds := []any{tried, mine}
	s := newTool(t, serve(t, map[string]http.HandlerFunc{
		"GET /api/v1/apps": answer(200, map[string]any{"items": []any{map[string]any{"id": "a_a", "name": "Notes"}}, "next": nil}),
		"GET /api/v1/apps/a_a/builds": func(w http.ResponseWriter, r *http.Request) {
			answer(200, map[string]any{"items": builds, "next": nil})(w, r)
		},
	}).URL)
	c, err := s.app.client()
	if err != nil {
		t.Fatal(err)
	}
	for _, one := range []struct{ version, want string }{{"", "b_mine"}, {"pr7", "b_tried"}, {"1.0", "b_mine"}} {
		found, err := s.app.findBuild(context.Background(), c, "Notes", adding{version: one.version})
		if err != nil || found.ID != one.want {
			t.Errorf("for version %q took %v %v, want %s", one.version, found, err, one.want)
		}
	}
	builds = []any{tried}
	if found, err := s.app.findBuild(context.Background(), c, "Notes", adding{}); err != nil || found.ID != "b_tried" {
		t.Errorf("with only a pull request's build took %v %v", found, err)
	}
}
