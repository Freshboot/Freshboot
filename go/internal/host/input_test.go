package host

import (
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/screen/screentest"
)

func TestDoubleClickIsNotABounce(t *testing.T) {
	var presses, releases []time.Time
	source := &screentest.Source{OnInput: func(event any) {
		pointer, ok := event.(protocol.PointerInput)
		switch {
		case ok && pointer.Buttons != 0:
			presses = append(presses, time.Now())
		case ok && len(presses) > len(releases):
			releases = append(releases, time.Now())
		}
	}}
	session, err := screen.New(source, screen.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = session.Close() }()
	x, y := 10, 10
	if err := play(t.Context(), session, protocol.InputEvent{Type: protocol.InputClick, X: &x, Y: &y, Count: 2}); err != nil {
		t.Fatal(err)
	}
	if len(presses) != 2 || len(releases) != 2 {
		t.Fatalf("%d presses and %d releases", len(presses), len(releases))
	}
	const bounce = 40 * time.Millisecond
	if held, rest := releases[0].Sub(presses[0]), presses[1].Sub(releases[0]); held < bounce || rest < bounce {
		t.Errorf("held %v and rested %v", held, rest)
	}
}
