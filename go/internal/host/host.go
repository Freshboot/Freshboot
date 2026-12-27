package host

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

// Config is what a Host is made of.
type Config struct {
	// Facts go into the hello. The free disk space is filled in.
	Facts protocol.HelloParams
	// Data is the folder for artifacts.
	Data string
	// Runners open the machines of each family.
	Runners map[string]Runner
	Builder systems.Builder
	Files   Files
	// Usage measures the computer. It is called often.
	Usage func() Usage
	// Reserve stays free for everything that is not a machine.
	Reserve Room
	// MemoryMb is the most all machines together may take, 0 for no limit.
	MemoryMb int
	// Spares says how many unused machines of a system to keep open. Nil means
	// none.
	Spares  func(protocol.System) int
	Screens screen.Options
	Log     *slog.Logger
}

// Usage is how full the computer is.
type Usage struct {
	Total, Free Room
	CPUPercent  float64
}

const (
	tickEvery   = time.Second
	healthEvery = 10 * time.Second
	flushEvery  = 500 * time.Millisecond
	// stopTime is how long an orderly end may take. Docker kills after 10.
	stopTime = 8 * time.Second
	// buildDisk is what a build may need, in MB.
	buildDisk = 20_000
)

// Host runs machines. It implements Backend.
//
// All of its state is behind one lock, and events are sent while it is held.
// So the server gets them in the order things happened.
type Host struct {
	config    Config
	log       *slog.Logger
	artifacts *artifacts
	// ctx ends when the host stops. Work is everything Stop waits for.
	ctx    context.Context
	cancel context.CancelFunc
	work   sync.WaitGroup

	mu       sync.Mutex
	send     func(protocol.Event) bool
	stopping bool
	systems  []protocol.System
	builds   map[protocol.SystemID]*build
	machines map[protocol.ID]*machine
	// gone are machines whose end the server did not hear about.
	gone     []goneMachine
	claims   map[*claim]bool
	queue    []*run
	prepared map[kind]*preparation
	spares   []*spare
	// spareNumber makes the names of spares unique.
	spareNumber int
	logs        []*connectionLog
	problem     string
}

var _ Backend = (*Host)(nil)

// New makes a host. It does nothing before Start.
func New(config Config) (*Host, error) {
	kept, err := openArtifacts(filepath.Join(config.Data, "artifacts"), config.Log)
	if err != nil {
		return nil, err
	}
	built, err := config.Builder.List()
	if err != nil {
		return nil, fmt.Errorf("could not read the systems: %w", err)
	}
	if config.Spares == nil {
		config.Spares = func(protocol.System) int { return 0 }
	}
	h := &Host{
		config: config, log: config.Log, artifacts: kept, systems: built,
		send:     func(protocol.Event) bool { return false },
		builds:   map[protocol.SystemID]*build{},
		machines: map[protocol.ID]*machine{},
		claims:   map[*claim]bool{},
		prepared: map[kind]*preparation{},
	}
	h.ctx, h.cancel = context.WithCancel(context.Background())
	return h, nil
}

// Start implements Backend.
func (h *Host) Start(send func(protocol.Event) bool) {
	h.mu.Lock()
	h.send = send
	for _, system := range h.systems {
		h.prepareSystem(system)
	}
	h.schedule()
	h.mu.Unlock()
	h.work.Go(func() { h.every(tickEvery, h.tick) })
	h.work.Go(func() { h.every(flushEvery, h.flushConnections) })
	h.work.Go(func() {
		h.every(healthEvery, func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.send(h.health(h.config.Usage()))
		})
	})
}

func (h *Host) every(pause time.Duration, do func()) {
	ticker := time.NewTicker(pause)
	defer ticker.Stop()
	for {
		select {
		case <-h.ctx.Done():
			return
		case <-ticker.C:
			do()
		}
	}
}

