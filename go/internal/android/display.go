//go:build linux

package android

import (
	"context"
	"encoding/binary"
	"image"
	"sync"
	"time"

	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/Freshboot/Freshboot/go/internal/android/control"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// Fingers that the emulator knows. The last two are the mouse and the
	// wheel, which phones don't have.
	fingers     = 10
	mouseFinger = 8
	wheelFinger = 9
	// pressed is how hard a finger presses. Any number does.
	pressed = 1024
	// notchShare is how much of the screen one step of the wheel moves, and
	// wheelRest how long after the last one the finger is lifted.
	notchShare = 8
	wheelRest  = 120 * time.Millisecond
	// again is the pause before something that ended is asked for again.
	again = 200 * time.Millisecond
	// maxClipboard is the longest text we take from a phone, in bytes.
	maxClipboard = 1 << 20
	inputTime    = 5 * time.Second
)

// display is the screen, sound, clipboard and input of a phone.
type display struct {
	phone *phone
	about about
	ctx   context.Context
	stop  context.CancelFunc
	// drawn is closed when the first picture is there.
	drawn chan struct{}
	first sync.Once

	// mu keeps input in order.
	mu       sync.Mutex
	input    control.EmulatorController_StreamInputEventClient
	slots    [fingers]slot
	buttons  byte
	wheel    image.Point
	wheeled  *time.Timer
	shown    shown
	rotation int32
	// problem is why a stream ended.
	problem error
}

// slot is one finger of the emulator.
type slot struct {
	used   bool
	finger byte
}

// why says why nothing comes.
func (d *display) why() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.problem
}

// shown is how the picture is right now.
type shown struct {
	width, height int
	rotation      control.Rotation_SkinRotation
}

func newDisplay(p *phone, a about) *display {
	d := &display{phone: p, about: a, drawn: make(chan struct{}), shown: shown{width: a.Width, height: a.Height}}
	d.ctx, d.stop = context.WithCancel(context.Background())
	return d
}

// Listen implements screen.Source.
func (d *display) Listen(listener screen.Listener) error {
	d.follow(func() error { return d.pictures(listener) })
	d.follow(func() error { return d.sound(listener) })
	d.follow(func() error { return d.clipboard(listener) })
	return nil
}

// follow keeps a stream going until the phone is closed.
func (d *display) follow(stream func() error) {
	d.phone.readers.Go(func() {
		for {
			err := stream()
			d.mu.Lock()
			d.problem = err
			d.mu.Unlock()
			if d.phone.pause(d.ctx, again) != nil {
				return
			}
		}
	})
}

func (d *display) pictures(listener screen.Listener) error {
	stream, err := d.phone.control.StreamScreenshot(d.ctx, &control.ImageFormat{
		Format:    control.ImageFormat_RGBA8888,
		Transport: &control.ImageTransport{Channel: control.ImageTransport_MMAP, Handle: "file://" + d.phone.pixels.Name()},
	})
	if err != nil {
		return err
	}
	var last shown
	pixels := make([]byte, 4*maxScreen)
	for {
		got, err := stream.Recv()
		if err != nil {
			return err
		}
		width, height := int(got.GetFormat().GetWidth()), int(got.GetFormat().GetHeight())
		if width <= 0 || height <= 0 || width > maxScreen || height > maxScreen || width*height > maxScreen {
			continue // The screen is off, or this makes no sense.
		}
		now := shown{width, height, got.GetFormat().GetRotation().GetRotation()}
		if now != last {
			last = now
			d.mu.Lock()
			d.shown = now
			d.mu.Unlock()
			listener.Size(width, height, int(now.rotation&3)*90)
		}
		// The emulator may be drawing the next picture by now. That one comes
		// too, so nothing wrong stays.
		if _, err := d.phone.pixels.ReadAt(pixels[:4*width*height], 0); err != nil {
			return err
		}
		listener.Update(screen.Picture{Pixels: pixels[:4*width*height], Stride: 4 * width, Width: width, Height: height, RedFirst: true},
			[]image.Rectangle{image.Rect(0, 0, width, height)})
		d.first.Do(func() { close(d.drawn) })
	}
}

func (d *display) sound(listener screen.Listener) error {
	stream, err := d.phone.control.StreamAudio(d.ctx, &control.AudioFormat{
		SamplingRate: 48000, Channels: control.AudioFormat_Stereo, Format: control.AudioFormat_AUD_FMT_S16,
	})
	if err != nil {
		return err
	}
	for {
		got, err := stream.Recv()
		if err != nil {
			return err
		}
		data := got.GetAudio()
		samples := make([]int16, len(data)/4*2)
		for i := range samples {
			samples[i] = int16(binary.LittleEndian.Uint16(data[2*i:]))
		}
		length := time.Duration(len(samples)/2) * time.Second / 48000
		listener.Audio(screen.Now()-length, samples)
	}
}

