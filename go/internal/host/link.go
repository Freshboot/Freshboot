package host

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/url"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Variables so a test does not have to wait for them.
var (
	writeTimeout = 10 * time.Second
	pingEvery    = 15 * time.Second
)

const (
	dialTimeout = 15 * time.Second
	firstWait   = 500 * time.Millisecond
	longestWait = 30 * time.Second
	// outbox is how many messages may wait for a slow connection. A fuller one
	// is cut, and the lists after the next hello put things right.
	outbox = 4096
)

// Link is the connection of this host to its server.
type Link struct {
	server   *url.URL
	token    string
	backend  Backend
	handlers map[string]handler
	log      *slog.Logger

	mu sync.Mutex
	// out is the way to the server, nil while there is none.
	out  chan []byte
	drop context.CancelFunc
	// running has the requests that are being worked on, answers those that
	// ended while there was no connection.
	running map[protocol.ID]bool
	answers map[protocol.ID][]byte
	// flushed says that the writer got to the end of the outbox.
	flushed chan struct{}

	// LostAfter is how long the machines stay open without a server.
	LostAfter time.Duration
}

// LostAfter is the default of Link.LostAfter.
const LostAfter = 10 * time.Minute

// flushTime is how long the last messages may take when the host stops.
const flushTime = 2 * time.Second

// NewLink makes a link to a server address like https://freshboot.example.com.
func NewLink(server, token string, backend Backend, log *slog.Logger) (*Link, error) {
	address, err := url.Parse(server)
	if err != nil {
		return nil, err
	}
	if (address.Scheme != "http" && address.Scheme != "https") || address.Host == "" {
		return nil, fmt.Errorf("%q is not an http or https address", server)
	}
	if token == "" {
		return nil, errors.New("the host token is missing")
	}
	return &Link{
		server:   address,
		token:    token,
		backend:  backend,
		handlers: handlers(backend),
		log:      log,
		running:  map[protocol.ID]bool{},
		answers:  map[protocol.ID][]byte{},

		flushed:   make(chan struct{}, 1),
		LostAfter: LostAfter,
	}, nil
}

// Run stays connected until stop ends. Then it stops the backend, tells the
// server what is left to tell and returns.
func (l *Link) Run(stop context.Context) {
	l.backend.Start(l.send)
	ctx, cancel := context.WithCancel(context.WithoutCancel(stop))
	defer cancel()
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-stop.Done()
		l.backend.Stop()
		l.flush()
		cancel()
	}()
	defer func() { <-stopped }()

	lost := time.AfterFunc(l.LostAfter, l.backend.Lost)
	defer lost.Stop()
	wait := firstWait
	for ctx.Err() == nil {
		welcome, err := l.connect(ctx, func() { lost.Stop() })
		if welcome {
			lost.Reset(l.LostAfter)
		}
		if ctx.Err() != nil {
			return
		}
		if welcome {
			wait = firstWait
		}
		pause := wait/2 + rand.N(wait/2)
		l.log.Warn("no connection to the server", "error", err, "retry", pause.Round(time.Millisecond))
		select {
		case <-ctx.Done():
		case <-time.After(pause):
		}
		wait = min(wait*2, longestWait)
	}
}

func (l *Link) dial(ctx context.Context, path string, limit int64) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	//nolint:bodyclose // The library closes it.
	conn, response, err := websocket.Dial(ctx, strings.TrimSuffix(l.server.String(), "/")+path, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + l.token}},
	})
	if err != nil {
		if response != nil && response.StatusCode == http.StatusUnauthorized {
			return nil, errors.New("the server does not know this host token")
		}
		return nil, err
	}
	conn.SetReadLimit(limit)
	return conn, nil
}

// connect runs one connection until it ends. welcome is true when the server
// took the hello.
func (l *Link) connect(parent context.Context, connected func()) (welcome bool, err error) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	conn, err := l.dial(ctx, protocol.ControlPath, protocol.MaxControlMessage)
	if err != nil {
		return false, err
	}
	defer func() { _ = conn.CloseNow() }()

	result, err := l.hello(ctx, conn)
	if err != nil {
		return false, err
	}
	connected()
	l.log.Info("connected", "server", l.server.Host, "version", result.Version, "as", result.Host.Name)

	l.mu.Lock()
	out := make(chan []byte, outbox+len(l.answers))
	l.out, l.drop = out, cancel
	for id, answer := range l.answers {
		out <- answer
		delete(l.answers, id)
	}
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.out, l.drop = nil, nil
		l.mu.Unlock()
	}()

	go func() {
		defer cancel()
		l.write(ctx, conn, out)
	}()

	for {
		message, err := receive(ctx, conn)
		if err != nil {
			if parent.Err() != nil {
				_ = conn.Close(websocket.StatusGoingAway, "the host stops")
			}
			return true, err
		}
		if message.Type == protocol.TypeRequest {
			l.start(parent, message)
		}
	}
}

func (l *Link) hello(ctx context.Context, conn *websocket.Conn) (protocol.HelloResult, error) {
	var result protocol.HelloResult
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()

	params := l.backend.Hello()
	params.Protocol = protocol.Version
	params.Time = protocol.Now()
	l.mu.Lock()
	params.Unfinished = slices.AppendSeq(slices.Collect(maps.Keys(l.running)), maps.Keys(l.answers))
	l.mu.Unlock()

	raw, err := protocol.Encode(params)
	if err != nil {
		return result, err
	}
	const id = "hello"
	data, err := protocol.Encode(protocol.Envelope{Type: protocol.TypeRequest, ID: id, Method: "hello", Params: raw})
	if err != nil {
		return result, err
	}
	if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
		return result, err
	}
	answer, err := receive(ctx, conn)
	switch {
	case err != nil:
		return result, err
	case answer.Type != protocol.TypeResponse || answer.ID != id:
		return result, errors.New("the server did not answer the hello")
	case answer.Error != nil:
		return result, answer.Error
	}
	if err := protocol.Decode(answer.Result, &result); err != nil {
		return result, err
	}
	if result.Protocol < 1 || result.Protocol > protocol.Version {
		return result, fmt.Errorf("the server wants protocol version %d", result.Protocol)
	}
	return result, nil
}

