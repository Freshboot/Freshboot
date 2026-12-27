package fake

import (
	"bytes"
	"context"
	_ "embed" // for the beep
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"sync"
	"time"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"

	xdraw "golang.org/x/image/draw"

	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	tileSize = 64
	// settle is how long a picture stands still before it is sent exact.
	settle = 200 * time.Millisecond
	// ahead is how many pictures a viewer may be behind.
	ahead      = 4
	defaultFPS = 15
	shownKeys  = 24
)

// beep is 200 ms of a 440 Hz tone: Opus packets of 20 ms, each after its length
// in two bytes.
//
//go:embed beep.bin
var beep []byte

var typeface = func() *opentype.Font {
	parsed, err := opentype.Parse(goregular.TTF)
	if err != nil {
		panic(err)
	}
	return parsed
}()

var familyColor = map[string]color.RGBA{
	protocol.Windows: {0x0b, 0x4a, 0x8f, 0xff},
	protocol.Linux:   {0x3b, 0x2e, 0x5a, 0xff},
	protocol.Android: {0x1f, 0x5c, 0x3a, 0xff},
}

// display draws the name of the system, a clock, the last keys and the pointer.
type display struct {
	system protocol.System
	first  image.Point
	// used is told about every input, copied about a new clipboard.
	used      func()
	copied    func(string)
	closed    chan struct{}
	closeOnce sync.Once

	mu      sync.Mutex
	size    image.Point
	app     string
	keys    []string
	pointer protocol.PointerInput
	beeps   int
}

func newDisplay(system protocol.System, size protocol.Display, used func(), copied func(string)) *display {
	first := image.Pt(size.Width, size.Height)
	switch system.Form {
	case protocol.Phone:
		first = image.Pt(540, 1200)
	case protocol.Tablet:
		first = image.Pt(1280, 800)
	}
	return &display{system: system, first: first, size: first, used: used, copied: copied, closed: make(chan struct{})}
}

func (d *display) reset() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.size, d.app, d.keys, d.pointer = d.first, "", nil, protocol.PointerInput{}
}

func (d *display) close() { d.closeOnce.Do(func() { close(d.closed) }) }

func (d *display) open(app string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.app = app
}

var keyNames = func() map[uint16]string {
	names := map[uint16]string{}
	for name, code := range protocol.KeyCodes {
		names[code] = name
	}
	return names
}()

// input takes one of the messages a viewer in control may send.
func (d *display) input(event any) {
	d.used()
	d.mu.Lock()
	defer d.mu.Unlock()
	switch event := event.(type) {
	case protocol.KeyInput:
		if event.Down {
			d.typed(keyNames[event.Code])
			if event.Code == protocol.KeyCodes["Enter"] {
				d.beeps++
			}
		}
	case protocol.TextInput:
		for _, char := range event.Text {
			d.typed(string(char))
		}
	case protocol.PointerInput:
		if event.Buttons != 0 && d.pointer.Buttons == 0 {
			d.beeps++
		}
		d.pointer = event
	case protocol.TouchInput:
		if event.Phase == protocol.TouchDown {
			d.beeps++
		}
		d.pointer = protocol.PointerInput{X: event.X, Y: event.Y}
	case protocol.DeviceInput:
		if event.Down {
			d.typed([]string{"back", "home", "recents", "volume up", "volume down", "power", "rotate"}[event.Button-1])
			if event.Button == protocol.DeviceRotate && d.system.Form != protocol.Desktop {
				d.size = image.Pt(d.size.Y, d.size.X)
			}
		}
	case protocol.SetSize:
		if d.system.Form == protocol.Desktop {
			d.size = image.Pt(max(200, min(int(event.Width), 3840)), max(200, min(int(event.Height), 2160)))
		}
	}
}

// typed notes a key. The caller holds the lock.
func (d *display) typed(name string) {
	d.keys = append(d.keys, name)
	d.keys = d.keys[max(0, len(d.keys)-shownKeys):]
}

