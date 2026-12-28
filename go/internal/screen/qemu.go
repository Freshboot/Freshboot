//go:build linux

package screen

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/png"
	"net"
	"os"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/godbus/dbus/v5"
	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// The names of QEMU's D-Bus display, from ui/dbus-display1.xml in its source.
const (
	qemuRoot        = dbus.ObjectPath("/org/qemu/Display1")
	qemuConsole     = "org.qemu.Display1.Console"
	qemuKeyboard    = "org.qemu.Display1.Keyboard"
	qemuMouse       = "org.qemu.Display1.Mouse"
	qemuAudio       = "org.qemu.Display1.Audio"
	qemuListener    = "org.qemu.Display1.Listener"
	qemuListenerMap = "org.qemu.Display1.Listener.Unix.Map"
	qemuSound       = "org.qemu.Display1.AudioOutListener"
)

const (
	// Pixman's names for 32 bit pixels with and without alpha.
	pixmanX8R8G8B8 = 0x20020888
	pixmanA8R8G8B8 = 0x20028888
	// maxSide is the largest side of a screen that is accepted.
	maxSide = 16384
	// maxCursor is the largest side of a pointer.
	maxCursor   = 512
	qemuTimeout = 10 * time.Second
)

// QEMU is the display of a QEMU machine. It was started with
//
//	-display dbus,p2p=yes,audiodev=<id>
//	-audiodev dbus,id=<id>,out.frequency=48000,nsamples=480
//
// and got the other end of the connection with getfd and add_client. A pointer
// in absolute pixels needs a USB tablet or a virtio tablet. The clipboard does
// not go through QEMU, see OnClipboard.
type QEMU struct {
	bus       *dbus.Conn
	clipboard func(string) error

	mu        sync.Mutex
	listeners []*dbus.Conn
	screen    qemuScreen
	voice     qemuVoice

	size atomic.Pointer[image.Point]

	// Input comes from one caller at a time, and typing can take a while.
	inputMu  sync.Mutex
	buttons  byte
	wheel    [2]int
	finger   byte
	touching bool
	nextKey  time.Time // when the keyboard takes another change
}

// NewQEMU takes over the D-Bus connection to a QEMU machine. The clipboard of a
// machine is reached through the helper, so setClipboard may be nil.
func NewQEMU(conn net.Conn, setClipboard func(string) error) (*QEMU, error) {
	bus, err := connectBus(conn)
	if err != nil {
		return nil, fmt.Errorf("could not reach the display of QEMU: %w", err)
	}
	return &QEMU{bus: bus, clipboard: setClipboard}, nil
}

func connectBus(conn net.Conn, options ...dbus.ConnOption) (*dbus.Conn, error) {
	socket, ok := conn.(*net.UnixConn)
	if !ok {
		return nil, errors.New("this is not a Unix socket")
	}
	// QEMU answers at once or never.
	if err := conn.SetDeadline(time.Now().Add(qemuTimeout)); err != nil {
		return nil, err
	}
	bus, err := dbus.DialUnix(socket, options...)
	if err != nil {
		return nil, errors.Join(err, conn.Close())
	}
	if err := bus.Auth(nil); err != nil {
		return nil, errors.Join(err, bus.Close())
	}
	return bus, conn.SetDeadline(time.Time{})
}

