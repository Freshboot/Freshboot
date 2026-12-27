package android

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/rsa"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"
)

// This is the part of adb that Freshboot needs, spoken directly to the phone.
// So there is no adb server, which all phones would share, and no program of
// Google's between us and them. The protocol is described in
// packages/modules/adb/docs/dev/ of Android.

const (
	adbConnect = 0x4e584e43 // CNXN
	adbAuth    = 0x48545541 // AUTH
	adbOpen    = 0x4e45504f // OPEN
	adbOkay    = 0x59414b4f // OKAY
	adbClose   = 0x45534c43 // CLSE
	adbWrite   = 0x45545257 // WRTE

	// adbVersion is the one that needs no checksums.
	adbVersion = 0x01000001
	// adbMost is how much one message can have.
	adbMost      = 1 << 20
	adbToken     = 1
	adbSignature = 2
	adbBanner    = "host::features=shell_v2,cmd,stat_v2,ls_v2"
	// adbStreams is how many things may go on at once in a phone.
	adbStreams = 200
)

var errADB = errors.New("the phone does not speak adb")

type adbMessage struct {
	command, first, second uint32
	data                   []byte
}

func readADB(from io.Reader) (m adbMessage, err error) {
	var header [24]byte
	if _, err := io.ReadFull(from, header[:]); err != nil {
		return m, err
	}
	word := func(n int) uint32 { return binary.LittleEndian.Uint32(header[4*n:]) }
	m = adbMessage{command: word(0), first: word(1), second: word(2)}
	size := word(3)
	if word(5) != ^m.command || size > adbMost {
		return m, errADB
	}
	m.data = make([]byte, size)
	_, err = io.ReadFull(from, m.data)
	return m, err
}

func (m adbMessage) encode() []byte {
	out := make([]byte, 0, 24+len(m.data))
	for _, word := range []uint32{m.command, m.first, m.second, uint32(len(m.data)), 0, ^m.command} {
		out = binary.LittleEndian.AppendUint32(out, word)
	}
	return append(out, m.data...)
}

// adb is the connection to one phone.
type adb struct {
	conn net.Conn

	writing sync.Mutex

	mu      sync.Mutex
	streams map[uint32]*adbStream
	last    uint32
	err     error
}

// dialADB connects to the port of a phone. The phone knows the key since it was
// built.
func dialADB(ctx context.Context, address string, key *rsa.PrivateKey) (*adb, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, err
	}
	a, err := newADB(ctx, conn, key)
	if err != nil {
		return nil, errors.Join(err, conn.Close())
	}
	return a, nil
}

func newADB(ctx context.Context, conn net.Conn, key *rsa.PrivateKey) (*adb, error) {
	defer context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Unix(1, 0)) })()
	a := &adb{conn: conn, streams: map[uint32]*adbStream{}}
	in := bufio.NewReaderSize(conn, 64<<10)
	if err := a.send(adbMessage{adbConnect, adbVersion, adbMost, []byte(adbBanner)}); err != nil {
		return nil, err
	}
	for signed := false; ; {
		m, err := readADB(in)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err != nil {
			return nil, err
		}
		switch {
		case m.command == adbConnect && bytes.HasPrefix(m.data, []byte("device:")):
			if !bytes.Contains(m.data, []byte("shell_v2")) {
				return nil, errADB
			}
			go a.read(in)
			return a, nil
		case m.command == adbConnect:
			return nil, fmt.Errorf("%w yet", errADB)
		case m.command == adbAuth && m.first == adbToken && !signed && len(m.data) == crypto.SHA1.Size():
			// The token is signed as if it was a hash already.
			signature, err := rsa.SignPKCS1v15(nil, key, crypto.SHA1, m.data)
			if err != nil {
				return nil, err
			}
			if err := a.send(adbMessage{adbAuth, adbSignature, 0, signature}); err != nil {
				return nil, err
			}
			signed = true
		case m.command == adbAuth:
			return nil, errors.New("the phone does not know our key")
		default:
			return nil, errADB
		}
	}
}

