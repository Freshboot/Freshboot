package host

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const goodCode = "a-code-that-works-once"

// joinServer does what a Freshboot server does for hosts.
type joinServer struct {
	*httptest.Server
	t *testing.T
	// key is of the host that joined.
	key atomic.Pointer[string]
	// broken makes the next answers get lost.
	broken atomic.Int32
	// number is in the token that counts now.
	number, joins atomic.Int32
	challenge     atomic.Pointer[string]
	removed       atomic.Bool
}

func newJoinServer(t *testing.T, secure bool) *joinServer {
	s := &joinServer{t: t}
	if secure {
		s.Server = httptest.NewTLSServer(s)
	} else {
		s.Server = httptest.NewServer(s)
	}
	t.Cleanup(s.Close)
	return s
}

func (s *joinServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body := map[string]string{}
	if r.Method == http.MethodPost {
		data, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(data, &body); err != nil {
			s.t.Error(err)
		}
	}
	answer := func(name, value string) {
		if s.broken.Add(-1) >= 0 {
			panic(http.ErrAbortHandler)
		}
		_, _ = fmt.Fprintf(w, `{%q:%q}`, name, value)
	}
	refuse := func(status int, code string) {
		w.WriteHeader(status)
		_, _ = fmt.Fprintf(w, `{"error":{"code":%q,"message":"No"}}`, code)
	}
	switch r.URL.Path {
	case "/host/v1/join":
		s.joins.Add(1)
		key := body["publicKey"]
		if known := s.key.Load(); body["code"] != goodCode || known != nil && *known != key {
			refuse(http.StatusUnprocessableEntity, "join_refused")
			return
		}
		s.key.Store(&key)
		answer("host", "h_1")
	case "/host/v1/challenge":
		challenge := fmt.Sprintf("challenge-%d", s.number.Load())
		s.challenge.Store(&challenge)
		answer("challenge", challenge)
	case "/host/v1/session":
		public, _ := base64.RawURLEncoding.DecodeString(*s.key.Load())
		signature, _ := base64.RawURLEncoding.DecodeString(body["signature"])
		text := "freshboot host v1\nh_1\n" + *s.challenge.Load()
		if s.removed.Load() || !ed25519.Verify(public, []byte(text), signature) {
			refuse(http.StatusUnauthorized, "unauthorized")
			return
		}
		answer("token", fmt.Sprintf("token-%d", s.number.Add(1)))
	case "/host/v1/files/a":
		if r.Header.Get("Authorization") != fmt.Sprintf("Bearer token-%d", s.number.Load()) {
			refuse(http.StatusUnauthorized, "unauthorized")
			return
		}
		_, _ = w.Write([]byte("a file"))
	default:
		http.Redirect(w, r, "https://elsewhere.example.com/", http.StatusFound)
	}
}

func (s *joinServer) options() JoinOptions {
	return JoinOptions{Server: s.URL, Code: goodCode}
}

func join(t *testing.T, file string, options JoinOptions) (*Server, error) {
	t.Helper()
	return Join(t.Context(), file, options, slog.New(slog.DiscardHandler))
}

func readsFile(t *testing.T, server *Server) error {
	t.Helper()
	response, err := server.get(t.Context(), "/host/v1/files/a", 0)
	if err != nil {
		return err
	}
	defer func() { _ = response.Body.Close() }()
	if data, err := io.ReadAll(response.Body); err != nil || string(data) != "a file" {
		t.Errorf("got %q and %v", data, err)
	}
	return nil
}

func TestJoinOnceAndSignInWithTheKey(t *testing.T) {
	s := newJoinServer(t, false)
	file := filepath.Join(t.TempDir(), "keys", "host.json")
	// The answer to the first try is lost, which must not cost the code.
	s.broken.Store(1)
	server, err := join(t, file, s.options())
	if err != nil {
		t.Fatal(err)
	}
	if err := readsFile(t, server); err != nil {
		t.Fatal(err)
	}
	// The server forgot its sessions, like after a restart.
	s.number.Add(10)
	if err := readsFile(t, server); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(file)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("the key has the rights %v: %v", info.Mode(), err)
	}
	if data, _ := os.ReadFile(file); bytes.Contains(data, []byte(goodCode)) {
		t.Error("the code is in the file")
	}

	// The container starts again with the same settings, then with none.
	joins := s.joins.Load()
	for _, options := range []JoinOptions{s.options(), {}} {
		server, err := join(t, file, options)
		if err != nil {
			t.Fatal(err)
		}
		if err := readsFile(t, server); err != nil {
			t.Error(err)
		}
	}
	if s.joins.Load() != joins {
		t.Error("it used the code again")
	}

	s.removed.Store(true)
	s.number.Add(1)
	if err := readsFile(t, server); !errors.Is(err, errUnknownHost) {
		t.Errorf("a removed host got %v", err)
	}
}

