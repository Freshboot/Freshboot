package host

import (
	"context"
	"io"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// OpenStream implements Backend.
func (h *Host) OpenStream(_ context.Context, target protocol.StreamTarget) (ServeStream, error) {
	switch target.Kind {
	case protocol.StreamArtifact:
		var offset int64
		if target.Offset != nil {
			offset = *target.Offset
		}
		file, err := h.artifacts.open(target.Artifact, offset)
		if err != nil {
			return nil, err
		}
		return func(ctx context.Context, stream *Stream) error {
			defer func() { _ = file.Close() }()
			return stream.SendFile(ctx, file)
		}, nil
	case protocol.StreamScreen:
		return h.openScreen(target.Machine)
	case protocol.StreamBuild:
		return h.openBuild(target.System)
	case protocol.StreamTerminal, protocol.StreamFile:
	default:
		return nil, protocol.Errorf(protocol.CodeNotSupported, "This host has no stream called %s", target.Kind)
	}
	r, done, err := h.use(target.Machine)
	if err != nil {
		return nil, err
	}
	done()
	return func(ctx context.Context, stream *Stream) error {
		// The stream outlives the machine, so it can say that it was closed.
		work, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(r.ctx, cancel)()
		if target.Kind == protocol.StreamTerminal {
			return r.problem(r.terminal(ctx, work, stream, target))
		}
		return r.problem(r.sendFile(ctx, work, stream, target.Path))
	}, nil
}

// openScreen also works while the machine starts. The stream shows the picture
// as soon as there is one.
func (h *Host) openScreen(id protocol.ID) (ServeStream, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.machines[id]
	if m == nil {
		return nil, errNoMachine
	}
	r := m.run
	if now := r.last(); r.ending || now == nil || now.State == protocol.Queued {
		return nil, protocol.Errorf(protocol.CodeNotReady, "The machine has no screen yet")
	}
	return func(ctx context.Context, stream *Stream) error {
		select {
		case <-r.shown:
		case <-r.ctx.Done():
			return screen.ErrClosed
		case <-ctx.Done():
			return ctx.Err()
		}
		return r.session.Serve(ctx, stream)
	}, nil
}

// sendFile sends a file out of the machine.
func (r *run) sendFile(ctx, work context.Context, stream *Stream, path string) error {
	h := r.machine.host
	_, done, err := h.use(r.machine.params.Machine)
	if err != nil {
		return err
	}
	defer done()
	out, in := io.Pipe()
	defer func() { _ = out.Close() }()
	go func() { in.CloseWithError(r.copy.GetFile(work, path, in)) }()
	return stream.SendFile(ctx, out)
}

// terminal connects a stream to a shell in the machine.
func (r *run) terminal(ctx, work context.Context, stream *Stream, target protocol.StreamTarget) error {
	work, cancel := context.WithCancel(work)
	defer cancel()
	size := func(cols, rows int) helper.TerminalSize {
		return helper.TerminalSize{Cols: max(1, min(cols, 1000)), Rows: max(1, min(rows, 1000))}
	}
	resize := make(chan helper.TerminalSize, 1)
	in, typed := io.Pipe()
	go func() {
		// Without a person the shell ends too.
		defer cancel()
		defer func() { _ = typed.Close() }()
		for {
			text, data, err := stream.ReceiveAny(ctx)
			if err != nil {
				return
			}
			r.used()
			if !text {
				if _, err := typed.Write(data); err != nil {
					return
				}
				continue
			}
			var message protocol.TerminalMessage
			if protocol.Decode(data, &message) == nil && message.Type == "resize" {
				select {
				case <-resize: // Only the newest size matters.
				default:
				}
				resize <- size(message.Cols, message.Rows)
			}
		}
	}()
	code, err := r.copy.Terminal(work, Terminal{
		As: target.As, Size: size(target.Cols, target.Rows), Resize: resize, In: in, Out: streamWriter{ctx, stream},
	})
	_ = in.Close()
	if err == nil {
		err = stream.SendJSON(ctx, protocol.TerminalMessage{Type: "exit", ExitCode: &code})
	}
	return err
}

type streamWriter struct {
	ctx    context.Context
	stream *Stream
}

func (w streamWriter) Write(data []byte) (int, error) {
	if err := w.stream.Send(w.ctx, data); err != nil {
		return 0, err
	}
	return len(data), nil
}
