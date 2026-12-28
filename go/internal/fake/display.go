package fake

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strings"
	"sync"
	"time"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/screen/screentest"
)

const (
	shownKeys  = 24
	beepLength = 200 * time.Millisecond
)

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
// An app with "video" in its name plays a film with sound.
type display struct {
	screentest.Source
	system protocol.System
	closed chan struct{}
	// changed wakes up draw.
	changed chan struct{}
	once    sync.Once

	mu      sync.Mutex
	size    image.Point
	app     string
	keys    []string
	pointer protocol.PointerInput
	beep    time.Duration
}

func newDisplay(system protocol.System, size protocol.Display, copied func(string)) *display {
	d := &display{
		system: system, size: image.Pt(size.Width, size.Height),
		closed: make(chan struct{}), changed: make(chan struct{}, 1), beep: screen.Now(),
	}
	switch system.Form {
	case protocol.Phone:
		d.size = image.Pt(540, 1200)
	case protocol.Tablet:
		d.size = image.Pt(1280, 800)
	}
	d.OnInput = d.input
	d.OnSize = func(size protocol.SetSize) { d.input(size) }
	d.OnClipboard = copied
	return d
}

// Listen implements screen.Source. It starts to draw.
func (d *display) Listen(listener screen.Listener) error {
	if err := d.Source.Listen(listener); err != nil {
		return err
	}
	listener.Cursor(arrow)
	go d.draw()
	return nil
}

// Close implements screen.Source.
func (d *display) Close() error {
	d.once.Do(func() { close(d.closed) })
	return d.Source.Close()
}

// draw shows a new picture every second and when something happened.
func (d *display) draw() {
	const film = time.Second / 30
	// heard is how far the sound got.
	heard := screen.Now()
	for number := 0; ; number++ {
		now := screen.Now()
		d.mu.Lock()
		playing := strings.Contains(d.app, "video")
		beeps := playing || now < d.beep
		d.mu.Unlock()
		d.Show(d.picture(number))
		if beeps {
			heard = max(heard, now-100*time.Millisecond)
			d.Tell(func(to screen.Listener) { to.Audio(heard, screentest.Tone(heard, now-heard)) })
		}
		heard = now
		wait := time.Second
		if beeps {
			wait = film
		}
		timer := time.NewTimer(max(time.Millisecond, now+wait-screen.Now()))
		select {
		case <-d.closed:
			timer.Stop()
			return
		case <-d.changed:
		case <-timer.C:
		}
		timer.Stop()
	}
}

// change lets the screen draw again. The caller holds the lock.
func (d *display) change() {
	select {
	case d.changed <- struct{}{}:
	default:
	}
}

func (d *display) open(app string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.app = app
	d.change()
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
	d.mu.Lock()
	defer d.mu.Unlock()
	defer d.change()
	switch event := event.(type) {
	case protocol.KeyInput:
		if event.Down {
			d.typed(keyNames[event.Code])
			if event.Code == protocol.KeyCodes["Enter"] {
				d.beep = screen.Now() + beepLength
			}
		}
	case protocol.TextInput:
		for _, char := range event.Text {
			d.typed(string(char))
		}
	case protocol.PointerInput:
		if event.Buttons != 0 && d.pointer.Buttons == 0 {
			d.beep = screen.Now() + beepLength
		}
		d.pointer = event
	case protocol.TouchInput:
		if event.Phase == protocol.TouchDown {
			d.beep = screen.Now() + beepLength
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

// window is the app that is open, and where it is drawn.
func (d *display) window() (app string, area image.Rectangle) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.app, windowArea(d.size)
}

// unit is what everything on the screen is measured in.
func unit(size image.Point) int { return min(size.X, size.Y) / 20 }

func windowArea(size image.Point) image.Rectangle {
	one := unit(size)
	return image.Rect(one, one*13, size.X-one, size.Y-one)
}

// elements says what is drawn as text.
func (d *display) elements() []protocol.Element {
	app, area := d.window()
	d.mu.Lock()
	one := unit(d.size)
	d.mu.Unlock()
	line := func(number int, role, name string) protocol.Element {
		return protocol.Element{Role: role, Name: name, X: one, Y: one * (2 + number*2), Width: one * 16, Height: one * 2}
	}
	all := []protocol.Element{line(0, "text", d.system.Name), line(2, "text", "Fake machine, nothing here is real")}
	if app != "" {
		all = append(all,
			protocol.Element{Role: "window", Name: app, X: area.Min.X, Y: area.Min.Y, Width: area.Dx(), Height: area.Dy()},
			protocol.Element{Role: "button", Name: "OK", X: area.Max.X - one*5, Y: area.Max.Y - one*3, Width: one * 4, Height: one * 2})
	}
	return all
}

// typed notes a key. The caller holds the lock.
func (d *display) typed(name string) {
	d.keys = append(d.keys, name)
	d.keys = d.keys[max(0, len(d.keys)-shownKeys):]
}

// picture draws the screen as it is at this moment.
func (d *display) picture(number int) *image.RGBA {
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
	unit := unit(size)
	write := func(line int, scale float64, text string) {
		label(out, image.Pt(unit, unit*(2+line*2)), float64(unit)*scale, text)
	}
	write(0, 1.6, d.system.Name)
	write(1, 1, time.Now().Format("15:04:05"))
	write(2, 0.7, "Fake machine, nothing here is real")
	write(4, 0.8, "Keys: "+keys)
	if app != "" {
		window := windowArea(size)
		draw.Draw(out, window, image.White, image.Point{}, draw.Src)
		draw.Draw(out, image.Rect(window.Min.X, window.Min.Y, window.Max.X, window.Min.Y+unit*2), image.NewUniform(color.RGBA{0x35, 0x74, 0xf0, 0xff}), image.Point{}, draw.Src)
		write(6, 0.9, app)
		ok := image.Rect(window.Max.X-unit*5, window.Max.Y-unit*3, window.Max.X-unit, window.Max.Y-unit)
		draw.Draw(out, ok, image.NewUniform(color.RGBA{0x35, 0x74, 0xf0, 0xff}), image.Point{}, draw.Src)
		label(out, ok.Min.Add(image.Pt(unit, 0)), float64(unit), "OK")
		if strings.Contains(app, "video") {
			window.Min.Y += unit * 2
			film := screentest.Clip(number, window.Size())
			draw.Draw(out, window, film, image.Point{}, draw.Src)
		}
	}
	x, y := int(pointer.X), int(pointer.Y)
	for _, bar := range []image.Rectangle{image.Rect(x-10, y-1, x+11, y+2), image.Rect(x-1, y-10, x+2, y+11)} {
		draw.Draw(out, bar, image.NewUniform(color.RGBA{0xff, 0xc1, 0x07, 0xff}), image.Point{}, draw.Src)
	}
	return out
}

func label(on *image.RGBA, at image.Point, size float64, text string) {
	face, err := opentype.NewFace(typeface, &opentype.FaceOptions{Size: size, DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		return
	}
	defer func() { _ = face.Close() }()
	pen := font.Drawer{Dst: on, Src: image.White, Face: face, Dot: fixed.P(at.X, at.Y+int(size))}
	pen.DrawString(text)
}

// arrow is the look of the pointer.
var arrow = func() protocol.CursorShape {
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
	return protocol.CursorShape{Width: size, Height: size, PNG: data.Bytes()}
}()
