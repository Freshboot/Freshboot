//go:build linux

package desktop

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// typist is a helper that can or can't type.
type typist struct {
	helper.Client
	answer           error
	typed, clipboard string
}

func (h *typist) Type(_ context.Context, text string) error {
	if h.answer == nil {
		h.typed = text
	}
	return h.answer
}

func (h *typist) SetClipboard(_ context.Context, text string) error {
	h.clipboard = text
	return nil
}

func TestTypeText(t *testing.T) {
	const text = "é 😀"
	other := errors.New("broken")
	for name, test := range map[string]struct {
		answer error
		pastes bool
	}{
		"the helper types":           {},
		"the desktop lets nobody":    {helper.ErrCantTell, true},
		"an old helper":              {protocol.Errorf(protocol.CodeUnknownMethod, "What?"), true},
		"another problem stays that": {other, false},
	} {
		t.Run(name, func(t *testing.T) {
			inside := &typist{answer: test.answer}
			var keys []protocol.KeyInput
			pasted, err := typeText(t.Context(), inside, func(event any) error {
				keys = append(keys, event.(protocol.KeyInput))
				return nil
			}, text)
			if pasted != test.pastes || (err != nil) != (test.answer != nil && !test.pastes) {
				t.Fatalf("pasted %v, %v", pasted, err)
			}
			if !test.pastes {
				if len(keys) > 0 || inside.clipboard != "" || (test.answer == nil && inside.typed != text) {
					t.Errorf("typed %q, clipboard %q, keys %v", inside.typed, inside.clipboard, keys)
				}
				return
			}
			control, v := protocol.KeyCodes["ControlLeft"], protocol.KeyCodes["KeyV"]
			want := []protocol.KeyInput{{Code: control, Down: true}, {Code: v, Down: true}, {Code: v}, {Code: control}}
			if inside.clipboard != text || !slices.Equal(keys, want) {
				t.Errorf("clipboard %q, keys %v", inside.clipboard, keys)
			}
		})
	}
}

func TestSameSize(t *testing.T) {
	d := newDisplay(nil, nil)
	shown := [2]int{savedDisplay.Width, savedDisplay.Height}
	d.shows = func(width, height int) bool { return shown == [2]int{width, height} }
	asks := func(width, height, scale int) bool {
		return !d.has(protocol.SetSize{Width: uint16(width), Height: uint16(height), ScalePercent: uint16(scale)})
	}
	if asks(shown[0], shown[1], 100) {
		t.Error("the size of the save was asked for again")
	}
	if !asks(1920, 1080, 100) {
		t.Error("a new size was not asked for")
	}
	if !asks(1920, 1080, 100) {
		t.Error("a size that is not there yet was not asked for again")
	}
	shown = [2]int{1920, 1080}
	if asks(1920, 1080, 100) {
		t.Error("the size on the screen was asked for again")
	}
	if !asks(1920, 1080, 150) {
		t.Error("a new scale was not asked for")
	}
}
