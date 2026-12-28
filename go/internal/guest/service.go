// Package guest is the inside of freshboot-helper, the program that runs in
// Windows and Linux machines. Package helper is the side of the host.
//
// It has two parts. The service runs as root or SYSTEM, has the serial port and
// does what needs no person: identity, logs, processes. The session part runs
// in the desktop of the person who is signed in and does what they would do:
// open apps, look at windows, use the clipboard. The service passes requests
// for it on without reading them.
//
// Neither part ever opens a network port.
package guest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"sync"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/version"
)

// ErrUpdated means a newer program is in place and has to be started.
var ErrUpdated = errors.New("the helper was updated")

// retryWait is how long the helper waits when no host is on the other end. A
// copy that wakes up in it loses this much time at most.
const retryWait = 20 * time.Millisecond

// Service is the part that runs as root or SYSTEM.
type Service struct {
	// Port opens the serial port.
	Port func() (io.ReadWriteCloser, error)

	program string // SHA-256 of this program

	mu sync.Mutex
	// person is the session part, admin the one with elevated rights that only
	// Windows needs. Either may be nil.
	person, admin *part

	updated chan struct{}
}

// part is a connected session part.
type part struct {
	mux   *yamux.Session
	about aboutResult
}

// NewService makes the service.
func NewService(port func() (io.ReadWriteCloser, error)) *Service {
	return &Service{Port: port, program: ownHash(), updated: make(chan struct{}, 1)}
}

func ownHash() string {
	path, err := os.Executable()
	if err != nil {
		return ""
	}
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return ""
	}
	return hex.EncodeToString(hash.Sum(nil))
}

// Run answers the host until ctx ends or an update is in place.
func (s *Service) Run(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.serve(ctx)
	}()
	select {
	case <-s.updated:
		// Give the answer time to leave.
		time.Sleep(200 * time.Millisecond)
		return ErrUpdated
	case <-done:
		return ctx.Err()
	}
}

// serve reads the port forever. Every hello of the host starts a new
// connection and ends the one before, no matter where that was cut.
func (s *Service) serve(ctx context.Context) {
	chunk := make([]byte, helper.MaxData)
	for ctx.Err() == nil {
		device, err := s.Port()
		if err != nil {
			pause(ctx, retryWait)
			continue
		}
		stop := context.AfterFunc(ctx, func() { _ = device.Close() })
		port := &guestPort{device: device}
		var decoder helper.Decoder
		var current *connection
		for ctx.Err() == nil {
			n, err := device.Read(chunk)
			decoder.Feed(chunk[:n], func(data []byte) {
				if current != nil {
					current.feed(data)
				}
			}, func(kind byte, id string) {
				if kind != helper.MarkHello {
					return
				}
				if current == nil || current.id != id {
					if current != nil {
						current.end()
					}
					current = s.connect(ctx, port, id)
				}
				// The host asks again until it has seen this.
				port.reply(current)
			})
			if err != nil && !errors.Is(err, io.EOF) {
				break
			}
			if n == 0 {
				// Nobody is connected on the host.
				pause(ctx, retryWait)
			}
		}
		if current != nil {
			current.end()
		}
		stop()
		_ = device.Close()
		pause(ctx, retryWait)
	}
}

func pause(ctx context.Context, wait time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(wait):
	}
}

// guestPort lets one connection at a time write to the port.
type guestPort struct {
	device  io.Writer
	mu      sync.Mutex
	owner   *connection
	scratch []byte
}

// reply makes a connection the only one that may write, and tells the host.
func (p *guestPort) reply(to *connection) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.owner = to
	_, _ = p.device.Write(helper.Mark(helper.MarkReply, to.id))
}

// connection is everything between two hellos.
type connection struct {
	id     string
	port   *guestPort
	reader *io.PipeReader
	writer *io.PipeWriter
	stop   context.CancelFunc
}

func (s *Service) connect(ctx context.Context, port *guestPort, id string) *connection {
	ctx, cancel := context.WithCancel(ctx)
	c := &connection{id: id, port: port, stop: cancel}
	c.reader, c.writer = io.Pipe()
	mux, err := yamux.Server(c, helper.MuxConfig())
	if err != nil {
		cancel()
		return c
	}
	go func() {
		defer cancel()
		serveMux(ctx, mux, s.answer)
	}()
	return c
}

func (c *connection) feed(data []byte) { _, _ = c.writer.Write(data) }

func (c *connection) end() {
	c.stop()
	_ = c.writer.CloseWithError(io.EOF)
}

func (c *connection) Read(into []byte) (int, error) { return c.reader.Read(into) }

