package host

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"

	"github.com/coder/websocket"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// ServeStream fills one stream until it is done or ctx ends.
type ServeStream func(ctx context.Context, stream *Stream) error

// Stream is one connection to /host/v1/stream. It is a screen.Viewer.
//
// A screen only uses binary messages. A terminal, file or artifact has its data
// in binary messages and says everything else in text messages with JSON.
type Stream struct {
	conn *websocket.Conn
}

// Receive waits for the next binary message.
func (s *Stream) Receive(ctx context.Context) ([]byte, error) {
	for {
		text, data, err := s.ReceiveAny(ctx)
		if err != nil || !text {
			return data, err
		}
	}
}

// ReceiveAny waits for the next message and says whether it is text.
func (s *Stream) ReceiveAny(ctx context.Context) (text bool, data []byte, err error) {
	kind, data, err := s.conn.Read(ctx)
	return kind == websocket.MessageText, data, err
}

// Send sends one binary message.
func (s *Stream) Send(ctx context.Context, data []byte) error {
	return s.conn.Write(ctx, websocket.MessageBinary, data)
}

// SendJSON sends one text message.
func (s *Stream) SendJSON(ctx context.Context, value any) error {
	data, err := protocol.Encode(value)
	if err != nil {
		return err
	}
	return s.conn.Write(ctx, websocket.MessageText, data)
}

// SendFile sends a whole file in pieces, then its size and hash.
func (s *Stream) SendFile(ctx context.Context, content io.Reader) error {
	hash := sha256.New()
	var size int64
	buffer := make([]byte, 64<<10)
	for {
		n, err := io.ReadFull(content, buffer)
		if n > 0 {
			hash.Write(buffer[:n])
			size += int64(n)
			if err := s.Send(ctx, buffer[:n]); err != nil {
				return err
			}
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return s.SendJSON(ctx, protocol.FileEnd{Type: "end", Size: size, SHA256: hex.EncodeToString(hash.Sum(nil))})
		}
		if err != nil {
			return err
		}
	}
}
