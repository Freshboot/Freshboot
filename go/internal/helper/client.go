package helper

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// shortTime is enough for every question that has its answer ready.
const shortTime = 30 * time.Second

// stuckTime is how long a read may go on after its request is over.
const stuckTime = 3 * time.Second

// Link is the Client over the serial port of a machine.
type Link struct {
	conn net.Conn
	// connecting is held while a connection is made.
	connecting sync.Mutex

	mu  sync.Mutex
	mux *yamux.Session
}

var _ Client = (*Link)(nil)

// New makes a client. The link owns conn from now on. Nothing is sent before
// Connect or Hello.
func New(conn net.Conn) *Link {
	return &Link{conn: conn}
}

// Close ends the link and closes the port.
func (l *Link) Close() error {
	err := l.conn.Close()
	l.mu.Lock()
	mux := l.mux
	l.mu.Unlock()
	if mux != nil {
		_ = mux.Close()
	}
	return err
}

// Connect is described at Client.
func (l *Link) Connect(ctx context.Context) (Facts, error) {
	if err := l.connect(ctx); err != nil {
		return Facts{}, err
	}
	return l.Facts(ctx)
}

func (l *Link) connect(ctx context.Context) error {
	l.connecting.Lock()
	defer l.connecting.Unlock()
	return l.reconnect(ctx)
}

// session gives the connection. One that was ended because the machine stopped
// in the middle of a message is made again.
func (l *Link) session(ctx context.Context) (*yamux.Session, error) {
	l.connecting.Lock()
	defer l.connecting.Unlock()
	l.mu.Lock()
	mux := l.mux
	l.mu.Unlock()
	if mux == nil {
		return nil, protocol.Errorf(protocol.CodeNotReady, "The helper in the machine is not connected")
	}
	if !mux.IsClosed() {
		return mux, nil
	}
	if err := l.reconnect(ctx); err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.mux, nil
}

// reconnect needs the lock connecting.
func (l *Link) reconnect(ctx context.Context) error {
	l.mu.Lock()
	old := l.mux
	l.mux = nil
	l.mu.Unlock()
	if old != nil {
		_ = old.Close() // Also waits for its reader to stop.
	}
	if err := l.conn.SetDeadline(time.Time{}); err != nil {
		return gone(err)
	}

	port := &hostPort{conn: l.conn}
	err := port.handshake(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return protocol.Errorf(protocol.CodeTimedOut, "The helper in the machine did not answer in time")
		}
		return gone(err)
	}
	mux, err := yamux.Client(port, MuxConfig())
	if err != nil {
		return err
	}
	// The helper has nothing to ask.
	if err := mux.GoAway(); err != nil {
		return gone(err)
	}
	l.mu.Lock()
	l.mux = mux
	l.mu.Unlock()
	return nil
}

// hostPort is the port after the handshake: only bytes of this connection.
type hostPort struct {
	conn    net.Conn
	decoder Decoder
	chunk   []byte
	pending []byte
	scratch []byte
}

// handshake sends the mark until the helper answers it. It may have to be sent
// again, because the port in the machine can lose bytes while it is opened.
func (p *hostPort) handshake(ctx context.Context) error {
	stop := context.AfterFunc(ctx, func() { _ = p.conn.SetDeadline(time.Unix(1, 0)) })
	defer func() {
		if stop() {
			_ = p.conn.SetDeadline(time.Time{})
		}
	}()
	secret := make([]byte, MarkIDSize/2)
	if _, err := rand.Read(secret); err != nil {
		return err
	}
	id := hex.EncodeToString(secret)

	answered := make(chan struct{})
	sent := make(chan error, 1)
	go func() {
		again := time.NewTicker(50 * time.Millisecond)
		defer again.Stop()
		for {
			if _, err := p.conn.Write(Mark(MarkHello, id)); err != nil {
				sent <- err
				return
			}
			select {
			case <-answered:
				sent <- nil
				return
			case <-again.C:
			}
		}
	}()

	p.chunk = make([]byte, MaxData)
	found := false
	var err error
	for !found && err == nil {
		var n int
		n, err = p.conn.Read(p.chunk)
		p.decoder.Feed(p.chunk[:n], func(data []byte) {
			if found {
				p.pending = append(p.pending, data...)
			}
		}, func(kind byte, got string) {
			found = found || kind == MarkReply && got == id
		})
	}
	close(answered)
	if !found {
		_ = p.conn.SetDeadline(time.Unix(1, 0))
		<-sent //nolint:errcheck // Reading failed first, that is the reason to give.
		return err
	}
	return <-sent
}

