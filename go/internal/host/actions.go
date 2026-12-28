package host

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// maxLogs is the largest log artifact, in bytes.
	maxLogs = 64 << 20
	// progressEvery keeps progress to a few messages a second.
	progressEvery = 300 * time.Millisecond
	// copyTime and shortTime are the most a machine gets for a file and for a
	// question.
	copyTime  = 2 * time.Hour
	shortTime = time.Minute
	// pressTime is how long a key or button of a script stays down.
	pressTime = 20 * time.Millisecond
	// clickTime is how long a mouse button is held, and clickGap how long it
	// rests before the next click. Linux drops a press that follows within 25 ms
	// as a switch that bounces, and Android wants 40 ms for a double tap.
	clickTime = 50 * time.Millisecond
	clickGap  = 60 * time.Millisecond
	// A window that just opened gets this long to draw itself before its picture.
	drawTime     = time.Second
	mostDrawTime = 15 * time.Second
	// windowShare is how much of the screen has to be new for that.
	windowShare = 0.03
	// closingLogTime is what closing waits for the logs of a machine at most.
	closingLogTime = 5 * time.Second
)

// recordingLimits keep a forgotten recording from filling the disk.
var recordingLimits = screen.Limits{Length: 8 * time.Hour, Bytes: 4 << 30}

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

// folderFor is where people look for a file. An installer that runs by itself
// starts where a browser would have put it.
func folderFor(mode string) string {
	if mode == protocol.InstallQuiet {
		return protocol.FolderDownloads
	}
	return protocol.FolderDesktop
}

// Install implements Backend.
func (h *Host) Install(_ context.Context, params protocol.InstallParams) (none protocol.InstallResult, err error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return none, err
	}
	defer done()
	// Nobody should wait for a large file to hear that it is the wrong one.
	if err := r.copy.Accepts(params); err != nil {
		return none, r.stepFailed(protocol.Installing, err)
	}
	if err := r.step(protocol.State{State: protocol.Copying}); err != nil {
		return none, err
	}
	folder := folderFor(params.Mode)
	path, there := r.takeEarly(params.File, folder)
	if !there {
		if path, err = r.copyIn(params.File, folder); err != nil {
			return none, r.stepFailed(protocol.Copying, err)
		}
	}
	if params.Mode != protocol.InstallCopy {
		if err := r.step(protocol.State{State: protocol.Installing}); err != nil {
			return none, err
		}
	}
	if params.Mode != protocol.InstallCopy {
		r.changes.stop()
	}
	// An update may end the app that is open.
	r.watchApp(nil, 0)
	ctx, cancel := context.WithTimeout(r.ctx, seconds(params.TimeoutSeconds))
	defer cancel()
	report := r.progress(protocol.Installing)
	result, err := r.copy.Install(ctx, path, params, func(message string) { report(nil, message) })
	if err != nil {
		return none, r.stepFailed(protocol.Installing, err)
	}
	if params.Mode != protocol.InstallCopy {
		r.lookAfter(protocol.MomentInstalled)
	}
	return result, r.step(protocol.State{State: protocol.Ready, Message: result.Message})
}

// Launch implements Backend.
func (h *Host) Launch(_ context.Context, params protocol.LaunchParams) (none protocol.LaunchResult, err error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return none, err
	}
	defer done()
	r.watchApp(nil, 0)
	if err := r.step(protocol.State{State: protocol.Opening}); err != nil {
		return none, err
	}
	// The machine watches the time itself, to say what it saw until then.
	ctx, cancel := context.WithTimeout(r.ctx, seconds(params.TimeoutSeconds)+shortTime)
	defer cancel()
	h.mu.Lock()
	before := r.painted()
	h.mu.Unlock()
	seen, err := r.copy.Launch(ctx, params)
	if err != nil {
		return none, r.stepFailed(protocol.Opening, err)
	}
	// Before anybody hears of it, so that a quick close waits for the picture.
	h.mu.Lock()
	r.shootOnceThere(seen.Outcome, before)
	h.mu.Unlock()
	if err := r.step(protocol.State{State: seen.Outcome, Window: seen.Window, Message: seen.Message, Details: seen.Details}); err != nil {
		return none, err
	}
	r.watchApp(seen.After, stateCount(r))
	return protocol.LaunchResult{Outcome: seen.Outcome}, nil
}

