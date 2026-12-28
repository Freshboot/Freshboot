//go:build linux

package screen

import (
	"image"
	"time"

	"github.com/godbus/dbus/v5"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// QEMU's numbers for mouse buttons.
const (
	qemuWheelUp    = 3
	qemuWheelDown  = 4
	qemuWheelLeft  = 7
	qemuWheelRight = 8
)

// keyPause is the least time between two changes of keys. The USB keyboard of
// QEMU gives the system one every 8 ms and drops what doesn't fit in its queue of
// 16, and a lost release is a key that stays down. Keys come in a burst when the
// connection of a person was stuck for a moment.
const keyPause = 10 * time.Millisecond

// qemuButtons has QEMU's number for each bit of PointerInput.Buttons.
var qemuButtons = []uint32{0, 1, 2, 5, 6}

// wheelNotch is one step of a wheel.
const wheelNotch = 120

func (q *QEMU) call(method string, arguments ...any) error {
	// Call would wait forever when QEMU is gone.
	return q.bus.Object("", qemuRoot+"/Console_0").Go(method, dbus.FlagNoReplyExpected, nil, arguments...).Err
}

// SetSize implements Source. The system in the machine decides if it follows.
func (q *QEMU) SetSize(size protocol.SetSize) error {
	// Graphics drivers only take widths they can divide by 8.
	width := uint32(max(320, min(size.Width, 7680))) &^ 7
	height := uint32(max(200, min(size.Height, 4320))) &^ 1
	scale := uint32(max(50, min(size.ScalePercent, 500)))
	if size.ScalePercent == 0 {
		scale = 100
	}
	// The size in millimeters tells the system how dense the pixels are.
	millimeters := func(pixels uint32) uint16 { return uint16(pixels * 254 * 100 / (96 * 10 * scale)) }
	return q.call(qemuConsole+".SetUIInfo", millimeters(width), millimeters(height), int32(0), int32(0), width, height)
}

// Shows says if the screen has this size now.
func (q *QEMU) Shows(width, height int) bool {
	size := q.size.Load()
	return size != nil && *size == image.Pt(width, height)
}

// Input implements Source.
func (q *QEMU) Input(event any) error {
	q.inputMu.Lock()
	defer q.inputMu.Unlock()
	switch event := event.(type) {
	case protocol.KeyInput:
		return q.key(event.Code, event.Down)
	case protocol.PointerInput:
		return q.point(event)
	case protocol.WheelInput:
		if err := q.turn(0, int(event.DY), qemuWheelUp, qemuWheelDown); err != nil {
			return err
		}
		return q.turn(1, int(event.DX), qemuWheelLeft, qemuWheelRight)
	case protocol.TouchInput:
		return q.touch(event)
	case protocol.TextInput:
		return Type(event.Text, q.key)
	}
	return nil
}

func (q *QEMU) key(code uint16, down bool) error {
	number, known := qemuKeys[code]
	if !known {
		// The first keys have the same number in both.
		if code == 0 || code > 88 {
			return nil
		}
		number = uint32(code)
	}
	time.Sleep(time.Until(q.nextKey))
	q.nextKey = time.Now().Add(keyPause)
	if down {
		return q.call(qemuKeyboard+".Press", number)
	}
	return q.call(qemuKeyboard+".Release", number)
}

func (q *QEMU) point(to protocol.PointerInput) error {
	size := q.size.Load()
	if size == nil || size.X == 0 || size.Y == 0 {
		return nil
	}
	x, y := uint32(min(int(to.X), size.X-1)), uint32(min(int(to.Y), size.Y-1))
	if err := q.call(qemuMouse+".SetAbsPosition", x, y); err != nil {
		return err
	}
	for bit, button := range qemuButtons {
		was, is := q.buttons>>bit&1 != 0, to.Buttons>>bit&1 != 0
		method := ".Press"
		if was == is {
			continue
		} else if was {
			method = ".Release"
		}
		if err := q.call(qemuMouse+method, button); err != nil {
			return err
		}
	}
	q.buttons = to.Buttons
	return nil
}

// turn adds up small turns until they make a whole notch.
func (q *QEMU) turn(axis, by int, less, more uint32) error {
	q.wheel[axis] += by
	for ; q.wheel[axis] >= wheelNotch; q.wheel[axis] -= wheelNotch {
		if err := q.click(more); err != nil {
			return err
		}
	}
	for ; q.wheel[axis] <= -wheelNotch; q.wheel[axis] += wheelNotch {
		if err := q.click(less); err != nil {
			return err
		}
	}
	return nil
}

func (q *QEMU) click(button uint32) error {
	if err := q.call(qemuMouse+".Press", button); err != nil {
		return err
	}
	return q.call(qemuMouse+".Release", button)
}

// touch uses the first finger as a mouse, which works in every system.
func (q *QEMU) touch(event protocol.TouchInput) error {
	if q.touching && event.Finger != q.finger {
		return nil
	}
	pointer := protocol.PointerInput{X: event.X, Y: event.Y}
	switch event.Phase {
	case protocol.TouchDown:
		q.touching, q.finger = true, event.Finger
		pointer.Buttons = protocol.ButtonLeft
	case protocol.TouchMove:
		if !q.touching {
			return nil
		}
		pointer.Buttons = protocol.ButtonLeft
	default:
		if !q.touching {
			return nil
		}
		q.touching = false
	}
	return q.point(pointer)
}

// Type types text with the keys of a US keyboard. There are no keys for other
// characters, and then nothing is typed.
func Type(text string, press func(code uint16, down bool) error) error {
	const shift = 42
	for _, char := range text {
		if _, known := usKeys[char]; !known {
			return protocol.Errorf(protocol.CodeNotSupported, "There is no key for %q", char)
		}
	}
	for _, char := range text {
		key := usKeys[char]
		if key.shift {
			if err := press(shift, true); err != nil {
				return err
			}
		}
		for _, down := range []bool{true, false} {
			if err := press(key.code, down); err != nil {
				return err
			}
		}
		if key.shift {
			if err := press(shift, false); err != nil {
				return err
			}
		}
	}
	return nil
}

// KeyParts cuts text into parts that each change at most changes keys, which
// is 4 or more. It is false when a character has no key.
func KeyParts(text string, changes int) ([]string, bool) {
	var parts []string
	start, used := 0, 0
	for at, char := range text {
		key, known := usKeys[char]
		if !known {
			return nil, false
		}
		n := 2
		if key.shift {
			n = 4
		}
		if used+n > changes && at > start {
			parts = append(parts, text[start:at])
			start, used = at, 0
		}
		used += n
	}
	if start < len(text) {
		parts = append(parts, text[start:])
	}
	return parts, true
}

type usKey struct {
	code  uint16
	shift bool
}

var usKeys = func() map[rune]usKey {
	keys := map[rune]usKey{'\n': {code: 28}, '\t': {code: 15}, ' ': {code: 57}}
	for _, row := range []struct {
		from           uint16
		plain, shifted string
	}{
		{2, "1234567890-=", "!@#$%^&*()_+"},
		{16, "qwertyuiop[]", "QWERTYUIOP{}"},
		{30, "asdfghjkl;'`", "ASDFGHJKL:\"~"},
		{43, "\\zxcvbnm,./", "|ZXCVBNM<>?"},
	} {
		for i := range row.plain {
			keys[rune(row.plain[i])] = usKey{code: row.from + uint16(i)}
			keys[rune(row.shifted[i])] = usKey{code: row.from + uint16(i), shift: true}
		}
	}
	return keys
}()

// qemuKeys has the keys whose number in QEMU is not the evdev code. The numbers
// are the first set of PC scan codes, with 0x80 for the ones after 0xe0. They
// come from the table of the keycodemapdb project that QEMU uses too.
var qemuKeys = map[uint16]uint32{
	85: 0x76, 89: 0x73, 90: 0x78, 91: 0x77, 92: 0x79, 93: 0x70, 94: 0x7b, 96: 0x9c,
	97: 0x9d, 98: 0xb5, 99: 0x54, 100: 0xb8, 102: 0xc7, 103: 0xc8, 104: 0xc9, 105: 0xcb,
	106: 0xcd, 107: 0xcf, 108: 0xd0, 109: 0xd1, 110: 0xd2, 111: 0xd3, 113: 0xa0, 114: 0xae,
	115: 0xb0, 116: 0xde, 117: 0x59, 119: 0xc6, 121: 0x7e, 122: 0xf2, 123: 0xf1, 124: 0x7d,
	125: 0xdb, 126: 0xdc, 127: 0xdd, 158: 0xea, 159: 0xe9, 163: 0x99, 164: 0xa2, 165: 0x90,
	166: 0xa4, 172: 0xb2, 173: 0xe7, 183: 0x5d, 184: 0x5e, 185: 0x5f, 186: 0x55, 187: 0x83,
	188: 0xf7, 189: 0x84, 190: 0x5a, 191: 0x74, 192: 0xf9, 193: 0x6d, 194: 0x6f, 217: 0xe5,
}
