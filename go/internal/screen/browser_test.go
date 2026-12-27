package screen_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json/v2"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"os/exec"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// frame is one message to a browser, split up.
type frame struct {
	kind     byte
	sequence uint32
	at       time.Duration
	arrived  time.Duration

	exact, more bool
	tiles       []protocol.Tile

	key   bool
	area  image.Rectangle
	data  []byte
	size  image.Point
	extra map[string]any
}

func parse(data []byte) frame {
	f := frame{kind: data[0], arrived: screen.Now()}
	number := func(at int) int { return int(binary.BigEndian.Uint16(data[at:])) }
	stamp := func(at int) time.Duration {
		return time.Duration(binary.BigEndian.Uint64(data[at:])) * time.Microsecond
	}
	switch f.kind {
	case protocol.FrameTiles:
		f.sequence, f.at = binary.BigEndian.Uint32(data[1:]), stamp(5)
		f.exact, f.more = data[13]&1 != 0, data[13]&2 != 0
		rest := data[16:]
		for range number(14) {
			length := int(binary.BigEndian.Uint32(rest[9:]))
			f.tiles = append(f.tiles, protocol.Tile{
				X: binary.BigEndian.Uint16(rest), Y: binary.BigEndian.Uint16(rest[2:]),
				Width: binary.BigEndian.Uint16(rest[4:]), Height: binary.BigEndian.Uint16(rest[6:]),
				Format: rest[8], Data: rest[13 : 13+length],
			})
			rest = rest[13+length:]
		}
	case protocol.FrameVideo:
		f.sequence, f.at, f.key = binary.BigEndian.Uint32(data[1:]), stamp(5), data[13]&1 != 0
		f.area = image.Rect(0, 0, number(18), number(20)).Add(image.Pt(number(14), number(16)))
		f.data = data[22:]
	case protocol.FrameAudio:
		f.at, f.data = stamp(1), data[9:]
	case protocol.FrameSize:
		f.size = image.Pt(number(5), number(7))
	case protocol.FrameControl:
		_ = json.Unmarshal(data[1:], &f.extra)
	}
	return f
}

// browser is a viewer that keeps everything and can draw it.
type browser struct {
	t    testing.TB
	send chan []byte
	left chan struct{}
	once sync.Once
	// delay is how long it takes for each message.
	delay time.Duration
	// deaf means it never says what it has seen.
	deaf bool

	mu     sync.Mutex
	frames []frame
	news   chan struct{}
	served chan error
}

func join(t testing.TB, session *screen.Session, want protocol.ViewerControl, with ...func(*browser)) *browser {
	b := &browser{t: t, send: make(chan []byte, 100), left: make(chan struct{}), news: make(chan struct{}), served: make(chan error, 1)}
	for _, change := range with {
		change(b)
	}
	want.Type = "start"
	b.say(want)
	go func() { b.served <- session.Serve(t.Context(), b) }()
	t.Cleanup(b.leave)
	return b
}

func (b *browser) leave() { b.once.Do(func() { close(b.left) }) }

// say sends a control message.
func (b *browser) say(control protocol.ViewerControl) {
	data, err := json.Marshal(control)
	if err != nil {
		b.t.Error(err)
	}
	b.send <- append([]byte{protocol.FrameViewer}, data...)
}

