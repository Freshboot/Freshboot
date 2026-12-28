package screen_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"reflect"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/math/fixed"

	"github.com/pion/opus"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/screen/screentest"
)

var (
	tiles = protocol.ViewerControl{Modes: []string{protocol.ModeTiles}, MaxFPS: 30, Audio: true}
	video = protocol.ViewerControl{Modes: []string{protocol.ModeVideo, protocol.ModeTiles}, MaxFPS: 30, Audio: true}
)

func begin(t testing.TB, options screen.Options) (*screentest.Source, *screen.Session) {
	t.Helper()
	if options.FFmpeg == "" {
		options.FFmpeg = os.Getenv("FRESHBOOT_FFMPEG")
	}
	source := &screentest.Source{}
	session, err := screen.New(source, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := session.Close(); err != nil {
			t.Error(err)
		}
	})
	return source, session
}

// film is a second of a clip that was drawn before, since drawing takes long.
func film(size image.Point) []*image.RGBA {
	pictures := make([]*image.RGBA, 30)
	var work sync.WaitGroup
	for number := range pictures {
		work.Go(func() { pictures[number] = screentest.Clip(number, size) })
	}
	work.Wait()
	return pictures
}

// play shows pictures again and again, 30 a second, and gives the last one. Like
// a real player it leaves some out when the computer is too slow.
func play(source *screentest.Source, pictures []*image.RGBA, length time.Duration) *image.RGBA {
	const each = time.Second / 30
	began := time.Now()
	var last *image.RGBA
	for number := 0; number < int(length/each); number = max(number+1, int(time.Since(began)/each)) {
		time.Sleep(time.Until(began.Add(time.Duration(number) * each)))
		last = pictures[number%len(pictures)]
		source.Show(last)
	}
	time.Sleep(time.Until(began.Add(length)))
	return last
}

// large is a size that is halved with the race detector. That makes work with
// pixels about ten times slower, and then nothing could keep up.
func large(width, height int) image.Point {
	if info, ok := debug.ReadBuildInfo(); ok && slices.Contains(info.Settings, debug.BuildSetting{Key: "-race", Value: "true"}) {
		// An odd size stays odd.
		return image.Pt(width/2|width&1, height/2|height&1)
	}
	return image.Pt(width, height)
}

// page is black text on white.
func page(size image.Point, line int) *image.RGBA {
	out := image.NewRGBA(image.Rectangle{Max: size})
	draw.Draw(out, out.Rect, image.White, image.Point{}, draw.Src)
	pen := font.Drawer{Dst: out, Src: image.NewUniform(color.RGBA{0x20, 0x20, 0x20, 0xff}), Face: basicfont.Face7x13}
	for y := 13; y < size.Y; y += 14 {
		line++
		pen.Dot = fixed.P(4, y)
		pen.DrawString(strings.Repeat(string(rune('A'+line%26))+" quick brown fox jumps over the lazy dog, ", 1+line%4))
	}
	return out
}

func TestPictureIsExactAfterMoving(t *testing.T) {
	for name, one := range map[string]struct {
		want protocol.ViewerControl
		size image.Point
	}{
		"tiles":          {tiles, large(1280, 800)},
		"tiles odd size": {tiles, large(1001, 603)},
		"video":          {video, large(1280, 800)},
		"video odd size": {video, large(1001, 603)},
	} {
		t.Run(name, func(t *testing.T) {
			needFFmpeg(t)
			pictures := film(one.size)
			source, session := begin(t, screen.Options{})
			b := join(t, session, one.want)
			last := play(source, pictures, 2*time.Second)
			stopped := screen.Now()
			b.wait("an exact picture", exactSince(stopped))
			if took := screen.Now() - stopped; took > time.Second {
				t.Errorf("the picture was exact after %v", took)
			}
			if problem := different(b.draw(), last); problem != "" {
				t.Error(problem)
			}
			units := count(b.got(), protocol.FrameVideo)
			if isVideo := one.want.Modes[0] == protocol.ModeVideo; isVideo != (units > 0) {
				t.Errorf("%d pictures of video", units)
			} else if isVideo && units < 30 {
				t.Errorf("only %d pictures of video in 2 seconds", units)
			}
		})
	}
}

