//go:build linux

package main

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const patience = 30 * time.Second

// server is the part of a Freshboot server that a host needs, and the program
// itself.
type server struct {
	*testing.T
	url     string
	program *exec.Cmd
	ended   chan struct{}
	said    *said
	hellos  chan protocol.HelloParams

	mu      sync.Mutex
	conn    *websocket.Conn
	number  int
	answers map[protocol.ID]chan protocol.Envelope
	streams map[string]chan *websocket.Conn
	states  []protocol.State
	files   map[string][]byte
	// back is when the server answers again.
	back time.Time
}

func newServer(t *testing.T) *server {
	s := &server{
		T: t, hellos: make(chan protocol.HelloParams, 100), answers: map[protocol.ID]chan protocol.Envelope{},
		streams: map[string]chan *websocket.Conn{}, files: map[string][]byte{},
	}
	web := httptest.NewServer(s)
	s.url = web.URL
	t.Cleanup(func() {
		s.kill()
		s.disconnect()
		web.CloseClientConnections()
		web.Close()
	})
	return s
}

// said shows what the program writes and remembers it.
type said struct {
	mu   sync.Mutex
	text []byte
}

func (s *said) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.text = append(s.text, p...)
	return os.Stderr.Write(p)
}

// times counts how often it wrote something.
func (s *said) times(text string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return bytes.Count(s.text, []byte(text))
}

// run starts the program and waits until it said hello.
func (s *server) run(data string, arguments ...string) protocol.HelloParams {
	s.Helper()
	token := filepath.Join(s.TempDir(), "token")
	if err := os.WriteFile(token, []byte("secret\n"), 0o600); err != nil {
		s.Fatal(err)
	}
	bin := os.Getenv("FRESHBOOT_TEST_BIN")
	program := exec.Command(filepath.Join(bin, "freshboot-host"), append([]string{
		"--server", s.url, "--token-file", token, "--data", data, "--qemu", os.Getenv("FRESHBOOT_TEST_QEMU"),
	}, arguments...)...)
	s.said = &said{}
	program.Stdout, program.Stderr = s.said, s.said
	if err := program.Start(); err != nil {
		s.Fatal(err)
	}
	ended := make(chan struct{})
	go func() {
		_ = program.Wait()
		close(ended)
	}()
	s.program, s.ended = program, ended
	return s.hello()
}

func (s *server) hello() protocol.HelloParams {
	s.Helper()
	select {
	case hello := <-s.hellos:
		return hello
	case <-s.ended:
		s.Fatal("the program ended")
	case <-time.After(patience):
		s.Fatal("the program did not connect")
	}
	panic("not reached")
}

// kill ends the program the hard way.
func (s *server) kill() {
	if s.program != nil {
		_ = s.program.Process.Kill()
		<-s.ended
	}
}

func (s *server) disconnect() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn != nil {
		_ = s.conn.CloseNow()
		s.conn = nil
	}
}

