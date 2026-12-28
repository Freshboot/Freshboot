// Package protocol is what the server and a host say to each other, version 1.
//
// The TypeScript side is src/types/host-protocol.ts and
// src/types/screen-protocol.ts. The files in protocol/ hold both sides
// together, and the tests here read every one of them. ARCHITECTURE.md explains
// the protocol in plain words.
//
// A field that may be missing is marked omitzero. A pointer means zero and
// missing are different things.
package protocol

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const (
	// Version is the newest protocol version this program speaks.
	Version = 1
	// Oldest is the oldest one it still works with.
	Oldest = 1
	// MaxControlMessage is the largest message on the control socket, in bytes.
	MaxControlMessage = 4 << 20
)

// Paths on the server that a host uses.
const (
	ControlPath = "/host/v1/control"
	StreamPath  = "/host/v1/stream/"
	FilesPath   = "/host/v1/files/"
)

var (
	idPattern     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	systemPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{0,63}$`)
)

// ID names a machine, an artifact, a request or a host. One that was read from
// a message is safe to use as a file name.
type ID string

// UnmarshalText refuses anything that is not a plain id.
func (id *ID) UnmarshalText(text []byte) error {
	if !idPattern.Match(text) {
		return fmt.Errorf("%q is not an id", text)
	}
	*id = ID(text)
	return nil
}

// SystemID names a system, like debian-13. Safe to use as a file name.
type SystemID string

// UnmarshalText refuses anything that is not a system id.
func (id *SystemID) UnmarshalText(text []byte) error {
	if !systemPattern.Match(text) {
		return fmt.Errorf("%q is not a system id", text)
	}
	*id = SystemID(text)
	return nil
}

// Now is the current time the way it is sent: UTC, in whole milliseconds.
func Now() time.Time {
	return time.Now().UTC().Truncate(time.Millisecond)
}

// Kinds of envelopes.
const (
	TypeRequest  = "request"
	TypeResponse = "response"
	TypeEvent    = "event"
)

// Envelope is one message on the control socket.
type Envelope struct {
	Type   string         `json:"type"`
	ID     ID             `json:"id,omitzero"`
	Method string         `json:"method,omitzero"`
	Params jsontext.Value `json:"params,omitzero"`
	Result jsontext.Value `json:"result,omitzero"`
	Error  *Error         `json:"error,omitzero"`
	Event  string         `json:"event,omitzero"`
	Data   jsontext.Value `json:"data,omitzero"`
}

// Error codes both sides use for the same thing. The list is open.
const (
	CodeBadRequest    = "bad_request"
	CodeUnauthorized  = "unauthorized"
	CodeNotFound      = "not_found"
	CodeConflict      = "conflict"
	CodeTooLarge      = "too_large"
	CodeUnknownMethod = "unknown_method"
	CodeNotSupported  = "not_supported"
	CodeNotReady      = "not_ready"
	CodeNoRoom        = "no_room"
	CodeTimedOut      = "timed_out"
	CodeCancelled     = "cancelled"
	CodeInternal      = "internal"
)

// Error is a problem with a code for programs and a sentence for people.
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// Details are the lines of a log that say the most about it, at most
	// MaxDetails.
	Details []string `json:"details,omitzero"`
}

// MaxDetails is how many lines an Error or a State has at most, and
// MaxDetail how long one of them is.
const (
	MaxDetails = 20
	MaxDetail  = 1000
)

func (e *Error) Error() string { return e.Message }

// Errorf makes an Error with a formatted message.
func Errorf(code, format string, args ...any) *Error {
	return &Error{Code: code, Message: short(fmt.Sprintf(format, args...))}
}

// maxMessage is how long a message can be. The server refuses a longer one.
const maxMessage = 2000

// short keeps the start and the end of a long message. The output of a program
// can be in it, and what went wrong is mostly its last line.
func short(text string) string {
	text = strings.ToValidUTF8(text, "\uFFFD")
	if len(text) <= maxMessage {
		return text
	}
	const middle = "\n...\n"
	half := (maxMessage - len(middle)) / 2
	return strings.ToValidUTF8(text[:half], "") + middle + strings.ToValidUTF8(text[len(text)-half:], "")
}

// AsError gives the Error in err. One without a code becomes "internal".
func AsError(err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	return &Error{Code: CodeInternal, Message: short(err.Error())}
}

// Encode writes a value the way it goes over the wire.
func Encode(value any) (jsontext.Value, error) {
	return json.Marshal(value)
}

// Decode reads a value from the wire. Fields it does not know are ignored.
func Decode(data []byte, into any) error {
	return json.Unmarshal(data, into)
}
