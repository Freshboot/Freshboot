package guest

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// run runs a command with the rights of this part.
func run(c *call) (any, error) {
	var params helper.RunParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	if size := params.Terminal; size != nil {
		if size.Cols < 1 || size.Rows < 1 || size.Cols > 1000 || size.Rows > 1000 {
			return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not the size of a terminal")
		}
		return runInTerminal(c, params.Line, *size)
	}
	if params.Line == "" {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "There is no command")
	}

	command := shell(params.Line)
	if params.Direct {
		command = direct(params.Line)
	}
	command.Dir, _ = os.UserHomeDir()
	input := c.listen()
	if params.Stdin {
		stdin, err := command.StdinPipe()
		if err != nil {
			return nil, err
		}
		go func() {
			_, _ = io.Copy(stdin, input)
			_ = stdin.Close()
		}()
	}
	out := &collector{}
	defer out.stop()
	var err error
	if command.Stdout, err = out.pipe(c.output(helper.KindData)); err != nil {
		return nil, err
	}
	if command.Stderr, err = out.pipe(c.output(helper.KindStderr)); err != nil {
		return nil, err
	}
	all, err := startTree(command)
	out.started()
	if err != nil {
		return nil, err
	}
	defer all.close()
	stop := context.AfterFunc(c.ctx, all.kill)
	defer stop()
	err = command.Wait()
	if c.ctx.Err() != nil {
		return nil, c.ctx.Err()
	}
	if exit := new(exec.ExitError); err != nil && !errors.As(err, &exit) {
		return nil, err
	}
	out.settle()
	return helper.ExitResult{ExitCode: exitCode(command.ProcessState)}, nil
}

// collector passes on the output of a command. An installer often leaves the
// app running with the same outputs. The command is over then, but the outputs
// must stay open or writing to them would end the app.
type collector struct {
	ours    []*os.File
	copying sync.WaitGroup
	done    chan struct{}
	moved   atomic.Int64
	stopped atomic.Bool
}

func (o *collector) pipe(to io.Writer) (*os.File, error) {
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	o.ours = append(o.ours, writer)
	o.copying.Go(func() {
		defer func() { _ = reader.Close() }()
		chunk := make([]byte, helper.MaxData)
		for {
			n, err := reader.Read(chunk)
			if n > 0 && !o.stopped.Load() {
				o.moved.Add(1)
				_, _ = to.Write(chunk[:n])
			}
			if err != nil {
				return
			}
		}
	})
	return writer, nil
}

// started closes our copies of what the command writes to.
func (o *collector) started() {
	for _, file := range o.ours {
		_ = file.Close()
	}
	o.done = make(chan struct{})
	go func() {
		o.copying.Wait()
		close(o.done)
	}()
}

// settle waits for the rest of the output after the end of a command.
func (o *collector) settle() {
	end := time.After(5 * time.Second)
	for {
		before := o.moved.Load()
		select {
		case <-o.done:
			return
		case <-end:
			return
		case <-time.After(300 * time.Millisecond):
			if o.moved.Load() == before {
				return
			}
		}
	}
}

func (o *collector) stop() { o.stopped.Store(true) }

// followSize changes the size of a terminal when the host says so.
func followSize(c *call, resize func(helper.TerminalSize) error) {
	for {
		select {
		case size := <-c.resizes:
			if size.Cols > 0 && size.Rows > 0 && size.Cols <= 1000 && size.Rows <= 1000 {
				_ = resize(size)
			}
		case <-c.ctx.Done():
			return
		}
	}
}

// waitShortly gives the last output of a terminal time to come through. A
// program that stays in the background can hold it open forever.
func waitShortly(done <-chan struct{}) {
	select {
	case <-done:
	case <-time.After(300 * time.Millisecond):
	}
}