// Stop implements Backend. It closes every machine.
func (h *Host) Stop() {
	h.mu.Lock()
	h.stopping = true
	h.mu.Unlock()
	h.closeAll(protocol.CloseHostStopped)
	h.cancel()
	h.mu.Lock()
	for _, s := range slices.Clone(h.spares) {
		h.dropSpare(s)
	}
	h.mu.Unlock()
	done := make(chan struct{})
	go func() {
		h.work.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(stopTime):
		h.log.Warn("not everything ended in time")
	}
	h.flushConnections()
}

// Lost implements Backend.
func (h *Host) Lost() {
	h.log.Warn("the server is gone for too long, closing every machine")
	h.closeAll(protocol.CloseServerLost)
}

func (h *Host) closeAll(reason string) {
	h.mu.Lock()
	var ends sync.WaitGroup
	for _, m := range h.machines {
		// So nobody in line starts when another one closes.
		m.run.ending = true
		ends.Go(func() { _ = m.end(nil, reason) })
	}
	h.mu.Unlock()
	ends.Wait()
}

// Hello implements Backend.
func (h *Host) Hello() protocol.HelloParams {
	facts := h.config.Facts
	facts.DiskFreeMb = h.config.Usage().Free.DiskMb
	return facts
}

// tick looks after everything that changes by itself.
func (h *Host) tick() {
	h.mu.Lock()
	copies := map[*claim]Machine{}
	for one := range h.claims {
		if one.copy != nil {
			copies[one] = one.copy
		}
	}
	h.mu.Unlock()
	used := map[*claim]Room{}
	for one, copy := range copies {
		used[one] = copy.Used()
	}

	h.mu.Lock()
	for one, room := range used {
		one.used = room
	}
	usage := h.config.Usage()
	h.watchRoom(usage)
	h.schedule()
	due := h.checkLimits(time.Now())
	h.mu.Unlock()
	for r, reason := range due {
		h.work.Go(func() { _ = r.machine.end(r, reason) })
	}
}

func (h *Host) health(usage Usage) protocol.Health {
	left := h.left(usage)
	return protocol.Health{
		MemoryFreeMb: max(0, left.MemoryMb), DiskFreeMb: max(0, left.DiskMb),
		CPUPercent: usage.CPUPercent, Machines: len(h.machines), Problem: h.problem,
	}
}

// system finds a system. The caller holds the lock.
func (h *Host) system(id protocol.SystemID) (*protocol.System, error) {
	at := slices.IndexFunc(h.systems, func(s protocol.System) bool { return s.ID == id })
	if at < 0 {
		return nil, protocol.Errorf(protocol.CodeNotFound, "This host does not know the system %s", id)
	}
	return &h.systems[at], nil
}

// ListSystems implements Backend.
func (h *Host) ListSystems(context.Context, protocol.None) (protocol.SystemsListResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return protocol.SystemsListResult{Systems: slices.Clone(h.systems)}, nil
}

type build struct{ cancel context.CancelFunc }

// BuildSystem implements Backend.
func (h *Host) BuildSystem(_ context.Context, params protocol.SystemsBuildParams) (none protocol.None, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	system, err := h.system(params.System)
	switch {
	case err != nil:
		return none, err
	case h.stopping:
		return none, errStopping
	case h.builds[system.ID] != nil:
		return none, protocol.Errorf(protocol.CodeConflict, "%s is being built already", system.Name)
	}
	for _, license := range system.Licenses {
		if !slices.ContainsFunc(params.Accepted, func(a protocol.Accepted) bool { return a.License == license }) {
			return none, protocol.Errorf("license_needed", "Somebody has to accept the license of %s first", system.Name)
		}
	}
	ctx, cancel := context.WithCancel(h.ctx)
	h.builds[system.ID] = &build{cancel}
	was := *system
	h.work.Go(func() {
		defer cancel()
		h.build(ctx, was, params.Accepted)
	})
	return none, nil
}