// picture draws the screen as it is at this moment.
func (d *display) picture() *image.RGBA {
	d.mu.Lock()
	size, app, pointer := d.size, d.app, d.pointer
	keys := ""
	for _, key := range d.keys {
		if len(key) > 3 && key[:3] == "Key" {
			key = key[3:]
		}
		keys += key + " "
	}
	d.mu.Unlock()

	out := image.NewRGBA(image.Rectangle{Max: size})
	draw.Draw(out, out.Bounds(), image.NewUniform(familyColor[d.system.Family]), image.Point{}, draw.Src)
	unit := min(size.X, size.Y) / 20
	write := func(line int, scale float64, text string) {
		write(out, image.Pt(unit, unit*(2+line*2)), float64(unit)*scale, text)
	}
	write(0, 1.6, d.system.Name)
	write(1, 1, time.Now().Format("15:04:05"))
	write(2, 0.7, "Fake machine, nothing here is real")
	write(4, 0.8, "Keys: "+keys)
	if app != "" {
		window := image.Rect(unit, unit*13, size.X-unit, size.Y-unit)
		draw.Draw(out, window, image.White, image.Point{}, draw.Src)
		draw.Draw(out, image.Rect(window.Min.X, window.Min.Y, window.Max.X, window.Min.Y+unit*2), image.NewUniform(color.RGBA{0x35, 0x74, 0xf0, 0xff}), image.Point{}, draw.Src)
		write(6, 0.9, app)
	}
	x, y := int(pointer.X), int(pointer.Y)
	for _, bar := range []image.Rectangle{image.Rect(x-10, y-1, x+11, y+2), image.Rect(x-1, y-10, x+2, y+11)} {
		draw.Draw(out, bar, image.NewUniform(color.RGBA{0xff, 0xc1, 0x07, 0xff}), image.Point{}, draw.Src)
	}
	return out
}

func write(on *image.RGBA, at image.Point, size float64, text string) {
	face, err := opentype.NewFace(typeface, &opentype.FaceOptions{Size: size, DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return
	}
	defer func() { _ = face.Close() }()
	pen := font.Drawer{Dst: on, Src: image.White, Face: face, Dot: fixed.P(at.X, at.Y+int(size))}
	pen.DrawString(text)
}

func (d *display) png() ([]byte, error) {
	var out bytes.Buffer
	err := png.Encode(&out, d.picture())
	return out.Bytes(), err
}

// viewing is what one viewer asked for and has seen.
type viewing struct {
	mu     sync.Mutex
	start  protocol.ViewerControl
	paused bool
	seen   uint32
	whole  bool
	pings  []uint64
}

// read takes messages from a viewer until it leaves.
func (d *display) read(ctx context.Context, stream *host.Stream, v *viewing) error {
	for {
		data, err := stream.Receive(ctx)
		if err != nil {
			return err
		}
		message, err := protocol.ReadViewerFrame(data)
		if err != nil {
			return err
		}
		switch message := message.(type) {
		case nil:
		case protocol.ViewerControl:
			v.mu.Lock()
			switch message.Type {
			case "start":
				v.start, v.paused, v.whole = message, false, true
			case "pause":
				v.paused = true
			case "seen":
				v.seen = max(v.seen, message.Sequence)
			case "key_frame":
				v.whole = true
			case "ping":
				v.pings = append(v.pings[:min(len(v.pings), 10)], message.ID)
			}
			v.mu.Unlock()
		case protocol.SetClipboard:
			d.copied(message.Text)
		default:
			d.input(message)
		}
	}
}

// serve shows the screen to one viewer.
func (d *display) serve(ctx context.Context, stream *host.Stream) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	v := &viewing{paused: true}
	left := make(chan error, 1)
	go func() { left <- d.read(ctx, stream, v) }()

	out := &output{ctx: ctx, stream: stream, started: time.Now()}
	d.mu.Lock()
	out.beeps = d.beeps
	d.mu.Unlock()
	for {
		v.mu.Lock()
		now := viewing{start: v.start, paused: v.paused, seen: v.seen, whole: v.whole, pings: v.pings}
		v.whole, v.pings = false, nil
		v.mu.Unlock()
		if err := d.show(out, &now); err != nil {
			return err
		}
		fps := now.start.MaxFPS
		if fps < 1 || fps > defaultFPS {
			fps = defaultFPS
		}
		timer := time.NewTimer(time.Second / time.Duration(fps))
		select {
		case err := <-left:
			timer.Stop()
			return err
		case <-d.closed:
			timer.Stop()
			return out.control(protocol.ControlEnded{Type: "ended", Code: "closed", Message: "The machine was closed"})
		case <-timer.C:
		}
	}
}

// output is what one viewer already has.
type output struct {
	ctx      context.Context
	stream   *host.Stream
	started  time.Time
	sequence uint32
	last     *image.RGBA
	size     image.Point
	// rough has the tiles that were sent as JPEG since the last exact picture.
	rough     map[image.Point]bool
	changedAt time.Time
	beeps     int
}

func (o *output) clock() uint64 { return uint64(time.Since(o.started).Microseconds()) }

func (o *output) control(value any) error {
	data, err := protocol.EncodeControl(value)
	if err != nil {
		return err
	}
	return o.stream.Send(o.ctx, data)
}

