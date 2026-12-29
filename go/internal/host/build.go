package host

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

// build is a system that is being made.
type build struct {
	host   *Host
	order  systems.Order
	cancel context.CancelCauseFunc
	// watched is what the build shows right now, or nil. The lock of the host
	// is for it too.
	watched *screen.Session
}

// BuildSystem implements Backend.
func (h *Host) BuildSystem(_ context.Context, params protocol.SystemsBuildParams) (none protocol.None, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	system, err := h.system(params.System)
	switch {
	case err != nil:
		return none, err
	case h.stopping:
		return none, errStopping
	case h.builds[system.ID] != nil:
		return none, protocol.Errorf(protocol.CodeConflict, "%s is being built already", system.Name)
	case params.Refresh && system.State != protocol.SystemReady:
		return none, protocol.Errorf(protocol.CodeNotReady, "%s has to be built before it can be updated", system.Name)
	}
	for _, license := range system.Licenses {
		// It was accepted before the build that is updated now.
		if !params.Refresh && !slices.ContainsFunc(params.Accepted, func(a protocol.Accepted) bool { return a.License == license }) {
			return none, protocol.Errorf("license_needed", "Somebody has to accept the license of %s first", system.Name)
		}
	}
	h.startBuild(*system, systems.Order{System: system.ID, Refresh: params.Refresh, Accepted: params.Accepted, Source: params.Source})
	return none, nil
}

// startBuild runs a build in the background. The caller holds the lock.
func (h *Host) startBuild(system protocol.System, order systems.Order) {
	ctx, cancel := context.WithCancelCause(h.ctx)
	b := &build{host: h, order: order, cancel: cancel}
	h.builds[system.ID] = b
	h.work.Go(func() {
		defer cancel(nil)
		b.run(ctx, system)
	})
}

// resumeBuilds goes on with what a crash or a restart stopped. The caller holds
// the lock.
func (h *Host) resumeBuilds() {
	for _, order := range h.config.Builder.Unfinished() {
		if system, err := h.system(order.System); err == nil {
			h.log.Info("going on with a build", "system", order.System)
			h.startBuild(*system, order)
		}
	}
}

func (b *build) change(with func(*protocol.System)) {
	h := b.host
	h.mu.Lock()
	defer h.mu.Unlock()
	system, err := h.system(b.order.System)
	if err != nil {
		return
	}
	with(system)
	h.send(protocol.SystemsChanged{System: *system})
}

// Progress implements systems.Watch.
func (b *build) Progress(progress protocol.BuildProgress) {
	b.change(func(s *protocol.System) {
		if s.State != protocol.SystemReady {
			s.State = protocol.SystemBuilding
		}
		progress.Screen = b.watched != nil
		s.Build = &progress
	})
}

// Screen implements systems.Watch.
func (b *build) Screen(source screen.Source) {
	h := b.host
	var session *screen.Session
	if source != nil {
		var err error
		if session, err = screen.New(watchOnly{source}, h.config.Screens); err != nil {
			h.log.Warn("nobody can watch a build", "system", b.order.System, "error", err)
			session = nil
		}
	}
	h.mu.Lock()
	before := b.watched
	b.watched = session
	h.mu.Unlock()
	if before != nil {
		_ = before.Close() // It has nothing of its own to close.
	}
	b.change(func(s *protocol.System) {
		if s.Build != nil {
			now := *s.Build
			now.Screen = session != nil
			s.Build = &now
		}
	})
}

// watchOnly is a screen that people can only look at. A click could ruin what
// is being installed.
type watchOnly struct{ screen.Source }

func (watchOnly) Input(any) error                { return nil }
func (watchOnly) SetSize(protocol.SetSize) error { return nil }
func (watchOnly) SetClipboard(string) error      { return nil }

// Close leaves the screen to the one who builds.
func (watchOnly) Close() error { return nil }