// Listen implements Source.
func (q *QEMU) Listen(listener Listener) error {
	q.screen.listener, q.screen.source, q.voice.listener = listener, q, listener
	err := q.register(qemuRoot+"/Console_0", qemuConsole+".RegisterListener", "/org/qemu/Display1/Listener", q.screen.take,
		map[string]map[string]any{
			qemuListener: {
				"Scanout":       func(uint32, uint32, uint32, uint32, []byte) *dbus.Error { return nil },
				"Update":        func(int32, int32, int32, int32, uint32, uint32, []byte) *dbus.Error { return nil },
				"Disable":       func() *dbus.Error { return nil },
				"MouseSet":      func(int32, int32, int32) *dbus.Error { return nil },
				"CursorDefine":  func(int32, int32, int32, int32, []byte) *dbus.Error { return nil },
				"ScanoutDMABUF": func(dbus.UnixFD, uint32, uint32, uint32, uint32, uint64, bool) *dbus.Error { return noDMABUF },
				"UpdateDMABUF":  func(int32, int32, int32, int32) *dbus.Error { return noDMABUF },
			},
			qemuListenerMap: {
				"ScanoutMap": func(dbus.UnixFD, uint32, uint32, uint32, uint32, uint32) *dbus.Error { return nil },
				"UpdateMap":  func(int32, int32, int32, int32) *dbus.Error { return nil },
			},
			"org.freedesktop.DBus.Properties": {
				"GetAll": func(string) (map[string]dbus.Variant, *dbus.Error) {
					return map[string]dbus.Variant{"Interfaces": dbus.MakeVariant([]string{qemuListenerMap})}, nil
				},
			},
		})
	if err != nil {
		return err
	}
	err = q.register(qemuRoot+"/Audio", qemuAudio+".RegisterOutListener", "/org/qemu/Display1/AudioOutListener", q.voice.take,
		map[string]map[string]any{
			qemuSound: {
				"Init":       func(uint64, byte, bool, bool, uint32, byte, uint32, uint32, bool) *dbus.Error { return nil },
				"Fini":       func(uint64) *dbus.Error { return nil },
				"SetEnabled": func(uint64, bool) *dbus.Error { return nil },
				"SetVolume":  func(uint64, bool, []byte) *dbus.Error { return nil },
				"Write":      func(uint64, []byte) *dbus.Error { return nil },
			},
		})
	var missing dbus.Error
	if errors.As(err, &missing) {
		// A machine without a sound card.
		return nil
	}
	return err
}

var noDMABUF = dbus.NewError("org.freedesktop.DBus.Error.NotSupported", nil)

// register gives QEMU one end of a new connection for its news. News is handled
// by take, in order. The methods only answer.
func (q *QEMU) register(object dbus.ObjectPath, method string, path dbus.ObjectPath, take func(*dbus.Message), methods map[string]map[string]any) error {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(pair[0]), "listener")
	conn, err := net.FileConn(file)
	_ = file.Close()
	if err != nil {
		_ = unix.Close(pair[1])
		return err
	}
	call := q.bus.Object("", object).Go(method, 0, nil, dbus.UnixFD(pair[1]))
	var answer error
	select {
	case <-call.Done:
		answer = call.Err
	case <-time.After(qemuTimeout):
		answer = errors.New("the display of QEMU does not answer")
	}
	_ = unix.Close(pair[1])
	if answer != nil {
		return errors.Join(answer, conn.Close())
	}
	bus, err := connectBus(conn, dbus.WithIncomingInterceptor(func(message *dbus.Message) {
		if message.Type == dbus.TypeMethodCall {
			take(message)
		}
	}))
	if err != nil {
		return err
	}
	q.mu.Lock()
	q.listeners = append(q.listeners, bus)
	q.mu.Unlock()
	for name, table := range methods {
		if err := bus.ExportMethodTable(table, path, name); err != nil {
			return err
		}
	}
	return nil
}

// OnClipboard passes on what was copied in the machine. The host calls it with
// what the helper says.
func (q *QEMU) OnClipboard(text string) {
	if q.screen.listener != nil {
		q.screen.listener.Clipboard(text)
	}
}

// SetClipboard implements Source.
func (q *QEMU) SetClipboard(text string) error {
	if q.clipboard == nil {
		return protocol.Errorf(protocol.CodeNotSupported, "This machine has no clipboard")
	}
	return q.clipboard(text)
}

// Close implements Source. It does not end the machine.
func (q *QEMU) Close() error {
	q.mu.Lock()
	defer q.mu.Unlock()
	var problems []error
	for _, listener := range q.listeners {
		problems = append(problems, listener.Close())
	}
	q.listeners = nil
	// The last message may still be read, and Close is not what waits for it.
	go q.screen.end()
	return errors.Join(append(problems, q.bus.Close())...)
}

// qemuScreen turns messages into pictures. Everything is called from the one
// goroutine that reads the connection.
type qemuScreen struct {
	// mu is held while a message is read, so the end can come at any time.
	mu       sync.Mutex
	ended    bool
	source   *QEMU
	listener Listener
	picture  Picture
	mapped   []byte
	shown    bool
	shape    protocol.CursorShape
}