// stateCount says how many states a run had, to notice a new one.
func stateCount(r *run) int {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	return r.count
}

// watchApp keeps an eye on the app that was opened, so a crash ten minutes
// later is not missed. It ends the watch over the one before. Count is the
// number of the state that says how the app opened.
func (r *run) watchApp(after func(context.Context, func(protocol.Window)) error, count int) {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.unwatch != nil {
		r.unwatch()
		r.unwatch = nil
	}
	if after == nil || r.ending {
		return
	}
	ctx, cancel := context.WithCancel(r.ctx)
	r.unwatch = cancel
	// Whatever happened since is newer than what is seen here.
	report := func(do func()) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if ctx.Err() == nil && !r.ending && r.count == count {
			do()
			count = r.count
		}
	}
	h.work.Go(func() {
		defer cancel()
		err := after(ctx, func(window protocol.Window) {
			report(func() {
				if err := r.to(protocol.State{State: protocol.Opened, Window: &window}); err == nil {
					r.shootOnceThere(protocol.Opened, r.painted())
				}
			})
		})
		if err != nil && ctx.Err() == nil {
			problem := protocol.AsError(r.problem(err))
			report(func() { r.failed(protocol.StepRunning, problem, true) })
		}
	})
}

// Apps implements Backend.
func (h *Host) Apps(_ context.Context, params protocol.MachineParams) (protocol.AppsResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.AppsResult, error) {
		apps, err := r.copy.Apps(ctx)
		if apps == nil {
			apps = []protocol.App{}
		}
		return protocol.AppsResult{Apps: apps}, err
	})
}

// Uninstall implements Backend. It has no state of its own: afterwards the
// machine is ready for the next app.
func (h *Host) Uninstall(_ context.Context, params protocol.UninstallParams) (protocol.UninstallResult, error) {
	return ask(h, params.Machine, seconds(params.TimeoutSeconds), func(ctx context.Context, r *run) (protocol.UninstallResult, error) {
		r.changes.stop()
		r.watchApp(nil, 0)
		result, err := r.copy.Uninstall(ctx, params)
		if err != nil {
			return result, err
		}
		r.lookAfter(protocol.MomentUninstalled)
		h.mu.Lock()
		defer h.mu.Unlock()
		switch r.last().State {
		case protocol.Opened, protocol.NoWindow, protocol.Unverified:
			err = r.to(protocol.State{State: protocol.Ready})
		}
		return result, err
	})
}

// Exec implements Backend.
func (h *Host) Exec(_ context.Context, params protocol.ExecParams) (protocol.ExecResult, error) {
	return ask(h, params.Machine, seconds(params.TimeoutSeconds), func(ctx context.Context, r *run) (protocol.ExecResult, error) {
		return r.copy.Run(ctx, params)
	})
}

// Input implements Backend.
func (h *Host) Input(_ context.Context, params protocol.InputParams) (protocol.None, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.None, error) {
		for _, event := range params.Events {
			if event.Type == protocol.InputButton && r.machine.system.Form == protocol.Desktop {
				return protocol.None{}, protocol.Errorf(protocol.CodeNotSupported, "Only phones and tablets have these buttons")
			}
			if err := play(ctx, r.session, event); err != nil {
				return protocol.None{}, err
			}
		}
		return protocol.None{}, nil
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

// Screenshot implements Backend.
func (h *Host) Screenshot(_ context.Context, params protocol.MachineParams) (protocol.ArtifactResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (result protocol.ArtifactResult, err error) {
		content, err := r.session.Screenshot(ctx)
		if err != nil {
			return result, err
		}
		result.Artifact, err = r.keepPicture(content, "")
		return result, err
	})
}

// keepPicture keeps a PNG of the screen. Moment is empty when a person asked.
func (r *run) keepPicture(content []byte, moment string) (protocol.Artifact, error) {
	h := r.machine.host
	one, err := r.artifact(protocol.ArtifactScreenshot, "screen.png", "image/png")
	if err != nil {
		return one, err
	}
	one.Moment = moment
	if err := os.WriteFile(h.artifacts.path(one.ID), content, 0o600); err != nil {
		h.artifacts.drop(one.ID)
		return one, err
	}
	return h.keep(one)
}