func (p *hostPort) Read(into []byte) (int, error) {
	for len(p.pending) == 0 {
		n, err := p.conn.Read(p.chunk)
		p.decoder.Feed(p.chunk[:n], func(data []byte) {
			// Pieces of one chunk lie in order in the same memory.
			if len(p.pending) == 0 {
				p.pending = data
			} else {
				p.pending = append(p.pending[:len(p.pending):len(p.pending)], data...)
			}
		}, func(byte, string) {})
		if err != nil && len(p.pending) == 0 {
			return 0, err
		}
	}
	n := copy(into, p.pending)
	p.pending = p.pending[n:]
	return n, nil
}

// Write is only called from one place at a time by yamux.
func (p *hostPort) Write(data []byte) (int, error) {
	p.scratch = Escape(p.scratch[:0], data)
	if _, err := p.conn.Write(p.scratch); err != nil {
		return 0, err
	}
	return len(data), nil
}

// Close stops this connection but leaves the port open for the next one.
func (p *hostPort) Close() error {
	return p.conn.SetDeadline(time.Unix(1, 0))
}

func gone(err error) error {
	return protocol.Errorf(protocol.CodeNotReady, "The link to the helper in the machine is gone: %v", err)
}

// request is one running question.
type request struct {
	ctx    context.Context
	mux    *yamux.Session
	stream *yamux.Stream
	stop   func() bool
}

func (l *Link) start(ctx context.Context, method string, params any) (*request, error) {
	if err := ctx.Err(); err != nil {
		return nil, ended(ctx, err)
	}
	mux, err := l.session(ctx)
	if err != nil {
		return nil, err
	}
	message := Request{Method: method}
	if end, ok := ctx.Deadline(); ok {
		message.TimeoutMs = max(1, time.Until(end).Milliseconds())
	}
	if message.Params, err = protocol.Encode(params); err != nil {
		return nil, err
	}
	stream, err := mux.OpenStream()
	if err != nil {
		return nil, gone(err)
	}
	r := &request{ctx: ctx, mux: mux, stream: stream}
	r.stop = context.AfterFunc(ctx, func() {
		// Closing waits when the machine takes nothing, so it comes last.
		_ = stream.SetDeadline(time.Unix(1, 0))
		_ = stream.Close()
	})
	if err := WriteJSON(stream, KindRequest, message); err != nil {
		defer r.close()
		return nil, ended(ctx, err)
	}
	return r, nil
}

func (r *request) close() {
	if r.stop() {
		_ = r.stream.Close()
	}
}

// read reads a message. When the machine stops in the middle of a frame, yamux
// waits for the rest of it with a lock that no time limit of the stream gets
// past. Then only ending the whole connection helps, or a machine could keep
// its host waiting forever.
func (r *request) read() (byte, []byte, error) {
	done := make(chan struct{})
	defer close(done)
	stop := context.AfterFunc(r.ctx, func() {
		select {
		case <-done:
		case <-time.After(stuckTime):
			_ = r.mux.Close()
		}
	})
	defer stop()
	return ReadMessage(r.stream)
}

// next reads a message. An error from the helper comes back as an error.
func (r *request) next() (byte, []byte, error) {
	kind, payload, err := r.read()
	if err != nil {
		return 0, nil, ended(r.ctx, err)
	}
	if kind == KindError {
		problem := new(protocol.Error)
		if err := protocol.Decode(payload, problem); err != nil {
			return 0, nil, broken(err)
		}
		problem.Code, problem.Message = Clean(problem.Code, 64), Clean(problem.Message, 2000)
		problem.Details = nil
		if problem.Code == ErrCantTell.Code && problem.Message == ErrCantTell.Message {
			return 0, nil, ErrCantTell
		}
		if problem.Code == ErrNeedsAdmin.Code {
			return 0, nil, ErrNeedsAdmin
		}
		return 0, nil, problem
	}
	return kind, payload, nil
}

func ended(ctx context.Context, err error) error {
	known := new(protocol.Error)
	switch {
	case errors.As(err, &known):
		return known
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return protocol.Errorf(protocol.CodeTimedOut, "It took too long")
	case ctx.Err() != nil:
		return protocol.Errorf(protocol.CodeCancelled, "It was cancelled")
	}
	return gone(err)
}

func broken(err error) error {
	return protocol.Errorf(protocol.CodeInternal, "The helper in the machine sent something wrong: %v", err)
}

