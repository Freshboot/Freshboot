//go:build linux

package desktop

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// helperTime is how long the helper may take for something small.
	helperTime = 10 * time.Second
	// clipboardEvery is how often the clipboard is looked at after somebody did
	// something, and clipboardFor for how long.
	clipboardEvery = time.Second
	clipboardFor   = 5 * time.Second
	// typeAfter is how long keys need to arrive in the system.
	typeAfter = 20 * time.Millisecond
	// keysAtOnce is how many changes of keys are sent before the machine is
	// asked if it keeps up, half of what its keyboard holds. A machine that takes
	// longer than busyAfter to answer gets drainTime to read them.
	keysAtOnce = 8
	busyAfter  = 30 * time.Millisecond
	drainTime  = 150 * time.Millisecond
)

// display is the screen from QEMU with what only the helper can do for it: new
// sizes on systems that don't follow by themselves, and the clipboard.
type display struct {
	*screen.QEMU
	helper *helper.Link
	// size has the newest size that was not set yet.
	size chan protocol.Display
	// used says that somebody did something.
	used chan struct{}

	mu sync.Mutex
	// asked is the last size that somebody asked for, and shows says if the screen
	// has a size now.
	asked     protocol.SetSize
	shows     func(width, height int) bool
	clipboard string
	listens   atomic.Bool
}

func newDisplay(qemu *screen.QEMU, link *helper.Link) *display {
	return &display{
		QEMU: qemu, helper: link, size: make(chan protocol.Display, 1), used: make(chan struct{}, 1),
		asked: protocol.SetSize{Width: uint16(savedDisplay.Width), Height: uint16(savedDisplay.Height), ScalePercent: 100},
		shows: qemu.Shows,
	}
}

// Listen implements screen.Source.
func (d *display) Listen(listener screen.Listener) error {
	err := d.QEMU.Listen(listener)
	d.listens.Store(err == nil)
	return err
}

// SetSize implements screen.Source.
func (d *display) SetSize(size protocol.SetSize) error {
	// Like QEMU does it, so both ask for the same.
	size.Width, size.Height = size.Width&^7, size.Height&^1
	if size.ScalePercent == 0 {
		size.ScalePercent = 100
	}
	if d.has(size) {
		// Even the same size makes a desktop start over, and it forgets what the
		// mouse was doing.
		return nil
	}
	select {
	case <-d.size:
	default:
	}
	select {
	case d.size <- protocol.Display{Width: int(size.Width), Height: int(size.Height)}:
	default:
	}
	return d.QEMU.SetSize(size)
}

// has says if somebody asked for this size last, and the screen has it.
func (d *display) has(size protocol.SetSize) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	was := d.asked
	d.asked = size
	return size == was && d.shows(int(size.Width), int(size.Height))
}

// Input implements screen.Source.
func (d *display) Input(event any) error {
	select {
	case d.used <- struct{}{}:
	default:
	}
	if text, ok := event.(protocol.TextInput); ok {
		if parts, ok := screen.KeyParts(text.Text, keysAtOnce); ok {
			return typeKeys(d.helper, d.QEMU.Input, parts)
		}
	}
	err := d.QEMU.Input(event)
	if text, ok := event.(protocol.TextInput); ok && codeOf(err) == protocol.CodeNotSupported {
		ctx, cancel := context.WithTimeout(context.Background(), helperTime)
		defer cancel()
		// The keys from before go another way, and it is the slower one.
		time.Sleep(typeAfter)
		pasted, err := typeText(ctx, d.helper, d.QEMU.Input, text.Text)
		if pasted {
			d.known(text.Text)
		}
		return err
	}
	return err
}

// typeKeys types a part at a time and waits for the machine between them. The
// keyboard of QEMU holds 16 changes and drops the rest, so a machine that is too
// busy to take them would lose keys, and a lost release is a key that stays down.
func typeKeys(inside helper.Client, input func(event any) error, parts []string) error {
	answers := true
	for i, part := range parts {
		if i > 0 && answers {
			ctx, cancel := context.WithTimeout(context.Background(), helperTime)
			asked := time.Now()
			_, err := inside.Facts(ctx)
			cancel()
			answers = err == nil
			// It was busy, so keys may still wait in the keyboard.
			if time.Since(asked) > busyAfter {
				time.Sleep(drainTime)
			}
		}
		if err := input(protocol.TextInput{Text: part}); err != nil {
			return err
		}
	}
	return nil
}

func codeOf(err error) string {
	if err == nil {
		return ""
	}
	return protocol.AsError(err).Code
}

// typeText is for text with characters that no key types. A desktop that lets
// nobody type can still paste, and then the clipboard has the text.
func typeText(ctx context.Context, inside helper.Client, input func(event any) error, text string) (pasted bool, err error) {
	err = inside.Type(ctx, text)
	if code := codeOf(err); code != protocol.CodeNotSupported && code != protocol.CodeUnknownMethod {
		return false, err
	}
	if err := inside.SetClipboard(ctx, text); err != nil {
		return false, err
	}
	control, v := protocol.KeyCodes["ControlLeft"], protocol.KeyCodes["KeyV"]
	for _, key := range []protocol.KeyInput{{Code: control, Down: true}, {Code: v, Down: true}, {Code: v}, {Code: control}} {
		if err := input(key); err != nil {
			return true, err
		}
	}
	return true, nil
}

// known says what the clipboard has, so it is not news.
func (d *display) known(text string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.clipboard = text
}

// run does the slow part once the helper is there.
func (d *display) run(ctx context.Context) {
	var used time.Time
	var look <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case size := <-d.size:
			try(ctx, func(ctx context.Context) { _ = d.helper.SetScreenSize(ctx, size) })
		case <-d.used:
			used = time.Now()
			if look == nil {
				look = time.After(clipboardEvery)
			}
		case <-look:
			look = nil
			if time.Since(used) < clipboardFor {
				look = time.After(clipboardEvery)
			}
			try(ctx, d.lookAtClipboard)
		}
	}
}

func try(ctx context.Context, do func(context.Context)) {
	ctx, cancel := context.WithTimeout(ctx, helperTime)
	defer cancel()
	do(ctx)
}

func (d *display) lookAtClipboard(ctx context.Context) {
	if !d.listens.Load() {
		return
	}
	text, err := d.helper.Clipboard(ctx)
	if err != nil {
		return
	}
	d.mu.Lock()
	news := text != d.clipboard
	d.clipboard = text
	d.mu.Unlock()
	if news {
		d.OnClipboard(text)
	}
}