// shoot keeps the screen as it is now, by itself, when there is a picture. The
// PNG is made in the background.
func (r *run) shoot(session *screen.Session, moment string) {
	if session == nil {
		return
	}
	encode := session.Snapshot()
	if encode == nil {
		return
	}
	h := r.machine.host
	h.work.Go(func() {
		content, err := encode()
		if err == nil {
			_, err = r.keepPicture(content, moment)
		}
		if err != nil {
			h.log.Warn("could not keep a screenshot", "machine", r.machine.params.Machine, "error", err)
		}
	})
}

// painted is how much was drawn on the screen until now. The caller holds the
// lock of the host.
func (r *run) painted() float64 {
	if r.session == nil {
		return 0
	}
	screens, _ := r.session.Painted()
	return screens
}

// shootOnceThere keeps the screen once the window that just opened has drawn
// itself. Before is what was painted when the app was started. On a slow server
// a window is there seconds before anybody can see it. The caller holds the
// lock of the host.
func (r *run) shootOnceThere(moment protocol.StateName, before float64) {
	h := r.machine.host
	drawn := make(chan struct{})
	r.drawing = drawn
	h.work.Go(func() {
		defer close(drawn)
		began := time.Now()
		look := time.NewTicker(drawTime / 4)
		defer look.Stop()
		for {
			select {
			case <-r.ctx.Done():
				return
			case <-look.C:
			}
			h.mu.Lock()
			session := r.session
			h.mu.Unlock()
			if session == nil {
				return
			}
			painted, quiet := session.Painted()
			there := moment != protocol.Opened || painted-before >= windowShare && quiet >= drawTime/2
			if waited := time.Since(began); waited >= mostDrawTime || waited >= drawTime && there {
				r.shoot(session, string(moment))
				return
			}
		}
	})
}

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

// recording is a film that is being made.
type recording struct {
	film *screen.Recording
	// kept is closed when the artifact is there. Err is why it is not.
	kept chan struct{}
	err  error
}

