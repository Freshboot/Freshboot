//go:build linux

package desktop

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

// Changes implements host.Machine.
func (m *machine) Changes(ctx context.Context) (*changes.Report, error) {
	report, err := m.clean.Compare(ctx, m.name, m.helper.Inventory)
	if err != nil {
		return nil, err
	}
	if m.system.Family == protocol.Linux {
		m.owners(ctx, report)
	}
	return report, nil
}

const (
	// maxOwners is how many new packages are asked for their files, and
	// maxOwned how long the answer can be.
	maxOwners = 500
	maxOwned  = 32 << 20
)

// packageName is a name that can stand in a command.
var packageName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9+._:~-]*$`)

// owners asks the package manager which files the new packages have. An answer
// that does not come only leaves that part out.
func (m *machine) owners(ctx context.Context, report *changes.Report) {
	var names []string
	for _, e := range report.Entries {
		if e.Section == changes.Programs && e.Change != changes.Removed && packageName.MatchString(e.Name) && len(names) < maxOwners {
			names = append(names, e.Name)
		}
	}
	if len(names) == 0 {
		return
	}
	line := `for one in ` + strings.Join(names, " ") + `; do echo "= $one"; ` +
		`if command -v dpkg-query >/dev/null; then dpkg-query -L "$one"; else rpm --query --list "$one"; fi; done 2>/dev/null`
	out := &limited{left: maxOwned}
	if _, err := m.helper.Run(ctx, helper.Command{Line: line, As: protocol.AsAdmin, Stdout: out, Stderr: io.Discard}); err != nil {
		return
	}
	of := map[string]string{}
	name := ""
	for path := range strings.Lines(out.text.String()) {
		path = strings.TrimSuffix(path, "\n")
		if next, found := strings.CutPrefix(path, "= "); found {
			name = next
			continue
		}
		// These are links to the same folders in /usr.
		for _, old := range []string{"/bin/", "/sbin/", "/lib/", "/lib64/"} {
			if strings.HasPrefix(path, old) {
				path = "/usr" + path
			}
		}
		of[path] = name
	}
	for i := range report.Entries {
		e := &report.Entries[i]
		if (e.Section == changes.Files || e.Section == changes.Folders) && e.Change != changes.Removed {
			e.By = of[e.Name]
		}
	}
}

// limited keeps the beginning of an answer.
type limited struct {
	text strings.Builder
	left int
}

func (l *limited) Write(data []byte) (int, error) {
	part := data[:min(len(data), l.left)]
	l.left -= len(part)
	l.text.Write(part)
	return len(data), nil
}

// learnAt is how old an idle copy is each time it is compared with the clean
// list. It takes a while until everything that a system does by itself was seen.
var learnAt = []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute}

// learnName is not the name of the copy that the clean list is from, so what
// changes with the name shows.
const learnName = "FB-IDLE"

// learn finds what changes by itself in a copy that nobody uses.
func (r *Runner) learn(ctx context.Context, job *systems.Job, image vm.Image) (err error) {
	// A system is saved again for another size, processor or version of the
	// helper. It starts from its disk then, so what that changes has to be known.
	job.Progress(-1, "Starting the system once more")
	size := job.Definition.Sizes[0]
	if err := r.engine.Forget(image, size); err != nil {
		return err
	}
	if err := r.engine.Prepare(ctx, image, size); err != nil {
		return err
	}
	job.Progress(-1, "Opening an idle copy")
	clean, err := systems.OpenClean(image.Dir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, clean.Close()) }()
	started := time.Now()
	m, err := r.open(ctx, image, r.copySpec(job, "idle-", func(protocol.Connection) {}))
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, m.Close()) }()
	if err := m.Ready(ctx, host.Setup{Name: learnName, Display: savedDisplay}); err != nil {
		return err
	}
	last := learnAt[len(learnAt)-1]
	for _, at := range learnAt {
		for time.Since(started) < at {
			percent := 100 * time.Since(started).Seconds() / last.Seconds()
			job.Progress(percent, "Learning what changes by itself")
			if err := pause(ctx, min(10*time.Second, time.Until(started.Add(at)))); err != nil {
				return err
			}
		}
		report, err := clean.Compare(ctx, learnName, m.helper.Inventory)
		if err != nil {
			return err
		}
		news := clean.Learn(report, learnName)
		job.Logf("After %s, %d things changed by themselves. The list took %d ms", at, news, report.TookMs)
	}
	return clean.SaveNoise(image.Dir)
}

func (r *Runner) copySpec(job *systems.Job, name string, log func(protocol.Connection)) host.Spec {
	d := job.Definition
	return host.Spec{
		Name: protocol.ID(name + string(d.ID)), System: d.System(), Size: d.Sizes[0], Display: savedDisplay,
		Network: internet, Log: log,
	}
}

// Learn makes the lists for a system that is there: what a clean machine has and
// what changes by itself. It is for a system that was built before there were
// any, and takes much less time than a build.
func (r *Runner) Learn(ctx context.Context, job *systems.Job) error {
	image, err := vm.LoadImage(job.Dir)
	if err != nil {
		return err
	}
	if err := r.engine.Prepare(ctx, image, job.Definition.Sizes[0]); err != nil {
		return err
	}
	if err := r.relist(ctx, job, image); err != nil {
		return fmt.Errorf("could not list a clean machine: %w", err)
	}
	return r.learn(ctx, job, image)
}

func (r *Runner) relist(ctx context.Context, job *systems.Job, image vm.Image) (err error) {
	started := time.Now()
	m, err := r.open(ctx, image, r.copySpec(job, "list-", func(protocol.Connection) {}))
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, m.Close()) }()
	if err := m.Ready(ctx, host.Setup{Name: testName, Display: savedDisplay}); err != nil {
		return err
	}
	job.Progress(-1, "Waiting until it is quiet")
	if err := pause(ctx, time.Until(started.Add(families[job.Definition.Family].idle))); err != nil {
		return err
	}
	job.Progress(-1, "Listing what a clean machine has")
	return job.CleanList(func(add func(inventory.Item) error) error { return m.helper.Inventory(ctx, add) })
}