func (d *display) clipboard(listener screen.Listener) error {
	stream, err := d.phone.control.StreamClipboard(d.ctx, &emptypb.Empty{})
	if err != nil {
		return err
	}
	for {
		got, err := stream.Recv()
		if err != nil {
			return err
		}
		if text := got.GetText(); text != "" && len(text) <= maxClipboard {
			listener.Clipboard(text)
		}
	}
}

// SetSize implements screen.Source. The screen of a phone has one size.
func (d *display) SetSize(protocol.SetSize) error { return nil }

// SetClipboard implements screen.Source.
func (d *display) SetClipboard(text string) error {
	ctx, cancel := context.WithTimeout(d.ctx, inputTime)
	defer cancel()
	_, err := d.phone.control.SetClipboard(ctx, &control.ClipData{Text: text})
	return err
}

// Close implements screen.Source.
func (d *display) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.wheeled != nil {
		d.wheeled.Stop()
	}
	d.stop()
	return nil
}

// Input implements screen.Source.
func (d *display) Input(event any) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	switch event := event.(type) {
	case protocol.KeyInput:
		return d.evdev(event.Code, event.Down)
	case protocol.TextInput:
		return d.text(event.Text)
	case protocol.TouchInput:
		return d.touch(event)
	case protocol.PointerInput:
		return d.point(event)
	case protocol.WheelInput:
		return d.turn(event)
	case protocol.DeviceInput:
		return d.press(event)
	}
	return nil
}

func change(down bool) control.KeyboardEvent_KeyEventType {
	if down {
		return control.KeyboardEvent_keydown
	}
	return control.KeyboardEvent_keyup
}

// send puts one event in line. The caller holds the lock.
func (d *display) send(event *control.InputEvent) error {
	if d.input != nil && d.input.Send(event) == nil {
		return nil
	}
	var err error
	if d.input, err = d.phone.control.StreamInputEvent(d.ctx); err != nil {
		return err
	}
	return d.input.Send(event)
}

func (d *display) key(event *control.KeyboardEvent) error {
	return d.send(&control.InputEvent{Type: &control.InputEvent_KeyEvent{KeyEvent: event}})
}

const (
	// maxTyped is the longest text that is typed. A longer one is faster to
	// paste.
	maxTyped = 200
	// typing is how long a key takes. The keyboard of the phone has a line for
	// 16 changes, and the emulator drops what does not fit. So it can't type a
	// text by itself either.
	typing = 5 * time.Millisecond
)

// text types what a US keyboard has. Everything else is pasted, and then the
// clipboard has it.
func (d *display) text(text string) error {
	if len(text) <= maxTyped {
		press := func(code uint16, down bool) error {
			time.Sleep(typing)
			return d.evdev(code, down)
		}
		if err := screen.Type(text, press); err == nil || protocol.AsError(err).Code != protocol.CodeNotSupported {
			return err
		}
	}
	if err := d.SetClipboard(text); err != nil {
		return err
	}
	const ctrl, v = 29, 47
	for _, key := range []protocol.KeyInput{{Code: ctrl, Down: true}, {Code: v, Down: true}, {Code: v}, {Code: ctrl}} {
		if err := d.evdev(key.Code, key.Down); err != nil {
			return err
		}
	}
	return nil
}

func (d *display) evdev(code uint16, down bool) error {
	return d.key(&control.KeyboardEvent{CodeType: control.KeyboardEvent_Evdev, KeyCode: int32(code), EventType: change(down)})
}

// deviceKeys are the names the emulator has for the buttons of a phone.
var deviceKeys = map[byte]string{
	protocol.DeviceBack: "GoBack", protocol.DeviceHome: "GoHome", protocol.DeviceRecents: "AppSwitch",
	protocol.DeviceVolumeUp: "AudioVolumeUp", protocol.DeviceVolumeDown: "AudioVolumeDown", protocol.DevicePower: "Power",
}

func (d *display) press(event protocol.DeviceInput) error {
	if name := deviceKeys[event.Button]; name != "" {
		return d.key(&control.KeyboardEvent{Key: name, EventType: change(event.Down)})
	}
	if event.Button == protocol.DeviceRotate && event.Down {
		return d.rotate((d.rotation + 1) % 4)
	}
	return nil
}