func (d *display) show(o *output, v *viewing) error {
	for _, id := range v.pings {
		if err := o.control(protocol.ControlPong{Type: "pong", ID: id}); err != nil {
			return err
		}
	}
	if v.paused {
		return nil
	}
	if v.whole {
		o.last = nil
		if err := o.control(protocol.ControlMode{Type: "mode", Mode: protocol.ModeTiles, Audio: v.start.Audio}); err != nil {
			return err
		}
		if err := o.stream.Send(o.ctx, arrow); err != nil {
			return err
		}
	}
	d.mu.Lock()
	beeps := d.beeps
	d.mu.Unlock()
	if beeps != o.beeps {
		o.beeps = beeps
		if v.start.Audio {
			if err := o.beep(); err != nil {
				return err
			}
		}
	}
	if o.last != nil && o.sequence-min(o.sequence, v.seen) >= ahead {
		return nil
	}

	picture := d.picture()
	screen := picture.Bounds().Max
	if width := v.start.MaxWidth; width > 0 && width < screen.X {
		small := image.NewRGBA(image.Rect(0, 0, width, max(1, screen.Y*width/screen.X)))
		xdraw.ApproxBiLinear.Scale(small, small.Bounds(), picture, picture.Bounds(), xdraw.Src, nil)
		picture = small
	}
	if o.last == nil || o.size != screen || o.last.Bounds() != picture.Bounds() {
		o.size, o.last, o.rough = screen, nil, map[image.Point]bool{}
		size := protocol.ScreenSize{
			Width: uint16(screen.X), Height: uint16(screen.Y),
			PictureWidth: uint16(picture.Rect.Dx()), PictureHeight: uint16(picture.Rect.Dy()),
			ScalePercent: 100,
		}
		if err := o.stream.Send(o.ctx, size.Encode()); err != nil {
			return err
		}
		return o.tiles(picture, []image.Rectangle{picture.Bounds()}, true)
	}
	if changed := o.changed(picture); len(changed) > 0 {
		o.changedAt = time.Now()
		return o.tiles(picture, changed, false)
	}
	if len(o.rough) > 0 && time.Since(o.changedAt) >= settle {
		var exact []image.Rectangle
		for at := range o.rough {
			exact = append(exact, tileAt(at, picture))
		}
		o.rough = map[image.Point]bool{}
		return o.tiles(picture, exact, true)
	}
	return nil
}

func tileAt(at image.Point, picture *image.RGBA) image.Rectangle {
	return image.Rect(at.X, at.Y, at.X+tileSize, at.Y+tileSize).Intersect(picture.Bounds())
}

// changed finds the tiles that are different from the last picture.
func (o *output) changed(picture *image.RGBA) []image.Rectangle {
	var changed []image.Rectangle
	for y := 0; y < picture.Rect.Max.Y; y += tileSize {
		for x := 0; x < picture.Rect.Max.X; x += tileSize {
			at := image.Pt(x, y)
			area := tileAt(at, picture)
			for row := area.Min.Y; row < area.Max.Y; row++ {
				from, to := picture.PixOffset(area.Min.X, row), picture.PixOffset(area.Max.X, row)
				if !bytes.Equal(picture.Pix[from:to], o.last.Pix[from:to]) {
					changed = append(changed, area)
					o.rough[at] = true
					break
				}
			}
		}
	}
	return changed
}

func (o *output) tiles(picture *image.RGBA, areas []image.Rectangle, exact bool) error {
	o.last = picture
	o.sequence++
	frame := protocol.Tiles{Sequence: o.sequence, Time: o.clock(), Lossless: exact}
	for _, area := range areas {
		var data bytes.Buffer
		var err error
		part, format := picture.SubImage(area), protocol.TileJPEG
		if exact {
			format = protocol.TilePNG
			err = (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(&data, part)
		} else {
			err = jpeg.Encode(&data, part, &jpeg.Options{Quality: 70})
		}
		if err != nil {
			return err
		}
		frame.Tiles = append(frame.Tiles, protocol.Tile{
			X: uint16(area.Min.X), Y: uint16(area.Min.Y),
			Width: uint16(area.Dx()), Height: uint16(area.Dy()),
			Format: format, Data: data.Bytes(),
		})
	}
	return o.stream.Send(o.ctx, frame.Encode())
}

func (o *output) beep() error {
	at := o.clock()
	for rest := beep; len(rest) > 2; {
		length := int(binary.BigEndian.Uint16(rest))
		if len(rest) < 2+length {
			return errors.New("the beep is broken")
		}
		if err := o.stream.Send(o.ctx, protocol.Audio{Time: at, Data: rest[2 : 2+length]}.Encode()); err != nil {
			return err
		}
		at += 20_000
		rest = rest[2+length:]
	}
	return nil
}

// arrow is the message with the look of the pointer.
var arrow = func() []byte {
	const size = 16
	shape := image.NewRGBA(image.Rect(0, 0, size, size))
	for y := range size {
		for x := range min(y+1, size-y/2) {
			shade := color.RGBA{0xff, 0xff, 0xff, 0xff}
			if x == 0 || x == y {
				shade = color.RGBA{0, 0, 0, 0xff}
			}
			shape.Set(x, y, shade)
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, shape); err != nil {
		panic(err)
	}
	return protocol.CursorShape{Width: size, Height: size, PNG: data.Bytes()}.Encode()
}()
