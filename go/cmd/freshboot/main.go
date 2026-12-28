// Command freshboot is the command line tool for a Freshboot server.
package main

import (
	"context"
	"errors"
	"os"
	"os/signal"
	"syscall"

	"golang.org/x/term"
)

func main() {
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	a := &app{
		in: os.Stdin, out: &output{to: os.Stdout}, errOut: &output{to: os.Stderr},
		inTTY:       term.IsTerminal(int(os.Stdin.Fd())),
		outTTY:      term.IsTerminal(int(os.Stdout.Fd())),
		env:         os.Getenv,
		signals:     signals,
		openBrowser: openBrowser,
		readSecret: func() (string, error) {
			secret, err := term.ReadPassword(int(os.Stdin.Fd()))
			return string(secret), err
		},
	}
	os.Exit(a.run(context.Background(), os.Args[1:]))
}

// run does one command and gives the exit code.
func (a *app) run(parent context.Context, args []string) int {
	ctx, stop := a.listen(parent)
	defer stop()
	root, started := a.commands()
	root.SetArgs(args)
	root.SetIn(a.in)
	root.SetOut(a.out)
	root.SetErr(a.errOut)
	err := root.ExecuteContext(ctx)
	var coded *exitError
	switch {
	// Whoever read the output is gone, which is how head and friends work.
	case a.out.broken():
		return exitOK
	case err == nil:
		return exitOK
	case errors.As(err, &coded):
		if coded.err != nil {
			a.complain(coded.err)
		}
		return coded.code
	case ctx.Err() != nil && parent.Err() == nil:
		return exitInterrupted
	}
	a.complain(err)
	if !*started {
		a.errorf("Run freshboot help to see what there is.\n")
		return exitUsage
	}
	var api *apiError
	if errors.As(err, &api) && api.Status >= 500 {
		return exitServer
	}
	var reach *reachError
	if errors.As(err, &reach) {
		return exitServer
	}
	return exitError1
}

// listen ends the context on Ctrl+C, unless a command catches it itself.
func (a *app) listen(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-ctx.Done():
				return
			case one := <-a.signals:
				if caught := a.caught(); caught != nil {
					select {
					case caught <- one:
					default:
					}
				} else {
					cancel()
				}
			}
		}
	}()
	return ctx, func() {
		cancel()
		<-done
	}
}