// openBuild shows the screen of a build.
func (h *Host) openBuild(id protocol.SystemID) (ServeStream, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	b := h.builds[id]
	if b == nil {
		return nil, protocol.Errorf(protocol.CodeNotFound, "Nothing is being built")
	}
	session := b.watched
	if session == nil {
		return nil, protocol.Errorf(protocol.CodeNotReady, "This part of the build has no screen")
	}
	return func(ctx context.Context, stream *Stream) error { return session.Serve(ctx, stream) }, nil
}

// run makes a system. One that worked before keeps working until the new one is
// there, and when that fails.
func (b *build) run(ctx context.Context, was protocol.System) {
	h := b.host
	made, err := b.withRoom(ctx, was)
	b.change(func(s *protocol.System) {
		delete(h.builds, was.ID)
		switch {
		case err == nil:
			*s = made
			for key := range h.prepared {
				if key.system == was.ID {
					delete(h.prepared, key)
				}
			}
			// These are copies of the old one.
			for _, spare := range slices.Clone(h.spares) {
				if spare.kind.system == was.ID {
					h.dropSpare(spare)
				}
			}
			h.prepareSystem(made)
		case ctx.Err() != nil:
			s.State, s.Error = was.State, was.Error
		default:
			h.log.Error("building a system failed", "system", was.ID, "error", err)
			s.Error = protocol.AsError(err)
			if was.State != protocol.SystemReady {
				s.State = protocol.SystemFailed
			}
		}
		s.Build = nil
	})
	h.mu.Lock()
	defer h.mu.Unlock()
	h.schedule()
}

// Used is the room the build takes so far. Its memory is left out, so that is
// counted twice while it builds.
func (b *build) Used() Room { return Room{DiskMb: b.host.config.Builder.Written(b.order.System)} }

// withRoom waits until there is room for the build.
func (b *build) withRoom(ctx context.Context, system protocol.System) (protocol.System, error) {
	h := b.host
	all := Room{needs(system, system.Sizes[0]).MemoryMb, systems.DiskToBuild(system.ID)}
	if message := h.neverFits(all); message != "" {
		return system, protocol.Errorf(protocol.CodeNoRoom, "%s", message)
	}
	started := protocol.Now()
	for said := ""; ; {
		// One that goes on after a restart has a part already.
		used := b.Used()
		need := Room{all.MemoryMb, max(0, all.DiskMb-used.DiskMb)}
		h.mu.Lock()
		missing, left := h.missing(need), h.left(h.config.Usage())
		var room *claim
		if missing == "" {
			room = h.take(all)
			room.copy, room.used = b, used
		}
		h.mu.Unlock()
		if room != nil {
			defer h.release(room)
			break
		}
		if said == "" {
			if err := h.config.Builder.Wait(b.order); err != nil {
				return system, err
			}
		}
		free := left.MemoryMb
		if missing == waitDisk {
			free = left.DiskMb
		}
		if message := fmt.Sprintf("%s, %s is free for it now", waitingFor(missing, need), gigabytes(max(0, free))); message != said {
			b.Progress(protocol.BuildProgress{Step: "wait", Number: 1, Steps: 1, Message: message, StartedAt: started})
			said = message
		}
		select {
		case <-ctx.Done():
			if errors.Is(context.Cause(ctx), systems.ErrCancelled) {
				h.config.Builder.Forget(system.ID)
			}
			return system, ctx.Err()
		case <-time.After(tickEvery):
		}
	}
	return h.config.Builder.Build(ctx, b.order, b)
}

// CancelBuild implements Backend.
func (h *Host) CancelBuild(_ context.Context, params protocol.SystemParams) (protocol.None, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	running := h.builds[params.System]
	if running == nil {
		return protocol.None{}, protocol.Errorf(protocol.CodeNotFound, "Nothing is being built")
	}
	running.cancel(systems.ErrCancelled)
	return protocol.None{}, nil
}
