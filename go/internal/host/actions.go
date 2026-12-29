package host

import (
	"context"
	"errors"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// shortTime is the most a machine gets for a question.
const shortTime = time.Minute

// ask does one thing in a machine.
func ask[T any](h *Host, id protocol.ID, limit time.Duration, do func(context.Context, *run) (T, error)) (T, error) {
	var none T
	r, done, err := h.use(id)
	if err != nil {
		return none, err
	}
	defer done()
	ctx, cancel := context.WithTimeout(r.ctx, limit)
	defer cancel()
	answer, err := do(ctx, r)
	if err != nil {
		return none, r.problem(err)
	}
	return answer, nil
}

// step reports a state on the way of an install or a launch.
func (r *run) step(state protocol.State) error {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.ending {
		return errClosed
	}
	return r.to(state)
}

// stepFailed reports a failure the machine survives and gives it back.
func (r *run) stepFailed(step protocol.StateName, err error) error {
	err = r.problem(err)
	if errors.Is(err, errClosed) {
		return err
	}
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.ending {
		return errClosed
	}
	problem := protocol.AsError(err)
	r.failed(step, problem, true)
	return problem
}

func seconds(n int) time.Duration { return time.Duration(max(1, n)) * time.Second }

// Exec implements Backend.
func (h *Host) Exec(_ context.Context, params protocol.ExecParams) (protocol.ExecResult, error) {
	return ask(h, params.Machine, seconds(params.TimeoutSeconds), func(ctx context.Context, r *run) (protocol.ExecResult, error) {
		return r.copy.Run(ctx, params)
	})
}

// Clipboard implements Backend.
func (h *Host) Clipboard(_ context.Context, params protocol.ClipboardParams) (protocol.ClipboardResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (result protocol.ClipboardResult, err error) {
		if params.Text != nil {
			if err := r.copy.SetClipboard(ctx, *params.Text); err != nil {
				return result, err
			}
		}
		result.Text, err = r.copy.Clipboard(ctx)
		return result, err
	})
}

// Phone implements Backend.
func (h *Host) Phone(_ context.Context, params protocol.PhoneParams) (protocol.PhoneSettings, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.PhoneSettings, error) {
		phone, ok := r.copy.(Phone)
		if !ok {
			return protocol.PhoneSettings{}, protocol.Errorf(protocol.CodeNotSupported, "Only phones and tablets have these settings")
		}
		return phone.Adjust(ctx, params.Settings)
	})
}

// SetNetwork implements Backend.
func (h *Host) SetNetwork(_ context.Context, params protocol.NetworkParams) (protocol.None, error) {
	return ask(h, params.Machine, shortTime, func(_ context.Context, r *run) (none protocol.None, err error) {
		if params.Policy != nil {
			if err := netwallCheck(*params.Policy); err != nil {
				return none, err
			}
			err = r.copy.Network().SetPolicy(*params.Policy)
		}
		if err == nil && params.Conditions != nil {
			err = r.copy.Network().SetConditions(*params.Conditions)
		}
		return none, err
	})
}

// artifact begins one that belongs to a run.
func (r *run) artifact(kind, name, contentType string) (protocol.Artifact, error) {
	return r.machine.host.artifacts.begin(protocol.Artifact{
		Machine: r.machine.params.Machine, Run: r.number, Kind: kind, Name: name, Type: contentType,
	})
}

// keep finishes an artifact and tells the server.
func (h *Host) keep(one protocol.Artifact) (protocol.Artifact, error) {
	// Proof is kept although the machine or the host is closing.
	one, err := h.artifacts.finish(context.Background(), one)
	if err != nil {
		return one, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.send(protocol.ArtifactReady{Artifact: one})
	return one, nil
}

// ListArtifacts implements Backend.
func (h *Host) ListArtifacts(context.Context, protocol.None) (protocol.ArtifactListResult, error) {
	// First the growing ones, so none is missed that ends in between.
	growing := h.artifacts.recordings()
	return protocol.ArtifactListResult{Artifacts: h.artifacts.list(), Recording: growing}, nil
}

// DeleteArtifact implements Backend.
func (h *Host) DeleteArtifact(_ context.Context, params protocol.ArtifactParams) (protocol.None, error) {
	return protocol.None{}, h.artifacts.delete(params.Artifact)
}
