package android

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// fakePhone speaks the other side of adb. It answers each service with what
// serve writes.
type fakePhone struct {
	conn  net.Conn
	in    *bufio.Reader
	key   *rsa.PublicKey
	serve func(service string, talk io.ReadWriter)
}

func (f *fakePhone) run() error {
	defer func() { _ = f.conn.Close() }()
	send := func(command, first, second uint32, data []byte) {
		_, _ = f.conn.Write(adbMessage{command, first, second, data}.encode())
	}
	if m, err := readADB(f.in); err != nil || m.command != adbConnect {
		return errors.Join(err, errADB)
	}
	token := bytes.Repeat([]byte{7}, 20)
	send(adbAuth, adbToken, 0, token)
	m, err := readADB(f.in)
	if err != nil {
		return err
	}
	if m.command != adbAuth || m.first != adbSignature || rsa.VerifyPKCS1v15(f.key, crypto.SHA1, token, m.data) != nil {
		send(adbAuth, adbToken, 0, token)
		return nil
	}
	send(adbConnect, adbVersion, adbMost, []byte("device::features=shell_v2,cmd"))
	streams := map[uint32]*fakeStream{}
	for {
		m, err := readADB(f.in)
		if err != nil {
			return nil //nolint:nilerr // The end.
		}
		switch m.command {
		case adbOpen:
			read, write := io.Pipe()
			s := &fakeStream{Reader: read, in: write, okay: make(chan struct{}, 1), write: func(data []byte) { send(adbWrite, 100+m.first, m.first, data) }}
			streams[m.first] = s
			send(adbOkay, 100+m.first, m.first, nil)
			go func() {
				f.serve(strings.TrimSuffix(string(m.data), "\x00"), s)
				send(adbClose, 100+m.first, m.first, nil)
			}()
		case adbWrite:
			s := streams[m.second-100]
			go func() {
				_, _ = s.in.Write(m.data)
				send(adbOkay, m.second, m.first, nil)
			}()
		case adbOkay:
			streams[m.second-100].okay <- struct{}{}
		case adbClose:
			_ = streams[m.second-100].in.Close()
		}
	}
}

type fakeStream struct {
	io.Reader
	in    *io.PipeWriter
	okay  chan struct{}
	write func([]byte)
}

func (s *fakeStream) Write(data []byte) (int, error) {
	for part := range slices.Chunk(data, adbMost) {
		s.write(part)
		<-s.okay
	}
	return len(data), nil
}

func startFake(t *testing.T, key *rsa.PublicKey, serve func(string, io.ReadWriter)) net.Conn {
	t.Helper()
	ours, theirs := net.Pipe()
	fake := &fakePhone{conn: theirs, in: bufio.NewReader(theirs), key: key, serve: serve}
	ended := make(chan error, 1)
	go func() { ended <- fake.run() }()
	t.Cleanup(func() {
		_ = ours.Close()
		if err := <-ended; err != nil {
			t.Error(err)
		}
	})
	return ours
}

func testKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func packet(kind byte, data string) []byte {
	return append(binary.LittleEndian.AppendUint32([]byte{kind}, uint32(len(data))), data...)
}

