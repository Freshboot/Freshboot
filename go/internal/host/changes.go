package host

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// changesTime is how long listing everything in a machine may take. A slow disk
// and a full one need more than the usual seconds.
const changesTime = 5 * time.Minute

// looks are the lists of changes of a run.
type looks struct {
	// one has room for the look that goes on.
	one chan struct{}

	mu sync.Mutex
	// paths are the ones of files that we copied into the machine.
	paths []string
	// cancel ends the look that goes on by itself.
	cancel context.CancelFunc
}

func (l *looks) put(path string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.paths = append(l.paths, path)
}

func (l *looks) ours() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.paths...)
}

// stop ends a look by itself, since what it would find is about to change.
func (l *looks) stop() { l.next(nil) }

func (l *looks) next(cancel context.CancelFunc) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cancel != nil {
		l.cancel()
	}
	l.cancel = cancel
}

// Changes implements Backend.
func (h *Host) Changes(_ context.Context, params protocol.MachineParams) (protocol.ChangesResult, error) {
	return ask(h, params.Machine, changesTime, func(ctx context.Context, r *run) (protocol.ChangesResult, error) {
		return r.listChanges(ctx, "")
	})
}

// lookAfter lists the changes in the background after something was installed or
// uninstalled. Nobody waits for it, so the app opens right away.
func (r *run) lookAfter(moment string) {
	h := r.machine.host
	ctx, cancel := context.WithTimeout(r.ctx, changesTime)
	r.changes.next(cancel)
	h.work.Go(func() {
		defer cancel()
		_, err := r.listChanges(ctx, moment)
		if err == nil || ctx.Err() != nil {
			return
		}
		if problem := protocol.AsError(err); problem.Code == protocol.CodeNotSupported {
			return
		}
		h.log.Warn("could not list what changed", "machine", r.machine.params.Machine, "error", err)
	})
}

// listChanges keeps a list of what is different from a clean machine.
func (r *run) listChanges(ctx context.Context, moment string) (result protocol.ChangesResult, err error) {
	select {
	case r.changes.one <- struct{}{}:
		defer func() { <-r.changes.one }()
	case <-ctx.Done():
		return result, ctx.Err()
	}
	report, err := r.copy.Changes(ctx)
	if err != nil {
		return result, err
	}
	report.Hide(r.changes.ours())
	h := r.machine.host
	one, err := r.artifact(protocol.ArtifactChanges, "changes.jsonl", "application/x-ndjson")
	if err != nil {
		return result, err
	}
	one.Moment = moment
	file, err := os.OpenFile(h.artifacts.path(one.ID), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		h.artifacts.drop(one.ID)
		return result, err
	}
	summary, err := report.Write(file, r.machine.system)
	if err = errors.Join(err, file.Close()); err != nil {
		h.artifacts.drop(one.ID)
		return result, err
	}
	total := summary.Total
	result.Added, result.Changed, result.Removed = total.Added, total.Changed, total.Removed
	result.Artifact, err = h.keep(one)
	return result, err
}
