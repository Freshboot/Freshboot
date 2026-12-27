package host

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// ErrNotJoined means that this host belongs to no server, and that trying again
// does not change it.
var ErrNotJoined = errors.New("this host belongs to no server. Use Add a host on the Systems page of your server " +
	"and run the command from there")

// JoinOptions say which server a host belongs to. Without an address, what the
// host remembers counts.
type JoinOptions struct {
	Server, Fingerprint string
	AllowHTTP           bool
	// Code is from the server and lets one new host in, once.
	Code string
}

// identity is what a host remembers of its server, and the key that shows who
// it is. The key never leaves this file.
type identity struct {
	Server      string             `json:"server"`
	Fingerprint string             `json:"fingerprint,omitzero"`
	AllowHTTP   bool               `json:"allowHttp,omitzero"`
	Host        protocol.ID        `json:"host,omitzero"`
	Key         ed25519.PrivateKey `json:"key,omitzero"`
	// Code is the hash of the last join code. The code stays in the settings of
	// the container and must not be used again at every start.
	Code string `json:"code,omitzero"`
	// Joining is the key we joined with when we don't know yet how it ended.
	Joining *joining `json:"joining,omitzero"`
}

type joining struct {
	Key  ed25519.PrivateKey `json:"key"`
	Code string             `json:"code"`
}

// Join gives the way to the server of this host. The first time it shows the
// join code, and it goes on trying while the server can't be reached.
func Join(ctx context.Context, file string, options JoinOptions, log *slog.Logger) (*Server, error) {
	var known identity
	switch data, err := os.ReadFile(file); {
	case err == nil:
		if err := protocol.Decode(data, &known); err != nil {
			return nil, fmt.Errorf("%s is broken: %w", file, err)
		}
	case !errors.Is(err, os.ErrNotExist):
		return nil, err
	}
	if options.Server != "" {
		known.Server, known.Fingerprint, known.AllowHTTP = options.Server, options.Fingerprint, options.AllowHTTP
	}
	if known.Server == "" {
		return nil, ErrNotJoined
	}
	server, err := reach(known.Server, known.Fingerprint)
	if err != nil {
		return nil, err
	}
	if server.address.Scheme == "http" && !server.isLoopback() {
		if !known.AllowHTTP {
			return nil, errors.New("over plain HTTP others on the way can read everything and take over this host. " +
				"Use an https address, or set FRESHBOOT_ALLOW_HTTP=true if the way is private")
		}
		log.Warn("the way to the server is plain HTTP, so others on it can read everything and take over this host")
	}
	if options.Code != "" && hashOf(options.Code) != known.Code {
		err = server.join(ctx, file, &known, options.Code, log)
	} else if known.Host == "" {
		err = ErrNotJoined
	}
	if err != nil {
		return nil, err
	}
	if err := known.save(file); err != nil {
		return nil, err
	}
	server.host, server.key = known.Host, known.Key
	return server, nil
}

func hashOf(code string) string {
	hash := sha256.Sum256([]byte(code))
	return hex.EncodeToString(hash[:])
}

// save replaces the file in one go.
func (i *identity) save(file string) error {
	data, err := protocol.Encode(i)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	// A new file, so it has our rights and not the ones of an old one.
	half, err := os.CreateTemp(filepath.Dir(file), ".host-*")
	if err != nil {
		return err
	}
	_, err = half.Write(data)
	if err = errors.Join(err, half.Sync(), half.Close()); err == nil {
		err = os.Rename(half.Name(), file)
	}
	if err != nil {
		_ = os.Remove(half.Name())
	}
	return err
}

func (s *Server) join(ctx context.Context, file string, known *identity, code string, log *slog.Logger) error {
	hash := hashOf(code)
	if known.Joining == nil || known.Joining.Code != hash {
		_, key, err := ed25519.GenerateKey(nil)
		if err != nil {
			return err
		}
		known.Joining = &joining{Key: key, Code: hash}
		// The server takes the code once. Without the key of that time, a crash
		// after it would leave us out.
		if err := known.save(file); err != nil {
			return err
		}
	}
	key := known.Joining.Key
	public := base64.RawURLEncoding.EncodeToString(key.Public().(ed25519.PublicKey))
	for wait := firstWait; ; wait = min(2*wait, longestWait) {
		var joined struct {
			Host protocol.ID `json:"host"`
		}
		limited, cancel := context.WithTimeout(ctx, dialTimeout)
		err := s.post(limited, "/host/v1/join", map[string]any{"code": code, "publicKey": public}, &joined)
		cancel()
		if err == nil && joined.Host == "" {
			err = errors.New("the server gave no name")
		}
		if err == nil {
			known.Host, known.Key, known.Code, known.Joining = joined.Host, key, hash, nil
			log.Info("joined", "server", s.address.Host, "host", joined.Host)
			return nil
		}
		refused, _ := errors.AsType[*refusal](err)
		if refused != nil && (refused.code == "join_refused" || refused.status == http.StatusBadRequest) {
			known.Code, known.Joining = hash, nil
			if known.Host != "" {
				log.Warn("could not join again, so this host stays who it was", "error", err)
				return nil
			}
			return fmt.Errorf("the server did not let this host in: %w. %w", err, ErrNotJoined)
		}
		log.Warn("could not join yet", "server", s.address.Host, "error", err, "retry", wait)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}