// record starts a recording. It ends with stopRecording, a limit or the
// machine.
func (r *run) record() error {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.recording != nil {
		return nil
	}
	if r.ending {
		return errClosed
	}
	one, err := r.artifact(protocol.ArtifactRecording, "screen.mp4", "video/mp4")
	if err != nil {
		return err
	}
	film, err := r.session.Record(h.artifacts.path(one.ID), recordingLimits)
	if err != nil {
		h.artifacts.drop(one.ID)
		return err
	}
	rec := &recording{film: film, kept: make(chan struct{})}
	r.recording = rec
	h.send(protocol.RecordingStarted{Artifact: one.ID, Machine: one.Machine, Run: one.Run, At: one.At})
	h.work.Go(func() {
		defer close(rec.kept)
		<-film.Done()
		// What was filmed before a problem is still worth keeping.
		rec.err = film.Stop()
		one.Incomplete = film.Incomplete()
		_, err := h.keep(one)
		if err != nil {
			h.log.Error("could not keep a recording", "error", err)
			rec.err = errors.Join(rec.err, err)
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		if err != nil {
			h.send(protocol.ArtifactDropped{Artifact: one.ID})
		}
		r.recording = nil
	})
	return nil
}

// recordFromTheStart waits a moment for the screen to get the size that was
// asked for, since a film can't change its size.
func (r *run) recordFromTheStart() {
	wanted := r.machine.params.Display
	for range 40 {
		width, height := r.session.Bounds()
		if r.machine.system.Form != protocol.Desktop || width == wanted.Width && height == wanted.Height {
			break
		}
		select {
		case <-r.ctx.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
	}
	if err := r.record(); err != nil {
		h := r.machine.host
		h.log.Error("could not record a machine", "machine", r.machine.params.Machine, "error", err)
		h.mu.Lock()
		defer h.mu.Unlock()
		r.noted(protocol.LogEntry{
			At: protocol.Now(), Level: "error", Source: "freshboot", Text: "The recording did not start: " + err.Error(),
		})
	}
}

// Record implements Backend.
func (h *Host) Record(_ context.Context, params protocol.RecordParams) (none protocol.None, err error) {
	r, done, err := h.use(params.Machine)
	if err != nil {
		return none, err
	}
	defer done()
	if params.On {
		return none, r.problem(r.record())
	}
	h.mu.Lock()
	rec := r.recording
	h.mu.Unlock()
	if rec == nil {
		return none, nil
	}
	_ = rec.film.Stop()
	<-rec.kept
	return none, rec.err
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

// play does what a script asked for, the way a person would.
func play(ctx context.Context, session *screen.Session, event protocol.InputEvent) error {
	wait := func(length time.Duration) error {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(length):
			return nil
		}
	}
	pause := func() error { return wait(pressTime) }
	at := protocol.PointerInput{}
	if event.X != nil && event.Y != nil {
		at.X, at.Y = clamp16(*event.X), clamp16(*event.Y)
	}
	switch event.Type {
	case protocol.InputKey:
		code, known := protocol.KeyCodes[event.Key]
		if !known {
			return protocol.Errorf(protocol.CodeBadRequest, "There is no key called %s", event.Key)
		}
		if event.Action != "up" {
			if err := session.Input(protocol.KeyInput{Code: code, Down: true}); err != nil {
				return err
			}
		}
		if event.Action == "down" {
			return nil
		}
		if event.Action != "up" {
			if err := pause(); err != nil {
				return err
			}
		}
		return session.Input(protocol.KeyInput{Code: code})
	case protocol.InputText:
		return session.Input(protocol.TextInput{Text: event.Text})
	case protocol.InputMove:
		return session.Input(at)
	case protocol.InputClick:
		if err := session.Input(at); err != nil {
			return err
		}
		held := max(clickTime, time.Duration(min(event.HoldMs, 10_000))*time.Millisecond)
		for range max(1, event.Count) {
			at.Buttons = mouseButton(event.Button)
			err := errors.Join(session.Input(at), wait(held))
			at.Buttons = 0
			if err := errors.Join(err, session.Input(at), wait(clickGap)); err != nil {
				return err
			}
		}
		return nil
	case protocol.InputDrag:
		if event.ToX == nil || event.ToY == nil {
			return protocol.Errorf(protocol.CodeBadRequest, "A drag needs where it ends")
		}
		return drag(session, wait, at, int(clamp16(*event.ToX)), int(clamp16(*event.ToY)), mouseButton(event.Button))
	case protocol.InputButton:
		button, known := protocol.Buttons[event.Name]
		if !known {
			return protocol.Errorf(protocol.CodeBadRequest, "There is no button called %s", event.Name)
		}
		if err := session.Input(protocol.DeviceInput{Button: button, Down: true}); err != nil {
			return err
		}
		return errors.Join(pause(), session.Input(protocol.DeviceInput{Button: button}))
	case protocol.InputScroll:
		var turn protocol.WheelInput
		if event.DX != nil {
			turn.DX = int16(max(-32768, min(*event.DX, 32767)))
		}
		if event.DY != nil {
			turn.DY = int16(max(-32768, min(*event.DY, 32767)))
		}
		if event.X != nil && event.Y != nil {
			if err := session.Input(at); err != nil {
				return err
			}
		}
		return session.Input(turn)
	}
	return protocol.Errorf(protocol.CodeNotSupported, "This host does not know the input %s", event.Type)
}

func mouseButton(name string) byte {
	switch name {
	case "right":
		return protocol.ButtonRight
	case "middle":
		return protocol.ButtonMiddle
	}
	return protocol.ButtonLeft
}

// drag presses at a point, moves in small steps and lets go. A system only takes
// it for a drag when it sees the pointer move.
func drag(session *screen.Session, wait func(time.Duration) error, from protocol.PointerInput, toX, toY int, button byte) error {
	const steps = 20
	if err := session.Input(from); err != nil {
		return err
	}
	at := from
	at.Buttons = button
	err := errors.Join(session.Input(at), wait(5*pressTime))
	for step := 1; step <= steps && err == nil; step++ {
		at.X = uint16(int(from.X) + (toX-int(from.X))*step/steps)
		at.Y = uint16(int(from.Y) + (toY-int(from.Y))*step/steps)
		err = errors.Join(session.Input(at), wait(pressTime))
	}
	if err == nil {
		// A phone would fling what was dragged when the finger leaves at once.
		err = wait(5 * pressTime)
	}
	at.Buttons = 0
	return errors.Join(err, session.Input(at))
}

func clamp16(value int) uint16 { return uint16(max(0, min(value, 0xffff))) }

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