// build makes a system. One that worked before keeps working until the new one
// is there, and when that fails.
func (h *Host) build(ctx context.Context, was protocol.System, accepted []protocol.Accepted) {
	started := protocol.Now()
	change := func(with func(*protocol.System)) {
		h.mu.Lock()
		defer h.mu.Unlock()
		system, err := h.system(was.ID)
		if err != nil {
			return
		}
		with(system)
		h.send(protocol.SystemsChanged{System: *system})
	}
	report := func(progress protocol.BuildProgress) {
		progress.StartedAt = started
		change(func(s *protocol.System) {
			if s.State != protocol.SystemReady {
				s.State = protocol.SystemBuilding
			}
			s.Build = &progress
		})
	}
	made, err := h.buildWithRoom(ctx, was, accepted, report)
	change(func(s *protocol.System) {
		delete(h.builds, was.ID)
		switch {
		case err == nil:
			*s = made
			for key := range h.prepared {
				if key.system == was.ID {
					delete(h.prepared, key)
				}
			}
			h.prepareSystem(made)
		case ctx.Err() != nil:
			s.State, s.Error = was.State, was.Error
		default:
			h.log.Error("building a system failed", "system", was.ID, "error", err)
			s.Error = protocol.AsError(err)
			if was.State != protocol.SystemReady {
				s.State = protocol.SystemFailed
			}
		}
		s.Build = nil
	})
	h.mu.Lock()
	defer h.mu.Unlock()
	h.schedule()
}

func (h *Host) buildWithRoom(ctx context.Context, system protocol.System, accepted []protocol.Accepted, report func(protocol.BuildProgress)) (protocol.System, error) {
	need := Room{system.Sizes[0].MemoryMb + overheadMb, buildDisk}
	if message := h.neverFits(need); message != "" {
		return system, protocol.Errorf(protocol.CodeNoRoom, "%s", message)
	}
	for said := ""; ; {
		h.mu.Lock()
		missing := h.missing(need)
		var room *claim
		if missing == "" {
			room = h.take(need)
		}
		h.mu.Unlock()
		if room != nil {
			defer h.release(room)
			break
		}
		if missing != said {
			report(protocol.BuildProgress{Step: "wait", Number: 1, Steps: 1, Message: waitingFor(missing, need)})
			said = missing
		}
		select {
		case <-ctx.Done():
			return system, ctx.Err()
		case <-time.After(tickEvery):
		}
	}
	return h.config.Builder.Build(ctx, system, accepted, report)
}

// CancelBuild implements Backend.
func (h *Host) CancelBuild(_ context.Context, params protocol.SystemParams) (protocol.None, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	running := h.builds[params.System]
	if running == nil {
		return protocol.None{}, protocol.Errorf(protocol.CodeNotFound, "Nothing is being built")
	}
	running.cancel()
	return protocol.None{}, nil
}

// DeleteSystem implements Backend.
func (h *Host) DeleteSystem(_ context.Context, params protocol.SystemParams) (none protocol.None, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	system, err := h.system(params.System)
	if err != nil {
		return none, err
	}
	conflict := func(format string) error {
		return protocol.Errorf(protocol.CodeConflict, format, system.Name)
	}
	if h.builds[system.ID] != nil {
		return none, conflict("%s is being built")
	}
	for _, m := range h.machines {
		if m.params.System == system.ID {
			return none, conflict("A machine still uses %s")
		}
	}
	for key, p := range h.prepared {
		if key.system != system.ID {
			continue
		}
		if p.running {
			return none, conflict("%s is being saved, try again in a minute")
		}
		delete(h.prepared, key)
	}
	for _, s := range slices.Clone(h.spares) {
		if s.kind.system == system.ID {
			h.dropSpare(s)
		}
	}
	// Spares that still close only have open files of it, which is fine.
	left, err := h.config.Builder.Delete(*system)
	if err != nil {
		return none, err
	}
	*system = left
	h.send(protocol.SystemsChanged{System: left})
	return none, nil
}