func (a *adb) send(m adbMessage) error {
	a.writing.Lock()
	defer a.writing.Unlock()
	_, err := a.conn.Write(m.encode())
	return err
}

func (a *adb) works() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.err == nil
}

// Close ends everything that goes on over it.
func (a *adb) Close() error {
	a.end(net.ErrClosed)
	return nil
}

func (a *adb) end(err error) {
	_ = a.conn.Close()
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.err != nil {
		return
	}
	a.err = err
	for _, s := range a.streams {
		s.end()
	}
	clear(a.streams)
}

func (a *adb) read(in io.Reader) {
	for {
		m, err := readADB(in)
		if err == nil {
			err = a.take(m)
		}
		if err != nil {
			a.end(err)
			return
		}
	}
}

// take handles one message. Its second number is our stream.
func (a *adb) take(m adbMessage) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.streams[m.second]
	if s == nil {
		return nil // We closed it, and the phone did not know yet.
	}
	switch m.command {
	case adbOkay:
		if s.remote == 0 {
			s.remote = m.first
			close(s.opened)
			return nil
		}
		select {
		case s.okay <- struct{}{}:
		default:
		}
	case adbWrite:
		select {
		case s.in <- m.data:
		default:
			// It has to wait until we took the last one.
			return errADB
		}
	case adbClose:
		s.end()
		delete(a.streams, m.second)
	}
	return nil
}

// adbStream is one service of the phone, like a shell.
type adbStream struct {
	adb           *adb
	local, remote uint32
	opened        chan struct{}
	okay          chan struct{}
	in            chan []byte
	ended         chan struct{}
	left          []byte
	once          sync.Once
}

func (s *adbStream) end() { s.once.Do(func() { close(s.ended) }) }

// open starts a service. The stream closes when ctx ends.
func (a *adb) open(ctx context.Context, service string) (*adbStream, error) {
	a.mu.Lock()
	if a.err != nil {
		a.mu.Unlock()
		return nil, fmt.Errorf("the connection to the phone is gone: %w", a.err)
	}
	if len(a.streams) >= adbStreams {
		a.mu.Unlock()
		return nil, errors.New("too much goes on in this phone at once")
	}
	a.last++
	s := &adbStream{
		adb: a, local: a.last, opened: make(chan struct{}), okay: make(chan struct{}, 1),
		in: make(chan []byte, 1), ended: make(chan struct{}),
	}
	a.streams[s.local] = s
	a.mu.Unlock()
	if err := a.send(adbMessage{adbOpen, s.local, 0, append([]byte(service), 0)}); err != nil {
		return nil, err
	}
	select {
	case <-s.opened:
		context.AfterFunc(ctx, func() { _ = s.Close() })
		return s, nil
	case <-s.ended:
		return nil, errors.New("the phone refused it")
	case <-ctx.Done():
		_ = s.Close()
		return nil, ctx.Err()
	}
}

// Read implements io.Reader.
func (s *adbStream) Read(into []byte) (int, error) {
	if len(s.left) == 0 {
		select {
		case s.left = <-s.in:
		default:
			select {
			case s.left = <-s.in:
			case <-s.ended:
				// Something may have come right before the end.
				select {
				case s.left = <-s.in:
				default:
					return 0, io.EOF
				}
			}
		}
		if err := s.adb.send(adbMessage{adbOkay, s.local, s.remote, nil}); err != nil && len(s.left) == 0 {
			return 0, err
		}
	}
	n := copy(into, s.left)
	s.left = s.left[n:]
	return n, nil
}

// Write implements io.Writer. It returns when the phone took everything.
func (s *adbStream) Write(data []byte) (done int, err error) {
	for len(data) > 0 {
		part := data[:min(len(data), adbMost)]
		if err := s.adb.send(adbMessage{adbWrite, s.local, s.remote, part}); err != nil {
			return done, err
		}
		select {
		case <-s.okay:
		case <-s.ended:
			return done, io.ErrClosedPipe
		}
		done += len(part)
		data = data[len(part):]
	}
	return done, nil
}