func TestTextNextToAVideoStaysSharp(t *testing.T) {
	needFFmpeg(t)
	source, session := begin(t, screen.Options{})
	size, inner := large(1280, 800), large(1024, 640)
	text := page(size, 0)
	pictures := film(inner)
	for i, picture := range pictures {
		whole := image.NewRGBA(text.Rect)
		copy(whole.Pix, text.Pix)
		draw.Draw(whole, picture.Rect, picture, image.Point{}, draw.Src)
		pictures[i] = whole
	}
	source.Show(text)
	b := join(t, session, video)
	b.wait("the text", exactSince(0))
	play(source, pictures, 2*time.Second)
	if count(b.got(), protocol.FrameVideo) < 20 {
		t.Fatal("there was no video")
	}
	shown := b.draw()
	for y := range size.Y {
		for x := inner.X; x < size.X; x++ {
			if shown.RGBAAt(x, y) != text.RGBAAt(x, y) {
				t.Fatalf("the text changed at %d, %d", x, y)
			}
		}
	}
}

func TestScrollingText(t *testing.T) {
	source, session := begin(t, screen.Options{})
	b := join(t, session, tiles)
	size := large(1000, 700)
	var before time.Duration
	for line := range 40 {
		before = screen.Now()
		source.Show(page(size, line))
		time.Sleep(20 * time.Millisecond)
	}
	b.wait("an exact picture", exactSince(before))
	if problem := different(b.draw(), page(size, 39)); problem != "" {
		t.Error(problem)
	}
}

func TestJoinInTheMiddleOfAVideo(t *testing.T) {
	needFFmpeg(t)
	pictures := film(large(1280, 800))
	source, session := begin(t, screen.Options{})
	first := join(t, session, video)
	var second *browser
	joined := time.AfterFunc(1500*time.Millisecond, func() { second = join(t, session, video) })
	defer joined.Stop()
	last := play(source, pictures, 3500*time.Millisecond)
	stopped := screen.Now()
	for name, b := range map[string]*browser{"first": first, "second": second} {
		b.wait("an exact picture", exactSince(stopped))
		if problem := different(b.draw(), last); problem != "" {
			t.Errorf("%s viewer: %s", name, problem)
		}
		if pictures := count(b.got(), protocol.FrameVideo); pictures < 20 {
			t.Errorf("%s viewer: only %d pictures of video", name, pictures)
		}
	}
}

func TestSlowViewers(t *testing.T) {
	needFFmpeg(t)
	pictures := film(large(640, 480))
	source, session := begin(t, screen.Options{})
	fast := join(t, session, video)
	slow := join(t, session, video, func(b *browser) { b.delay = 150 * time.Millisecond })
	slowTiles := join(t, session, tiles, func(b *browser) { b.delay = 150 * time.Millisecond })
	deaf := join(t, session, tiles, func(b *browser) { b.deaf = true })
	last := play(source, pictures, 3*time.Second)
	stopped := screen.Now()
	if got := count(deaf.got(), protocol.FrameTiles); got > 4 {
		t.Errorf("a viewer that said nothing got %d pictures", got)
	}
	if got := count(fast.got(), protocol.FrameVideo); got < 45 {
		t.Errorf("slow viewers slowed the fast one to %d pictures", got)
	}
	for name, b := range map[string]*browser{"video": slow, "tiles": slowTiles} {
		b.wait("an exact picture", exactSince(stopped))
		if problem := different(b.draw(), last); problem != "" {
			t.Errorf("slow %s: %s", name, problem)
		}
	}
	for _, f := range slowTiles.got() {
		if late := f.arrived - f.at; f.kind == protocol.FrameTiles && late > time.Second {
			t.Errorf("a slow viewer got a picture that was %v old", late)
		}
	}
}

func TestSmallPicture(t *testing.T) {
	source, session := begin(t, screen.Options{})
	source.Show(screentest.Clip(1, image.Pt(1280, 800)))
	want := tiles
	want.MaxWidth = 320
	b := join(t, session, want)
	b.wait("the first picture", exactSince(0))
	big := screentest.Clip(9, image.Pt(1280, 800))
	before := screen.Now()
	source.Show(big)
	b.wait("the second picture", exactSince(before))
	got := b.draw()
	if got.Rect != image.Rect(0, 0, 320, 200) {
		t.Fatalf("the picture is %v", got.Rect)
	}
	for y := range 200 {
		for x := range 320 {
			sum := 0
			for i := range 16 {
				sum += int(big.RGBAAt(x*4+i%4, y*4+i/4).G)
			}
			if int(got.RGBAAt(x, y).G) != sum/16 {
				t.Fatalf("%d, %d is not the average", x, y)
			}
		}
	}
}