// away turns the server off for a while.
func (s *server) away(long time.Duration) {
	s.mu.Lock()
	s.back = time.Now().Add(long)
	s.mu.Unlock()
	s.disconnect()
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	away := time.Now().Before(s.back)
	s.mu.Unlock()
	if away {
		http.Error(w, "", http.StatusServiceUnavailable)
		return
	}
	if r.Header.Get("Authorization") != "Bearer secret" {
		http.Error(w, "", http.StatusUnauthorized)
		return
	}
	if path, found := strings.CutPrefix(r.URL.Path, protocol.FilesPath); found {
		s.mu.Lock()
		content := s.files[path]
		s.mu.Unlock()
		http.ServeContent(w, r, path, time.Time{}, bytes.NewReader(content))
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(32 << 20)
	if token, found := strings.CutPrefix(r.URL.Path, protocol.StreamPath); found {
		s.mu.Lock()
		waiting := s.streams[token]
		delete(s.streams, token)
		s.mu.Unlock()
		if waiting == nil {
			_ = conn.CloseNow()
			return
		}
		waiting <- conn
		return
	}
	s.control(conn)
}

func (s *server) control(conn *websocket.Conn) {
	for {
		_, data, err := conn.Read(context.Background())
		if err != nil {
			return
		}
		var message protocol.Envelope
		if err := protocol.Decode(data, &message); err != nil {
			s.Errorf("the host sent %.200s: %v", data, err)
			return
		}
		switch {
		case message.Method == "hello":
			var hello protocol.HelloParams
			if err := protocol.Decode(message.Params, &hello); err != nil {
				s.Error(err)
			}
			result, _ := protocol.Encode(protocol.HelloResult{Protocol: 1, Version: "test", Host: protocol.HostName{ID: "h_1", Name: "test"}})
			s.mu.Lock()
			s.conn = conn
			s.mu.Unlock()
			s.send(protocol.Envelope{Type: protocol.TypeResponse, ID: message.ID, Result: result})
			s.hellos <- hello
		case message.Event == (protocol.State{}).EventName():
			var state protocol.State
			if err := protocol.Decode(message.Data, &state); err != nil {
				s.Error(err)
			}
			s.mu.Lock()
			s.states = append(s.states, state)
			s.mu.Unlock()
		case message.Type == protocol.TypeResponse:
			s.mu.Lock()
			waiting := s.answers[message.ID]
			delete(s.answers, message.ID)
			s.mu.Unlock()
			if waiting != nil {
				waiting <- message
			}
		}
	}
}

func (s *server) send(message protocol.Envelope) {
	data, err := protocol.Encode(message)
	if err != nil {
		s.Error(err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	if err := s.conn.Write(ctx, websocket.MessageText, data); err != nil {
		s.Logf("could not send: %v", err)
	}
}

// request asks the host for something.
func request[R any](s *server, method string, params any) (result R, err error) {
	raw, err := protocol.Encode(params)
	if err != nil {
		return result, err
	}
	waiting := make(chan protocol.Envelope, 1)
	s.mu.Lock()
	s.number++
	id := protocol.ID(fmt.Sprintf("s_%d", s.number))
	s.answers[id] = waiting
	s.mu.Unlock()
	s.send(protocol.Envelope{Type: protocol.TypeRequest, ID: id, Method: method, Params: raw})
	select {
	case answer := <-waiting:
		if answer.Error != nil {
			return result, answer.Error
		}
		return result, protocol.Decode(answer.Result, &result)
	case <-time.After(2 * patience):
		return result, fmt.Errorf("the host did not answer %s", method)
	}
}

func must[R any](s *server, method string, params any) R {
	s.Helper()
	result, err := request[R](s, method, params)
	if err != nil {
		s.Fatalf("%s: %v", method, err)
	}
	return result
}

// stream opens one of the streams of the host.
func (s *server) stream(target protocol.StreamTarget) *websocket.Conn {
	s.Helper()
	waiting := make(chan *websocket.Conn, 1)
	s.mu.Lock()
	s.number++
	token := fmt.Sprintf("stream-%d", s.number)
	s.streams[token] = waiting
	s.mu.Unlock()
	must[protocol.None](s, "stream.open", protocol.StreamOpenParams{Token: protocol.ID(token), Target: target})
	select {
	case conn := <-waiting:
		s.Cleanup(func() { _ = conn.CloseNow() })
		return conn
	case <-time.After(patience):
		s.Fatal("the host did not open the stream")
	}
	panic("not reached")
}

// fetch reads a stream with a file until its end.
func (s *server) fetch(target protocol.StreamTarget) []byte {
	s.Helper()
	conn := s.stream(target)
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	var content []byte
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			s.Fatal(err)
		}
		if kind == websocket.MessageBinary {
			content = append(content, data...)
			continue
		}
		var end protocol.FileEnd
		if err := protocol.Decode(data, &end); err != nil || end.Type != "end" || end.Size != int64(len(content)) {
			s.Fatalf("got %s after %d bytes", data, len(content))
		}
		return content
	}
}

// heard gives what the host said about a run so far.
func (s *server) heard(machine protocol.ID, run int) []protocol.State {
	s.mu.Lock()
	defer s.mu.Unlock()
	var all []protocol.State
	for _, state := range s.states {
		if state.Machine == machine && state.Run == run {
			all = append(all, state)
		}
	}
	return all
}

// until waits for a state. Another end than the wanted one fails the test.
func (s *server) until(machine protocol.ID, run int, wanted protocol.StateName) protocol.State {
	s.Helper()
	for end := time.Now().Add(2 * patience); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		all := s.heard(machine, run)
		for _, state := range all {
			if state.State == wanted {
				return state
			}
		}
		if len(all) > 0 && (all[len(all)-1].State == protocol.Failed || all[len(all)-1].State == protocol.Closed) {
			break
		}
	}
	s.Fatalf("%s was never %s: %+v", machine, wanted, s.heard(machine, run))
	panic("not reached")
}

func (s *server) open(machine protocol.ID, change func(*protocol.OpenParams)) {
	s.Helper()
	params := protocol.OpenParams{
		Machine: machine, System: testSystem, Size: testSize, Display: protocol.Display{Width: 1280, Height: 800},
		Network: protocol.NetworkPolicy{Mode: protocol.NetworkInternet}, TimeZone: "America/Chicago", Locale: "en-US",
	}
	if change != nil {
		change(&params)
	}
	must[protocol.None](s, "machine.open", params)
}

// ready opens a machine and waits for it.
func (s *server) ready(machine protocol.ID) protocol.State {
	s.Helper()
	s.open(machine, nil)
	return s.until(machine, 1, protocol.Ready)
}

func (s *server) close(machine protocol.ID) {
	s.Helper()
	must[protocol.None](s, "machine.close", protocol.MachineParams{Machine: machine})
}

// exec runs a command as an admin and gives what it printed.
func (s *server) exec(machine protocol.ID, command string) string {
	s.Helper()
	return s.execAs(machine, protocol.AsAdmin, command)
}

func (s *server) execAs(machine protocol.ID, as, command string) string {
	s.Helper()
	result := must[protocol.ExecResult](s, "machine.exec", protocol.ExecParams{
		Machine: machine, Command: command, As: as, TimeoutSeconds: 20,
	})
	if result.ExitCode != 0 {
		s.Fatalf("%q ended with %d: %s%s", command, result.ExitCode, result.Stdout, result.Stderr)
	}
	return strings.TrimSpace(result.Stdout)
}
