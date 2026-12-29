package host

import (
	"context"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// folderFor is where people look for a file. An installer that runs by itself
// starts where a browser would have put it.
func folderFor(mode string) string {
	if mode == protocol.InstallQuiet {
		return protocol.FolderDownloads
	}
	return protocol.FolderDesktop
}

// Install implements Backend.
func (h *Host) Install(_ context.Context, params protocol.InstallParams) (none protocol.InstallResult, err error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return none, err
	}
	defer done()
	// Nobody should wait for a large file to hear that it is the wrong one.
	if err := r.copy.Accepts(params); err != nil {
		return none, r.stepFailed(protocol.Installing, err)
	}
	if err := r.step(protocol.State{State: protocol.Copying}); err != nil {
		return none, err
	}
	folder := folderFor(params.Mode)
	path, there := r.takeEarly(params.File, folder)
	if !there {
		if path, err = r.copyIn(params.File, folder); err != nil {
			return none, r.stepFailed(protocol.Copying, err)
		}
	}
	if params.Mode != protocol.InstallCopy {
		if err := r.step(protocol.State{State: protocol.Installing}); err != nil {
			return none, err
		}
	}
	if params.Mode != protocol.InstallCopy {
		r.changes.stop()
	}
	// An update may end the app that is open.
	r.watchApp(nil, 0)
	ctx, cancel := context.WithTimeout(r.ctx, seconds(params.TimeoutSeconds))
	defer cancel()
	report := r.progress(protocol.Installing)
	result, err := r.copy.Install(ctx, path, params, func(message string) { report(nil, message) })
	if err != nil {
		return none, r.stepFailed(protocol.Installing, err)
	}
	if params.Mode != protocol.InstallCopy {
		r.lookAfter(protocol.MomentInstalled)
	}
	return result, r.step(protocol.State{State: protocol.Ready, Message: result.Message})
}

// Launch implements Backend.
func (h *Host) Launch(_ context.Context, params protocol.LaunchParams) (none protocol.LaunchResult, err error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return none, err
	}
	defer done()
	r.watchApp(nil, 0)
	if err := r.step(protocol.State{State: protocol.Opening}); err != nil {
		return none, err
	}
	// The machine watches the time itself, to say what it saw until then.
	ctx, cancel := context.WithTimeout(r.ctx, seconds(params.TimeoutSeconds)+shortTime)
	defer cancel()
	h.mu.Lock()
	before := r.painted()
	h.mu.Unlock()
	seen, err := r.copy.Launch(ctx, params)
	if err != nil {
		return none, r.stepFailed(protocol.Opening, err)
	}
	// Before anybody hears of it, so that a quick close waits for the picture.
	h.mu.Lock()
	r.shootOnceThere(seen.Outcome, before)
	h.mu.Unlock()
	if err := r.step(protocol.State{State: seen.Outcome, Window: seen.Window, Message: seen.Message, Details: seen.Details}); err != nil {
		return none, err
	}
	r.watchApp(seen.After, stateCount(r))
	return protocol.LaunchResult{Outcome: seen.Outcome}, nil
}

// stateCount says how many states a run had, to notice a new one.
func stateCount(r *run) int {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	return r.count
}

// watchApp keeps an eye on the app that was opened, so a crash ten minutes
// later is not missed. It ends the watch over the one before. Count is the
// number of the state that says how the app opened.
func (r *run) watchApp(after func(context.Context, func(protocol.Window)) error, count int) {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.unwatch != nil {
		r.unwatch()
		r.unwatch = nil
	}
	if after == nil || r.ending {
		return
	}
	ctx, cancel := context.WithCancel(r.ctx)
	r.unwatch = cancel
	// Whatever happened since is newer than what is seen here.
	report := func(do func()) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if ctx.Err() == nil && !r.ending && r.count == count {
			do()
			count = r.count
		}
	}
	h.work.Go(func() {
		defer cancel()
		err := after(ctx, func(window protocol.Window) {
			report(func() {
				if err := r.to(protocol.State{State: protocol.Opened, Window: &window}); err == nil {
					r.shootOnceThere(protocol.Opened, r.painted())
				}
			})
		})
		if err != nil && ctx.Err() == nil {
			problem := protocol.AsError(r.problem(err))
			report(func() { r.failed(protocol.StepRunning, problem, true) })
		}
	})
}

// Apps implements Backend.
func (h *Host) Apps(_ context.Context, params protocol.MachineParams) (protocol.AppsResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.AppsResult, error) {
		apps, err := r.copy.Apps(ctx)
		if apps == nil {
			apps = []protocol.App{}
		}
		return protocol.AppsResult{Apps: apps}, err
	})
}

// Uninstall implements Backend. It has no state of its own: afterwards the
// machine is ready for the next app.
func (h *Host) Uninstall(_ context.Context, params protocol.UninstallParams) (protocol.UninstallResult, error) {
	return ask(h, params.Machine, seconds(params.TimeoutSeconds), func(ctx context.Context, r *run) (protocol.UninstallResult, error) {
		r.changes.stop()
		r.watchApp(nil, 0)
		result, err := r.copy.Uninstall(ctx, params)
		if err != nil {
			return result, err
		}
		r.lookAfter(protocol.MomentUninstalled)
		h.mu.Lock()
		defer h.mu.Unlock()
		switch r.last().State {
		case protocol.Opened, protocol.NoWindow, protocol.Unverified:
			err = r.to(protocol.State{State: protocol.Ready})
		}
		return result, err
	})
}
