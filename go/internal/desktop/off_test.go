//go:build linux

package desktop

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

// ended is a machine that is over, or still running without an error.
type ended struct{ why error }

func (e ended) Done() <-chan struct{} {
	done := make(chan struct{})
	if e.why != nil {
		close(done)
	}
	return done
}

func (e ended) Err() error { return e.why }

func TestTurnedOff(t *testing.T) {
	lost := protocol.Errorf(protocol.CodeNotReady, "The link is gone")
	crashed := errors.New("it crashed")
	for _, test := range []struct {
		name       string
		asked, why error
		want       error
	}{
		{name: "off", why: vm.ErrOff},
		{name: "off before the answer", asked: lost, why: vm.ErrOff},
		{name: "crashed", asked: lost, why: crashed, want: crashed},
		{name: "still running", asked: lost, want: lost},
	} {
		err := turnedOff(t.Context(), test.asked, ended{test.why}, time.Millisecond)
		if !errors.Is(err, test.want) {
			t.Errorf("%s: got %v, want %v", test.name, err, test.want)
		}
	}
	if err := turnedOff(t.Context(), nil, ended{}, time.Millisecond); err == nil {
		t.Error("a machine that stays on was fine")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := turnedOff(ctx, nil, ended{}, time.Hour); !errors.Is(err, context.Canceled) {
		t.Errorf("did not stop: %v", err)
	}
}