// rotate turns the phone in the hand, a quarter at a time.
func (d *display) rotate(to int32) error {
	ctx, cancel := context.WithTimeout(d.ctx, inputTime)
	defer cancel()
	angle := float32(to * 90)
	if angle > 180 {
		angle -= 360
	}
	_, err := d.phone.control.SetPhysicalModel(ctx, &control.PhysicalModelValue{
		Target: control.PhysicalModelValue_ROTATION, Interpolation: control.PhysicalModelValue_STEP,
		Value: &control.ParameterValue{Data: []float32{0, 0, angle}},
	})
	if err == nil {
		d.rotation = to
	}
	return err
}

// place turns a point of the picture into one of the screen, which counts from
// the same corner however the phone is held.
func (d *display) place(x, y int) (int32, int32) {
	x, y = min(max(x, 0), d.shown.width-1), min(max(y, 0), d.shown.height-1)
	switch d.shown.rotation {
	case control.Rotation_LANDSCAPE:
		x, y = d.shown.height-1-y, x
	case control.Rotation_REVERSE_PORTRAIT:
		x, y = d.shown.width-1-x, d.shown.height-1-y
	case control.Rotation_REVERSE_LANDSCAPE:
		x, y = y, d.shown.width-1-x
	}
	return int32(x), int32(y)
}

func (d *display) finger(slot, x, y int, down bool) error {
	touch := &control.Touch{Identifier: int32(slot), Expiration: control.Touch_NEVER_EXPIRE}
	touch.X, touch.Y = d.place(x, y)
	if down {
		touch.Pressure = pressed
	}
	return d.send(&control.InputEvent{Type: &control.InputEvent_TouchEvent{TouchEvent: &control.TouchEvent{Touches: []*control.Touch{touch}}}})
}

func (d *display) touch(event protocol.TouchInput) error {
	at := -1
	for i, one := range d.slots[:mouseFinger] {
		if one.used && one.finger == event.Finger {
			at = i
			break
		}
		if !one.used && at < 0 {
			at = i
		}
	}
	if at < 0 || !d.slots[at].used && event.Phase != protocol.TouchDown {
		return nil
	}
	down := event.Phase == protocol.TouchDown || event.Phase == protocol.TouchMove
	d.slots[at] = slot{used: down, finger: event.Finger}
	return d.finger(at, int(event.X), int(event.Y), down)
}

// point uses the mouse as a finger. Its right button goes back.
func (d *display) point(event protocol.PointerInput) error {
	was := d.buttons
	d.buttons = event.Buttons
	d.wheelAt(event)
	left, right := event.Buttons&protocol.ButtonLeft != 0, event.Buttons&protocol.ButtonRight != 0
	if right != (was&protocol.ButtonRight != 0) {
		if err := d.press(protocol.DeviceInput{Button: protocol.DeviceBack, Down: right}); err != nil {
			return err
		}
	}
	if !left && was&protocol.ButtonLeft == 0 {
		return nil
	}
	return d.finger(mouseFinger, int(event.X), int(event.Y), left)
}

// wheelAt remembers where a turn of the wheel would begin.
func (d *display) wheelAt(event protocol.PointerInput) {
	if !d.slots[wheelFinger].used {
		d.wheel = image.Pt(int(event.X), int(event.Y))
	}
}

// turn drags the screen with a finger, since phones have no wheel.
func (d *display) turn(event protocol.WheelInput) error {
	if !d.slots[wheelFinger].used {
		d.slots[wheelFinger].used = true
		if err := d.finger(wheelFinger, d.wheel.X, d.wheel.Y, true); err != nil {
			return err
		}
	}
	step := min(d.shown.width, d.shown.height) / notchShare
	begin := d.wheel
	d.wheel.X -= int(event.DX) * step / 120
	d.wheel.Y -= int(event.DY) * step / 120
	if err := d.finger(wheelFinger, d.wheel.X, d.wheel.Y, true); err != nil {
		return err
	}
	if d.wheeled != nil {
		d.wheeled.Stop()
	}
	if !d.wheel.In(image.Rect(0, 0, d.shown.width, d.shown.height)) {
		// There is no more room. The next turn begins where this one did.
		return d.liftWheel(begin)
	}
	d.wheeled = time.AfterFunc(wheelRest, func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		_ = d.liftWheel(d.wheel)
	})
	return nil
}

func (d *display) liftWheel(next image.Point) error {
	if !d.slots[wheelFinger].used {
		return nil
	}
	d.slots[wheelFinger].used = false
	err := d.finger(wheelFinger, d.wheel.X, d.wheel.Y, false)
	d.wheel = next
	return err
}
