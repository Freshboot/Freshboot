package host

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// slowBackend answers machine.exec when it is told to. Every other request
// would crash, which the link has to survive.
type slowBackend struct {
	Backend
	finish chan struct{}
	send   chan func(protocol.Event) bool
	lost   chan struct{}
}

func (b *slowBackend) Start(send func(protocol.Event) bool) { b.send <- send }
func (b *slowBackend) Lost()                                { close(b.lost) }

// Stop has news, like a real host that closes its machines.
func (b *slowBackend) Stop() {
	select {
	case send := <-b.send:
		send(protocol.Health{Machines: 7})
	default:
	}
}
func (b *slowBackend) Hello() protocol.HelloParams {
	return protocol.HelloParams{Version: "test", Hostname: "test", Arch: "amd64"}
}
func (b *slowBackend) Exec(ctx context.Context, _ protocol.ExecParams) (protocol.ExecResult, error) {
	select {
	case <-b.finish:
	case <-ctx.Done():
	}
	return protocol.ExecResult{Stdout: "done"}, nil
}

// server hands each connection of the link to the test.
func startLink(t *testing.T, backend Backend) <-chan *websocket.Conn {
	t.Helper()
	conns, _ := startLinkToStop(t, backend, LostAfter)
	return conns
}

func startLinkToStop(t *testing.T, backend Backend, lostAfter time.Duration) (<-chan *websocket.Conn, context.CancelFunc) {
	t.Helper()
	conns := make(chan *websocket.Conn)
	ctx, stop := context.WithCancel(t.Context())
	over, end := context.WithCancel(context.Background())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != protocol.ControlPath || r.Header.Get("Authorization") != "Bearer secret" {
			t.Errorf("wrong request: %s", r.URL.Path)
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		select {
		case conns <- conn:
			<-over.Done()
		case <-over.Done():
		}
		_ = conn.CloseNow()
	}))
	to, err := NewServer(server.URL+"/", "secret")
	if err != nil {
		t.Fatal(err)
	}
	link := NewLink(to, backend, slog.New(slog.DiscardHandler))
	link.LostAfter = lostAfter
	done := make(chan struct{})
	go func() { defer close(done); link.Run(ctx) }()
	t.Cleanup(func() { stop(); <-done; end(); server.Close() })
	return conns, stop
}

func read(t *testing.T, conn *websocket.Conn) protocol.Envelope {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	message, err := receive(ctx, conn)
	if err != nil {
		t.Fatal(err)
	}
	return message
}

func write(t *testing.T, conn *websocket.Conn, text string) {
	t.Helper()
	if err := conn.Write(t.Context(), websocket.MessageText, []byte(text)); err != nil {
		t.Fatal(err)
	}
}

func welcome(t *testing.T, conn *websocket.Conn) protocol.HelloParams {
	t.Helper()
	hello := read(t, conn)
	var params protocol.HelloParams
	if err := protocol.Decode(hello.Params, &params); err != nil || hello.Method != "hello" {
		t.Fatalf("the first message is %s: %v", hello.Method, err)
	}
	write(t, conn, `{"type":"response","id":"`+string(hello.ID)+`","result":{"protocol":1,"version":"test","host":{"id":"h","name":"Test"}}}`)
	return params
}

func TestAnswersSurviveALostConnection(t *testing.T) {
	backend := &slowBackend{finish: make(chan struct{}), send: make(chan func(protocol.Event) bool, 1)}
	conns := startLink(t, backend)

	first := <-conns
	if hello := welcome(t, first); len(hello.Unfinished) != 0 || hello.Protocol != protocol.Version {
		t.Errorf("wrong hello: %+v", hello)
	}
	const params = `{"machine":"m","command":"x","as":"user","timeoutSeconds":1}`
	write(t, first, `{"type":"request","id":"s_1","method":"machine.exec","params":`+params+`}`)
	// The answer to this one shows that the one above has arrived.
	write(t, first, `{"type":"request","id":"s_2","method":"machine.nonsense","params":{}}`)
	if answer := read(t, first); answer.ID != "s_2" || answer.Error == nil || answer.Error.Code != protocol.CodeUnknownMethod {
		t.Errorf("wrong answer to an unknown method: %+v", answer)
	}
	_ = first.CloseNow()

	second := <-conns
	if hello := welcome(t, second); len(hello.Unfinished) != 1 || hello.Unfinished[0] != "s_1" {
		t.Errorf("the host forgot what it is working on: %v", hello.Unfinished)
	}
	close(backend.finish)
	if answer := read(t, second); answer.ID != "s_1" || !strings.Contains(string(answer.Result), "done") {
		t.Errorf("the answer got lost: %+v", answer)
	}
}