func receive(ctx context.Context, conn *websocket.Conn) (protocol.Envelope, error) {
	var message protocol.Envelope
	kind, data, err := conn.Read(ctx)
	if err != nil {
		return message, err
	}
	if kind != websocket.MessageText {
		return message, errors.New("the server sent a binary message")
	}
	return message, protocol.Decode(data, &message)
}

// write sends what is in the outbox and notices a dead connection.
func (l *Link) write(ctx context.Context, conn *websocket.Conn, out <-chan []byte) {
	ping := time.NewTicker(pingEvery)
	defer ping.Stop()
	for {
		var data []byte
		select {
		case <-ctx.Done():
			return
		case data = <-out:
			if data == nil {
				l.flushed <- struct{}{}
				continue
			}
		case <-ping.C:
		}
		// The time limit is for the write, not for the wait before it.
		limited, cancel := context.WithTimeout(ctx, writeTimeout)
		var err error
		if data != nil {
			err = conn.Write(limited, websocket.MessageText, data)
		} else {
			err = conn.Ping(limited)
		}
		cancel()
		if err != nil {
			l.log.Warn("writing to the server failed", "error", err)
			return
		}
	}
}

// post puts a message in the outbox. It says false when there is no connection.
// The caller holds the lock.
func (l *Link) post(data []byte) bool {
	if l.out == nil {
		return false
	}
	select {
	case l.out <- data:
		return true
	default:
		l.log.Warn("the server is too slow, connecting again")
		l.drop()
		l.out = nil
		return false
	}
}

// flush waits until everything before it is written.
func (l *Link) flush() {
	l.mu.Lock()
	connected := l.post(nil)
	l.mu.Unlock()
	if !connected {
		return
	}
	select {
	case <-l.flushed:
	case <-time.After(flushTime):
	}
}

func (l *Link) send(event protocol.Event) bool {
	raw, err := protocol.Encode(event)
	if err == nil {
		raw, err = protocol.Encode(protocol.Envelope{Type: protocol.TypeEvent, Event: event.EventName(), Data: raw})
	}
	if err == nil && len(raw) > protocol.MaxControlMessage {
		err = errors.New("it is too large")
	}
	if err != nil {
		l.log.Error("could not write an event", "event", event.EventName(), "error", err)
		return true // Another try would not help.
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.post(raw)
}

// start works on one request in the background.
func (l *Link) start(ctx context.Context, request protocol.Envelope) {
	l.mu.Lock()
	known := l.running[request.ID]
	l.running[request.ID] = true
	l.mu.Unlock()
	if known {
		return
	}
	go func() {
		answer := protocol.Envelope{Type: protocol.TypeResponse, ID: request.ID}
		result, err := l.answer(ctx, request)
		if err == nil {
			answer.Result, err = protocol.Encode(result)
		}
		if err != nil {
			answer.Error, answer.Result = protocol.AsError(err), nil
		}
		data, err := protocol.Encode(answer)
		if err == nil && len(data) > protocol.MaxControlMessage {
			err = errors.New("it is too large")
		}
		if err != nil {
			l.log.Error("could not write an answer", "method", request.Method, "error", err)
			data = fmt.Appendf(nil, `{"type":"response","id":%q,"error":{"code":"internal","message":"The answer could not be written"}}`, request.ID)
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		delete(l.running, request.ID)
		if !l.post(data) {
			l.answers[request.ID] = data
		}
	}()
}

func (l *Link) answer(ctx context.Context, request protocol.Envelope) (result any, err error) {
	defer func() {
		if problem := recover(); problem != nil {
			l.log.Error("a request crashed", "method", request.Method, "problem", problem, "stack", string(debug.Stack()))
			err = protocol.Errorf(protocol.CodeInternal, "The host had a problem with %s", request.Method)
		}
	}()
	if request.Method == "stream.open" {
		return handle(l.openStream)(ctx, request.Params)
	}
	handler, known := l.handlers[request.Method]
	if !known {
		return nil, protocol.Errorf(protocol.CodeUnknownMethod, "This host does not know %s", request.Method)
	}
	return handler(ctx, request.Params)
}

func (l *Link) openStream(ctx context.Context, params protocol.StreamOpenParams) (protocol.None, error) {
	serve, err := l.backend.OpenStream(ctx, params.Target)
	if err != nil {
		return protocol.None{}, err
	}
	conn, err := l.dial(ctx, protocol.StreamPath+string(params.Token), protocol.MaxViewerFrame)
	if err != nil {
		return protocol.None{}, err
	}
	go func() {
		defer func() { _ = conn.CloseNow() }()
		stream := &Stream{conn: conn}
		err := serve(ctx, stream)
		if err != nil && params.Target.Kind != protocol.StreamScreen {
			_ = stream.SendJSON(ctx, protocol.StreamError{Type: "error", Error: protocol.AsError(err)})
		}
		if err != nil && !errors.Is(err, context.Canceled) && websocket.CloseStatus(err) == -1 && !strings.Contains(err.Error(), "EOF") {
			l.log.Warn("a stream ended with an error", "kind", params.Target.Kind, "error", err)
		}
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}()
	return protocol.None{}, nil
}
