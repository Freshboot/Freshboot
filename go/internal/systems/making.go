//go:build linux

package systems

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

// This is what makers of different families have in common.

const (
	checkTime = 2 * time.Minute
	// maxAnswer is how much of what a check says goes into the log.
	maxAnswer = 64 << 10
	// fewThings is less than any system has.
	fewThings = 1000
)

// Try runs the command of a check in a machine and gives its exit code.
type Try func(ctx context.Context, check Check, out io.Writer) (code int, err error)

// Check runs the commands of the definition. It runs all of them, so one build
// shows everything that is wrong. A machine that just started gets patience,
// since its sound and other parts may come a little later.
func (j *Job) Check(ctx context.Context, patience time.Duration, run Try) error {
	var problems []error
	last := time.Now().Add(patience)
	for i, check := range j.Definition.Checks {
		j.Progress(float64(i*100/len(j.Definition.Checks)), "Checking: "+check.Name)
		err := j.try(ctx, run, check)
		for err != nil && time.Now().Before(last) && sleep(ctx, time.Second) == nil {
			err = j.try(ctx, run, check)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", check.Name, err))
		}
	}
	return errors.Join(problems...)
}

func (j *Job) try(ctx context.Context, run Try, check Check) error {
	ctx, cancel := context.WithTimeout(ctx, checkTime)
	defer cancel()
	var out bytes.Buffer
	code, err := run(ctx, check, &limitedWriter{to: &out, left: maxAnswer})
	j.Logf("%s gives %d\n%s", check.Name, code, out.String())
	if err == nil && code != 0 {
		err = errors.New(cmp.Or(helper.Clean(out.String(), 300), "it does not work"))
	}
	return err
}

// Drawn gives an error for a picture that shows nothing.
func Drawn(picture []byte) error {
	shown, err := png.Decode(bytes.NewReader(picture))
	if err != nil {
		return err
	}
	size := shown.Bounds()
	colors := map[any]bool{}
	for y := size.Min.Y; y < size.Max.Y; y += 4 {
		for x := size.Min.X; x < size.Max.X; x += 4 {
			colors[shown.At(x, y)] = true
		}
	}
	if len(colors) < 10 {
		return errors.New("the screen of a copy is empty")
	}
	return nil
}

// CleanList keeps what a new machine has. List calls add for every item, in
// order.
func (j *Job) CleanList(list func(add func(inventory.Item) error) error) error {
	file, err := os.OpenFile(filepath.Join(j.Dir, CleanFile), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	packed := gzip.NewWriter(file)
	out := inventory.NewWriter(packed)
	count := 0
	started := time.Now()
	err = list(func(item inventory.Item) error {
		count++
		return out.Write(item)
	})
	if err = errors.Join(err, out.Flush(), packed.Close(), file.Close()); err != nil {
		return err
	}
	if count < fewThings {
		return fmt.Errorf("the list of a clean machine only has %d things", count)
	}
	j.Logf("The list has %d things, it took %d ms", count, time.Since(started).Milliseconds())
	return nil
}

// Lines takes what a script says. It goes to the log, and a line like
// "::progress 40 Installing the desktop" to the person who waits.
type Lines struct {
	Job *Job
	// Last is the last thing it said, which often is what went wrong.
	Last string
	line []byte
}

// What a script can say. The version is more exact than what we know before, and
// the end is when an evaluation stops working.
const (
	progressMark = "::progress "
	versionMark  = "::version "
	expiresMark  = "::expires "
)

// Write implements io.Writer.
func (l *Lines) Write(data []byte) (int, error) {
	for part := range bytes.Lines(data) {
		l.line = append(l.line, part[:min(len(part), 1000)]...)
		if part[len(part)-1] != '\n' {
			break
		}
		l.take(strings.TrimSpace(helper.Clean(string(l.line), 1000)))
		l.line = l.line[:0]
	}
	if len(l.line) > 4000 {
		l.line = l.line[:0]
	}
	return len(data), nil
}

func (l *Lines) take(line string) {
	if version, found := strings.CutPrefix(line, versionMark); found {
		l.Job.Made.Version = helper.Clean(version, 50)
	}
	if end, found := strings.CutPrefix(line, expiresMark); found {
		l.Job.Made.ExpiresAt, _ = time.Parse(time.RFC3339, end)
	}
	rest, found := strings.CutPrefix(line, progressMark)
	if !found {
		if line != "" {
			l.Last = line
			_, _ = fmt.Fprintln(l.Job.Log, line)
		}
		return
	}
	number, message, _ := strings.Cut(rest, " ")
	if percent, err := strconv.ParseFloat(number, 64); err == nil && percent == percent {
		l.Job.Progress(percent, helper.Clean(message, 100))
	}
}
