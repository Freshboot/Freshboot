package helper

import (
	"encoding/binary"
	"encoding/json/jsontext"
	"fmt"
	"io"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Kinds of messages. Every request has its own stream. It starts with one
// KindRequest from the host and ends with one KindResult or KindError.
const (
	KindRequest = 1 // JSON, Request
	KindResult  = 2 // JSON
	KindError   = 3 // JSON, protocol.Error
	KindItem    = 4 // JSON, one of many answers
	KindData    = 5 // content of a file, input or output
	KindStderr  = 6
	KindEnd     = 7 // no more KindData from this side
	KindResize  = 8 // JSON, TerminalSize
)

const (
	// MaxMessage is the largest JSON message.
	MaxMessage = 4 << 20
	// MaxData is the largest piece of a file or an output.
	MaxData = 64 << 10
	// MaxClipboard is how much text goes through the clipboard, in bytes.
	MaxClipboard = 1 << 20
	// MaxTyped is how much text is typed at once, in bytes.
	MaxTyped = 16 << 10
	// MaxUpdate is the largest helper program.
	MaxUpdate = 64 << 20
	// MaxLogText is how much of one log entry is kept, in bytes.
	MaxLogText = 64 << 10
	// MaxFiles is how many files of a folder are listed.
	MaxFiles = 5000
	// MaxApps is how many installed things are listed.
	MaxApps = 5000
)

// WriteMessage sends one message with a single write.
func WriteMessage(to io.Writer, kind byte, payload []byte) error {
	if len(payload) > limit(kind) {
		return protocol.Errorf(protocol.CodeTooLarge, "This is too much for one message")
	}
	message := make([]byte, 5, 5+len(payload))
	message[0] = kind
	binary.BigEndian.PutUint32(message[1:], uint32(len(payload)))
	_, err := to.Write(append(message, payload...))
	return err
}

// WriteJSON sends a value as one message.
func WriteJSON(to io.Writer, kind byte, value any) error {
	payload, err := protocol.Encode(value)
	if err != nil {
		return err
	}
	return WriteMessage(to, kind, payload)
}

// ReadMessage reads one message. The other side is not trusted: a size over the
// limit or an unknown kind is an error, and the stream can't be used after it.
func ReadMessage(from io.Reader) (kind byte, payload []byte, err error) {
	var head [5]byte
	if _, err := io.ReadFull(from, head[:]); err != nil {
		return 0, nil, err
	}
	kind = head[0]
	size := binary.BigEndian.Uint32(head[1:])
	if int64(size) > int64(limit(kind)) {
		return 0, nil, fmt.Errorf("message of kind %d with %d bytes is not allowed", kind, size)
	}
	payload = make([]byte, size)
	if _, err := io.ReadFull(from, payload); err != nil {
		return 0, nil, io.ErrUnexpectedEOF
	}
	return kind, payload, nil
}

func limit(kind byte) int {
	switch kind {
	case KindRequest, KindResult, KindItem:
		return MaxMessage
	case KindError, KindResize:
		return 16 << 10
	case KindData, KindStderr:
		return MaxData
	case KindEnd:
		return 0
	}
	return -1
}

// Request asks the helper for something.
type Request struct {
	Method string `json:"method"`
	// TimeoutMs stops the work inside the machine too. 0 means no limit.
	TimeoutMs int64          `json:"timeoutMs,omitzero"`
	Params    jsontext.Value `json:"params,omitzero"`
}

// Methods of the helper.
const (
	MethodFacts        = "facts"
	MethodIdentity     = "identity"
	MethodPutFile      = "put_file"
	MethodGetFile      = "get_file"
	MethodListFiles    = "list_files"
	MethodRun          = "run"
	MethodOpen         = "open"
	MethodWindows      = "windows"
	MethodWatchWindows = "watch_windows"
	MethodProcesses    = "processes"
	MethodWatch        = "watch"
	MethodClipboard    = "clipboard"
	MethodSetClipboard = "set_clipboard"
	MethodType         = "type"
	MethodElements     = "elements"
	MethodScreenSize   = "screen_size"
	MethodLogs         = "logs"
	MethodUpdate       = "update"
	MethodInventory    = "inventory"
	MethodApps         = "apps"
)

// FileParams describes a file that follows as data.
type FileParams struct {
	Name   string `json:"name,omitzero"`
	Folder string `json:"folder,omitzero"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// PathParams names something in the machine.
type PathParams struct {
	Path string `json:"path"`
}

// RunParams is a Command without its streams.
type RunParams struct {
	Line     string        `json:"line"`
	As       string        `json:"as"`
	Direct   bool          `json:"direct,omitzero"`
	Stdin    bool          `json:"stdin"`
	Terminal *TerminalSize `json:"terminal,omitzero"`
}

// ExitResult is how a command ended.
type ExitResult struct {
	ExitCode int `json:"exitCode"`
}

// OpenParams opens something.
type OpenParams struct {
	Target    protocol.LaunchTarget `json:"target"`
	Arguments []string              `json:"arguments"`
}

// ProcessParams names a process.
type ProcessParams struct {
	Process int `json:"process"`
}

// WindowsResult lists windows.
type WindowsResult struct {
	Windows []Window `json:"windows"`
}

// ProcessesResult lists processes.
type ProcessesResult struct {
	Processes []Process `json:"processes"`
}

// AppsResult lists what is installed.
type AppsResult struct {
	Apps []App `json:"apps"`
}

// TextParams is text for or from the clipboard.
type TextParams struct {
	Text string `json:"text"`
}

// LogsParams asks for logs.
type LogsParams struct {
	Since int64 `json:"since"` // Unix milliseconds
}

// Clean makes text from a system safe to send and to show: valid, without
// control characters other than tab and new line, and not longer than most
// bytes.
func Clean(text string, most int) string {
	if len(text) > most {
		text = text[:most]
		for len(text) > 0 {
			if last, size := utf8.DecodeLastRuneInString(text); last != utf8.RuneError || size != 1 {
				break
			}
			text = text[:len(text)-1]
		}
	}
	return strings.Map(func(char rune) rune {
		if char == '\n' || char == '\t' {
			return char
		}
		if unicode.IsControl(char) {
			return -1
		}
		return char
	}, strings.ToValidUTF8(text, "\uFFFD"))
}
