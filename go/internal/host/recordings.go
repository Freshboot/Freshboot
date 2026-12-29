package host

import (
	"context"
	"errors"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// recordingLimits keep a forgotten recording from filling the disk.
var recordingLimits = screen.Limits{Length: 8 * time.Hour, Bytes: 4 << 30}

// recording is a film that is being made.
type recording struct {
	film *screen.Recording
	// kept is closed when the artifact is there. Err is why it is not.
	kept chan struct{}
	err  error
}

// record starts a recording. It ends with stopRecording, a limit or the
// machine.
func (r *run) record() error {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.recording != nil {
		return nil
	}
	if r.ending {
		return errClosed
	}
	one, err := r.artifact(protocol.ArtifactRecording, "screen.mp4", "video/mp4")
	if err != nil {
		return err
	}
	film, err := r.session.Record(h.artifacts.path(one.ID), recordingLimits)
	if err != nil {
		h.artifacts.drop(one.ID)
		return err
	}
	rec := &recording{film: film, kept: make(chan struct{})}
	r.recording = rec
	h.send(protocol.RecordingStarted{Artifact: one.ID, Machine: one.Machine, Run: one.Run, At: one.At})
	h.work.Go(func() {
		defer close(rec.kept)
		<-film.Done()
		// What was filmed before a problem is still worth keeping.
		rec.err = film.Stop()
		one.Incomplete = film.Incomplete()
		_, err := h.keep(one)
		if err != nil {
			h.log.Error("could not keep a recording", "error", err)
			rec.err = errors.Join(rec.err, err)
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		if err != nil {
			h.send(protocol.ArtifactDropped{Artifact: one.ID})
		}
		r.recording = nil
	})
	return nil
}

// recordFromTheStart waits a moment for the screen to get the size that was
// asked for, since a film can't change its size.
func (r *run) recordFromTheStart() {
	wanted := r.machine.params.Display
	for range 40 {
		width, height := r.session.Bounds()
		if r.machine.system.Form != protocol.Desktop || width == wanted.Width && height == wanted.Height {
			break
		}
		select {
		case <-r.ctx.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
	}
	if err := r.record(); err != nil {
		h := r.machine.host
		h.log.Error("could not record a machine", "machine", r.machine.params.Machine, "error", err)
		h.mu.Lock()
		defer h.mu.Unlock()
		r.noted(protocol.LogEntry{
			At: protocol.Now(), Level: "error", Source: "freshboot", Text: "The recording did not start: " + err.Error(),
		})
	}
}

// Record implements Backend.
func (h *Host) Record(_ context.Context, params protocol.RecordParams) (none protocol.None, err error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return none, err
	}
	defer done()
	if params.On {
		return none, r.problem(r.record())
	}
	h.mu.Lock()
	rec := r.recording
	h.mu.Unlock()
	if rec == nil {
		return none, nil
	}
	_ = rec.film.Stop()
	<-rec.kept
	return none, rec.err
}
