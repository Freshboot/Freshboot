package host

import (
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Output keeps the start of what a command writes.
type Output struct {
	text []byte
	// Cut says that there was more.
	Cut bool
}

// Write implements io.Writer. It never fails.
func (o *Output) Write(p []byte) (int, error) {
	room := min(len(p), protocol.MaxExecOutput-len(o.text))
	o.text = append(o.text, p[:room]...)
	o.Cut = o.Cut || room < len(p)
	return len(p), nil
}

// String gives valid text that is not longer than the bytes were.
func (o *Output) String() string { return strings.ToValidUTF8(string(o.text), "?") }
