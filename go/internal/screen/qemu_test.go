//go:build linux

package screen

import (
	"bytes"
	"image"
	"io"
	"net"
	"os"
	"testing"
	"testing/synctest"
	"time"

	"github.com/godbus/dbus/v5"
	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// heard keeps what a source told.
type heard struct {
	sizes   []image.Point
	updates int
	pixel   byte
	cursor  protocol.CursorShape
	pointer image.Point
	sound   []int16
}

func (h *heard) Size(width, height, _ int) { h.sizes = append(h.sizes, image.Pt(width, height)) }
func (h *heard) Update(picture Picture, areas []image.Rectangle) {
	h.updates++
	at := areas[0].Min
	h.pixel = picture.Pixels[at.Y*picture.Stride+at.X*4]
	// Touch the last pixel too.
	end := areas[0].Max
	_ = picture.Pixels[(end.Y-1)*picture.Stride+end.X*4-4]
}
func (h *heard) Cursor(shape protocol.CursorShape)      { h.cursor = shape }
func (h *heard) Pointer(x, y int)                       { h.pointer = image.Pt(x, y) }
func (h *heard) Audio(_ time.Duration, samples []int16) { h.sound = append(h.sound, samples...) }
func (h *heard) Clipboard(string)                       {}

func say(name string, body ...any) *dbus.Message {
	return &dbus.Message{
		Type:    dbus.TypeMethodCall,
		Headers: map[dbus.HeaderField]dbus.Variant{dbus.FieldMember: dbus.MakeVariant(name)},
		Body:    body,
	}
}

func filled(length int, value byte) []byte {
	out := make([]byte, length)
	for at := range out {
		out[at] = value
	}
	return out
}

func newScreen() (*heard, *qemuScreen) {
	h := &heard{}
	return h, &qemuScreen{listener: h, source: &QEMU{}}
}

func TestQEMUCopies(t *testing.T) {
	const x8r8g8b8 = uint32(pixmanX8R8G8B8)
	h, s := newScreen()
	s.take(say("Update", int32(0), int32(0), int32(4), int32(4), uint32(16), x8r8g8b8, filled(64, 1)))
	if h.updates != 0 {
		t.Error("an update came before the picture")
	}
	s.take(say("Scanout", uint32(8), uint32(6), uint32(32), x8r8g8b8, filled(192, 1)))
	s.take(say("Update", int32(2), int32(3), int32(4), int32(2), uint32(16), x8r8g8b8, filled(32, 7)))
	if len(h.sizes) != 1 || h.sizes[0] != image.Pt(8, 6) || h.updates != 2 || h.pixel != 7 {
		t.Errorf("got %+v", h)
	}
	for name, message := range map[string]*dbus.Message{
		"too little data":   say("Scanout", uint32(8), uint32(6), uint32(32), x8r8g8b8, filled(100, 1)),
		"no size":           say("Scanout", uint32(0), uint32(6), uint32(32), x8r8g8b8, filled(192, 1)),
		"huge":              say("Scanout", uint32(1<<31), uint32(1<<31), uint32(4), x8r8g8b8, filled(192, 1)),
		"short lines":       say("Scanout", uint32(8), uint32(6), uint32(16), x8r8g8b8, filled(192, 1)),
		"other pixels":      say("Scanout", uint32(8), uint32(6), uint32(32), uint32(1), filled(192, 1)),
		"other types":       say("Scanout", "8", "6"),
		"nothing":           say("Scanout"),
		"outside":           say("Update", int32(6), int32(3), int32(4), int32(2), uint32(16), x8r8g8b8, filled(32, 7)),
		"negative place":    say("Update", int32(-1), int32(3), int32(4), int32(2), uint32(16), x8r8g8b8, filled(32, 7)),
		"negative size":     say("Update", int32(1), int32(3), int32(-4), int32(2), uint32(16), x8r8g8b8, filled(32, 7)),
		"no memory":         say("UpdateMap", int32(0), int32(0), int32(4), int32(4)),
		"a broken handle":   say("ScanoutMap", dbus.UnixFD(-1), uint32(0), uint32(8), uint32(6), uint32(32), x8r8g8b8),
		"something unknown": say("Reboot", uint32(1)),
	} {
		s.take(message)
		if len(h.sizes) != 1 || h.updates != 2 {
			t.Errorf("%s was taken", name)
		}
	}
}

func shared(t *testing.T, length int64) int {
	t.Helper()
	handle, err := unix.MemfdCreate("picture", unix.MFD_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.Ftruncate(handle, length); err != nil {
		t.Fatal(err)
	}
	return handle
}

func TestQEMUSharedMemory(t *testing.T) {
	const side = 128
	offer := func(s *qemuScreen, handle int, height uint32) {
		s.take(say("ScanoutMap", dbus.UnixFD(handle), uint32(0), uint32(side), height, uint32(side*4), uint32(pixmanX8R8G8B8)))
	}
	h, s := newScreen()
	handle := shared(t, side*side*4)
	mine, err := unix.Dup(handle)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = unix.Close(mine) }()
	offer(s, handle, side)
	if _, err := unix.Pwrite(mine, []byte{9}, (5*side+3)*4); err != nil {
		t.Fatal(err)
	}
	s.take(say("UpdateMap", int32(3), int32(5), int32(4), int32(4)))
	if h.updates != 2 || h.pixel != 9 {
		t.Errorf("got %+v", h)
	}
	// Claims more than there is.
	offer(s, shared(t, side*side*4), side+1)
	if h.updates != 2 {
		t.Error("memory past the end was taken")
	}
	// The same size again is no new size.
	offer(s, shared(t, side*side*4), side)
	if len(h.sizes) != 1 || h.updates != 3 {
		t.Errorf("got %+v", h)
	}
	// The memory goes away while it is looked at.
	handle = shared(t, side*side*4)
	if err := unix.Dup2(handle, mine); err != nil {
		t.Fatal(err)
	}
	offer(s, handle, side)
	if err := unix.Ftruncate(mine, 0); err != nil {
		t.Fatal(err)
	}
	s.take(say("UpdateMap", int32(0), int32(0), int32(side), int32(side)))
	s.take(say("UpdateMap", int32(0), int32(0), int32(side), int32(side)))
	offer(s, shared(t, side*side*4), side)
	if h.pixel != 0 || h.updates < 5 {
		t.Errorf("no picture after the memory was gone: %+v", h)
	}
	// Each machine that closes gives its picture back.
	s.end()
	offer(s, shared(t, side*side*4), side)
	if maps, err := os.ReadFile("/proc/self/maps"); err != nil || bytes.Contains(maps, []byte("/memfd:picture")) {
		t.Errorf("the memory of a picture stays after the end: %v", err)
	}
}

func TestQEMUPointer(t *testing.T) {
	h, s := newScreen()
	s.take(say("CursorDefine", int32(2), int32(1), int32(9), int32(-3), []byte{1, 2, 3, 0xff, 0xff, 0xff, 0xff, 0x10}))
	if h.cursor.Width != 0 {
		t.Error("a hidden pointer is shown")
	}
	s.take(say("MouseSet", int32(-5), int32(70000), int32(1)))
	if h.cursor.Width != 2 || h.cursor.HotX != 1 || h.cursor.HotY != 0 || h.pointer != image.Pt(0, maxSide) {
		t.Errorf("got %+v", h)
	}
	s.take(say("CursorDefine", int32(5000), int32(5000), int32(0), int32(0), []byte{1}))
	if h.cursor.Width != 2 {
		t.Error("a broken pointer was taken")
	}
	s.take(say("MouseSet", int32(0), int32(0), int32(0)))
	if h.cursor.Width != 0 {
		t.Error("the pointer is still there")
	}
}

func TestQEMUSound(t *testing.T) {
	h := &heard{}
	v := &qemuVoice{listener: h}
	start := func(id uint64, rate uint32) {
		v.take(say("Init", id, byte(16), true, false, rate, byte(2), uint32(4), rate*4, false))
	}
	start(1, 48000)
	start(2, 8000)
	v.take(say("Write", uint64(1), []byte{0x10, 0x27, 0xf0, 0xd8}))
	v.take(say("Write", uint64(2), []byte{1, 1, 1, 1}))
	v.take(say("Write", uint64(3), []byte{1, 1, 1, 1}))
	v.take(say("Write", uint64(1), []byte{1, 1, 1}))
	if len(h.sound) != 2 || h.sound[0] != 10000 || h.sound[1] != -10000 {
		t.Fatalf("got %v", h.sound)
	}
	v.take(say("SetVolume", uint64(1), false, []byte{255, 0}))
	v.take(say("Write", uint64(1), []byte{0x10, 0x27, 0xf0, 0xd8}))
	v.take(say("SetVolume", uint64(1), true, []byte{255, 255}))
	v.take(say("Write", uint64(1), []byte{0x10, 0x27, 0xf0, 0xd8}))
	if len(h.sound) != 4 || h.sound[2] != 10000 || h.sound[3] != 0 {
		t.Errorf("got %v", h.sound)
	}
}

func TestQEMUThatSaysNothing(t *testing.T) {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	file := os.NewFile(uintptr(pair[0]), "display")
	conn, err := net.FileConn(file)
	if err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	_ = unix.Close(pair[1])
	if _, err := NewQEMU(conn, nil); err == nil {
		t.Error("nobody answered and it is fine")
	}
}

// Every key a viewer can send needs a number in QEMU.
func TestQEMUKeys(t *testing.T) {
	for name, code := range protocol.KeyCodes {
		if number, known := qemuKeys[code]; !known && code > 88 || known && (number == 0 || number > 0xff) {
			t.Errorf("%s has no number", name)
		}
	}
	if key := usKeys['?']; key.code != 53 || !key.shift {
		t.Errorf("? is %+v", key)
	}
}

// The keyboard drops keys that come too fast, and one that was let go would
// stay down.
func TestQEMUKeysWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ours, theirs := net.Pipe()
		defer func() { _ = ours.Close() }()
		go func() { _, _ = io.Copy(io.Discard, theirs) }()
		bus, err := dbus.NewConn(ours)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = bus.Close() }()
		q := &QEMU{bus: bus}
		started := time.Now()
		for at := range 10 {
			if err := q.Input(protocol.KeyInput{Code: 30, Down: at%2 == 0}); err != nil {
				t.Fatal(err)
			}
			if at == 0 && time.Since(started) > 0 {
				t.Error("the first key waited")
			}
		}
		if took := time.Since(started); took != 9*keyPause {
			t.Errorf("10 changes took %v", took)
		}
	})
}

func TestInputAfterTheEnd(t *testing.T) {
	near, _ := net.Pipe()
	bus, err := dbus.NewConn(near)
	if err != nil {
		t.Fatal(err)
	}
	_ = bus.Close()
	done := make(chan error)
	go func() {
		done <- (&QEMU{bus: bus}).Input(protocol.KeyInput{Code: protocol.KeyCodes["Escape"], Down: true})
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Error("the input went to a QEMU that is gone")
		}
	case <-time.After(5 * time.Second):
		t.Error("the input waits for a QEMU that is gone")
	}
}