func (s *qemuScreen) take(message *dbus.Message) {
	s.mu.Lock()
	defer s.mu.Unlock()
	name, _ := message.Headers[dbus.FieldMember].Value().(string)
	body := message.Body
	switch name {
	case "Scanout":
		var width, height, stride, format uint32
		var data []byte
		if dbus.Store(body, &width, &height, &stride, &format, &data) == nil && goodPicture(width, height, stride, format, uint64(len(data))) {
			s.unmap()
			s.resize(Picture{Pixels: data, Stride: int(stride), Width: int(width), Height: int(height)})
			s.update(image.Rect(0, 0, int(width), int(height)))
		}
	case "Update":
		var x, y, width, height int32
		var stride, format uint32
		var data []byte
		if dbus.Store(body, &x, &y, &width, &height, &stride, &format, &data) != nil {
			return
		}
		area := image.Rect(int(x), int(y), int(x)+int(width), int(y)+int(height))
		if s.mapped != nil || width < 0 || height < 0 || !area.In(image.Rect(0, 0, s.picture.Width, s.picture.Height)) ||
			!goodPicture(uint32(width), uint32(height), stride, format, uint64(len(data))) {
			return
		}
		for row := range int(height) {
			to := (area.Min.Y+row)*s.picture.Stride + area.Min.X*4
			copy(s.picture.Pixels[to:to+area.Dx()*4], data[row*int(stride):])
		}
		s.update(area)
	case "ScanoutMap":
		var handle dbus.UnixFD
		var offset, width, height, stride, format uint32
		if dbus.Store(body, &handle, &offset, &width, &height, &stride, &format) == nil {
			s.mapPicture(int(handle), offset, width, height, stride, format)
		}
	case "UpdateMap":
		var x, y, width, height int32
		if dbus.Store(body, &x, &y, &width, &height) == nil && s.mapped != nil {
			s.update(image.Rect(int(x), int(y), int(x)+int(width), int(y)+int(height)))
		}
	case "CursorDefine":
		var width, height, hotX, hotY int32
		var data []byte
		if dbus.Store(body, &width, &height, &hotX, &hotY, &data) == nil {
			s.define(int(width), int(height), int(hotX), int(hotY), data)
		}
	case "MouseSet":
		var x, y, on int32
		if dbus.Store(body, &x, &y, &on) == nil {
			s.show(on != 0)
			if on != 0 {
				s.listener.Pointer(max(0, min(int(x), maxSide)), max(0, min(int(y), maxSide)))
			}
		}
	}
}

func goodPicture(width, height, stride, format uint32, size uint64) bool {
	return width > 0 && height > 0 && width <= maxSide && height <= maxSide && stride >= width*4 &&
		(format == pixmanX8R8G8B8 || format == pixmanA8R8G8B8) &&
		size >= uint64(stride)*uint64(height-1)+uint64(width)*4
}

func (s *qemuScreen) resize(picture Picture) {
	s.picture = picture
	size := image.Pt(picture.Width, picture.Height)
	before := s.source.size.Swap(&size)
	same := before != nil && *before == size
	if !same {
		s.listener.Size(picture.Width, picture.Height, 0)
	}
}

func (s *qemuScreen) update(area image.Rectangle) {
	area = area.Intersect(image.Rect(0, 0, s.picture.Width, s.picture.Height))
	if area.Empty() {
		return
	}
	// Memory shared with QEMU can go away under us. That must not end the host.
	defer debug.SetPanicOnFault(debug.SetPanicOnFault(true))
	defer func() {
		if recover() != nil {
			s.unmap()
		}
	}()
	s.listener.Update(s.picture, []image.Rectangle{area})
}

// mapPicture looks at the memory QEMU draws in, instead of getting copies.
func (s *qemuScreen) mapPicture(handle int, offset, width, height, stride, format uint32) {
	defer func() { _ = unix.Close(handle) }()
	if s.ended {
		return
	}
	var about unix.Stat_t
	if err := unix.Fstat(handle, &about); err != nil || about.Size < int64(offset) ||
		!goodPicture(width, height, stride, format, uint64(about.Size-int64(offset))) {
		return
	}
	length := int(offset) + int(stride)*int(height-1) + int(width)*4
	mapped, err := unix.Mmap(handle, 0, length, unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		return
	}
	s.unmap()
	s.mapped = mapped
	s.resize(Picture{Pixels: mapped[offset:], Stride: int(stride), Width: int(width), Height: int(height)})
	s.update(image.Rect(0, 0, int(width), int(height)))
}