func (c *connection) Write(data []byte) (int, error) {
	c.port.mu.Lock()
	defer c.port.mu.Unlock()
	if c.port.owner != c {
		return 0, io.ErrClosedPipe
	}
	c.port.scratch = helper.Escape(c.port.scratch[:0], data)
	if _, err := c.port.device.Write(c.port.scratch); err != nil {
		return 0, err
	}
	return len(data), nil
}

func (c *connection) Close() error {
	return c.reader.CloseWithError(io.ErrClosedPipe)
}

// serveMux answers every stream of a connection until ctx or the connection
// ends.
func serveMux(ctx context.Context, mux *yamux.Session, answer func(*call)) {
	defer func() { _ = mux.Close() }()
	stop := context.AfterFunc(ctx, func() { _ = mux.Close() })
	defer stop()
	for {
		stream, err := mux.AcceptStream()
		if err != nil {
			return
		}
		go serveStream(ctx, stream, answer)
	}
}

// handlers of requests that the service does itself.
var serviceHandlers = map[string]handler{
	helper.MethodGetFile:   getFile,
	helper.MethodProcesses: listProcesses,
	helper.MethodWatch:     watchProcess,
	helper.MethodLogs:      logs,
	helper.MethodInventory: takeInventory,
	helper.MethodRun:       run,
}

func (s *Service) answer(c *call) {
	s.mu.Lock()
	person, admin := s.person, s.admin
	s.mu.Unlock()

	switch c.method {
	case helper.MethodFacts:
		c.finish(s.facts(), nil)
	case helper.MethodIdentity:
		c.finish(s.identity(c))
	case helper.MethodUpdate:
		c.finish(s.update(c))
	case helper.MethodListFiles:
		home := ""
		if person != nil {
			home = person.about.Home
		}
		c.finish(listFiles(c, home))
	case helper.MethodElements:
		// The part with elevated rights also sees inside the windows of programs
		// that run as administrator, such as installers.
		if admin != nil {
			c.passOn(admin.mux)
			return
		}
		c.passOnTo(person)
	case helper.MethodRun:
		var params helper.RunParams
		if err := c.decode(&params); err != nil {
			c.finish(nil, err)
			return
		}
		switch params.As {
		case protocol.AsAdmin:
			if admin != nil {
				c.passOn(admin.mux)
				return
			}
			c.finish(run(c))
		case protocol.AsUser:
			c.passOnTo(person)
		default:
			c.finish(nil, protocol.Errorf(protocol.CodeBadRequest, "Commands run as user or admin"))
		}
	default:
		if handle, ok := serviceHandlers[c.method]; ok {
			c.finish(handle(c))
			return
		}
		if _, ok := sessionHandlers[c.method]; ok {
			c.passOnTo(person)
			return
		}
		c.finish(nil, protocol.Errorf(protocol.CodeUnknownMethod, "This helper does not know %q", helper.Clean(c.method, 64)))
	}
}

func (s *Service) facts() helper.Facts {
	facts := helper.Facts{Version: version.Version, Program: s.program}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.person != nil {
		facts.Session = true
		facts.User, facts.Home = s.person.about.User, s.person.about.Home
	}
	return facts
}

// Attach takes over a connected session part and returns when it is gone. The
// newest one is used.
func (s *Service) Attach(ctx context.Context, conn io.ReadWriteCloser, admin bool) error {
	mux, err := yamux.Client(conn, helper.MuxConfig())
	if err != nil {
		_ = conn.Close()
		return err
	}
	defer func() { _ = mux.Close() }()
	if err := mux.GoAway(); err != nil {
		return err
	}
	new := &part{mux: mux}
	if err := question(mux, methodAbout, &new.about); err != nil {
		return err
	}

	place := &s.person
	if admin {
		place = &s.admin
	}
	s.mu.Lock()
	old := *place
	*place = new
	s.mu.Unlock()
	if old != nil {
		_ = old.mux.Close()
	}
	select {
	case <-ctx.Done():
	case <-mux.CloseChan():
	}
	s.mu.Lock()
	if *place == new {
		*place = nil
	}
	s.mu.Unlock()
	return nil
}

// tellSession lets the session part know about something, if there is one.
func (s *Service) tellSession(method string) {
	s.mu.Lock()
	person := s.person
	s.mu.Unlock()
	if person != nil {
		_ = question(person.mux, method, &protocol.None{})
	}
}

// question asks a session part something from the service itself.
func question(mux *yamux.Session, method string, into any) error {
	stream, err := mux.OpenStream()
	if err != nil {
		return err
	}
	defer func() { _ = stream.Close() }()
	if err := stream.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	if err := helper.WriteJSON(stream, helper.KindRequest, helper.Request{Method: method}); err != nil {
		return err
	}
	kind, payload, err := helper.ReadMessage(stream)
	if err != nil {
		return err
	}
	if kind != helper.KindResult {
		return errors.New("the session part did not answer")
	}
	return protocol.Decode(payload, into)
}
