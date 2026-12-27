//go:build linux

package desktop

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"slices"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

type told struct{ all []string }

func (w *told) Progress(now protocol.BuildProgress) { w.all = append(w.all, now.Message) }
func (*told) Screen(screen.Source)                  {}

func TestProgressLines(t *testing.T) {
	var log bytes.Buffer
	seen := &told{}
	lines := &progressLines{job: systems.NewJob(&log, seen)}
	for _, part := range []string{
		"first\n::prog", "ress 10 Installing\n", "Unpacking \x1b[31mred\x1b[0m\r\n::progress many Nothing\n",
		"::progress 20 Set", "ting up\n", strings.Repeat("x", 9000), "\nlast words\n\n",
	} {
		if n, err := lines.Write([]byte(part)); n != len(part) || err != nil {
			t.Fatal(n, err)
		}
	}
	if want := []string{"Installing", "Setting up"}; !slices.Equal(seen.all, want) {
		t.Errorf("people see %q", seen.all)
	}
	if lines.last != "last words" {
		t.Errorf("the last line is %q", lines.last)
	}
	if text := log.String(); !strings.HasPrefix(text, "first\n") || strings.ContainsAny(text, "\x1b\r") || len(text) > 6000 {
		t.Errorf("the log is %q", text)
	}
}

func TestNotBlank(t *testing.T) {
	picture := image.NewGray(image.Rect(0, 0, 100, 100))
	encode := func() []byte {
		var out bytes.Buffer
		if err := png.Encode(&out, picture); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}
	if notBlank(encode()) == nil {
		t.Error("a black screen is fine")
	}
	for i := range 100 {
		picture.SetGray(i, 0, color.Gray{Y: uint8(i)})
	}
	if err := notBlank(encode()); err != nil {
		t.Error(err)
	}
}