func TestAQuietConnectionStays(t *testing.T) {
	timeout, every := writeTimeout, pingEvery
	writeTimeout, pingEvery = 200*time.Millisecond, 500*time.Millisecond
	// Registered before the link, so it runs after the link has stopped.
	t.Cleanup(func() { writeTimeout, pingEvery = timeout, every })
	conns := startLink(t, &slowBackend{finish: make(chan struct{}), send: make(chan func(protocol.Event) bool, 1)})

	conn := <-conns
	welcome(t, conn)
	// Reading is what answers the pings.
	messages := make(chan protocol.Envelope, 1)
	go func() {
		for {
			message, err := receive(t.Context(), conn)
			if err != nil {
				close(messages)
				return
			}
			messages <- message
		}
	}()
	select {
	case <-conns:
		t.Fatal("the host connected again while nothing was wrong")
	case <-messages:
		t.Fatal("the connection ended")
	case <-time.After(1700 * time.Millisecond):
	}
}

func TestBadRequestsAndCrashesAreAnswered(t *testing.T) {
	backend := &slowBackend{send: make(chan func(protocol.Event) bool, 1)}
	conn := <-startLink(t, backend)
	welcome(t, conn)
	for text, code := range map[string]string{
		`"method":"machine.exec","params":{"machine":"../x"}`: protocol.CodeBadRequest,
		`"method":"machine.close","params":{"machine":"m"}`:   protocol.CodeInternal,
	} {
		write(t, conn, `{"type":"request","id":"s_1",`+text+`}`)
		if answer := read(t, conn); answer.Error == nil || answer.Error.Code != code {
			t.Errorf("%s: got %+v, want %s", text, answer.Error, code)
		}
	}
	(<-backend.send)(protocol.Health{Machines: 3})
	if event := read(t, conn); event.Event != "host.health" {
		t.Errorf("wrong event: %+v", event)
	}
}

func TestTheServerHearsTheLastNews(t *testing.T) {
	backend := &slowBackend{send: make(chan func(protocol.Event) bool, 1)}
	conns, stop := startLinkToStop(t, backend, LostAfter)
	conn := <-conns
	welcome(t, conn)
	// The answer shows that the link is up.
	write(t, conn, `{"type":"request","id":"s_1","method":"machine.nonsense","params":{}}`)
	read(t, conn)
	stop()
	if event := read(t, conn); event.Event != "host.health" {
		t.Errorf("wrong event: %+v", event)
	}
}

func TestLostServer(t *testing.T) {
	backend := &slowBackend{send: make(chan func(protocol.Event) bool, 1), lost: make(chan struct{})}
	conns, _ := startLinkToStop(t, backend, 300*time.Millisecond)
	conn := <-conns
	welcome(t, conn)
	time.Sleep(400 * time.Millisecond)
	select {
	case <-backend.lost:
		t.Error("the server counts as lost while it is there")
	default:
	}
	_ = conn.CloseNow()
	select {
	case <-backend.lost:
	case <-time.After(5 * time.Second):
		t.Error("nobody noticed that the server is gone")
	}
}

func TestEveryServerRequestHasAHandler(t *testing.T) {
	files, err := filepath.Glob("../../../protocol/examples/*.json")
	if err != nil {
		t.Fatal(err)
	}
	known := handlers(&slowBackend{})
	known["stream.open"] = nil
	want := 0
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var example struct {
			From    string         `json:"from"`
			Method  string         `json:"method"`
			Request jsontext.Value `json:"request"`
		}
		if err := json.Unmarshal(data, &example); err != nil {
			t.Fatal(err)
		}
		if example.From != "server" {
			continue
		}
		want++
		if _, found := known[example.Method]; !found {
			t.Errorf("no handler for %s", example.Method)
		}
	}
	if want != len(known) {
		t.Errorf("%d handlers for %d requests", len(known), want)
	}
}

func TestBadSettings(t *testing.T) {
	for _, server := range []string{"", "freshboot", "ftp://a", "http://"} {
		if _, err := NewServer(server, "secret"); err == nil {
			t.Errorf("%q was taken as an address", server)
		}
	}
	if _, err := NewServer("http://a", ""); err == nil {
		t.Error("an empty token was taken")
	}
}

func TestNormalEnd(t *testing.T) {
	for _, err := range []error{
		screen.ErrClosed, context.Canceled, fmt.Errorf("write: %w", net.ErrClosed),
		&net.OpError{Op: "write", Err: os.NewSyscallError("write", syscall.EPIPE)},
		websocket.CloseError{Code: websocket.StatusNormalClosure},
	} {
		if !isNormalEnd(err) {
			t.Errorf("%v is a problem", err)
		}
	}
	if isNormalEnd(errors.New("the disk is broken")) {
		t.Error("a problem is no problem")
	}
}
