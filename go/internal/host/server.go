package host

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// renewAfter is half of what the server gives a session.
	renewAfter = 30 * time.Minute
	// maxAnswer is far more than any answer about joining needs, in bytes.
	maxAnswer = 64 << 10
)

// errUnknownHost comes from a server that takes neither our token nor our key.
var errUnknownHost = errors.New("the server does not know this host. It may have been removed there")

// Server is how this host reaches its server and shows who it is. The built in
// host has a token from a file, any other one signs with its own key.
type Server struct {
	address *url.URL
	client  *http.Client

	host protocol.ID
	key  ed25519.PrivateKey

	mu    sync.Mutex
	token string
	renew time.Time
}

// NewServer is for the host that got its token in a file.
func NewServer(address, token string) (*Server, error) {
	if token == "" {
		return nil, errors.New("the host token is missing")
	}
	s, err := reach(address, "")
	if err == nil {
		s.token = token
	}
	return s, err
}

// reach makes the connections to a server address like
// https://freshboot.example.com. With a fingerprint only the certificate that
// has it is good, otherwise the usual rules count.
func reach(address, fingerprint string) (*Server, error) {
	parsed, err := url.Parse(address)
	if err != nil {
		return nil, err
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("%q is not an http or https address", address)
	}
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment, ResponseHeaderTimeout: stalled}
	if fingerprint != "" {
		wanted, err := hex.DecodeString(strings.ReplaceAll(fingerprint, ":", ""))
		if err != nil || len(wanted) != sha256.Size {
			return nil, errors.New("the fingerprint of the server is not a SHA-256 in hex")
		}
		transport.TLSClientConfig = &tls.Config{
			//nolint:gosec // VerifyConnection does the check, and a stricter one.
			InsecureSkipVerify: true,
			VerifyConnection: func(state tls.ConnectionState) error {
				got := sha256.Sum256(state.PeerCertificates[0].Raw)
				if !bytes.Equal(got[:], wanted) {
					return errors.New("the certificate of the server is not the one with the known fingerprint. " +
						"If you gave the server a new one, set FRESHBOOT_SERVER_FINGERPRINT to the SHA-256 of it")
				}
				return nil
			},
		}
	}
	return &Server{address: parsed, client: &http.Client{
		// What shows who we are must not go anywhere else.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport:     transport,
	}}, nil
}

func (s *Server) url(path string) string {
	return strings.TrimSuffix(s.address.String(), "/") + path
}

// isLoopback says if nobody else can listen on the way to the server.
func (s *Server) isLoopback() bool {
	name := s.address.Hostname()
	ip := net.ParseIP(name)
	return name == "localhost" || ip != nil && ip.IsLoopback()
}

// signed does something that needs a token. A server that restarted does not
// know the token of before, so it tries once more with a new one.
func (s *Server) signed(ctx context.Context, do func(token string) (status int, err error)) error {
	for again := s.key != nil; ; again = false {
		token, err := s.session(ctx)
		if err != nil {
			return err
		}
		status, err := do(token)
		if status != http.StatusUnauthorized {
			return err
		}
		if !again {
			return errUnknownHost
		}
		s.mu.Lock()
		if s.token == token {
			s.token = ""
		}
		s.mu.Unlock()
	}
}

func (s *Server) session(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token != "" && (s.key == nil || time.Now().Before(s.renew)) {
		return s.token, nil
	}
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	var asked struct {
		Challenge string `json:"challenge"`
	}
	if err := s.post(ctx, "/host/v1/challenge", map[string]any{"host": s.host}, &asked); err != nil {
		return "", err
	}
	text := fmt.Sprintf("freshboot host v1\n%s\n%s", s.host, asked.Challenge)
	var session struct {
		Token string `json:"token"`
	}
	err := s.post(ctx, "/host/v1/session", map[string]any{
		"host": s.host, "challenge": asked.Challenge,
		"signature": base64.RawURLEncoding.EncodeToString(ed25519.Sign(s.key, []byte(text))),
	}, &session)
	if refused, ok := errors.AsType[*refusal](err); ok && refused.status == http.StatusUnauthorized {
		return "", errUnknownHost
	}
	if err != nil {
		return "", err
	}
	if session.Token == "" {
		return "", errors.New("the server gave no session")
	}
	s.token, s.renew = session.Token, time.Now().Add(renewAfter)
	return s.token, nil
}

// refusal is an answer of the server that is not a good one.
type refusal struct {
	status  int
	code    string
	message string
}

func (r *refusal) Error() string { return r.message }

// post sends JSON and reads the answer.
func (s *Server) post(ctx context.Context, path string, body, result any) error {
	data, err := protocol.Encode(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url(path), bytes.NewReader(data))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := s.client.Do(request)
	if err != nil {
		return err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode == http.StatusOK {
		data, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer))
		if err == nil {
			err = protocol.Decode(data, result)
		}
		if err != nil {
			return fmt.Errorf("the answer of the server makes no sense: %w", err)
		}
		return nil
	}
	refused := &refusal{status: response.StatusCode, message: wrongAnswer(response)}
	var said struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if data, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer)); err == nil && protocol.Decode(data, &said) == nil && said.Error.Code != "" {
		refused.code, refused.message = said.Error.Code, said.Error.Message
	}
	return refused
}

// wrongAnswer explains an answer that no Freshboot server gives.
func wrongAnswer(response *http.Response) string {
	if to, err := response.Location(); err == nil && to.Host != "" {
		return fmt.Sprintf("the server sends us to %s://%s. Use that address in FRESHBOOT_SERVER", to.Scheme, to.Host)
	}
	return "the server answered " + response.Status
}

// dial opens a WebSocket.
func (s *Server) dial(ctx context.Context, path string, limit int64) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	var conn *websocket.Conn
	err := s.signed(ctx, func(token string) (int, error) {
		//nolint:bodyclose // The library closes it.
		opened, response, err := websocket.Dial(ctx, s.url(path), &websocket.DialOptions{
			HTTPClient: s.client, HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
		})
		conn = opened
		if err == nil || response == nil {
			return 0, err
		}
		return response.StatusCode, errors.New(wrongAnswer(response))
	})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(limit)
	return conn, nil
}

// get asks for a file from a byte on.
func (s *Server) get(ctx context.Context, path string, from int64) (*http.Response, error) {
	var response *http.Response
	err := s.signed(ctx, func(token string) (int, error) {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.url(path), nil)
		if err != nil {
			return 0, err
		}
		request.Header.Set("Authorization", "Bearer "+token)
		if from > 0 {
			request.Header.Set("Range", fmt.Sprintf("bytes=%d-", from))
		}
		//nolint:bodyclose // The caller closes it.
		response, err = s.client.Do(request)
		if err != nil {
			return 0, err
		}
		if response.StatusCode == http.StatusUnauthorized {
			_ = response.Body.Close()
		}
		return response.StatusCode, nil
	})
	return response, err
}
