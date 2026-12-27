// Package fake has made up systems, machines and screens for the real host. So
// the server, the UI and CI work without KVM.
//
// Files and apps with these words in their name go wrong on purpose:
//
//	fail-install   the installer ends with an error
//	fail-launch    the app ends right after it was opened
//	no-window      the app runs without a window
//	video          the app plays a film with sound
//	slow           everything about it takes ten times as long
package fake

import (
	"context"
	"io"
	"log/slog"
	"runtime"
	"strings"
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
		Builder: builder{},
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

type builder struct{}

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
func (builder) List() ([]protocol.System, error) {
	all := systems.Catalog()
	for i := range all {
		all[i] = built(all[i], nil)
	}
	return all, nil
}

var buildSteps = []struct{ step, message string }{
	{"download", "Downloading"},
	{"install", "Installing"},
	{"check", "Checking"},
	{"save", "Saving the running state"},
}

// Build implements systems.Builder. It takes about two seconds.
func (builder) Build(ctx context.Context, order systems.Order, watch systems.Watch) (system protocol.System, _ error) {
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
	started := protocol.Now()
	for at, step := range buildSteps {
		for _, percent := range []float64{0, 50, 100} {
			watch.Progress(protocol.BuildProgress{
				Step: step.step, Number: at + 1, Steps: len(buildSteps), Percent: &percent, Message: step.message, StartedAt: started,
			})
			if err := sleep(ctx, 150*time.Millisecond); err != nil {
				return system, err
			}
		}
	}
	return built(system, order.Source), nil
}

// Unfinished implements systems.Builder.
func (builder) Unfinished() []systems.Order { return nil }

// Log implements systems.Builder.
func (builder) Log(_ protocol.SystemID, from int64) (protocol.SystemsLogResult, error) {
	var text strings.Builder
	for _, step := range buildSteps {
		text.WriteString(step.message + "\n")
	}
	all := text.String()
	from = max(0, min(from, int64(len(all))))
	return protocol.SystemsLogResult{From: from, Next: int64(len(all)), Text: all[from:]}, nil
}

// Delete implements systems.Builder.
func (builder) Delete(system protocol.System) (protocol.System, error) {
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
