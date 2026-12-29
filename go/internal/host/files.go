package host

import (
	"context"
	"io"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// progressEvery keeps progress to a few messages a second.
	progressEvery = 300 * time.Millisecond
	// copyTime is the most a machine gets for a file.
	copyTime = 2 * time.Hour
)

// progress gives a function that reports how far a step is, not too often.
func (r *run) progress(step protocol.StateName) func(percent *float64, message string) {
	var last time.Time
	return func(percent *float64, message string) {
		whole := percent != nil && (*percent == 0 || *percent == 100)
		if time.Since(last) < progressEvery && !whole {
			return
		}
		last = time.Now()
		h := r.machine.host
		h.mu.Lock()
		defer h.mu.Unlock()
		if !r.ending {
			h.send(protocol.Progress{Machine: r.machine.params.Machine, Run: r.number, Step: step, Percent: percent, Message: message})
		}
	}
}

// copyIn gets a file from the server and puts it into the machine.
func (r *run) copyIn(file protocol.FileRef, folder string) (string, error) {
	return r.copyWith(file, folder, r.progress(protocol.Copying))
}

func (r *run) copyWith(file protocol.FileRef, folder string, report func(percent *float64, message string)) (string, error) {
	ctx, cancel := context.WithTimeout(r.ctx, copyTime)
	defer cancel()
	// Downloading is the first half, when it is needed.
	var before float64
	say := func(done int64, share float64) {
		percent := before
		if file.Size > 0 {
			percent += min(1, float64(done)/float64(file.Size)) * share
		}
		report(&percent, "")
	}
	say(0, 0)
	downloaded := false
	content, err := r.machine.host.config.Files.Get(ctx, file, func(done int64) {
		downloaded = true
		say(done, 50)
	})
	if err != nil {
		return "", err
	}
	defer func() { _ = content.Close() }()
	if downloaded {
		before = 50
	}
	path, err := r.copy.PutFile(ctx, file, folder, &counted{Reader: content, count: func(done int64) { say(done, 100-before) }})
	if err != nil {
		return "", err
	}
	r.changes.put(path)
	all := 100.0
	report(&all, "")
	return path, nil
}

// early is a file that is copied before anybody asks for its install.
type early struct {
	file protocol.PutFirst
	// done is closed when it is there, or when err says why not.
	done chan struct{}
	path string
	err  error

	mu sync.Mutex
	// percent and report are for an install that waits for the rest.
	percent float64
	report  func(percent *float64, message string)
}

func (r *run) copyEarly() {
	e := r.early
	defer close(e.done)
	e.path, e.err = r.copyWith(e.file.File, e.file.Folder, func(percent *float64, _ string) {
		e.mu.Lock()
		defer e.mu.Unlock()
		if percent != nil {
			e.percent = *percent
		}
		if e.report != nil {
			e.report(percent, "")
		}
	})
}

// takeEarly gives the file when it was copied already, or waits for its end. It
// is only used once: an installer may have changed or deleted it.
func (r *run) takeEarly(file protocol.FileRef, folder string) (string, bool) {
	h := r.machine.host
	h.mu.Lock()
	e := r.early
	// The path on the server is another one for each request.
	if e == nil || e.file.File.SHA256 != file.SHA256 || e.file.File.Name != file.Name || e.file.Folder != folder {
		h.mu.Unlock()
		return "", false
	}
	r.early = nil
	h.mu.Unlock()
	report := r.progress(protocol.Copying)
	e.mu.Lock()
	e.report = report
	percent := e.percent
	e.mu.Unlock()
	report(&percent, "")
	select {
	case <-e.done:
		return e.path, e.err == nil
	case <-r.ctx.Done():
		return "", false
	}
}

type counted struct {
	io.Reader
	done  int64
	count func(int64)
}

func (c *counted) Read(into []byte) (int, error) {
	n, err := c.Reader.Read(into)
	c.done += int64(n)
	c.count(c.done)
	return n, err
}

// PutFile implements Backend.
func (h *Host) PutFile(_ context.Context, params protocol.PutFileParams) (protocol.PutFileResult, error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return protocol.PutFileResult{}, err
	}
	defer done()
	path, err := r.copyIn(params.File, params.Folder)
	return protocol.PutFileResult{Path: path}, r.problem(err)
}

// ListFiles implements Backend.
func (h *Host) ListFiles(_ context.Context, params protocol.ListFilesParams) (protocol.ListFilesResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.ListFilesResult, error) {
		return r.copy.ListFiles(ctx, params.Path)
	})
}