// end gives the memory of the picture back, and takes no other.
func (s *qemuScreen) end() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ended = true
	s.unmap()
}

func (s *qemuScreen) unmap() {
	if s.mapped != nil {
		_ = unix.Munmap(s.mapped)
		s.mapped, s.picture.Pixels = nil, nil
		// An update without a new picture has nothing to look at.
		s.picture.Width, s.picture.Height = 0, 0
	}
}

func (s *qemuScreen) define(width, height, hotX, hotY int, data []byte) {
	if width <= 0 || height <= 0 || width > maxCursor || height > maxCursor || len(data) < width*height*4 {
		return
	}
	// Blue, green, red and alpha, with the colors already multiplied.
	shape := image.NewRGBA(image.Rect(0, 0, width, height))
	for at := 0; at < len(shape.Pix); at += 4 {
		alpha := data[at+3]
		shape.Pix[at] = min(data[at+2], alpha)
		shape.Pix[at+1] = min(data[at+1], alpha)
		shape.Pix[at+2] = min(data[at], alpha)
		shape.Pix[at+3] = alpha
	}
	var out bytes.Buffer
	if png.Encode(&out, shape) != nil {
		return
	}
	s.shape = protocol.CursorShape{
		Width: uint16(width), Height: uint16(height),
		HotX: uint16(max(0, min(hotX, width-1))), HotY: uint16(max(0, min(hotY, height-1))),
		PNG: out.Bytes(),
	}
	if s.shown {
		s.listener.Cursor(s.shape)
	}
}

func (s *qemuScreen) show(on bool) {
	if s.shown == on {
		return
	}
	s.shown = on
	if on {
		s.listener.Cursor(s.shape)
	} else {
		s.listener.Cursor(protocol.CursorShape{})
	}
}

// qemuVoice turns messages into sound.
type qemuVoice struct {
	listener Listener
	// good has the streams with 48 kHz stereo of 16 bits. Others are left out,
	// the options of -audiodev make sure there are none.
	good   map[uint64]bool
	muted  map[uint64]bool
	volume map[uint64][]byte
}

func (v *qemuVoice) take(message *dbus.Message) {
	name, _ := message.Headers[dbus.FieldMember].Value().(string)
	body := message.Body
	if v.good == nil {
		v.good, v.muted, v.volume = map[uint64]bool{}, map[uint64]bool{}, map[uint64][]byte{}
	}
	var id uint64
	switch name {
	case "Init":
		var bits, channels byte
		var signed, float, big bool
		var rate, frameBytes, secondBytes uint32
		if dbus.Store(body, &id, &bits, &signed, &float, &rate, &channels, &frameBytes, &secondBytes, &big) == nil && len(v.good) < 16 {
			v.good[id] = bits == 16 && signed && !float && rate == soundRate && channels == soundChannels && !big
		}
	case "Fini":
		if dbus.Store(body, &id) == nil {
			delete(v.good, id)
			delete(v.muted, id)
			delete(v.volume, id)
		}
	case "SetVolume":
		var muted bool
		var volume []byte
		if dbus.Store(body, &id, &muted, &volume) == nil && v.good[id] && len(volume) >= soundChannels {
			v.muted[id], v.volume[id] = muted, volume
		}
	case "Write":
		var data []byte
		if dbus.Store(body, &id, &data) != nil || !v.good[id] || v.muted[id] {
			return
		}
		volume := v.volume[id]
		samples := make([]int16, len(data)/4*soundChannels)
		for i := range samples {
			value := int32(int16(uint16(data[i*2]) | uint16(data[i*2+1])<<8))
			if volume != nil {
				value = value * int32(volume[i%soundChannels]) / 255
			}
			samples[i] = int16(value)
		}
		length := time.Duration(len(samples)/soundChannels) * time.Second / soundRate
		v.listener.Audio(Now()-length, samples)
	}
}