// Close implements io.Closer.
func (s *adbStream) Close() error {
	s.adb.mu.Lock()
	open := s.adb.streams[s.local] == s
	delete(s.adb.streams, s.local)
	s.end()
	remote := s.remote
	s.adb.mu.Unlock()
	if open && remote != 0 {
		return s.adb.send(adbMessage{adbClose, s.local, remote, nil})
	}
	return nil
}

// Parts of a shell.
const (
	shellIn = iota
	shellOut
	shellErr
	shellExit
	shellCloseIn
	shellSize
)

// shell is one command in a phone.
type shell struct {
	line        string
	in          io.Reader
	out, errors io.Writer
	// size makes it a terminal.
	size   string
	resize <-chan string
}

// quote makes one word for a shell out of any text.
func quote(text string) string { return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'" }

// run runs a command until it ends, and gives its exit code.
func (a *adb) run(ctx context.Context, c shell) (code int, err error) {
	service := "shell,v2,raw:"
	if c.size != "" {
		service = "shell,v2,TERM=xterm-256color,pty:"
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	s, err := a.open(ctx, service+c.line)
	if err != nil {
		return 0, err
	}
	defer func() { _ = s.Close() }()
	var writing sync.Mutex
	send := func(kind byte, data []byte) error {
		writing.Lock()
		defer writing.Unlock()
		packet := binary.LittleEndian.AppendUint32([]byte{kind}, uint32(len(data)))
		_, err := s.Write(append(packet, data...))
		return err
	}
	if c.size != "" {
		if err := send(shellSize, []byte(c.size)); err != nil {
			return 0, err
		}
		go func() {
			for {
				select {
				case size, open := <-c.resize:
					if !open || send(shellSize, []byte(size)) != nil {
						return
					}
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	go func() {
		if c.in != nil {
			buffer := make([]byte, adbMost-5)
			for {
				n, err := c.in.Read(buffer)
				if n > 0 && send(shellIn, buffer[:n]) != nil {
					return
				}
				if err != nil {
					break
				}
			}
		}
		_ = send(shellCloseIn, nil)
	}()
	in := bufio.NewReaderSize(s, 64<<10)
	for {
		var header [5]byte
		if _, err := io.ReadFull(in, header[:]); err != nil {
			if ctx.Err() != nil {
				return 0, ctx.Err()
			}
			return 0, fmt.Errorf("the command was cut off: %w", err)
		}
		size := int64(binary.LittleEndian.Uint32(header[1:]))
		var into io.Writer
		switch header[0] {
		case shellOut:
			into = c.out
		case shellErr:
			into = c.errors
		case shellExit:
			code, err := in.ReadByte()
			return int(code), err
		}
		if into == nil {
			into = io.Discard
		}
		if _, err := io.CopyN(into, in, size); err != nil {
			if ctx.Err() != nil {
				return 0, ctx.Err()
			}
			return 0, err
		}
	}
}

// adbFile is one entry of a folder.
type adbFile struct {
	name    string
	mode    uint32
	size    int64
	changed time.Time
}

// maxEntries is how many files of a folder we look at.
const maxEntries = 10000

func syncRequest(id, path string) []byte {
	return append(binary.LittleEndian.AppendUint32([]byte(id), uint32(len(path))), path...)
}

func syncProblem(in io.Reader, size uint32) error {
	text := make([]byte, min(size, 1000))
	_, _ = io.ReadFull(in, text)
	return fmt.Errorf("the phone says: %s", strings.ToValidUTF8(string(text), "?"))
}

// push writes a file. Path may be any path of the phone.
func (a *adb) push(ctx context.Context, path string, content io.Reader) error {
	s, err := a.open(ctx, "sync:")
	if err != nil {
		return err
	}
	defer func() { _ = s.Close() }()
	if _, err := s.Write(syncRequest("SEND", path+",0644")); err != nil {
		return err
	}
	const most = 64 << 10
	buffer := make([]byte, 0, adbMost)
	part := make([]byte, most)
	for {
		n, err := io.ReadFull(content, part)
		if n > 0 {
			buffer = binary.LittleEndian.AppendUint32(append(buffer, "DATA"...), uint32(n))
			buffer = append(buffer, part[:n]...)
		}
		ended := errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
		if err != nil && !ended {
			return err
		}
		if ended {
			buffer = binary.LittleEndian.AppendUint32(append(buffer, "DONE"...), uint32(time.Now().Unix()))
		}
		if ended || len(buffer)+most+8 > cap(buffer) {
			if _, err := s.Write(buffer); err != nil && !ended {
				// It says why, and does not wait for the rest.
				return errors.Join(ctx.Err(), pushed(s))
			}
			buffer = buffer[:0]
		}
		if ended {
			return pushed(s)
		}
	}
}

func pushed(s *adbStream) error {
	var answer [8]byte
	if _, err := io.ReadFull(s, answer[:]); err != nil {
		return fmt.Errorf("the phone did not take the file: %w", err)
	}
	if string(answer[:4]) != "OKAY" {
		return syncProblem(s, binary.LittleEndian.Uint32(answer[4:]))
	}
	return nil
}

// pull reads a file.
func (a *adb) pull(ctx context.Context, path string, into io.Writer) error {
	s, err := a.open(ctx, "sync:")
	if err != nil {
		return err
	}
	defer func() { _ = s.Close() }()
	if _, err := s.Write(syncRequest("RECV", path)); err != nil {
		return err
	}
	in := bufio.NewReaderSize(s, 64<<10)
	for {
		var header [8]byte
		if _, err := io.ReadFull(in, header[:]); err != nil {
			return errors.Join(ctx.Err(), err)
		}
		size := binary.LittleEndian.Uint32(header[4:])
		switch string(header[:4]) {
		case "DATA":
			if _, err := io.CopyN(into, in, int64(size)); err != nil {
				return errors.Join(ctx.Err(), err)
			}
		case "DONE":
			return nil
		case "FAIL":
			return syncProblem(in, size)
		default:
			return errADB
		}
	}
}

// list gives what is in a folder. more says that there is more than that.
func (a *adb) list(ctx context.Context, path string) (files []adbFile, more bool, err error) {
	s, err := a.open(ctx, "sync:")
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = s.Close() }()
	if _, err := s.Write(syncRequest("LIS2", path)); err != nil {
		return nil, false, err
	}
	in := bufio.NewReaderSize(s, 64<<10)
	for {
		// Id, error, dev, ino, mode, nlink, uid, gid, size, atime, mtime, ctime
		// and the length of the name.
		var entry [76]byte
		if _, err := io.ReadFull(in, entry[:]); err != nil {
			return nil, false, errors.Join(ctx.Err(), err)
		}
		word := func(at int) uint32 { return binary.LittleEndian.Uint32(entry[at:]) }
		long := func(at int) int64 { return int64(binary.LittleEndian.Uint64(entry[at:])) }
		switch string(entry[:4]) {
		case "DONE":
			return files, false, nil
		case "DNT2":
		default:
			return nil, false, errADB
		}
		size := word(72)
		if size > 4096 {
			return nil, false, errADB
		}
		name := make([]byte, size)
		if _, err := io.ReadFull(in, name); err != nil {
			return nil, false, errors.Join(ctx.Err(), err)
		}
		if len(files) >= maxEntries {
			return files, true, nil
		}
		if text := string(name); text != "." && text != ".." {
			files = append(files, adbFile{name: text, mode: word(24), size: long(40), changed: time.Unix(long(56), 0)})
		}
	}
}
