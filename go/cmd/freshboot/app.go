package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"text/tabwriter"
	"time"
	"unicode"
)

// What the tool ends with. Scripts can rely on these.
const (
	exitOK            = 0
	exitError1        = 1
	exitUsage         = 2
	exitInstallFailed = 3
	exitCrashed       = 4
	exitTimedOut      = 5
	exitServer        = 6
	exitNotOpened     = 7
	exitInterrupted   = 130
)

// exitError ends the tool with a code of its own. Without an error nothing more
// is said.
type exitError struct {
	code int
	err  error
}

func (e *exitError) Error() string {
	if e.err == nil {
		return fmt.Sprintf("exit code %d", e.code)
	}
	return e.err.Error()
}

func (e *exitError) Unwrap() error { return e.err }

func usage(format string, args ...any) error {
	return &exitError{exitUsage, fmt.Errorf(format, args...)}
}

// app is the tool with everything from outside, so tests can stand in for it.
type app struct {
	in          io.Reader
	out, errOut *output
	inTTY       bool
	outTTY      bool
	env         func(string) string
	signals     <-chan os.Signal
	openBrowser func(string) error
	readSecret  func() (string, error)

	mu    sync.Mutex
	catch chan os.Signal

	json bool
}

// catchSignals hands Ctrl+C to the caller until release is called.
func (a *app) catchSignals() (<-chan os.Signal, func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.catch = make(chan os.Signal, 1)
	return a.catch, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.catch = nil
	}
}

func (a *app) caught() chan os.Signal {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.catch
}

// output remembers that writing stopped working.
type output struct {
	mu  sync.Mutex
	to  io.Writer
	err error
}

func (o *output) Write(data []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.err != nil {
		return 0, o.err
	}
	n, err := o.to.Write(data)
	o.err = err
	return n, err
}

func (o *output) broken() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.err != nil
}

func (a *app) printf(format string, args ...any) { _, _ = fmt.Fprintf(a.out, format, args...) }

// errorf is for what a person wants to read and a script does not.
func (a *app) errorf(format string, args ...any) { _, _ = fmt.Fprintf(a.errOut, format, args...) }

func (a *app) complain(err error) {
	if errors.Is(err, os.ErrClosed) {
		return
	}
	a.errorf("freshboot: %s\n", clean(err.Error()))
}

// printJSON writes what the server answered, or anything else, as JSON.
func (a *app) printJSON(value any) error {
	encoder := json.NewEncoder(a.out)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	return encoder.Encode(value)
}

// table lines up rows. Cells may come from a machine, so they are cleaned.
func (a *app) table(head []string, rows [][]string) {
	w := tabwriter.NewWriter(a.out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(w, strings.Join(head, "\t"))
	for _, row := range rows {
		cells := make([]string, len(row))
		for i, cell := range row {
			cells[i] = clean(cell)
		}
		_, _ = fmt.Fprintln(w, strings.Join(cells, "\t"))
	}
	_ = w.Flush()
}

// clean takes out what would steer a terminal. Names, messages and logs can
// come from a machine.
func clean(text string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\t':
			return r
		case unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r):
			return -1
		}
		return r
	}, text)
}

// paint colors a word in a terminal.
func (a *app) paint(word string, good bool) string {
	if !a.outTTY || a.env("NO_COLOR") != "" || a.env("TERM") == "dumb" {
		return word
	}
	color := "31"
	if good {
		color = "32"
	}
	return "\x1b[" + color + "m" + word + "\x1b[0m"
}

func openBrowser(address string) error {
	var command *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		command = exec.Command("rundll32", "url.dll,FileProtocolHandler", address) //nolint:noctx // It outlives us.
	case "darwin":
		command = exec.Command("open", address) //nolint:noctx // It outlives us.
	default:
		command = exec.Command("xdg-open", address) //nolint:noctx // It outlives us.
	}
	if err := command.Start(); err != nil {
		return err
	}
	go func() { _ = command.Wait() }()
	return nil
}

func sizeOf(bytes int64) string {
	units := []string{"bytes", "KB", "MB", "GB"}
	value, unit := float64(bytes), 0
	for value >= 1024 && unit < len(units)-1 {
		value /= 1024
		unit++
	}
	if unit == 0 {
		return fmt.Sprintf("%d bytes", bytes)
	}
	return fmt.Sprintf("%.1f %s", value, units[unit])
}

func when(text string) string {
	at, err := time.Parse(time.RFC3339, text)
	if err != nil {
		return text
	}
	return at.Local().Format("2006-01-02 15:04")
}
