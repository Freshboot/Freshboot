//go:build linux

package android

import (
	"context"
	"io"
	"net"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/test/bufconn"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/Freshboot/Freshboot/go/internal/android/control"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// fakeEmulator keeps the input it gets.
type fakeEmulator struct {
	control.UnimplementedEmulatorControllerServer

	input chan *control.InputEvent
	// listening is full while somebody gets the sound.
	listening chan struct{}
	off       func()
}

func (f *fakeEmulator) StreamAudio(_ *control.AudioFormat, stream grpc.ServerStreamingServer[control.AudioPacket]) error {
	f.listening <- struct{}{}
	defer func() { <-f.listening }()
	if err := stream.Send(&control.AudioPacket{Audio: make([]byte, 4)}); err != nil {
		return err
	}
	<-stream.Context().Done()
	time.Sleep(300 * time.Millisecond) // The real one looks now and then.
	return nil
}

// SetVmState ends the emulator like the real one: never when a stream is left.
func (f *fakeEmulator) SetVmState(context.Context, *control.VmRunState) (*emptypb.Empty, error) {
	select {
	case f.listening <- struct{}{}:
		f.off()
	default:
	}
	return &emptypb.Empty{}, nil
}

func (f *fakeEmulator) StreamInputEvent(stream grpc.ClientStreamingServer[control.InputEvent, emptypb.Empty]) error {
	for {
		event, err := stream.Recv()
		if err != nil {
			return err
		}
		f.input <- event
	}
}

func testDisplay(t *testing.T, form string) (*display, chan *control.InputEvent) {
	t.Helper()
	fake := &fakeEmulator{input: make(chan *control.InputEvent, 100), listening: make(chan struct{}, 1)}
	listener := bufconn.Listen(64 << 10)
	server := grpc.NewServer()
	control.RegisterEmulatorControllerServer(server, fake)
	go func() { _ = server.Serve(listener) }()
	conn, err := grpc.NewClient("passthrough:///x", grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return listener.DialContext(ctx) }))
	if err != nil {
		t.Fatal(err)
	}
	p := &phone{control: control.NewEmulatorControllerClient(conn), done: make(chan struct{})}
	fake.off = func() {
		p.err = errOff
		close(p.done)
	}
	d := newDisplay(p, screens[form])
	t.Cleanup(func() {
		_ = d.Close()
		_ = conn.Close()
		server.Stop()
	})
	return d, fake.input
}

type touched struct {
	x, y, finger int32
	down         bool
}

func touches(t *testing.T, input chan *control.InputEvent, count int) (all []touched) {
	t.Helper()
	for range count {
		event := <-input
		for _, touch := range event.GetTouchEvent().GetTouches() {
			all = append(all, touched{touch.GetX(), touch.GetY(), touch.GetIdentifier(), touch.GetPressure() > 0})
		}
	}
	return all
}

func TestTouch(t *testing.T) {
	d, input := testDisplay(t, "phone")
	for _, event := range []protocol.TouchInput{
		{Phase: protocol.TouchMove, Finger: 9, X: 1, Y: 1}, // Nobody touched before.
		{Phase: protocol.TouchDown, Finger: 200, X: 10, Y: 20},
		{Phase: protocol.TouchDown, Finger: 3, X: 30, Y: 40},
		{Phase: protocol.TouchMove, Finger: 200, X: 11, Y: 5000},
		{Phase: protocol.TouchUp, Finger: 200, X: 11, Y: 21},
		{Phase: protocol.TouchDown, Finger: 7, X: 50, Y: 60},
		{Phase: protocol.TouchUp, Finger: 3, X: 30, Y: 40},
	} {
		if err := d.Input(event); err != nil {
			t.Fatal(err)
		}
	}
	wanted := []touched{{10, 20, 0, true}, {30, 40, 1, true}, {11, 1599, 0, true}, {11, 21, 0, false}, {50, 60, 0, true}, {30, 40, 1, false}}
	if got := touches(t, input, len(wanted)); !slices.Equal(got, wanted) {
		t.Errorf("got %+v", got)
	}
}

