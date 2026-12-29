// Package fake has made up systems, machines and screens for the real host. So
// the server, the UI and CI work without KVM.
//
// Files and apps with these words in their name go wrong on purpose:
//
//	fail-install    the installer ends with an error
//	wait-install    the installer waits for a click
//	fail-uninstall  the uninstaller ends with an error
//	fail-launch     the app ends right after it was opened
//	crash-later     the app crashes two seconds after it was opened
//	no-window       the app runs without a window
//	video           the app plays a film with sound
//	slow            everything about it takes ten times as long
//
// An empty host has nothing built. There a build takes 20 seconds, and the
// first one of Fedora fails.
package fake

import (
	"context"
	"io"
	"log/slog"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

const (
	memoryMb = 64_000
	diskMb   = 512_000
)

// New makes a host where every system is already built. It keeps artifacts in
// the data folder.
// files gets the files the server sends. Without it only their names matter.
func New(version, data string, screens screen.Options, files host.Files, log *slog.Logger) (*host.Host, error) {
	return newHost(&builder{logs: map[protocol.SystemID]string{}}, version, data, screens, files, log)
}

// NewEmpty makes a host where nothing is built yet.
func NewEmpty(version, data string, screens screen.Options, files host.Files, log *slog.Logger) (*host.Host, error) {
	made := &builder{empty: true, logs: map[protocol.SystemID]string{}}
	return newHost(made, version, data, screens, files, log)
}

func newHost(made *builder, version, data string, screens screen.Options, files host.Files, log *slog.Logger) (*host.Host, error) {
	if files == nil {
		files = nothing{}
	}
	free := host.Usage{
		Total:      host.Room{MemoryMb: memoryMb, DiskMb: diskMb},
		Free:       host.Room{MemoryMb: memoryMb - 2000, DiskMb: diskMb / 2},
		CPUPercent: 2,
	}
	return host.New(host.Config{
		Facts: protocol.HelloParams{
			Version:      version,
			Hostname:     "fake-host",
			Arch:         runtime.GOARCH,
			CPU:          protocol.CPU{Model: "Fake processor", Cores: 16},
			MemoryMb:     memoryMb,
			DiskMb:       diskMb,
			KVM:          protocol.KVM{OK: true, Message: "Not needed, the machines are made up"},
			Capabilities: []protocol.ID{"audio"},
			Checks:       []protocol.Check{{ID: "fake", Status: protocol.CheckWarning, Message: "This host is fake, for tests and development"}},
			Fake:         true,
		},
		Data:    data,
		Runners: map[string]host.Runner{protocol.Windows: runner{}, protocol.Linux: runner{}, protocol.Android: runner{}},
		Builder: made,
		Files:   files,
		Usage:   func() host.Usage { return free },
		Screens: screens,
		Log:     log,
	})
}

// nothing stands for files that are never fetched, for tests without a server.
type nothing struct{}

func (nothing) Get(context.Context, protocol.FileRef, func(int64)) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("")), nil
}

// builder makes up builds.
type builder struct {
	empty bool

	mu sync.Mutex
	// logs has what the last build of each system wrote.
	logs map[protocol.SystemID]string
	// failed means the build that goes wrong did so once.
	failed bool
}

// fails is the system whose first build fails on an empty host.
const fails = "fedora-45"

// evaluationTime is how long Windows works after a build from the evaluation.
const evaluationTime = 90 * 24 * time.Hour

func built(system protocol.System, from *protocol.BuildSource) protocol.System {
	system.State = protocol.SystemReady
	system.BuiltAt = protocol.Now()
	system.DiskMb = 8000
	system.Error = nil
	if system.Family != protocol.Windows {
		return system
	}
	system.Source = &protocol.MadeFrom{Kind: protocol.FromPublisher, Name: "Win11_English_x64.iso", Edition: "Windows 11 Pro"}
	switch {
	case from == nil:
	case from.Kind == protocol.FromEvaluation:
		system.Source = &protocol.MadeFrom{Kind: from.Kind, Name: "Win11_Evaluation_x64.iso", Edition: "Windows 11 Enterprise Evaluation"}
		system.ExpiresAt = protocol.Now().Add(evaluationTime)
	case from.File != nil:
		system.Source.Kind, system.Source.Name = from.Kind, from.File.Name
	case from.Name != "":
		system.Source.Kind, system.Source.Name = from.Kind, from.Name
	}
	return system
}

