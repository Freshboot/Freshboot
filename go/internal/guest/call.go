package guest

import (
	"context"
	"io"
	"sync"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// handler does one request. What it returns is the result.
type handler func(*call) (any, error)

// call is one request with its stream.
type call struct {
	ctx     context.Context
	method  string
	request []byte // the whole message, to pass it on
	params  []byte
	stream  *yamux.Stream

	writing sync.Mutex

	// input is what the host sends after the request, see listen.
	input   *io.PipeReader
	resizes chan helper.TerminalSize
	cancel  context.CancelFunc
}

func serveStream(ctx context.Context, stream *yamux.Stream, answer func(*call)) {
	defer func() { _ = stream.Close() }()
	_ = stream.SetReadDeadline(time.Now().Add(10 * time.Second))
	kind, payload, err := helper.ReadMessage(stream)
	if err != nil || kind != helper.KindRequest {
		return
	}
	_ = stream.SetReadDeadline(time.Time{})
	var request helper.Request
	if err := protocol.Decode(payload, &request); err != nil {
		return
	}
	var cancel context.CancelFunc
	if request.TimeoutMs > 0 {
		ctx, cancel = context.WithTimeout(ctx, time.Duration(request.TimeoutMs)*time.Millisecond)
	} else {
		ctx, cancel = context.WithCancel(ctx)
	}
	defer cancel()
	answer(&call{
		ctx: ctx, cancel: cancel, stream: stream,
		method: request.Method, request: payload, params: request.Params,
	})
}

func (c *call) decode(into any) error {
	if err := protocol.Decode(c.params, into); err != nil {
		return protocol.Errorf(protocol.CodeBadRequest, "The request is wrong: %v", err)
	}
	return nil
}

// listen starts reading what the host sends after the request. When the host
// goes away the call is cancelled. Every handler that takes longer calls it.
func (c *call) listen() io.Reader {
	reader, writer := io.Pipe()
	c.input = reader
	c.resizes = make(chan helper.TerminalSize, 1)
	go func() {
		defer c.cancel()
		for {
			kind, payload, err := helper.ReadMessage(c.stream)
			if err != nil {
				_ = writer.CloseWithError(io.ErrUnexpectedEOF)
				return
			}
			switch kind {
			case helper.KindData:
				// After an error the handler is done with the input. Keep
				// reading to notice when the host goes away.
				_, _ = writer.Write(payload)
			case helper.KindEnd:
				_ = writer.Close()
			case helper.KindResize:
				var size helper.TerminalSize
				if protocol.Decode(payload, &size) == nil {
					select {
					case c.resizes <- size:
					case <-c.ctx.Done():
					}
				}
			}
		}
	}()
	return reader
}

func (c *call) write(kind byte, payload []byte) error {
	c.writing.Lock()
	defer c.writing.Unlock()
	return helper.WriteMessage(c.stream, kind, payload)
}

func (c *call) item(value any) error {
	c.writing.Lock()
	defer c.writing.Unlock()
	return helper.WriteJSON(c.stream, helper.KindItem, value)
}

// output is a writer that sends messages of one kind.
func (c *call) output(kind byte) io.Writer { return output{c, kind} }

type output struct {
	call *call
	kind byte
}

func (o output) Write(data []byte) (int, error) {
	written := 0
	for len(data) > 0 {
		piece := data[:min(len(data), helper.MaxData)]
		if err := o.call.write(o.kind, piece); err != nil {
			return written, err
		}
		written += len(piece)
		data = data[len(piece):]
	}
	return written, nil
}

// finish sends the last message.
func (c *call) finish(result any, err error) {
	if c.input != nil {
		_ = c.input.CloseWithError(io.ErrClosedPipe)
	}
	if err == nil && result == nil {
		result = protocol.None{}
	}
	c.writing.Lock()
	defer c.writing.Unlock()
	if err == nil {
		err = helper.WriteJSON(c.stream, helper.KindResult, result)
	}
	if err != nil {
		if c.ctx.Err() == context.DeadlineExceeded {
			err = protocol.Errorf(protocol.CodeTimedOut, "It took too long")
		}
		problem := *protocol.AsError(err)
		problem.Message = helper.Clean(problem.Message, 4000)
		_ = helper.WriteJSON(c.stream, helper.KindError, problem)
	}
}

func (c *call) passOnTo(to *part) {
	if to == nil {
		c.finish(nil, protocol.Errorf(protocol.CodeNotReady, "Nobody is signed in on this machine yet"))
		return
	}
	c.passOn(to.mux)
}

// passOn gives the request to a session part and copies both ways.
func (c *call) passOn(to *yamux.Session) {
	stream, err := to.OpenStream()
	if err != nil {
		c.finish(nil, protocol.Errorf(protocol.CodeNotReady, "The desktop of this machine does not answer"))
		return
	}
	defer func() { _ = stream.Close() }()
	if err := helper.WriteMessage(stream, helper.KindRequest, c.request); err != nil {
		c.finish(nil, protocol.Errorf(protocol.CodeNotReady, "The desktop of this machine does not answer"))
		return
	}
	stop := context.AfterFunc(c.ctx, func() {
		// The session part has the same time limit and says so itself.
		time.AfterFunc(time.Second, func() {
			_ = stream.Close()
			_ = stream.SetDeadline(time.Unix(1, 0))
		})
	})
	defer stop()
	go func() {
		_, _ = io.Copy(stream, c.stream)
		_ = stream.Close()
	}()
	_, _ = io.Copy(c.stream, stream)
}
