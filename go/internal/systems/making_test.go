//go:build linux

package systems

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
)

type told struct{ all []string }

func (w *told) Progress(now protocol.BuildProgress) { w.all = append(w.all, now.Message) }
func (*told) Screen(screen.Source)                  {}

func TestLines(t *testing.T) {
	var log bytes.Buffer
	seen := &told{}
	lines := &Lines{Job: &Job{Log: &log, watch: seen}}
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
	if lines.Last != "last words" {
		t.Errorf("the last line is %q", lines.Last)
	}
	if text := log.String(); !strings.HasPrefix(text, "first\n") || strings.ContainsAny(text, "\x1b\r") || len(text) > 6000 {
		t.Errorf("the log is %q", text)
	}
}

func TestMarks(t *testing.T) {
	var log bytes.Buffer
	job := &Job{Log: &log, watch: &told{}}
	lines := &Lines{Job: job}
	for _, line := range []string{"::version 26H2 (build 26300.9457)", "::expires 2027-03-27T12:00:00Z", "::expires soon"} {
		_, _ = lines.Write([]byte(line + "\r\n"))
		if job.Made.Version != "26H2 (build 26300.9457)" {
			t.Errorf("the version is %q", job.Made.Version)
		}
		if strings.HasPrefix(line, "::expires 2") && job.Made.ExpiresAt.Year() != 2027 {
			t.Errorf("it ends at %s", job.Made.ExpiresAt)
		}
	}
}

func TestDrawn(t *testing.T) {
	picture := image.NewGray(image.Rect(0, 0, 100, 100))
	encode := func() []byte {
		var out bytes.Buffer
		if err := png.Encode(&out, picture); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}
	if Drawn(encode()) == nil {
		t.Error("a black screen is fine")
	}
	for i := range 100 {
		picture.SetGray(i, 0, color.Gray{Y: uint8(i)})
	}
	if err := Drawn(encode()); err != nil {
		t.Error(err)
	}
}
