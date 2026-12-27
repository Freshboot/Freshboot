package guest

import (
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/jezek/xgb/xproto"
	"github.com/jezek/xgb/xtest"
)

// xTyping has the keys we borrowed, the one used longest ago first.
var xTyping struct {
	sync.Mutex
	keys []xproto.Keycode
	last time.Time // when a key was pressed
}

const (
	// borrowedKeys is how many unused keys get a character at the same time.
	borrowedKeys = 16
	// keysSettle is how long programs may take to ask for the new keys. They
	// see what a key means now, not what it meant when it was pressed.
	keysSettle = 50 * time.Millisecond
	// keysReuse is how long a busy program may take to look up a key that was
	// pressed, before the key gets another character.
	keysReuse = 250 * time.Millisecond
)

var errNoKey = errors.New("all keys are in use")

// typeText gives keys that nobody uses the characters we need and presses them.
func (x11) typeText(text string) error {
	x, err := connectX()
	if err != nil {
		return err
	}
	if err := xtest.Init(x.Conn); err != nil {
		return err
	}
	xTyping.Lock()
	defer xTyping.Unlock()
	symbols := []xproto.Keysym{}
	for _, char := range text {
		symbols = append(symbols, keySymbol(char))
	}
	for len(symbols) > 0 {
		// As many as fit on the keys we have.
		end, wanted := 0, []xproto.Keysym{}
		for ; end < len(symbols); end++ {
			if slices.Contains(wanted, symbols[end]) {
				continue
			}
			if len(wanted) == borrowedKeys {
				break
			}
			wanted = append(wanted, symbols[end])
		}
		keys, err := x.keysFor(wanted)
		if err != nil {
			return err
		}
		for _, symbol := range symbols[:end] {
			for _, event := range []byte{xproto.KeyPress, xproto.KeyRelease} {
				if err := xtest.FakeInputChecked(x.Conn, event, byte(keys[symbol]), 0, x.root, 0, 0, 0).Check(); err != nil {
					return err
				}
			}
		}
		xTyping.last = time.Now()
		symbols = symbols[end:]
	}
	return nil
}

// keysFor finds or makes a key for each symbol.
func (x *xSession) keysFor(symbols []xproto.Keysym) (map[xproto.Keysym]xproto.Keycode, error) {
	setup := xproto.Setup(x.Conn)
	first := setup.MinKeycode
	reply, err := xproto.GetKeyboardMapping(x.Conn, first, byte(setup.MaxKeycode-first)+1).Reply()
	if err != nil {
		return nil, err
	}
	wide := int(reply.KeysymsPerKeycode)
	found := map[xproto.Keysym]xproto.Keycode{}
	unused := []xproto.Keycode{}
	for at := 0; wide > 0 && at+wide <= len(reply.Keysyms); at += wide {
		key, row := first+xproto.Keycode(at/wide), reply.Keysyms[at:at+wide]
		if !slices.ContainsFunc(row, func(symbol xproto.Keysym) bool { return symbol != 0 }) {
			unused = append(unused, key)
		} else if slices.Contains(symbols, row[0]) && (slices.Contains(xTyping.keys, key) || isRealKey(row[0])) {
			found[row[0]] = key
		}
	}
	// The keys in use now go to the end, so they are the last ones to change.
	for symbol, key := range found {
		if isRealKey(symbol) {
			continue
		}
		xTyping.keys = append(slices.DeleteFunc(xTyping.keys, func(one xproto.Keycode) bool { return one == key }), key)
	}
	changed := false
	for _, symbol := range symbols {
		if found[symbol] != 0 {
			continue
		}
		var key xproto.Keycode
		switch {
		case len(xTyping.keys) < borrowedKeys && len(unused) > 0:
			// The high ones are the least likely to be on a real keyboard.
			key, unused = unused[len(unused)-1], unused[:len(unused)-1]
		case len(xTyping.keys) > 0:
			time.Sleep(time.Until(xTyping.last.Add(keysReuse)))
			key, xTyping.keys = xTyping.keys[0], xTyping.keys[1:]
		default:
			return nil, errNoKey
		}
		xTyping.keys = append(xTyping.keys, key)
		// The same with and without Shift.
		if err := xproto.ChangeKeyboardMappingChecked(x.Conn, 1, key, 2, []xproto.Keysym{symbol, symbol}).Check(); err != nil {
			return nil, err
		}
		found[symbol] = key
		changed = true
	}
	if changed {
		time.Sleep(keysSettle)
	}
	return found, nil
}

// keySymbol is the number X11 has for a key that types this.
func keySymbol(char rune) xproto.Keysym {
	switch {
	case char == '\n':
		return 0xff0d // Return
	case char == '\t':
		return 0xff09 // Tab
	case char < 0x100:
		return xproto.Keysym(char)
	}
	return 0x01000000 | xproto.Keysym(char)
}

// isRealKey says if every keyboard has this key in every layout, like Return.
func isRealKey(symbol xproto.Keysym) bool { return symbol>>8 == 0xff }
