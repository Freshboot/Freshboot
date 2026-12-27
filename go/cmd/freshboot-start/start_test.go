//go:build linux

package main

import (
	"bytes"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type output struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (o *output) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.text.Write(p)
}

func (o *output) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.text.String()
}

func (o *output) wait(t *testing.T, wanted string, count int) {
	t.Helper()
	for range 500 {
		if strings.Count(o.String(), wanted) >= count {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%q did not come %d times in:\n%s", wanted, count, o)
}

func shell(name, script string) *part {
	return &part{name: name, args: []string{"sh", "-c", script}, env: os.Environ()}
}

// begin runs the parts. The function it gives sends SIGTERM and waits.
func begin(t *testing.T, up chan struct{}, parts ...*part) (*output, chan error, func() error) {
	t.Helper()
	out, ended := &output{}, make(chan error, 1)
	signals := make(chan os.Signal, 16)
	signal.Notify(signals, syscall.SIGCHLD)
	t.Cleanup(func() { signal.Stop(signals) })
	s := &supervisor{parts: parts, up: up, signals: signals, spawn: spawn, out: out}
	go func() { ended <- s.run() }()
	return out, ended, func() error {
		signals <- syscall.SIGTERM
		return <-ended
	}
}

func TestParts(t *testing.T) {
	up := make(chan struct{})
	server := shell("server", `trap 'echo server ends; exit' TERM; echo server runs; while :; do sleep 0.05; done`)
	server.needed = true
	host := shell("host", `trap 'sleep 0.2; echo host ends; exit' TERM; echo host runs; while :; do sleep 0.05; done`)
	out, _, stop := begin(t, up, server, host)
	out.wait(t, "server | server runs\n", 1)
	time.Sleep(100 * time.Millisecond)
	if strings.Contains(out.String(), "host runs") {
		t.Error("the host did not wait for the server")
	}
	close(up)
	out.wait(t, "host   | host runs\n", 1)
	if err := stop(); err != nil {
		t.Error(err)
	}
	first, second := strings.Index(out.String(), "host ends"), strings.Index(out.String(), "server ends")
	if first < 0 || second < first {
		t.Errorf("the parts did not end in order:\n%s", out)
	}
}

func TestCrash(t *testing.T) {
	up := make(chan struct{})
	close(up)
	server := shell("server", `echo server runs; exec sleep 60`)
	server.needed = true
	out, _, stop := begin(t, up, server, shell("host", `echo host runs; kill -9 $$`))
	out.wait(t, "the host ended by the signal killed", 2)
	if n := strings.Count(out.String(), "server runs"); n != 1 {
		t.Errorf("the server started %d times", n)
	}
	if err := stop(); err != nil {
		t.Error(err)
	}
}

func TestServerThatNeverWorked(t *testing.T) {
	server := shell("server", `echo the database is newer >&2; exit 1`)
	server.needed = true
	out, ended, _ := begin(t, make(chan struct{}), server, shell("host", "echo host runs"))
	select {
	case err := <-ended:
		if err == nil {
			t.Error("there is no error")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it goes on")
	}
	if got := out.String(); !strings.Contains(got, "the database is newer") || strings.Contains(got, "host runs") {
		t.Errorf("got:\n%s", got)
	}
}

func TestConfig(t *testing.T) {
	read := func(env map[string]string) (config, error) {
		return readConfig(func(name string) string { return env[name] })
	}
	got, err := read(nil)
	if err != nil || got != (config{mode: "all", data: "/data", server: "http://127.0.0.1:8400"}) {
		t.Errorf("got %+v and %v", got, err)
	}
	got, err = read(map[string]string{"FRESHBOOT_MODE": "server", "FRESHBOOT_BIND": "10.0.0.5", "FRESHBOOT_PORT": "80"})
	if err != nil || got.server != "http://10.0.0.5:80" {
		t.Errorf("got %+v and %v", got, err)
	}
	for _, env := range []map[string]string{{"FRESHBOOT_MODE": "both"}, {"FRESHBOOT_MODE": "host"}} {
		if _, err := read(env); err == nil {
			t.Errorf("%v is fine", env)
		}
	}
}

func TestData(t *testing.T) {
	folder := filepath.Join(t.TempDir(), "data")
	if err := prepareData(folder, true, false); err != nil {
		t.Fatal(err)
	}
	if err := prepareData("/proc/freshboot", true, false); err == nil || !strings.Contains(err.Error(), "can't write to /proc/freshboot") {
		t.Errorf("got %v", err)
	}
	if left, _ := os.ReadDir(folder); len(left) != 0 {
		t.Errorf("the test file is still there: %v", left)
	}
}

func TestHostTokenIsKeptInAFileAndNotPassedOn(t *testing.T) {
	const token = "made-up-token"
	t.Setenv(tokenName, token)
	env := map[string]string{"FRESHBOOT_MODE": "host", "FRESHBOOT_SERVER": "http://example.test", tokenName: " " + token + "\n"}
	c, err := readConfig(func(name string) string { return env[name] })
	if err != nil || c.token != token {
		t.Fatalf("the config has the token %q: %v", c.token, err)
	}
	data := t.TempDir()
	for range 2 {
		path, err := keepToken(data, c.token)
		if err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("the file has the rights %v: %v", info.Mode(), err)
		}
		if found, err := os.ReadFile(path); err != nil || string(found) != token+"\n" {
			t.Errorf("the file has %q: %v", found, err)
		}
	}
	if left, err := os.ReadDir(filepath.Join(data, "keys")); err != nil || len(left) != 1 {
		t.Errorf("more than the token is there: %v, %v", left, err)
	}
	for _, one := range childEnv() {
		if strings.Contains(one, token) {
			t.Error("a program we start would get the token")
		}
	}
	env["FRESHBOOT_MODE"] = "all"
	if c, err := readConfig(func(name string) string { return env[name] }); err != nil || c.token != "" {
		t.Errorf("the built in host would take the token: %v", err)
	}
}

func TestSetEnvReplacesWhatIsThere(t *testing.T) {
	got := setEnv([]string{"A=1", "B=2", "AB=3"}, "A", "4")
	if !slices.Equal(got, []string{"B=2", "AB=3", "A=4"}) {
		t.Errorf("the environment is %v", got)
	}
}