func TestJoinRefused(t *testing.T) {
	s := newJoinServer(t, false)
	file := filepath.Join(t.TempDir(), "host.json")
	options := s.options()
	options.Code = "made up"
	if _, err := join(t, file, options); !errors.Is(err, ErrNotJoined) {
		t.Errorf("got %v", err)
	}
	for _, options := range []JoinOptions{{}, {Server: s.URL}} {
		if _, err := join(t, filepath.Join(t.TempDir(), "host.json"), options); !errors.Is(err, ErrNotJoined) {
			t.Errorf("got %v", err)
		}
	}
	// A second host has another key.
	if _, err := join(t, file, s.options()); err != nil {
		t.Fatal(err)
	}
	if _, err := join(t, filepath.Join(t.TempDir(), "host.json"), s.options()); !errors.Is(err, ErrNotJoined) {
		t.Errorf("the code worked twice: %v", err)
	}
	// One that is in already stays in.
	joins := s.joins.Load()
	for range 2 {
		server, err := join(t, file, options)
		if err != nil {
			t.Fatal(err)
		}
		if err := readsFile(t, server); err != nil {
			t.Error(err)
		}
	}
	if s.joins.Load() != joins+1 {
		t.Errorf("it tried the bad code %d times", s.joins.Load()-joins)
	}
}

func TestJoinNeedsASafeWay(t *testing.T) {
	folder := t.TempDir()
	plain := JoinOptions{Server: "http://192.0.2.1:8400", Code: goodCode}
	if _, err := join(t, filepath.Join(folder, "a"), plain); err == nil || !strings.Contains(err.Error(), "FRESHBOOT_ALLOW_HTTP") {
		t.Errorf("plain HTTP gives %v", err)
	}
	s := newJoinServer(t, true)
	options := s.options()
	server, err := reach(s.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := server.post(t.Context(), "/host/v1/join", map[string]any{}, nil); err == nil || !strings.Contains(err.Error(), "certificate") {
		t.Errorf("a certificate nobody knows gives %v", err)
	}

	hash := sha256.Sum256(s.Certificate().Raw)
	options.Fingerprint = hex.EncodeToString(hash[:])
	file := filepath.Join(folder, "b")
	if _, err := join(t, file, options); err != nil {
		t.Fatal(err)
	}
	// It remembers the certificate.
	if server, err = join(t, file, JoinOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := readsFile(t, server); err != nil {
		t.Error(err)
	}
	conn, err := server.dial(t.Context(), protocol.ControlPath, 100)
	if err == nil {
		_ = conn.CloseNow()
	}
	if err == nil || !strings.Contains(err.Error(), "https://elsewhere.example.com") {
		t.Errorf("a server that moved gives %v", err)
	}
	options.Fingerprint = strings.Repeat("00", 32)
	if server, err = join(t, file, options); err != nil {
		t.Fatal(err)
	}
	if err := readsFile(t, server); err == nil || !strings.Contains(err.Error(), "FRESHBOOT_SERVER_FINGERPRINT") {
		t.Errorf("another certificate gives %v", err)
	}
	options.Fingerprint = "guess"
	if _, err := join(t, file, options); err == nil {
		t.Error("a wrong fingerprint is fine")
	}
}

func TestJoinStopsWhenAsked(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	options := JoinOptions{Server: "http://127.0.0.1:9", Code: goodCode}
	file := filepath.Join(t.TempDir(), "host.json")
	if _, err := Join(ctx, file, options, slog.New(slog.DiscardHandler)); !errors.Is(err, context.Canceled) {
		t.Errorf("got %v", err)
	}
}