func TestVideoThatDoesNotWork(t *testing.T) {
	source, session := begin(t, screen.Options{FFmpeg: "false"})
	b := join(t, session, video)
	last := play(source, film(image.Pt(320, 240)), time.Second)
	b.wait("an exact picture", exactSince(screen.Now()))
	if problem := different(b.draw(), last); problem != "" {
		t.Error(problem)
	}
	mode := ""
	for _, f := range b.got() {
		if f.extra["type"] == "mode" {
			mode, _ = f.extra["mode"].(string)
		}
	}
	if mode != protocol.ModeTiles {
		t.Errorf("the mode is %q", mode)
	}
}

// inputs collects what reaches a machine.
type inputs struct {
	mu  sync.Mutex
	all []any
}

func (i *inputs) take(event any) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.all = append(i.all, event)
}

func (i *inputs) wait(t *testing.T, want ...any) {
	t.Helper()
	for range 200 {
		i.mu.Lock()
		done := reflect.DeepEqual(i.all, want)
		i.mu.Unlock()
		if done {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	t.Fatalf("the machine got %+v, want %+v", i.all, want)
}

func TestKeysAreReleased(t *testing.T) {
	source, session := begin(t, screen.Options{})
	got := &inputs{}
	source.OnInput = got.take
	source.Show(page(image.Pt(320, 240), 0))
	b := join(t, session, tiles)
	// Shift down, C down, the left button down.
	b.send <- []byte{protocol.FrameInput, 1, 1, 0, 42}
	b.send <- []byte{protocol.FrameInput, 1, 1, 0, 46}
	b.send <- []byte{protocol.FrameInput, 2, 0, 9, 0, 8, 1}
	held := []any{
		protocol.KeyInput{Code: 42, Down: true}, protocol.KeyInput{Code: 46, Down: true},
		protocol.PointerInput{X: 9, Y: 8, Buttons: 1},
	}
	free := []any{protocol.KeyInput{Code: 46}, protocol.KeyInput{Code: 42}, protocol.PointerInput{X: 9, Y: 8}}
	got.wait(t, held...)
	b.leave()
	want := append(slices.Clone(held), free...)
	got.wait(t, want...)

	// Someone else takes over.
	first, second := join(t, session, tiles), join(t, session, tiles)
	first.send <- []byte{protocol.FrameInput, 1, 1, 0, 42}
	want = append(want, protocol.KeyInput{Code: 42, Down: true})
	got.wait(t, want...)
	second.send <- []byte{protocol.FrameInput, 1, 1, 0, 30}
	want = append(want, protocol.KeyInput{Code: 42}, protocol.KeyInput{Code: 30, Down: true})
	got.wait(t, want...)
	// The first one held nothing any more.
	first.leave()
	if err := <-first.served; !errors.Is(err, context.Canceled) {
		t.Error(err)
	}
	if err := session.Input(protocol.ReleaseInput{}); err != nil {
		t.Error(err)
	}
	got.wait(t, append(want, protocol.KeyInput{Code: 30})...)
}

func TestSoundWithoutSilence(t *testing.T) {
	source, session := begin(t, screen.Options{})
	source.Show(page(image.Pt(320, 240), 0))
	b := join(t, session, tiles)
	b.wait("a picture", exactSince(0))
	const piece = 10 * time.Millisecond
	at := screen.Now()
	from := at
	for i := range 200 {
		samples := make([]int16, 960)
		if i >= 50 && i < 100 {
			samples = screentest.Tone(at, piece)
		}
		source.Tell(func(to screen.Listener) { to.Audio(at, samples) })
		at += piece
		time.Sleep(time.Millisecond)
	}
	b.wait("sound", func(frames []frame) bool { return count(frames, protocol.FrameAudio) >= 35 })
	decoder, err := opus.NewDecoderWithOutput(48000, 2)
	if err != nil {
		t.Fatal(err)
	}
	var start, end time.Duration
	for _, f := range b.got() {
		if f.kind != protocol.FrameAudio {
			continue
		}
		var samples [1920]int16
		if _, err := decoder.DecodeToInt16(f.data, samples[:]); err != nil {
			t.Fatal(err)
		}
		if slices.Max(samples[:]) > 4000 {
			if start == 0 {
				start = f.at - from
			}
			end = f.at - from
		}
	}
	if start < 480*time.Millisecond || start > 520*time.Millisecond || end < 960*time.Millisecond || end > 1010*time.Millisecond {
		t.Errorf("the tone went from %v to %v", start, end)
	}
	if got := count(b.got(), protocol.FrameAudio); got > 40 {
		t.Errorf("%d packets for half a second of sound", got)
	}
}

func TestScreenshot(t *testing.T) {
	source, session := begin(t, screen.Options{})
	picture := screentest.Clip(3, image.Pt(801, 601))
	go source.Show(picture)
	data, err := session.Screenshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	got := image.NewRGBA(decoded.Bounds())
	draw.Draw(got, got.Rect, decoded, image.Point{}, draw.Src)
	if problem := different(got, picture); problem != "" {
		t.Error(problem)
	}
}

func TestPainted(t *testing.T) {
	source, session := begin(t, screen.Options{})
	picture := page(image.Pt(1280, 800), 0)
	source.Show(picture)
	start, _ := session.Painted()
	if start < 0.99 {
		t.Errorf("a whole picture counts as %.2f", start)
	}
	// Counted says if the change was a big one.
	change := func(area image.Rectangle) (painted float64, counted bool) {
		next := image.NewRGBA(picture.Rect)
		copy(next.Pix, picture.Pix)
		draw.Draw(next, area, image.Black, image.Point{}, draw.Src)
		picture = next
		time.Sleep(time.Millisecond)
		began := time.Now()
		source.Show(next)
		painted, quiet := session.Painted()
		return painted, quiet <= time.Since(began)
	}
	small, counted := change(image.Rect(2, 2, 4, 20))
	if small-start > 0.01 || counted {
		t.Errorf("a cursor counts as %.3f, as a big change %t", small-start, counted)
	}
	if window, counted := change(image.Rect(300, 200, 900, 600)); window-small < 0.2 || !counted {
		t.Errorf("a window counts as %.3f, as a big change %t", window-small, counted)
	}
}

// redFirst gives pictures the way Android does.
type redFirst struct {
	*screentest.Source
	picture *image.RGBA
}

func (r redFirst) Listen(listener screen.Listener) error {
	size := r.picture.Rect.Size()
	listener.Size(size.X, size.Y, 0)
	listener.Update(screen.Picture{
		Pixels: r.picture.Pix, Stride: r.picture.Stride, Width: size.X, Height: size.Y, RedFirst: true,
	}, []image.Rectangle{r.picture.Rect})
	return nil
}

func TestRedFirst(t *testing.T) {
	picture := screentest.Clip(3, image.Pt(321, 201))
	session, err := screen.New(redFirst{&screentest.Source{}, picture}, screen.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = session.Close() }()
	data, err := session.Screenshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	got := image.NewRGBA(decoded.Bounds())
	draw.Draw(got, got.Rect, decoded, image.Point{}, draw.Src)
	if problem := different(got, picture); problem != "" {
		t.Error(problem)
	}
}

func TestClosedScreen(t *testing.T) {
	source, session := begin(t, screen.Options{})
	source.Show(page(image.Pt(320, 240), 0))
	b := join(t, session, tiles)
	b.wait("a picture", exactSince(0))
	if err := session.Close(); err != nil {
		t.Error(err)
	}
	b.wait("the end", func(frames []frame) bool { return frames[len(frames)-1].extra["type"] == "ended" })
	if err := <-b.served; err != nil && !errors.Is(err, context.Canceled) {
		t.Error(err)
	}
	if _, err := session.Record(t.TempDir()+"/late.mp4", screen.Limits{}); !errors.Is(err, screen.ErrClosed) {
		t.Errorf("a closed screen records: %v", err)
	}
}
