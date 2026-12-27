package protocol

import (
	"encoding/binary"
	"encoding/json/v2"
	"errors"
	"fmt"
	"unicode/utf8"
)

// The first byte of every message on a screen stream. ARCHITECTURE.md has the
// layout of each. Numbers are big endian.
const (
	FrameTiles        byte = 0x01
	FrameVideo        byte = 0x02
	FrameAudio        byte = 0x03
	FrameCursor       byte = 0x04
	FrameClipboard    byte = 0x05
	FrameSize         byte = 0x06
	FrameControl      byte = 0x07
	FrameInput        byte = 0x10
	FrameSetClipboard byte = 0x11
	FrameSetSize      byte = 0x12
	FrameViewer       byte = 0x20
)

const (
	// MaxViewerFrame is the largest message a viewer may send, in bytes.
	MaxViewerFrame = 256<<10 + 1
	// MaxScreenFrame is the largest message a host may send, in bytes.
	MaxScreenFrame = 16 << 20
)

// Formats of a tile.
const (
	TileJPEG byte = 1
	TilePNG  byte = 2
	TileWebP byte = 3
)

// Tile is one changed part of a picture.
type Tile struct {
	X, Y, Width, Height uint16
	Format              byte
	Data                []byte
}

// Tiles is a change of the picture, or part of one.
type Tiles struct {
	Sequence uint32
	// Time is in microseconds, on the clock that video and sound share.
	Time uint64
	// Lossless means the picture is exact now.
	Lossless bool
	// More means other messages follow for the same picture.
	More  bool
	Tiles []Tile
}

// Encode writes the message.
func (f Tiles) Encode() []byte {
	size := 16
	for _, tile := range f.Tiles {
		size += 13 + len(tile.Data)
	}
	out := make([]byte, 0, size)
	out = append(out, FrameTiles)
	out = binary.BigEndian.AppendUint32(out, f.Sequence)
	out = binary.BigEndian.AppendUint64(out, f.Time)
	out = append(out, bit(f.Lossless, 0)|bit(f.More, 1))
	out = appendU16(out, uint16(len(f.Tiles)))
	for _, tile := range f.Tiles {
		out = appendU16(out, tile.X, tile.Y, tile.Width, tile.Height)
		out = append(out, tile.Format)
		out = binary.BigEndian.AppendUint32(out, uint32(len(tile.Data)))
		out = append(out, tile.Data...)
	}
	return out
}

// Video is one encoded picture, H.264 in Annex B form.
type Video struct {
	Sequence uint32
	Time     uint64
	KeyFrame bool
	// The part of the picture that is new. Only this is drawn, since the rest
	// may already be shown sharper. Without a size nothing is drawn, but the
	// decoder still needs the picture.
	X, Y, Width, Height uint16
	Data                []byte
}

// Encode writes the message.
func (f Video) Encode() []byte {
	out := make([]byte, 0, 22+len(f.Data))
	out = append(out, FrameVideo)
	out = binary.BigEndian.AppendUint32(out, f.Sequence)
	out = binary.BigEndian.AppendUint64(out, f.Time)
	out = append(out, bit(f.KeyFrame, 0))
	out = appendU16(out, f.X, f.Y, f.Width, f.Height)
	return append(out, f.Data...)
}

// Audio is one Opus packet of 20 ms, 48 kHz stereo.
type Audio struct {
	Time uint64
	Data []byte
}

// Encode writes the message.
func (f Audio) Encode() []byte {
	out := make([]byte, 0, 9+len(f.Data))
	out = append(out, FrameAudio)
	out = binary.BigEndian.AppendUint64(out, f.Time)
	return append(out, f.Data...)
}

// CursorHidden is the message for no pointer.
func CursorHidden() []byte { return []byte{FrameCursor, 0} }

// CursorShape is a new look of the pointer.
type CursorShape struct {
	Width, Height, HotX, HotY uint16
	PNG                       []byte
}

// Encode writes the message.
func (f CursorShape) Encode() []byte {
	out := appendU16([]byte{FrameCursor, 1}, f.Width, f.Height, f.HotX, f.HotY)
	return append(out, f.PNG...)
}

// CursorMoved is for a pointer the machine moved by itself.
func CursorMoved(x, y uint16) []byte {
	return appendU16([]byte{FrameCursor, 2}, x, y)
}

// EncodeClipboard writes the text a machine copied.
func EncodeClipboard(text string) []byte {
	return append([]byte{FrameClipboard}, text...)
}

// ScreenSize is the size of the picture. It comes before the first picture and
// again when it changes.
type ScreenSize struct {
	// Width and Height are the machine's screen. Input uses these pixels.
	Width, Height uint16
	// PictureWidth and PictureHeight are what tiles and video are drawn in.
	PictureWidth, PictureHeight uint16
	ScalePercent                uint16
	// Rotation is 0, 90, 180 or 270 degrees.
	Rotation uint16
}

// Encode writes the message.
func (f ScreenSize) Encode() []byte {
	return appendU16([]byte{FrameSize}, f.Width, f.Height, f.PictureWidth, f.PictureHeight, f.ScalePercent, f.Rotation)
}

// Screen modes.
const (
	ModeTiles = "tiles"
	ModeVideo = "video"
)

// ControlMode says what follows on this stream.
type ControlMode struct {
	Type  string `json:"type"` // "mode"
	Mode  string `json:"mode"`
	Codec string `json:"codec,omitzero"`
	Audio bool   `json:"audio"`
}

