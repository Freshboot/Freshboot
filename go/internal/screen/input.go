package screen

import (
	"slices"
	"sync"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// controls is the one way input reaches a machine. It remembers what is held
// down and by whom, so nothing stays pressed when a person leaves.
type controls struct {
	source Source

	mu      sync.Mutex
	by      *viewer
	keys    []uint16
	buttons []byte
	fingers map[byte]protocol.TouchInput
	pointer protocol.PointerInput
}

// take passes on one event. When someone else took over control, what the last
// one held is let go first. A command from the API has no viewer.
func (c *controls) take(by *viewer, event any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.by != by {
		if err := c.release(); err != nil {
			return err
		}
		c.by = by
	}
	switch event := event.(type) {
	case protocol.KeyInput:
		c.keys = hold(c.keys, event.Code, event.Down)
	case protocol.PointerInput:
		c.pointer = event
	case protocol.DeviceInput:
		c.buttons = hold(c.buttons, event.Button, event.Down)
	case protocol.TouchInput:
		if c.fingers == nil {
			c.fingers = map[byte]protocol.TouchInput{}
		}
		if event.Phase == protocol.TouchUp || event.Phase == protocol.TouchCancel {
			delete(c.fingers, event.Finger)
		} else {
			c.fingers[event.Finger] = event
		}
	case protocol.ReleaseInput:
		return c.release()
	}
	return c.source.Input(event)
}

func hold[T comparable](held []T, code T, down bool) []T {
	at := slices.Index(held, code)
	switch {
	case down && at < 0:
		return append(held, code)
	case !down && at >= 0:
		return slices.Delete(held, at, at+1)
	}
	return held
}

// left lets go of what a viewer still held.
func (c *controls) left(by *viewer) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.by == by {
		_ = c.release()
		c.by = nil
	}
}

func (c *controls) release() error {
	var events []any
	for _, code := range slices.Backward(c.keys) {
		events = append(events, protocol.KeyInput{Code: code})
	}
	for _, button := range slices.Backward(c.buttons) {
		events = append(events, protocol.DeviceInput{Button: button})
	}
	if c.pointer.Buttons != 0 {
		c.pointer.Buttons = 0
		events = append(events, c.pointer)
	}
	for _, finger := range c.fingers {
		finger.Phase = protocol.TouchCancel
		events = append(events, finger)
	}
	c.keys, c.buttons, c.fingers = nil, nil, nil
	for _, event := range events {
		if err := c.source.Input(event); err != nil {
			return err
		}
	}
	return nil
}
