package host

import (
	"context"
	"errors"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// pressTime is how long a key or button of a script stays down.
	pressTime = 20 * time.Millisecond
	// clickTime is how long a mouse button is held, and clickGap how long it
	// rests before the next click. Linux drops a press that follows within 25 ms
	// as a switch that bounces, and Android wants 40 ms for a double tap.
	clickTime = 50 * time.Millisecond
	clickGap  = 60 * time.Millisecond
)

// Input implements Backend.
func (h *Host) Input(_ context.Context, params protocol.InputParams) (protocol.None, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.None, error) {
		for _, event := range params.Events {
			if event.Type == protocol.InputButton && r.machine.system.Form == protocol.Desktop {
				return protocol.None{}, protocol.Errorf(protocol.CodeNotSupported, "Only phones and tablets have these buttons")
			}
			if err := play(ctx, r.session, event); err != nil {
				return protocol.None{}, err
			}
		}
		return protocol.None{}, nil
	})
}

// play does what a script asked for, the way a person would.
func play(ctx context.Context, session *screen.Session, event protocol.InputEvent) error {
	wait := func(length time.Duration) error {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(length):
			return nil
		}
	}
	pause := func() error { return wait(pressTime) }
	at := protocol.PointerInput{}
	if event.X != nil && event.Y != nil {
		at.X, at.Y = clamp16(*event.X), clamp16(*event.Y)
	}
	switch event.Type {
	case protocol.InputKey:
		code, known := protocol.KeyCodes[event.Key]
		if !known {
			return protocol.Errorf(protocol.CodeBadRequest, "There is no key called %s", event.Key)
		}
		if event.Action != "up" {
			if err := session.Input(protocol.KeyInput{Code: code, Down: true}); err != nil {
				return err
			}
		}
		if event.Action == "down" {
			return nil
		}
		if event.Action != "up" {
			if err := pause(); err != nil {
				return err
			}
		}
		return session.Input(protocol.KeyInput{Code: code})
	case protocol.InputText:
		return session.Input(protocol.TextInput{Text: event.Text})
	case protocol.InputMove:
		return session.Input(at)
	case protocol.InputClick:
		if err := session.Input(at); err != nil {
			return err
		}
		held := max(clickTime, time.Duration(min(event.HoldMs, 10_000))*time.Millisecond)
		for range max(1, event.Count) {
			at.Buttons = mouseButton(event.Button)
			err := errors.Join(session.Input(at), wait(held))
			at.Buttons = 0
			if err := errors.Join(err, session.Input(at), wait(clickGap)); err != nil {
				return err
			}
		}
		return nil
	case protocol.InputDrag:
		if event.ToX == nil || event.ToY == nil {
			return protocol.Errorf(protocol.CodeBadRequest, "A drag needs where it ends")
		}
		return drag(session, wait, at, int(clamp16(*event.ToX)), int(clamp16(*event.ToY)), mouseButton(event.Button))
	case protocol.InputButton:
		button, known := protocol.Buttons[event.Name]
		if !known {
			return protocol.Errorf(protocol.CodeBadRequest, "There is no button called %s", event.Name)
		}
		if err := session.Input(protocol.DeviceInput{Button: button, Down: true}); err != nil {
			return err
		}
		return errors.Join(pause(), session.Input(protocol.DeviceInput{Button: button}))
	case protocol.InputScroll:
		var turn protocol.WheelInput
		if event.DX != nil {
			turn.DX = int16(max(-32768, min(*event.DX, 32767)))
		}
		if event.DY != nil {
			turn.DY = int16(max(-32768, min(*event.DY, 32767)))
		}
		if event.X != nil && event.Y != nil {
			if err := session.Input(at); err != nil {
				return err
			}
		}
		return session.Input(turn)
	}
	return protocol.Errorf(protocol.CodeNotSupported, "This host does not know the input %s", event.Type)
}

func mouseButton(name string) byte {
	switch name {
	case "right":
		return protocol.ButtonRight
	case "middle":
		return protocol.ButtonMiddle
	}
	return protocol.ButtonLeft
}

// drag presses at a point, moves in small steps and lets go. A system only takes
// it for a drag when it sees the pointer move.
func drag(session *screen.Session, wait func(time.Duration) error, from protocol.PointerInput, toX, toY int, button byte) error {
	const steps = 20
	if err := session.Input(from); err != nil {
		return err
	}
	at := from
	at.Buttons = button
	err := errors.Join(session.Input(at), wait(5*pressTime))
	for step := 1; step <= steps && err == nil; step++ {
		at.X = uint16(int(from.X) + (toX-int(from.X))*step/steps)
		at.Y = uint16(int(from.Y) + (toY-int(from.Y))*step/steps)
		err = errors.Join(session.Input(at), wait(pressTime))
	}
	if err == nil {
		// A phone would fling what was dragged when the finger leaves at once.
		err = wait(5 * pressTime)
	}
	at.Buttons = 0
	return errors.Join(err, session.Input(at))
}

func clamp16(value int) uint16 { return uint16(max(0, min(value, 0xffff))) }
