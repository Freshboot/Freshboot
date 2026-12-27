//go:build linux

package systems

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// unfinishedFile is in the folder of a build until it is done.
	unfinishedFile = "build.json"
	// maxStarts is how often a build is started again by itself. One that takes
	// the computer down must not do that forever.
	maxStarts = 3
	maxLog    = 32 << 20
	// logPart is how much Log gives at once.
	logPart = 256 << 10
	// progressEvery is how often a number that changes all the time is told.
	progressEvery = 500 * time.Millisecond
)

// Maker makes the systems of one family.
type Maker interface {
	// Make gives the steps after the downloads, in order. The end is called
	// after the last one or the first that failed.
	Make(job *Job) (steps []Step, end func())
}

// Step is a part of a build that a person can follow.
type Step struct {
	ID string
	// Message says what happens, like "Installing the desktop".
	Message string
	Do      func(ctx context.Context) error
	// Lasts means everything up to here is complete on the disk. After a crash
	// the build goes on with the next step.
	Lasts bool
}

// Job is one build, for its Maker.
type Job struct {
	Definition Definition
	// Dir is the folder of the new system.
	Dir string
	// Old is the folder of the system to update. It is empty when everything
	// starts new.
	Old string
	// Downloads has the path of each download by its id.
	Downloads map[string]string
	// Log takes everything that helps to find out what went wrong.
	Log io.Writer
	// Version can be set when the system has a more exact one.
	Version string

	watch   Watch
	mu      sync.Mutex
	now     protocol.BuildProgress
	told    time.Time
	started time.Time
}

// NewJob is a build without a Factory, for tests of a Maker.
func NewJob(log io.Writer, watch Watch) *Job { return &Job{Log: log, watch: watch} }

// Logf writes a line of our own to the log.
func (j *Job) Logf(format string, args ...any) {
	_, _ = fmt.Fprintf(j.Log, "[%s] %s\n", time.Now().UTC().Format(time.TimeOnly), fmt.Sprintf(format, args...))
}

// Progress says how far the step is, and what it does now unless message is
// empty. A percent below 0 means that nobody knows.
func (j *Job) Progress(percent float64, message string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	now := j.now
	now.Percent = nil
	if percent >= 0 {
		percent = min(percent, 100)
		now.Percent = &percent
	}
	if message != "" && message != now.Message {
		now.Message = message
		j.Logf("%s", message)
	} else if time.Since(j.told) < progressEvery {
		return
	}
	j.tell(now)
}

func (j *Job) tell(now protocol.BuildProgress) {
	j.now, j.told = now, time.Now()
	j.watch.Progress(now)
}

func (j *Job) begin(step Step, number, steps int) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.Logf("Step %d of %d: %s", number, steps, step.Message)
	j.tell(protocol.BuildProgress{Step: step.ID, Number: number, Steps: steps, Message: step.Message, StartedAt: j.started})
}

// Show lets people watch a screen, until it is called with nil. The Maker closes
// the screen after that.
func (j *Job) Show(source screen.Source) { j.watch.Screen(source) }

// Picture keeps what a test copy shows next to the log, also when the build
// fails.
func (j *Job) Picture(png []byte) {
	if err := os.WriteFile(filepath.Join(filepath.Dir(j.Dir), pictureFile), png, 0o600); err != nil {
		j.Logf("The picture could not be kept: %v", err)
	}
}

// Factory builds systems. It implements Builder.
type Factory struct {
	*Store
	// Makers has one for each family that this host can build.
	Makers map[string]Maker

	definitions []Definition
	logger      *slog.Logger
	downloads   downloads
}

var _ Builder = (*Factory)(nil)

// NewFactory builds systems in a data folder. What a crash left behind is
// deleted, but for builds that can go on.
func NewFactory(data string, store *Store, makers map[string]Maker, log *slog.Logger) *Factory {
	f := &Factory{
		Store: store, Makers: makers, definitions: Definitions(), logger: log,
		downloads: newDownloads(filepath.Join(data, "downloads")),
	}
	f.clean()
	return f
}

// unfinished is what build.json has.
type unfinished struct {
	Order Order `json:"order"`
	// Hash is the one of the definition. A build with another one starts new.
	Hash string `json:"hash"`
	// Done is the last step that lasts, and Starts how often it was started.
	Done   string `json:"done"`
	Starts int    `json:"starts"`
}