// ask is for one question with one answer.
func ask[T any](ctx context.Context, l *Link, method string, params any) (T, error) {
	var answer T
	ctx, cancel := context.WithTimeout(ctx, shortTime)
	defer cancel()
	r, err := l.start(ctx, method, params)
	if err != nil {
		return answer, err
	}
	defer r.close()
	return result[T](r)
}

func result[T any](r *request) (T, error) {
	var answer T
	kind, payload, err := r.next()
	if err != nil {
		return answer, err
	}
	if kind != KindResult {
		return answer, broken(errors.New("no result"))
	}
	if err := protocol.Decode(payload, &answer); err != nil {
		return answer, broken(err)
	}
	return answer, nil
}

// items calls each for every item until the result comes or each returns false.
func items[T any](ctx context.Context, l *Link, method string, params any, each func(T) bool) error {
	r, err := l.start(ctx, method, params)
	if err != nil {
		return err
	}
	defer r.close()
	for {
		kind, payload, err := r.next()
		if err != nil {
			return err
		}
		switch kind {
		case KindResult:
			return nil
		case KindItem:
			var item T
			if err := protocol.Decode(payload, &item); err != nil {
				return broken(err)
			}
			if !each(item) {
				return nil
			}
		default:
			return broken(errors.New("no item"))
		}
	}
}

// Hello is described at Client.
func (l *Link) Hello(ctx context.Context, identity Identity) (Facts, error) {
	if err := l.connect(ctx); err != nil {
		return Facts{}, err
	}
	if identity.Time.IsZero() {
		identity.Time = time.Now()
	}
	facts, err := ask[Facts](ctx, l, MethodIdentity, identity)
	return cleanFacts(facts), err
}

// Facts is described at Client.
func (l *Link) Facts(ctx context.Context) (Facts, error) {
	facts, err := ask[Facts](ctx, l, MethodFacts, protocol.None{})
	return cleanFacts(facts), err
}

func cleanFacts(facts Facts) Facts {
	facts.Version = Clean(facts.Version, 64)
	facts.Program = Clean(facts.Program, 64)
	facts.User = Clean(facts.User, 256)
	facts.Home = Clean(facts.Home, 4096)
	return facts
}

// PutFile is described at Client.
func (l *Link) PutFile(ctx context.Context, file protocol.FileRef, folder string, content io.Reader) (string, error) {
	params := FileParams{Name: file.Name, Folder: folder, Size: file.Size, SHA256: file.SHA256}
	put, err := send[PathParams](ctx, l, MethodPutFile, params, content)
	return Clean(put.Path, 4096), err
}

// send is a request with a file behind it.
func send[T any](ctx context.Context, l *Link, method string, params FileParams, content io.Reader) (T, error) {
	var none T
	r, err := l.start(ctx, method, params)
	if err != nil {
		return none, err
	}
	defer r.close()
	written, err := copyData(r.stream, KindData, io.LimitReader(content, params.Size+1))
	var reading *readError
	switch {
	case errors.As(err, &reading):
		return none, reading.error
	case err == nil && written != params.Size:
		return none, protocol.Errorf(protocol.CodeBadRequest, "The file does not have the size it should have")
	case err == nil:
		_ = WriteMessage(r.stream, KindEnd, nil)
	}
	// When writing failed the helper has said why.
	return result[T](r)
}

type readError struct{ error }

// copyData sends everything from a reader as data messages.
func copyData(to io.Writer, kind byte, from io.Reader) (int64, error) {
	chunk := make([]byte, MaxData)
	total := int64(0)
	for {
		n, err := from.Read(chunk)
		if n > 0 {
			if err := WriteMessage(to, kind, chunk[:n]); err != nil {
				return total, err
			}
			total += int64(n)
		}
		if err == io.EOF {
			return total, nil
		}
		if err != nil {
			return total, &readError{err}
		}
	}
}

// GetFile is described at Client.
func (l *Link) GetFile(ctx context.Context, path string, into io.Writer) error {
	r, err := l.start(ctx, MethodGetFile, PathParams{Path: path})
	if err != nil {
		return err
	}
	defer r.close()
	hash := sha256.New()
	size := int64(0)
	for {
		kind, payload, err := r.next()
		if err != nil {
			return err
		}
		switch kind {
		case KindData:
			size += int64(len(payload))
			hash.Write(payload)
			if _, err := into.Write(payload); err != nil {
				return err
			}
		case KindResult:
			var sent FileParams
			if err := protocol.Decode(payload, &sent); err != nil {
				return broken(err)
			}
			if sent.Size != size || sent.SHA256 != hex.EncodeToString(hash.Sum(nil)) {
				return protocol.Errorf(protocol.CodeInternal, "The file arrived damaged")
			}
			return nil
		default:
			return broken(errors.New("no file"))
		}
	}
}