func TestMouse(t *testing.T) {
	d, input := testDisplay(t, "phone")
	for _, event := range []any{
		protocol.PointerInput{X: 5, Y: 5},
		protocol.PointerInput{X: 100, Y: 200, Buttons: protocol.ButtonLeft},
		protocol.PointerInput{X: 110, Y: 200},
		protocol.PointerInput{X: 110, Y: 200, Buttons: protocol.ButtonRight},
		protocol.PointerInput{X: 110, Y: 200},
	} {
		if err := d.Input(event); err != nil {
			t.Fatal(err)
		}
	}
	if got := touches(t, input, 2); !slices.Equal(got, []touched{{100, 200, mouseFinger, true}, {110, 200, mouseFinger, false}}) {
		t.Errorf("got %+v", got)
	}
	for _, wanted := range []control.KeyboardEvent_KeyEventType{control.KeyboardEvent_keydown, control.KeyboardEvent_keyup} {
		if event := (<-input).GetKeyEvent(); event.GetKey() != "GoBack" || event.GetEventType() != wanted {
			t.Errorf("the right button gives %+v", event)
		}
	}
}

func TestText(t *testing.T) {
	d, input := testDisplay(t, "phone")
	if err := d.Input(protocol.TextInput{Text: "Hi"}); err != nil {
		t.Fatal(err)
	}
	for _, wanted := range []protocol.KeyInput{{Code: 42, Down: true}, {Code: 35, Down: true}, {Code: 35}, {Code: 42}, {Code: 23, Down: true}, {Code: 23}} {
		event := (<-input).GetKeyEvent()
		if event.GetKeyCode() != int32(wanted.Code) || event.GetEventType() != change(wanted.Down) || event.GetCodeType() != control.KeyboardEvent_Evdev {
			t.Errorf("got %+v and not %+v", event, wanted)
		}
	}
}

// Every corner of the picture has to stay the same corner of the screen.
func TestPlace(t *testing.T) {
	for rotation, corners := range map[control.Rotation_SkinRotation][2][2]int32{
		// Where the top left and the top right of the picture are.
		control.Rotation_PORTRAIT:          {{0, 0}, {719, 0}},
		control.Rotation_LANDSCAPE:         {{719, 0}, {719, 1599}},
		control.Rotation_REVERSE_PORTRAIT:  {{719, 1599}, {0, 1599}},
		control.Rotation_REVERSE_LANDSCAPE: {{0, 1599}, {0, 0}},
	} {
		width, height := 720, 1600
		if rotation&1 == 1 {
			width, height = height, width
		}
		d := &display{shown: shown{width, height, rotation}}
		for i, x := range []int{0, width - 1} {
			if gotX, gotY := d.place(x, 0); gotX != corners[i][0] || gotY != corners[i][1] {
				t.Errorf("%v: %d, 0 is at %d, %d", rotation, x, gotX, gotY)
			}
		}
	}
}

func TestStreamsEndWithThePhone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := &phone{done: make(chan struct{})}
		d := newDisplay(p, screens["phone"])
		tries := 0
		d.follow(func() error { tries++; return io.EOF })
		time.Sleep(time.Second)
		close(p.done)
		p.readers.Wait()
		if tries < 4 || tries > 6 {
			t.Errorf("it asked %d times in a second", tries)
		}
	})
}

// hears is somebody who gets the sound.
type hears struct {
	screen.Listener

	audio chan struct{}
}

func (h hears) Audio(time.Duration, []int16) { h.audio <- struct{}{} }

func TestOffWhileSomebodyWatches(t *testing.T) {
	d, _ := testDisplay(t, "phone")
	somebody := hears{audio: make(chan struct{}, 1)}
	d.follow(func() error { return d.sound(somebody) })
	<-somebody.audio
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if err := (&machine{phone: d.phone, screen: d}).off(ctx); err != nil {
		t.Error(err)
	}
}