// builds gives the folders of builds of a system.
func (f *Factory) builds(id protocol.SystemID) []string {
	entries, _ := os.ReadDir(f.folder(id))
	var all []string
	for _, entry := range entries {
		if entry.IsDir() {
			all = append(all, entry.Name())
		}
	}
	return all
}

func (f *Factory) clean() {
	entries, _ := os.ReadDir(f.root)
	for _, entry := range entries {
		var id protocol.SystemID
		if id.UnmarshalText([]byte(entry.Name())) != nil {
			continue
		}
		used, err := f.read(id)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			continue // Nobody knows which one it is.
		}
		for _, folder := range f.builds(id) {
			dir := filepath.Join(f.folder(id), folder)
			if _, err := os.Stat(filepath.Join(dir, unfinishedFile)); folder == used.Folder || err == nil {
				continue
			}
			if err := os.RemoveAll(dir); err != nil {
				f.logger.Warn("could not delete an old build", "folder", dir, "error", err)
			}
		}
	}
}

// left gives a build that did not finish.
func (f *Factory) left(id protocol.SystemID) (folder string, was unfinished) {
	for _, folder := range f.builds(id) {
		text, err := os.ReadFile(filepath.Join(f.folder(id), folder, unfinishedFile))
		if err == nil && protocol.Decode(text, &was) == nil {
			return folder, was
		}
	}
	return "", unfinished{}
}

// Unfinished implements Builder.
func (f *Factory) Unfinished() []Order {
	var all []Order
	for _, d := range f.definitions {
		if folder, was := f.left(d.ID); folder != "" && was.Starts < maxStarts {
			all = append(all, was.Order)
		}
	}
	return all
}

// Build implements Builder.
func (f *Factory) Build(ctx context.Context, order Order, watch Watch) (none protocol.System, err error) {
	all := f.definitions
	at := slices.IndexFunc(all, func(d Definition) bool { return d.ID == order.System })
	if at < 0 {
		return none, protocol.Errorf(protocol.CodeNotSupported, "This version can't build %s", order.System)
	}
	d := all[at]
	maker := f.Makers[d.Family]
	if maker == nil || len(d.Downloads) == 0 {
		return none, protocol.Errorf(protocol.CodeNotSupported, "This version can't build %s yet", d.Name)
	}
	hash, err := d.hash()
	if err != nil {
		return none, err
	}

	folder, was := f.left(d.ID)
	starts := was.Starts
	if was.Hash != hash || was.Order.Refresh != order.Refresh || starts >= maxStarts {
		was, starts = unfinished{}, 0
	}
	now := time.Now().UTC()
	if was.Done == "" {
		if folder != "" {
			if err := os.RemoveAll(filepath.Join(f.folder(d.ID), folder)); err != nil {
				return none, err
			}
		}
		folder, was = now.Format("20060102-150405.000"), unfinished{Order: order, Hash: hash}
	}
	was.Starts = starts + 1
	dir := filepath.Join(f.folder(d.ID), folder)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return none, err
	}
	if err := writeJSON(filepath.Join(dir, unfinishedFile), was); err != nil {
		return none, err
	}
	log, err := os.OpenFile(filepath.Join(f.folder(d.ID), logFile), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return none, err
	}
	defer func() { _ = log.Close() }()
	job := &Job{
		Definition: d, Dir: dir, Downloads: map[string]string{}, Version: d.Version,
		Log: &limitedWriter{log, maxLog}, watch: watch, started: protocol.Now(),
	}
	defer func() {
		if err == nil {
			return
		}
		job.Logf("The build ended: %v", err)
		// Without a crash and without a person who stops it, it goes on later.
		if ctx.Err() != nil && !errors.Is(context.Cause(ctx), ErrCancelled) {
			return
		}
		if gone := os.RemoveAll(dir); gone != nil {
			f.logger.Warn("could not delete a build", "folder", dir, "error", gone)
		}
	}()

	if order.Refresh {
		old, done, err := f.Use(d.ID)
		if err != nil {
			return none, protocol.Errorf(protocol.CodeNotReady, "%s has to be built before it can be updated", d.Name)
		}
		defer done()
		job.Old = old
	}
	if err := f.steps(ctx, job, maker, &was); err != nil {
		return none, err
	}

	made := d.System()
	made.State, made.Version, made.BuiltAt = protocol.SystemReady, job.Version, protocol.Now()
	made.DiskMb = int(diskUse(dir) >> 20)
	if err := os.Remove(filepath.Join(dir, unfinishedFile)); err != nil {
		return none, err
	}
	if err := f.Put(made, folder); err != nil {
		return none, err
	}
	job.Logf("%s is ready after %s", d.Name, time.Since(now).Round(time.Second))
	return made, nil
}

