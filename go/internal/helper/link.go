package helper

import (
	"bytes"
	"io"
	"time"

	"github.com/hashicorp/yamux"
)

// The serial port is one endless stream of bytes that is older than any
// connection: a copy wakes up in the middle of whatever the saved machine was
// sending. So data never contains escapeByte alone, and a mark, which is
// escapeByte and a kind, can be found at any place in the stream. After a mark
// everything before it is forgotten.
const (
	// escapeByte can't be in text and is rare in files.
	escapeByte = 0xF7

	escapedData = 0x01
	// MarkHello starts a new connection, from the host. An id follows.
	MarkHello = 0x02
	// MarkReply answers it with the same id.
	MarkReply = 0x03
)

// MarkIDSize is the length of the id after a mark. It is written as hex, so
// it never has the escape byte in it.
const MarkIDSize = 32

// Mark builds a mark.
func Mark(kind byte, id string) []byte {
	return append([]byte{escapeByte, kind}, id...)
}

// Escape appends data in the form that goes over the port.
func Escape(into, data []byte) []byte {
	for {
		at := bytes.IndexByte(data, escapeByte)
		if at < 0 {
			return append(into, data...)
		}
		into = append(into, data[:at]...)
		into = append(into, escapeByte, escapedData)
		data = data[at+1:]
	}
}

// Decoder takes apart what comes from the port. The zero value is ready.
type Decoder struct {
	escaped bool
	mark    byte
	id      []byte
}

// Feed gives data and marks in the order they came. The data is only valid
// during the call, and chunk is overwritten.
func (d *Decoder) Feed(chunk []byte, data func([]byte), mark func(kind byte, id string)) {
	// Decoding never makes data longer, so it can stay in the same place.
	out := chunk[:0]
	flush := func() {
		if len(out) > 0 {
			data(out)
			out = out[len(out):]
		}
	}
	for len(chunk) > 0 {
		switch {
		case d.escaped:
			kind := chunk[0]
			chunk = chunk[1:]
			switch kind {
			case escapeByte:
				// The one before was cut. This one starts something new.
				continue
			case escapedData:
				out = append(out, escapeByte)
			case MarkHello, MarkReply:
				d.mark, d.id = kind, d.id[:0]
			}
			d.escaped = false
		case d.mark != 0:
			char := chunk[0]
			if !isHex(char) {
				// Cut in the middle. Look at this byte again as normal data.
				d.mark = 0
				continue
			}
			chunk = chunk[1:]
			d.id = append(d.id, char)
			if len(d.id) == MarkIDSize {
				flush()
				mark(d.mark, string(d.id))
				d.mark = 0
			}
		default:
			at := bytes.IndexByte(chunk, escapeByte)
			if at < 0 {
				out = append(out, chunk...)
				chunk = nil
				continue
			}
			out = append(out, chunk[:at]...)
			chunk = chunk[at+1:]
			d.escaped = true
		}
	}
	flush()
}

func isHex(char byte) bool {
	return char >= '0' && char <= '9' || char >= 'a' && char <= 'f'
}

// MuxConfig is how both sides run many requests over one port, so a big file
// never blocks a small question.
func MuxConfig() *yamux.Config {
	config := yamux.DefaultConfig()
	// A stopped clock in a saved machine must not look like a dead partner.
	config.EnableKeepAlive = false
	config.ConnectionWriteTimeout = 30 * time.Second
	config.StreamOpenTimeout = 0
	config.StreamCloseTimeout = 10 * time.Second
	config.MaxStreamWindowSize = 1 << 20
	config.LogOutput = io.Discard
	return config
}