// ListFiles is described at Client.
func (l *Link) ListFiles(ctx context.Context, path string) (protocol.ListFilesResult, error) {
	list, err := ask[protocol.ListFilesResult](ctx, l, MethodListFiles, PathParams{Path: path})
	if err != nil {
		return list, err
	}
	files := make([]protocol.FileInfo, 0, min(len(list.Files), MaxFiles))
	for _, file := range list.Files {
		// No system has such a name, so it is not a mistake.
		if file.Name == "" || file.Name == "." || file.Name == ".." || strings.ContainsAny(file.Name, "/\x00") {
			continue
		}
		if len(files) == MaxFiles {
			list.More = true
			break
		}
		file.Name = Clean(file.Name, 1024)
		file.Size = max(0, file.Size)
		files = append(files, file)
	}
	list.Files = files
	return list, nil
}

// Run is described at Client.
func (l *Link) Run(ctx context.Context, command Command) (int, error) {
	r, err := l.start(ctx, MethodRun, RunParams{
		Line: command.Line, As: command.As, Direct: command.Direct, Stdin: command.Stdin != nil, Terminal: command.Terminal,
	})
	if err != nil {
		return 0, err
	}
	defer r.close()
	done := make(chan struct{})
	defer close(done)
	if command.Stdin != nil {
		go func() {
			if _, err := copyData(r.stream, KindData, command.Stdin); err == nil {
				_ = WriteMessage(r.stream, KindEnd, nil)
			}
		}()
	}
	if command.Resize != nil {
		go func() {
			for {
				select {
				case size, open := <-command.Resize:
					if !open || WriteJSON(r.stream, KindResize, size) != nil {
						return
					}
				case <-done:
					return
				}
			}
		}()
	}
	for {
		kind, payload, err := r.next()
		if err != nil {
			return 0, err
		}
		var out io.Writer
		switch kind {
		case KindResult:
			var exit ExitResult
			if err := protocol.Decode(payload, &exit); err != nil {
				return 0, broken(err)
			}
			return exit.ExitCode, nil
		case KindData:
			out = command.Stdout
		case KindStderr:
			out = command.Stderr
		default:
			return 0, broken(errors.New("no output"))
		}
		if out != nil {
			if _, err := out.Write(payload); err != nil {
				return 0, err
			}
		}
	}
}

// Open is described at Client.
func (l *Link) Open(ctx context.Context, target protocol.LaunchTarget, arguments []string) (int, error) {
	opened, err := ask[ProcessParams](ctx, l, MethodOpen, OpenParams{Target: target, Arguments: arguments})
	return opened.Process, err
}

// Windows is described at Client.
func (l *Link) Windows(ctx context.Context) ([]Window, error) {
	list, err := ask[WindowsResult](ctx, l, MethodWindows, protocol.None{})
	return cleanWindows(list.Windows), err
}

// Elements is described at Client.
func (l *Link) Elements(ctx context.Context) (protocol.ElementsResult, error) {
	found, err := ask[protocol.ElementsResult](ctx, l, MethodElements, protocol.None{})
	return found, err
}

// WatchWindows is described at Client.
func (l *Link) WatchWindows(ctx context.Context, each func([]Window) bool) error {
	return items(ctx, l, MethodWatchWindows, protocol.None{}, func(list WindowsResult) bool {
		return each(cleanWindows(list.Windows))
	})
}

func cleanWindows(windows []Window) []Window {
	windows = windows[:min(len(windows), 1000)]
	for i := range windows {
		window := &windows[i]
		window.ID = Clean(window.ID, 64)
		window.Title = Clean(window.Title, 1000)
		window.Program = Clean(window.Program, 256)
		window.Class = Clean(window.Class, 256)
		window.Message = Clean(window.Message, 2000)
	}
	return windows
}

// Processes is described at Client.
func (l *Link) Processes(ctx context.Context) ([]Process, error) {
	list, err := ask[ProcessesResult](ctx, l, MethodProcesses, protocol.None{})
	processes := list.Processes[:min(len(list.Processes), 20000)]
	for i := range processes {
		processes[i].Name = Clean(processes[i].Name, 256)
		processes[i].Path = Clean(processes[i].Path, 4096)
	}
	return processes, err
}