// List implements systems.Builder.
func (b *builder) List() ([]protocol.System, error) {
	all := systems.Catalog()
	if b.empty {
		return all, nil
	}
	for i := range all {
		all[i] = built(all[i], nil)
	}
	return all, nil
}

type buildStep struct {
	step, message string
	// time is how long it takes on an empty host.
	time time.Duration
}

var buildSteps = []buildStep{
	{"download", "Downloading", 8 * time.Second},
	{"install", "Installing", 8 * time.Second},
	{"check", "Checking", 2 * time.Second},
	{"save", "Saving the running state", 2 * time.Second},
}

// Build implements systems.Builder. It takes about two seconds, or 20 on an
// empty host.
func (b *builder) Build(ctx context.Context, order systems.Order, watch systems.Watch) (system protocol.System, _ error) {
	for _, one := range systems.Catalog() {
		if one.ID == order.System {
			system = one
		}
	}
	machine := newDisplay(system, protocol.Display{Width: 1280, Height: 800}, func(string) {})
	watch.Screen(machine)
	defer func() {
		watch.Screen(nil)
		_ = machine.Close()
	}()
	plan := make([]string, len(buildSteps))
	for i, step := range buildSteps {
		plan[i] = step.message
	}
	b.write(system.ID, "", true)
	started := protocol.Now()
	for at, step := range buildSteps {
		b.write(system.ID, step.message, false)
		parts, pause := 2, 150*time.Millisecond
		if b.empty {
			pause = 250 * time.Millisecond
			parts = int(step.time / pause)
		}
		for part := range parts + 1 {
			percent := float64(part * 100 / parts)
			watch.Progress(protocol.BuildProgress{
				Step: step.step, Number: at + 1, Steps: len(buildSteps), Percent: &percent, Message: step.message,
				StartedAt: started, Plan: plan,
			})
			if err := sleep(ctx, pause); err != nil {
				b.write(system.ID, "The build was cancelled", false)
				return system, err
			}
		}
		if step.step == "install" && b.failsNow(system.ID) {
			err := protocol.Errorf("install_failed", "The installer could not download its packages")
			b.write(system.ID, "The build ended: "+err.Message, false)
			return system, err
		}
	}
	return built(system, order.Source), nil
}

func (b *builder) failsNow(system protocol.SystemID) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.empty || b.failed || system != fails {
		return false
	}
	b.failed = true
	return true
}

func (b *builder) write(system protocol.SystemID, line string, start bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if start {
		b.logs[system] = ""
		return
	}
	b.logs[system] += line + "\n"
}

// Wait implements systems.Builder.
func (*builder) Wait(systems.Order) error { return nil }

// Forget implements systems.Builder.
func (*builder) Forget(protocol.SystemID) {}

// Unfinished implements systems.Builder.
func (*builder) Unfinished() []systems.Order { return nil }

// Written implements systems.Builder.
func (*builder) Written(protocol.SystemID) int { return 0 }

// Log implements systems.Builder.
func (b *builder) Log(system protocol.SystemID, from int64) (protocol.SystemsLogResult, error) {
	b.mu.Lock()
	all, found := b.logs[system]
	b.mu.Unlock()
	if !found && b.empty {
		return protocol.SystemsLogResult{Next: from}, protocol.Errorf(protocol.CodeNotFound, "Nothing was built yet")
	}
	if !found {
		for _, step := range buildSteps {
			all += step.message + "\n"
		}
	}
	from = max(0, min(from, int64(len(all))))
	return protocol.SystemsLogResult{From: from, Next: int64(len(all)), Text: all[from:]}, nil
}

// Delete implements systems.Builder.
func (*builder) Delete(system protocol.System) (protocol.System, error) {
	system.State, system.DiskMb, system.BuiltAt = protocol.SystemNotBuilt, 0, time.Time{}
	return system, nil
}

func sleep(ctx context.Context, wait time.Duration) error {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