func TestADB(t *testing.T) {
	key := testKey(t)
	files := map[string]string{}
	conn := startFake(t, &key.PublicKey, func(service string, talk io.ReadWriter) {
		in := bufio.NewReader(talk)
		if service != "sync:" {
			_, _ = talk.Write(append(packet(shellOut, "ran "+service+"\n"), packet(shellErr, "a problem")...))
			var got []byte
			for {
				var header [5]byte
				if _, err := io.ReadFull(in, header[:]); err != nil || header[0] == shellCloseIn {
					break
				}
				data := make([]byte, binary.LittleEndian.Uint32(header[1:]))
				_, _ = io.ReadFull(in, data)
				got = append(got, data...)
			}
			_, _ = talk.Write(append(packet(shellOut, string(got)), packet(shellExit, "\x05")...))
			return
		}
		var header [8]byte
		_, _ = io.ReadFull(in, header[:])
		name := make([]byte, binary.LittleEndian.Uint32(header[4:]))
		_, _ = io.ReadFull(in, name)
		switch string(header[:4]) {
		case "SEND":
			var content []byte
			for {
				_, _ = io.ReadFull(in, header[:])
				if string(header[:4]) != "DATA" {
					break
				}
				data := make([]byte, binary.LittleEndian.Uint32(header[4:]))
				_, _ = io.ReadFull(in, data)
				content = append(content, data...)
			}
			path := strings.TrimSuffix(string(name), ",0644")
			if strings.HasPrefix(path, "/system") {
				_, _ = talk.Write(syncRequest("FAIL", "read only"))
				return
			}
			files[path] = string(content)
			_, _ = talk.Write([]byte("OKAY\x00\x00\x00\x00"))
		case "RECV":
			if content, found := files[string(name)]; found {
				_, _ = talk.Write(append(syncRequest("DATA", content[:len(content)/2]), syncRequest("DATA", content[len(content)/2:])...))
				_, _ = talk.Write([]byte("DONE\x00\x00\x00\x00"))
				return
			}
			_, _ = talk.Write(syncRequest("FAIL", "No such file"))
		case "LIS2":
			for path, content := range files {
				entry := make([]byte, 72)
				copy(entry, "DNT2")
				binary.LittleEndian.PutUint32(entry[24:], 0o100644)
				binary.LittleEndian.PutUint64(entry[40:], uint64(len(content)))
				binary.LittleEndian.PutUint64(entry[56:], 1767225600)
				entry = binary.LittleEndian.AppendUint32(entry, uint32(len(path)))
				_, _ = talk.Write(append(entry, path...))
			}
			_, _ = talk.Write(append([]byte("DONE"), make([]byte, 72)...))
		}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	a, err := newADB(ctx, conn, key)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.Close() }()

	var out, problems bytes.Buffer
	code, err := a.run(ctx, shell{line: "echo hello", in: strings.NewReader("typed"), out: &out, errors: &problems})
	if err != nil || code != 5 || out.String() != "ran shell,v2,raw:echo hello\ntyped" || problems.String() != "a problem" {
		t.Errorf("the shell gave %d, %q, %q, %v", code, out.String(), problems.String(), err)
	}

	content := strings.Repeat("freshboot ", 300_000)
	if err := a.push(ctx, "/sdcard/a, b", strings.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := a.pull(ctx, "/sdcard/a, b", &out); err != nil || out.String() != content {
		t.Errorf("%d bytes came back: %v", out.Len(), err)
	}
	if err := a.push(ctx, "/system/x", strings.NewReader("x")); err == nil || !strings.Contains(err.Error(), "read only") {
		t.Errorf("writing where nobody may gives %v", err)
	}
	if err := a.pull(ctx, "/nothing", &out); err == nil || !strings.Contains(err.Error(), "No such file") {
		t.Errorf("a file that is not there gives %v", err)
	}
	listed, more, err := a.list(ctx, "/sdcard/")
	if err != nil || more || len(listed) != 1 || listed[0].name != "/sdcard/a, b" || listed[0].size != int64(len(content)) ||
		listed[0].changed.Unix() != 1767225600 || listed[0].mode != 0o100644 {
		t.Errorf("the folder has %+v, %v, %v", listed, more, err)
	}

	stopped, stop := context.WithCancel(ctx)
	stop()
	if _, err := a.run(stopped, shell{line: "sleep 100"}); !errors.Is(err, context.Canceled) {
		t.Errorf("a command that was stopped gives %v", err)
	}
	_ = a.Close()
	if a.works() {
		t.Error("it still works after it was closed")
	}
	if _, err := a.run(ctx, shell{line: "true"}); err == nil {
		t.Error("a closed connection runs commands")
	}
}

func TestADBWithAnotherKey(t *testing.T) {
	ours, other := testKey(t), testKey(t)
	conn := startFake(t, &other.PublicKey, func(string, io.ReadWriter) {})
	if _, err := newADB(t.Context(), conn, ours); err == nil || !strings.Contains(err.Error(), "key") {
		t.Errorf("got %v", err)
	}
}

// A phone that starts takes connections and then says nothing.
func TestADBWithoutAnAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ours, theirs := net.Pipe()
		defer func() { _, _ = ours.Close(), theirs.Close() }()
		go func() { _, _ = io.Copy(io.Discard, theirs) }()
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		if _, err := newADB(ctx, ours, testKey(t)); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("got %v", err)
		}
	})
}

func TestADBMessages(t *testing.T) {
	good := adbMessage{adbWrite, 1, 2, []byte("data")}.encode()
	if m, err := readADB(bytes.NewReader(good)); err != nil || m.second != 2 || string(m.data) != "data" {
		t.Errorf("got %+v, %v", m, err)
	}
	bad := bytes.Clone(good)
	bad[20]++
	large := bytes.Clone(good)
	binary.LittleEndian.PutUint32(large[12:], adbMost+1)
	for _, message := range [][]byte{bad, large, good[:10], good[:26]} {
		if _, err := readADB(bytes.NewReader(message)); err == nil {
			t.Errorf("%x is fine", message)
		}
	}
}

func TestQuote(t *testing.T) {
	if got := quote(`it's $(here)`); got != `'it'\''s $(here)'` {
		t.Error(got)
	}
}
