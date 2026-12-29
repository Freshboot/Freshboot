package host

import (
	"bufio"
	"context"
	"errors"
	"os"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// maxLogs is the largest log artifact, in bytes.
	maxLogs = 64 << 20
	// closingLogTime is what closing waits for the logs of a machine at most.
	closingLogTime = 5 * time.Second
)

// Logs implements Backend. Our own notes go between the lines of the machine.
func (h *Host) Logs(_ context.Context, params protocol.LogsParams) (protocol.ArtifactResult, error) {
	return ask(h, params.Machine, 5*time.Minute, func(ctx context.Context, r *run) (result protocol.ArtifactResult, err error) {
		one, err := r.artifact(protocol.ArtifactLog, "log.jsonl", "application/x-ndjson")
		if err != nil {
			return result, err
		}
		if err := r.writeLogs(ctx, h.artifacts.path(one.ID), params.Since, r.copy, false); err != nil {
			h.artifacts.drop(one.ID)
			return result, err
		}
		result.Artifact, err = h.keep(one)
		return result, err
	})
}

// failureLogs keeps the logs around a failure, while the machine goes on.
func (r *run) failureLogs() {
	if _, err := r.machine.host.Logs(r.ctx, protocol.LogsParams{Machine: r.machine.params.Machine}); err != nil {
		r.machine.host.log.Debug("no logs of a failure", "machine", r.machine.params.Machine, "error", err)
	}
}

// closingLogs keeps the logs of a run that is about to end. From is nil when the
// machine never was ready, then there are only our own notes.
func (r *run) closingLogs(from Machine) {
	h := r.machine.host
	ctx, cancel := context.WithTimeout(context.Background(), closingLogTime)
	defer cancel()
	one, err := r.artifact(protocol.ArtifactLog, "log.jsonl", "application/x-ndjson")
	if err == nil {
		if err = r.writeLogs(ctx, h.artifacts.path(one.ID), time.Time{}, from, true); err != nil {
			h.artifacts.drop(one.ID)
		} else {
			_, err = h.keep(one)
		}
	}
	if err != nil {
		h.log.Warn("could not keep the logs", "machine", r.machine.params.Machine, "error", err)
	}
}

// writeLogs writes the lines of the machine with our own notes between them.
// With anyway the file is also written when the machine can't give its lines.
func (r *run) writeLogs(ctx context.Context, path string, since time.Time, from Machine, anyway bool) error {
	h := r.machine.host
	h.mu.Lock()
	var notes []protocol.LogEntry
	for _, note := range r.notes {
		if !note.At.Before(since) {
			notes = append(notes, note)
		}
	}
	h.mu.Unlock()
	file, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	out := bufio.NewWriter(file)
	size := 0
	var problem error
	write := func(entry protocol.LogEntry) bool {
		line, err := protocol.Encode(entry)
		if err != nil || size > maxLogs {
			problem = err
			return false
		}
		size += len(line) + 1
		_, problem = out.Write(append(line, '\n'))
		return problem == nil
	}
	var lost error
	if from != nil {
		// What the system wrote before this copy was made, like while it was
		// built, is not about this machine.
		h.mu.Lock()
		began := r.began
		h.mu.Unlock()
		if since.After(began) {
			began = since
		}
		err = from.Logs(ctx, began, func(entry protocol.LogEntry) bool {
			for len(notes) > 0 && !entry.At.IsZero() && notes[0].At.Before(entry.At) {
				if !write(notes[0]) {
					return false
				}
				notes = notes[1:]
			}
			return write(entry)
		})
		if err != nil && !errors.Is(err, helper.ErrCantTell) {
			lost = err
		}
	}
	if lost != nil && !anyway {
		return lost
	}
	for _, note := range notes {
		write(note)
	}
	if lost != nil {
		write(protocol.LogEntry{At: protocol.Now(), Level: "warning", Source: "freshboot", Text: "Not all logs of the machine could be read"})
	}
	return errors.Join(problem, out.Flush(), file.Close())
}