func (b *browser) Receive(ctx context.Context) ([]byte, error) {
	select {
	case data := <-b.send:
		return data, nil
	case <-b.left:
		return nil, context.Canceled
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (b *browser) Send(ctx context.Context, data []byte) error {
	if b.delay > 0 {
		select {
		case <-time.After(b.delay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	f := parse(data)
	b.mu.Lock()
	b.frames = append(b.frames, f)
	close(b.news)
	b.news = make(chan struct{})
	b.mu.Unlock()
	if !b.deaf && !f.more && (f.kind == protocol.FrameTiles || f.kind == protocol.FrameVideo) {
		go b.say(protocol.ViewerControl{Type: "seen", Sequence: f.sequence})
	}
	return nil
}

func (b *browser) got() []frame {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Clone(b.frames)
}

// wait returns when everything that arrived is enough.
func (b *browser) wait(what string, enough func([]frame) bool) {
	b.t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		b.mu.Lock()
		frames, news := b.frames, b.news
		b.mu.Unlock()
		if enough(frames) {
			return
		}
		select {
		case <-news:
		case <-deadline:
			b.t.Fatalf("waited too long for %s, got %d messages", what, len(frames))
		}
	}
}

// exactSince is true once the newest picture is exact and from after a time.
func exactSince(since time.Duration) func([]frame) bool {
	return func(frames []frame) bool {
		for _, f := range slices.Backward(frames) {
			if f.kind == protocol.FrameTiles || f.kind == protocol.FrameVideo {
				return f.exact && !f.more && f.at > since
			}
		}
		return false
	}
}

func count(frames []frame, kind byte) int {
	n := 0
	for _, f := range frames {
		if f.kind == kind {
			n++
		}
	}
	return n
}

// draw does what the page does with every message so far.
func (b *browser) draw() *image.RGBA {
	b.t.Helper()
	frames := b.got()
	var stream []byte
	units := 0
	for _, f := range frames {
		if f.kind == protocol.FrameVideo {
			stream = append(stream, f.data...)
			units++
		}
	}
	var out *image.RGBA
	var video []byte
	for _, f := range frames {
		switch f.kind {
		case protocol.FrameSize:
			if out == nil || out.Rect.Size() != f.size {
				out = image.NewRGBA(image.Rectangle{Max: f.size})
			}
		case protocol.FrameTiles:
			for _, tile := range f.tiles {
				decode := png.Decode
				if tile.Format == protocol.TileJPEG {
					decode = jpeg.Decode
				}
				picture, err := decode(bytes.NewReader(tile.Data))
				if err != nil {
					b.t.Fatal(err)
				}
				at := image.Rect(0, 0, int(tile.Width), int(tile.Height)).Add(image.Pt(int(tile.X), int(tile.Y)))
				if picture.Bounds().Size() != at.Size() || !at.In(out.Rect) {
					b.t.Fatalf("a tile for %v has a picture of %v", at, picture.Bounds())
				}
				draw.Draw(out, at, picture, image.Point{}, draw.Src)
			}
		case protocol.FrameVideo:
			if video == nil {
				video = decodeVideo(b.t, stream, "-f", "h264")
			}
			size := out.Rect.Size()
			wide := size.X + size.X&1
			length := wide * (size.Y + size.Y&1) * 4
			if len(video) < length {
				b.t.Fatalf("the video has fewer pictures than its %d messages", units)
			}
			picture := &image.RGBA{Pix: video[:length], Stride: wide * 4, Rect: image.Rect(0, 0, wide, size.Y)}
			draw.Draw(out, f.area, picture, f.area.Min, draw.Src)
			video = video[length:]
		}
	}
	return out
}

func needFFmpeg(t testing.TB) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("there is no ffmpeg")
	}
}

// decodeVideo gives every picture of a stream as RGBA.
func decodeVideo(t testing.TB, input []byte, format ...string) []byte {
	t.Helper()
	args := append([]string{"-loglevel", "error"}, format...)
	args = append(args, "-i", "pipe:0", "-fps_mode", "passthrough", "-vf", "scale=in_color_matrix=bt709:in_range=tv", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1")
	return ffmpeg(t, input, args...)
}

func ffmpeg(t testing.TB, input []byte, args ...string) []byte {
	t.Helper()
	var out, problems bytes.Buffer
	command := exec.CommandContext(t.Context(), "ffmpeg", args...)
	command.Stdin, command.Stdout, command.Stderr = bytes.NewReader(input), &out, &problems
	if err := command.Run(); err != nil || problems.Len() > 0 {
		t.Fatalf("ffmpeg: %v, %s", err, problems.String())
	}
	return out.Bytes()
}

// different says how far apart two pictures are.
func different(a, b *image.RGBA) string {
	if a == nil || a.Rect != b.Rect {
		return "the size is not the same"
	}
	wrong, worst := 0, 0
	first := image.Pt(-1, -1)
	for at := range a.Pix {
		if off := max(int(a.Pix[at])-int(b.Pix[at]), int(b.Pix[at])-int(a.Pix[at])); off > 0 {
			if wrong == 0 {
				first = image.Pt(at%a.Stride/4, at/a.Stride)
			}
			wrong++
			worst = max(worst, off)
		}
	}
	if wrong == 0 {
		return ""
	}
	return fmt.Sprintf("%d values differ by up to %d, the first at %v", wrong, worst, first)
}

func picturePNG(t testing.TB, picture image.Image) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := png.Encode(&out, picture); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}