// Apps is described at Client.
func (l *Link) Apps(ctx context.Context) ([]App, error) {
	list, err := ask[AppsResult](ctx, l, MethodApps, protocol.None{})
	apps := list.Apps[:min(len(list.Apps), MaxApps)]
	for i := range apps {
		app := &apps[i]
		app.Kind = Clean(app.Kind, 16)
		app.ID, app.Name = Clean(app.ID, 1024), Clean(app.Name, 500)
		app.Path, app.Folder, app.File = Clean(app.Path, 4096), Clean(app.Folder, 4096), Clean(app.File, 4096)
		app.Remove, app.Version = Clean(app.Remove, 8192), Clean(app.Version, 256)
	}
	return apps, err
}

// Watch is described at Client.
func (l *Link) Watch(ctx context.Context, process int, each func(Ended)) error {
	return items(ctx, l, MethodWatch, ProcessParams{Process: process}, func(ended Ended) bool {
		ended.Name, ended.Reason = Clean(ended.Name, 256), Clean(ended.Reason, 256)
		each(ended)
		return true
	})
}

// Clipboard is described at Client.
func (l *Link) Clipboard(ctx context.Context) (string, error) {
	got, err := ask[TextParams](ctx, l, MethodClipboard, protocol.None{})
	return Clean(got.Text, MaxClipboard), err
}

// SetClipboard is described at Client.
func (l *Link) SetClipboard(ctx context.Context, text string) error {
	if len(text) > MaxClipboard {
		return protocol.Errorf(protocol.CodeTooLarge, "This is too much text for the clipboard")
	}
	_, err := ask[protocol.None](ctx, l, MethodSetClipboard, TextParams{Text: text})
	return err
}

// Type is described at Client.
func (l *Link) Type(ctx context.Context, text string) error {
	if len(text) > MaxTyped {
		return protocol.Errorf(protocol.CodeTooLarge, "This is too much text to type")
	}
	_, err := ask[protocol.None](ctx, l, MethodType, TextParams{Text: text})
	return err
}

// SetScreenSize is described at Client.
func (l *Link) SetScreenSize(ctx context.Context, size protocol.Display) error {
	_, err := ask[protocol.None](ctx, l, MethodScreenSize, size)
	return err
}

// Logs is described at Client.
func (l *Link) Logs(ctx context.Context, since time.Time, each func(protocol.LogEntry) bool) error {
	var from int64 // Zero is everything. A time before 1970 is refused over there.
	if !since.IsZero() {
		from = since.UnixMilli()
	}
	return items(ctx, l, MethodLogs, LogsParams{Since: from}, func(entry protocol.LogEntry) bool {
		entry.Level = Clean(entry.Level, 16)
		entry.Source = Clean(entry.Source, 256)
		entry.Text = Clean(entry.Text, MaxLogText)
		return each(entry)
	})
}

// maxInventory is the longest list, in bytes. A normal one has 30 MB.
const maxInventory = 1 << 30

// Inventory is described at Client.
func (l *Link) Inventory(ctx context.Context, each func(inventory.Item) error) error {
	r, err := l.start(ctx, MethodInventory, nil)
	if err != nil {
		return err
	}
	defer r.close()
	reader, writer := io.Pipe()
	go func() {
		for left := maxInventory; ; {
			kind, payload, err := r.next()
			switch {
			case err != nil:
			case kind == KindResult:
				err = io.EOF
			case kind != KindData:
				err = broken(errors.New("no list"))
			case len(payload) > left:
				err = protocol.Errorf(protocol.CodeTooLarge, "The list of this machine is too long")
			default:
				left -= len(payload)
				_, err = writer.Write(payload)
			}
			if err != nil {
				_ = writer.CloseWithError(err)
				return
			}
		}
	}()
	defer func() { _ = reader.Close() }()
	for list := inventory.NewReader(reader); ; {
		item, err := list.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := each(item); err != nil {
			return err
		}
	}
}

// Update is described at Client.
func (l *Link) Update(ctx context.Context, program io.Reader, size int64, sha256 string) (Facts, error) {
	if _, err := send[protocol.None](ctx, l, MethodUpdate, FileParams{Size: size, SHA256: sha256}, program); err != nil {
		return Facts{}, err
	}
	for {
		facts, err := l.Connect(ctx)
		if err == nil && facts.Program == sha256 {
			return facts, nil
		}
		if ctx.Err() != nil {
			return facts, protocol.Errorf(protocol.CodeTimedOut, "The new helper did not start in time")
		}
		// The old one still answers, or the link was cut while it stopped.
		time.Sleep(100 * time.Millisecond)
	}
}
