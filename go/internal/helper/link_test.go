package helper

import (
	"bytes"
	"context"
	"io"
	"math/rand/v2"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const testID = "0123456789abcdef0123456789abcdef"

// decode feeds a stream in pieces and gives the data behind the last mark.
func decode(stream []byte, piece int) (data []byte, marks []string) {
	var decoder Decoder
	stream = bytes.Clone(stream)
	for len(stream) > 0 {
		n := min(piece, len(stream))
		decoder.Feed(stream[:n:n], func(got []byte) { data = append(data, got...) }, func(kind byte, id string) {
			marks = append(marks, string(rune('0'+kind))+id)
			data = nil
		})
		stream = stream[n:]
	}
	return data, marks
}

func TestEscape(t *testing.T) {
	data := []byte{1, escapeByte, 2, escapeByte, escapeByte, MarkHello, 3, escapeByte}
	for piece := 1; piece < 20; piece++ {
		got, marks := decode(Escape(nil, data), piece)
		if !bytes.Equal(got, data) || len(marks) != 0 {
			t.Fatalf("pieces of %d: got %x with marks %v", piece, got, marks)
		}
	}
}

// A copy wakes up at any point of what the saved machine was sending.
func TestMarkIsFoundAfterEveryCut(t *testing.T) {
	before := append(Escape(nil, []byte{9, escapeByte, 8, escapeByte}), Mark(MarkReply, testID)...)
	before = append(before, Escape(nil, []byte{escapeByte, 7})...)
	after := []byte{escapeByte, 5, 6}
	for cut := range len(before) + 1 {
		for _, piece := range []int{1, 3, 1000} {
			stream := append(bytes.Clone(before[:cut]), Mark(MarkHello, testID)...)
			got, marks := decode(append(stream, Escape(nil, after)...), piece)
			if !bytes.Equal(got, after) || len(marks) == 0 || marks[len(marks)-1] != "2"+testID {
				t.Fatalf("cut at %d, pieces of %d: got %x and %v", cut, piece, got, marks)
			}
		}
	}
}

func FuzzDecoder(f *testing.F) {
	f.Add([]byte("text"), []byte{escapeByte}, uint8(3))
	f.Add(Mark(MarkHello, testID[:9]), []byte{escapeByte, escapedData, 0}, uint8(1))
	f.Fuzz(func(t *testing.T, garbage, data []byte, piece uint8) {
		stream := append(bytes.Clone(garbage), Mark(MarkHello, testID)...)
		got, marks := decode(append(stream, Escape(nil, data)...), int(piece)+1)
		if !bytes.Equal(got, data) || len(marks) == 0 {
			t.Fatalf("after %x: got %x, want %x", garbage, got, data)
		}
	})
}

func FuzzReadMessage(f *testing.F) {
	var good bytes.Buffer
	_ = WriteJSON(&good, KindRequest, Request{Method: MethodRun})
	f.Add(good.Bytes())
	f.Add([]byte{KindData, 0xFF, 0xFF, 0xFF, 0xFF, 1})
	f.Add([]byte{99, 0, 0, 0, 0})
	f.Fuzz(func(t *testing.T, stream []byte) {
		from := bytes.NewReader(stream)
		for {
			kind, payload, err := ReadMessage(from)
			if err != nil {
				return
			}
			if len(payload) > limit(kind) {
				t.Fatalf("kind %d with %d bytes went through", kind, len(payload))
			}
			var again bytes.Buffer
			if err := WriteMessage(&again, kind, payload); err != nil {
				t.Fatal(err)
			}
			end := len(stream) - from.Len()
			if !bytes.Equal(again.Bytes(), stream[end-again.Len():end]) {
				t.Fatal("the message changed")
			}
		}
	})
}

func TestTooLargeMessagesAreRefused(t *testing.T) {
	if err := WriteMessage(io.Discard, KindData, make([]byte, MaxData+1)); err == nil {
		t.Error("wrote too much")
	}
	if _, _, err := ReadMessage(bytes.NewReader([]byte{KindResult, 0x7F, 0, 0, 0})); err == nil {
		t.Error("read too much")
	}
}

func TestClean(t *testing.T) {
	for _, test := range []struct {
		text string
		most int
		want string
	}{
		{"plain", 10, "plain"},
		{"a\x00b\x1b[31mc\r\n\td", 100, "ab[31mc\n\td"},
		{"b\xffd", 100, "b\uFFFDd"},
		{"ééé", 3, "é"},
	} {
		if got := Clean(test.text, test.most); got != test.want {
			t.Errorf("%q became %q, want %q", test.text, got, test.want)
		}
	}
}

func code(err error) string {
	if err == nil {
		return ""
	}
	return protocol.AsError(err).Code
}

// hostile answers the handshake like a real helper and hands over the rest.
func hostile(t *testing.T, behave func(io.ReadWriteCloser)) *Link {
	t.Helper()
	host, machine := net.Pipe()
	link := New(host)
	t.Cleanup(func() { _ = link.Close(); _ = machine.Close() })
	go func() {
		chunk := make([]byte, 1024)
		var decoder Decoder
		port := &hostPort{conn: machine, chunk: make([]byte, MaxData)}
		for ready := false; !ready; {
			n, err := machine.Read(chunk)
			if err != nil {
				return
			}
			decoder.Feed(chunk[:n], func([]byte) {}, func(_ byte, id string) {
				_, _ = machine.Write(append([]byte("left over\xF7"), Mark(MarkReply, id)...))
				ready = true
			})
		}
		behave(port)
	}()
	return link
}

func TestSilentMachine(t *testing.T) {
	host, machine := net.Pipe()
	defer func() { _ = machine.Close() }()
	go func() { _, _ = io.Copy(io.Discard, machine) }()
	link := New(host)
	defer func() { _ = link.Close() }()
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	if _, err := link.Connect(ctx); code(err) != protocol.CodeTimedOut {
		t.Fatalf("got %v", err)
	}
	if _, err := link.Processes(t.Context()); code(err) != protocol.CodeNotReady {
		t.Fatalf("without a connection: %v", err)
	}
}

func TestCutInTheMiddle(t *testing.T) {
	link := hostile(t, func(port io.ReadWriteCloser) {
		var heard []byte
		chunk := make([]byte, 1024)
		for !bytes.Contains(heard, []byte(MethodFacts)) {
			n, err := port.Read(chunk)
			if err != nil {
				return
			}
			heard = append(heard, chunk[:n]...)
		}
		// The start of twelve bytes for the first stream, and then nothing.
		_, _ = port.Write([]byte{0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 12})
		_, _ = io.Copy(io.Discard, port)
	})
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	ended := make(chan error, 1)
	go func() {
		_, err := link.Connect(ctx)
		ended <- err
	}()
	select {
	case err := <-ended:
		if code(err) != protocol.CodeTimedOut {
			t.Fatalf("got %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still waiting")
	}
}

// A machine that is connected can stop in the middle of any answer. The request
// has to end with its time, and the next one gets a new connection.
func TestStuckAnswer(t *testing.T) {
	host, machine := net.Pipe()
	link := New(host)
	t.Cleanup(func() { _ = link.Close(); _ = machine.Close() })
	go func() {
		var decoder Decoder
		chunk := make([]byte, 4096)
		for {
			n, err := machine.Read(chunk)
			if err != nil {
				return
			}
			var heard []byte
			decoder.Feed(chunk[:n], func(data []byte) { heard = append(heard, data...) }, func(_ byte, id string) {
				_, _ = machine.Write(Mark(MarkReply, id))
			})
			switch {
			case bytes.Contains(heard, []byte(MethodLogs)):
				// The start of twelve bytes for the first stream, and then nothing.
				_, _ = machine.Write([]byte{0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 12})
			case bytes.Contains(heard, []byte(MethodFacts)):
				answer := []byte(`{"version":"again"}`)
				message := append([]byte{KindResult, 0, 0, 0, byte(len(answer))}, answer...)
				_, _ = machine.Write(append([]byte{0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, byte(len(message))}, message...))
			}
		}
	}()
	if err := link.connect(t.Context()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	ended := make(chan error, 1)
	go func() { ended <- link.Logs(ctx, time.Time{}, func(protocol.LogEntry) bool { return true }) }()
	select {
	case err := <-ended:
		if code(err) != protocol.CodeTimedOut {
			t.Fatalf("got %v", err)
		}
	case <-time.After(stuckTime + 5*time.Second):
		t.Fatal("still waiting")
	}
	ctx, cancel = context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if facts, err := link.Facts(ctx); err != nil || facts.Version != "again" {
		t.Fatalf("after that: %+v, %v", facts, err)
	}
}

func TestHostileAnswers(t *testing.T) {
	noise := make([]byte, 1<<20)
	random := rand.NewChaCha8([32]byte{1})
	_, _ = random.Read(noise)
	answers := map[string]func(io.Writer){
		"noise":           func(to io.Writer) { _, _ = to.Write(noise) },
		"huge size":       func(to io.Writer) { _, _ = to.Write([]byte{KindResult, 0xFF, 0xFF, 0xFF, 0xFF}) },
		"cut":             func(to io.Writer) { _, _ = to.Write([]byte{KindResult, 0, 0, 1, 0, '{'}) },
		"not JSON":        func(to io.Writer) { _ = WriteMessage(to, KindResult, []byte("nonsense")) },
		"wrong kind":      func(to io.Writer) { _ = WriteMessage(to, KindData, []byte("data")) },
		"unknown kind":    func(to io.Writer) { _, _ = to.Write([]byte{200, 0, 0, 0, 0}) },
		"wrong types":     func(to io.Writer) { _ = WriteMessage(to, KindResult, []byte(`{"version":7}`)) },
		"error as number": func(to io.Writer) { _ = WriteMessage(to, KindError, []byte(`5`)) },
	}
	for name, answer := range answers {
		t.Run(name, func(t *testing.T) {
			link := hostile(t, func(port io.ReadWriteCloser) {
				mux, err := yamux.Server(port, MuxConfig())
				if err != nil {
					return
				}
				for {
					stream, err := mux.AcceptStream()
					if err != nil {
						return
					}
					go func() {
						_, _, _ = ReadMessage(stream)
						answer(stream)
						_ = stream.Close()
					}()
				}
			})
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			if _, err := link.Connect(ctx); err == nil {
				t.Fatal("believed it")
			}
		})
	}
	t.Run("noise instead of streams", func(t *testing.T) {
		link := hostile(t, func(port io.ReadWriteCloser) {
			go func() { _, _ = io.Copy(io.Discard, port) }()
			_, _ = port.Write(noise)
		})
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		if _, err := link.Connect(ctx); err == nil {
			t.Fatal("believed it")
		}
	})
}

func TestNamesFromAMachineAreCleaned(t *testing.T) {
	link := hostile(t, func(port io.ReadWriteCloser) {
		mux, err := yamux.Server(port, MuxConfig())
		if err != nil {
			return
		}
		for {
			stream, err := mux.AcceptStream()
			if err != nil {
				return
			}
			_, payload, _ := ReadMessage(stream)
			var request Request
			_ = protocol.Decode(payload, &request)
			switch request.Method {
			case MethodListFiles:
				_ = WriteMessage(stream, KindResult, []byte(`{"more":false,"files":[
					{"name":"../../etc/passwd","folder":false,"size":1},{"name":"..","folder":true,"size":1},
					{"name":"good\u001b.txt","folder":false,"size":-5}]}`))
			case MethodWindows:
				_ = WriteJSON(stream, KindResult, WindowsResult{Windows: []Window{{Title: strings.Repeat("x", 5000)}}})
			case MethodApps:
				long := strings.Repeat("x", 10_000)
				one := App{Kind: long, ID: long, Name: "a\x1bb", Path: long, Folder: long, File: long, Remove: long, Version: long}
				_ = WriteJSON(stream, KindResult, AppsResult{Apps: []App{one}})
			default:
				_ = WriteMessage(stream, KindResult, []byte("{}"))
			}
			_ = stream.Close()
		}
	})
	if _, err := link.Connect(t.Context()); err != nil {
		t.Fatal(err)
	}
	files, err := link.ListFiles(t.Context(), "/")
	if err != nil || len(files.Files) != 1 || files.Files[0].Name != "good.txt" || files.Files[0].Size != 0 {
		t.Errorf("files: %+v, %v", files, err)
	}
	windows, err := link.Windows(t.Context())
	if err != nil || len(windows) != 1 || len(windows[0].Title) != 1000 {
		t.Errorf("windows: %v", err)
	}
	apps, err := link.Apps(t.Context())
	if err != nil || len(apps) != 1 {
		t.Fatalf("apps: %v", err)
	}
	app := apps[0]
	if app.Name != "ab" || max(len(app.Kind), len(app.ID), len(app.Path), len(app.Folder), len(app.File), len(app.Remove), len(app.Version)) > 8192 {
		t.Errorf("an app is not cleaned: %.200v", app)
	}
}

// A helper that never stops sending output must not keep its host forever: the
// request ends with its own time, and nothing is buffered without bound.
func TestEndlessOutput(t *testing.T) {
	link := hostile(t, func(port io.ReadWriteCloser) {
		mux, err := yamux.Server(port, MuxConfig())
		if err != nil {
			return
		}
		for {
			stream, err := mux.AcceptStream()
			if err != nil {
				return
			}
			go func() {
				_, payload, _ := ReadMessage(stream)
				var request Request
				_ = protocol.Decode(payload, &request)
				if request.Method != MethodRun {
					_ = WriteJSON(stream, KindResult, Facts{Version: "fine"})
					_ = stream.Close()
					return
				}
				piece := make([]byte, MaxData)
				for {
					if WriteMessage(stream, KindData, piece) != nil {
						return
					}
				}
			}()
		}
	})
	if _, err := link.Connect(t.Context()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	ended := make(chan error, 1)
	var got int64
	go func() {
		_, err := link.Run(ctx, Command{Line: "x", Stdout: countTo(&got)})
		ended <- err
	}()
	select {
	case err := <-ended:
		if code(err) != protocol.CodeTimedOut {
			t.Fatalf("got %v after %d bytes", err, got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still waiting on an endless answer")
	}
}

type writeCounter struct{ n *int64 }

func countTo(n *int64) io.Writer { return writeCounter{n} }

func (w writeCounter) Write(p []byte) (int, error) { *w.n += int64(len(p)); return len(p), nil }

// The host told the helper it has nothing to ask. A helper that opens its own
// streams anyway is ignored, and the host keeps working.
func TestUnsolicitedStreams(t *testing.T) {
	link := hostile(t, func(port io.ReadWriteCloser) {
		mux, err := yamux.Server(port, MuxConfig())
		if err != nil {
			return
		}
		for range 5 {
			stream, err := mux.OpenStream()
			if err != nil {
				break
			}
			_ = WriteJSON(stream, KindRequest, Request{Method: "surprise"})
		}
		for {
			stream, err := mux.AcceptStream()
			if err != nil {
				return
			}
			go func() {
				_, _, _ = ReadMessage(stream)
				_ = WriteJSON(stream, KindResult, Facts{Version: "fine"})
				_ = stream.Close()
			}()
		}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if facts, err := link.Connect(ctx); err != nil || facts.Version != "fine" {
		t.Fatalf("%+v, %v", facts, err)
	}
}