func (f *Factory) steps(ctx context.Context, job *Job, maker Maker, was *unfinished) error {
	steps := []Step{{ID: "space", Message: "Looking for free disk space", Do: func(context.Context) error {
		return enoughSpace(job.Dir, job.Definition)
	}}}
	if job.Old == "" {
		steps = append(steps, Step{ID: "download", Message: "Downloading " + job.Definition.Name, Do: func(ctx context.Context) error {
			return f.download(ctx, job)
		}})
	}
	own, end := maker.Make(job)
	defer end()
	steps = append(steps, own...)
	first := slices.IndexFunc(steps, func(s Step) bool { return s.ID == was.Done }) + 1
	for i, step := range steps {
		if i < first {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		job.begin(step, i+1, len(steps))
		if err := step.Do(ctx); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return failed(step, err)
		}
		if step.Lasts {
			was.Done, was.Starts = step.ID, 1
			if err := writeJSON(filepath.Join(job.Dir, unfinishedFile), was); err != nil {
				return err
			}
		}
	}
	return nil
}

// failed says in which step something went wrong. Errors that were made for
// people stay as they are.
func failed(step Step, err error) error {
	if known, ok := errors.AsType[*protocol.Error](err); ok && known.Code != protocol.CodeInternal {
		return err
	}
	return protocol.Errorf("build_failed", "%s did not work: %s", step.Message, helper.Clean(err.Error(), 1000))
}

func (f *Factory) download(ctx context.Context, job *Job) error {
	files, err := job.Definition.Files()
	if err != nil {
		return err
	}
	for _, one := range job.Definition.Downloads {
		var key []byte
		if one.Key != "" {
			if key = files[one.Key]; key == nil {
				return fmt.Errorf("the key %s is missing", one.Key)
			}
		}
		path, err := f.downloads.get(ctx, job, one, key)
		if err != nil {
			return err
		}
		job.Downloads[one.ID] = path
	}
	return nil
}

func enoughSpace(dir string, d Definition) error {
	var disk unix.Statfs_t
	if err := unix.Statfs(dir, &disk); err != nil {
		return err
	}
	if free := int(int64(disk.Bavail) * disk.Bsize >> 30); free < d.BuildGb {
		return protocol.Errorf(protocol.CodeNoRoom, "Building needs %d GB of free disk space, %d GB are free", d.BuildGb, free)
	}
	return nil
}

// diskUse is what a folder really takes, without holes in files.
func diskUse(dir string) (total int64) {
	_ = filepath.WalkDir(dir, func(path string, _ fs.DirEntry, err error) error {
		var info unix.Stat_t
		if err == nil && unix.Lstat(path, &info) == nil {
			total += info.Blocks * 512
		}
		return nil
	})
	return total
}

// Log implements Builder.
func (f *Factory) Log(id protocol.SystemID, from int64) (protocol.SystemsLogResult, error) {
	result := protocol.SystemsLogResult{Next: from}
	file, err := os.Open(filepath.Join(f.folder(id), logFile))
	if errors.Is(err, fs.ErrNotExist) {
		return result, protocol.Errorf(protocol.CodeNotFound, "Nothing was built yet")
	}
	if err != nil {
		return result, err
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return result, err
	}
	if from < 0 || from > info.Size() {
		from = 0 // A new build started a new log.
	}
	text := make([]byte, logPart)
	n, err := file.ReadAt(text, from)
	if err != nil && !errors.Is(err, io.EOF) {
		return result, err
	}
	result.From, result.Next = from, from+int64(n)
	// What a system wrote is only ever shown as text.
	result.Text = helper.Clean(string(text[:n]), logPart*3)
	return result, nil
}
