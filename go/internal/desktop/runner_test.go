//go:build linux

package desktop

import (
	"context"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// restarting is a helper that goes away once before somebody is signed in.
type restarting struct {
	connects int
	gone     bool
}

func (r *restarting) Connect(context.Context) (helper.Facts, error) {
	r.connects++
	switch {
	case r.gone:
		return helper.Facts{}, protocol.Errorf(protocol.CodeNotReady, "The link is gone")
	case r.connects == 2: // It answers the mark and then turns off.
		return helper.Facts{}, protocol.Errorf(protocol.CodeTimedOut, "It took too long")
	}
	return helper.Facts{Session: r.connects == 3}, nil
}

func (r *restarting) Facts(context.Context) (helper.Facts, error) {
	return helper.Facts{}, protocol.Errorf(protocol.CodeTimedOut, "It took too long")
}

func TestSignedInAfterMoreRestarts(t *testing.T) {
	link := &restarting{}
	facts, err := signedIn(t.Context(), link)
	if err != nil || !facts.Session || link.connects != 3 {
		t.Fatalf("got %v after %d connections: %v", facts, link.connects, err)
	}
	if _, err := signedIn(t.Context(), &restarting{gone: true}); err == nil {
		t.Fatal("a machine that is gone was fine")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := signedIn(ctx, &restarting{}); err == nil {
		t.Fatal("did not stop")
	}
}
