package host

import (
	"context"
	"os"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// A window that just opened gets this long to draw itself before its picture.
	drawTime     = time.Second
	mostDrawTime = 15 * time.Second
	// windowShare is how much of the screen has to be new for that.
	windowShare = 0.03
)

// Screenshot implements Backend.
func (h *Host) Screenshot(_ context.Context, params protocol.MachineParams) (protocol.ArtifactResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (result protocol.ArtifactResult, err error) {
		content, err := r.session.Screenshot(ctx)
		if err != nil {
			return result, err
		}
		result.Artifact, err = r.keepPicture(content, "")
		return result, err
	})
}

// keepPicture keeps a PNG of the screen. Moment is empty when a person asked.
func (r *run) keepPicture(content []byte, moment string) (protocol.Artifact, error) {
	h := r.machine.host
	one, err := r.artifact(protocol.ArtifactScreenshot, "screen.png", "image/png")
	if err != nil {
		return one, err
	}
	one.Moment = moment
	if err := os.WriteFile(h.artifacts.path(one.ID), content, 0o600); err != nil {
		h.artifacts.drop(one.ID)
		return one, err
	}
	return h.keep(one)
}

// shoot keeps the screen as it is now, by itself, when there is a picture. The
// PNG is made in the background.
func (r *run) shoot(session *screen.Session, moment string) {
	if session == nil {
		return
	}
	encode := session.Snapshot()
	if encode == nil {
		return
	}
	h := r.machine.host
	h.work.Go(func() {
		content, err := encode()
		if err == nil {
			_, err = r.keepPicture(content, moment)
		}
		if err != nil {
			h.log.Warn("could not keep a screenshot", "machine", r.machine.params.Machine, "error", err)
		}
	})
}

// painted is how much was drawn on the screen until now. The caller holds the
// lock of the host.
func (r *run) painted() float64 {
	if r.session == nil {
		return 0
	}
	screens, _ := r.session.Painted()
	return screens
}

// shootOnceThere keeps the screen once the window that just opened has drawn
// itself. Before is what was painted when the app was started. On a slow server
// a window is there seconds before anybody can see it. The caller holds the
// lock of the host.
func (r *run) shootOnceThere(moment protocol.StateName, before float64) {
	h := r.machine.host
	drawn := make(chan struct{})
	r.drawing = drawn
	h.work.Go(func() {
		defer close(drawn)
		began := time.Now()
		look := time.NewTicker(drawTime / 4)
		defer look.Stop()
		for {
			select {
			case <-r.ctx.Done():
				return
			case <-look.C:
			}
			h.mu.Lock()
			session := r.session
			h.mu.Unlock()
			if session == nil {
				return
			}
			painted, quiet := session.Painted()
			there := moment != protocol.Opened || painted-before >= windowShare && quiet >= drawTime/2
			if waited := time.Since(began); waited >= mostDrawTime || waited >= drawTime && there {
				r.shoot(session, string(moment))
				return
			}
		}
	})
}