// ControlPong answers a ping.
type ControlPong struct {
	Type string `json:"type"` // "pong"
	ID   uint64 `json:"id"`
}

// ControlEnded is the last message of a stream that ends on purpose.
type ControlEnded struct {
	Type    string `json:"type"` // "ended"
	Code    string `json:"code"`
	Message string `json:"message"`
}

// EncodeControl writes one of the Control types.
func EncodeControl(control any) ([]byte, error) {
	text, err := json.Marshal(control)
	return append([]byte{FrameControl}, text...), err
}

// ViewerControl is what a viewer asks for, by its type.
type ViewerControl struct {
	// Type is start, pause, seen, key_frame or ping.
	Type     string   `json:"type"`
	Modes    []string `json:"modes,omitzero"`
	Audio    bool     `json:"audio,omitzero"`
	MaxFPS   int      `json:"maxFps,omitzero"`
	MaxWidth int      `json:"maxWidth,omitzero"`
	Sequence uint32   `json:"sequence,omitzero"`
	ID       uint64   `json:"id,omitzero"`
}

// KeyInput is a key by its evdev code.
type KeyInput struct {
	Code uint16
	Down bool
}

// Bits of PointerInput.Buttons.
const (
	ButtonLeft byte = 1 << iota
	ButtonMiddle
	ButtonRight
	ButtonBack
	ButtonForward
)

// PointerInput is where the pointer is and which buttons are down.
type PointerInput struct {
	X, Y    uint16
	Buttons byte
}

// WheelInput is a turn of the wheel. 120 is one notch, down is positive.
type WheelInput struct{ DX, DY int16 }

// Phases of a touch.
const (
	TouchDown byte = iota
	TouchMove
	TouchUp
	TouchCancel
)

// TouchInput is one finger.
type TouchInput struct {
	Finger, Phase byte
	X, Y          uint16
}

// TextInput is typed text.
type TextInput struct{ Text string }

// Buttons of a phone.
const (
	DeviceBack byte = iota + 1
	DeviceHome
	DeviceRecents
	DeviceVolumeUp
	DeviceVolumeDown
	DevicePower
	DeviceRotate
)

// DeviceInput is a button of a phone.
type DeviceInput struct {
	Button byte
	Down   bool
}

// ReleaseInput lets go of every key, button and finger.
type ReleaseInput struct{}

// SetClipboard puts a text in the machine's clipboard.
type SetClipboard struct{ Text string }

// SetSize asks for another screen size.
type SetSize struct{ Width, Height, ScalePercent uint16 }

// ErrFrame is a message from a viewer that makes no sense.
var ErrFrame = errors.New("broken screen message")

// ReadViewerFrame reads one message from a viewer. It gives one of the Input
// types, SetClipboard, SetSize or ViewerControl. A type this version does not
// know gives nil and no error.
func ReadViewerFrame(data []byte) (any, error) {
	if len(data) == 0 || len(data) > MaxViewerFrame {
		return nil, ErrFrame
	}
	rest := data[1:]
	switch data[0] {
	case FrameInput:
		return readInput(rest)
	case FrameSetClipboard:
		if !utf8.Valid(rest) {
			return nil, ErrFrame
		}
		return SetClipboard{Text: string(rest)}, nil
	case FrameSetSize:
		if len(rest) != 6 {
			return nil, ErrFrame
		}
		return SetSize{u16(rest), u16(rest[2:]), u16(rest[4:])}, nil
	case FrameViewer:
		var control ViewerControl
		if err := json.Unmarshal(rest, &control); err != nil {
			return nil, fmt.Errorf("%w: %w", ErrFrame, err)
		}
		return control, nil
	}
	return nil, nil
}

// Lengths of the input kinds with a fixed one, after the kind byte.
var inputLength = map[byte]int{1: 3, 2: 5, 3: 4, 4: 6, 6: 2, 7: 0}

func readInput(data []byte) (any, error) {
	if len(data) == 0 {
		return nil, ErrFrame
	}
	kind, rest := data[0], data[1:]
	if want, fixed := inputLength[kind]; fixed && len(rest) != want {
		return nil, ErrFrame
	}
	switch kind {
	case 1:
		return KeyInput{Down: rest[0] != 0, Code: u16(rest[1:])}, nil
	case 2:
		return PointerInput{X: u16(rest), Y: u16(rest[2:]), Buttons: rest[4]}, nil
	case 3:
		return WheelInput{DX: int16(u16(rest)), DY: int16(u16(rest[2:]))}, nil
	case 4:
		if rest[1] > TouchCancel {
			return nil, ErrFrame
		}
		return TouchInput{Finger: rest[0], Phase: rest[1], X: u16(rest[2:]), Y: u16(rest[4:])}, nil
	case 5:
		if !utf8.Valid(rest) {
			return nil, ErrFrame
		}
		return TextInput{Text: string(rest)}, nil
	case 6:
		if rest[0] < DeviceBack || rest[0] > DeviceRotate {
			return nil, ErrFrame
		}
		return DeviceInput{Button: rest[0], Down: rest[1] != 0}, nil
	case 7:
		return ReleaseInput{}, nil
	}
	return nil, nil
}

func u16(data []byte) uint16 { return binary.BigEndian.Uint16(data) }

func appendU16(out []byte, values ...uint16) []byte {
	for _, value := range values {
		out = binary.BigEndian.AppendUint16(out, value)
	}
	return out
}

func bit(on bool, at uint) byte {
	if on {
		return 1 << at
	}
	return 0
}
