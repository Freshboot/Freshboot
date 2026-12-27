// Package fake is a host with made up systems, machines and screens. It speaks
// the real protocol, so the server, the UI and CI work without KVM.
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
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"runtime"
	"slices"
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

// Host is a fake host.Backend.
type Host struct {
	version string
	screens screen.Options
	ctx     context.Context
	send    func(protocol.Event)

	mu        sync.Mutex
	systems   []protocol.System
	builds    map[protocol.SystemID]context.CancelFunc
	machines  map[protocol.ID]*machine
	artifacts []artifact
	made      int
}

type artifact struct {
	protocol.Artifact
	content []byte
}

var _ host.Backend = (*Host)(nil)

// New makes a host where every system is already built.
func New(version string, screens screen.Options) *Host {
	h := &Host{
		version:  version,
		screens:  screens,
		ctx:      context.Background(),
		send:     func(protocol.Event) {},
		systems:  systems.Catalog(),
		builds:   map[protocol.SystemID]context.CancelFunc{},
		machines: map[protocol.ID]*machine{},
	}
	for i := range h.systems {
		built(&h.systems[i])
	}
	return h
}

func built(system *protocol.System) {
	system.State = protocol.SystemReady
	system.BuiltAt = protocol.Now()
	system.DiskMb = 8000
	system.Build = nil
	system.Error = nil
}

// Start begins to report how busy the host is.
func (h *Host) Start(ctx context.Context, send func(protocol.Event)) {
	h.ctx, h.send = ctx, send
	go func() {
		tick := time.NewTicker(10 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				send(h.health())
			}
		}
	}()
}

func (h *Host) health() protocol.Health {
	h.mu.Lock()
	defer h.mu.Unlock()
	health := protocol.Health{MemoryFreeMb: memoryMb - 2000, DiskFreeMb: diskMb / 2, CPUPercent: 2}
	for _, m := range h.machines {
		health.Machines++
		health.MemoryFreeMb = max(0, health.MemoryFreeMb-m.params.Size.MemoryMb)
		health.CPUPercent = min(100, health.CPUPercent+3)
	}
	return health
}

// Hello says who this is, and that it is fake.
func (h *Host) Hello() protocol.HelloParams {
	return protocol.HelloParams{
		Version:      h.version,
		Hostname:     "fake-host",
		Arch:         runtime.GOARCH,
		CPU:          protocol.CPU{Model: "Fake processor", Cores: 16},
		MemoryMb:     memoryMb,
		DiskMb:       diskMb,
		DiskFreeMb:   diskMb / 2,
		KVM:          protocol.KVM{OK: true, Message: "Not needed, the machines are made up"},
		Capabilities: []protocol.ID{"audio"},
		Checks:       []protocol.Check{{ID: "fake", Status: protocol.CheckWarning, Message: "This host is fake, for tests and development"}},
		Fake:         true,
	}
}

func (h *Host) system(id protocol.SystemID) *protocol.System {
	at := slices.IndexFunc(h.systems, func(s protocol.System) bool { return s.ID == id })
	if at < 0 {
		return nil
	}
	return &h.systems[at]
}

func noSystem(id protocol.SystemID) error {
	return protocol.Errorf(protocol.CodeNotFound, "This host does not know the system %s", id)
}

// ListSystems lists every system of version 1.
func (h *Host) ListSystems(context.Context, protocol.None) (protocol.SystemsListResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return protocol.SystemsListResult{Systems: slices.Clone(h.systems)}, nil
}

var buildSteps = []struct{ step, message string }{
	{"download", "Downloading"},
	{"install", "Installing"},
	{"check", "Checking"},
	{"save", "Saving the running state"},
}

// BuildSystem builds in about two seconds.
func (h *Host) BuildSystem(_ context.Context, params protocol.SystemsBuildParams) (protocol.None, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	system := h.system(params.System)
	if system == nil {
		return protocol.None{}, noSystem(params.System)
	}
	if h.builds[params.System] != nil {
		return protocol.None{}, protocol.Errorf(protocol.CodeConflict, "%s is being built already", system.Name)
	}
	for _, license := range system.Licenses {
		if !slices.ContainsFunc(params.Accepted, func(a protocol.Accepted) bool { return a.License == license }) {
			return protocol.None{}, protocol.Errorf("license_needed", "Somebody has to accept the license of %s first", system.Name)
		}
	}
	ctx, cancel := context.WithCancel(h.ctx)
	h.builds[params.System] = cancel
	go h.build(ctx, params.System)
	return protocol.None{}, nil
}

func (h *Host) build(ctx context.Context, id protocol.SystemID) {
	started := protocol.Now()
	change := func(with func(*protocol.System)) {
		h.mu.Lock()
		system := h.system(id)
		with(system)
		now := *system
		h.mu.Unlock()
		h.send(protocol.SystemsChanged{System: now})
	}
	for at, step := range buildSteps {
		for _, percent := range []float64{0, 50, 100} {
			change(func(s *protocol.System) {
				if s.State != protocol.SystemReady {
					s.State = protocol.SystemBuilding
				}
				s.Build = &protocol.BuildProgress{
					Step: step.step, Number: at + 1, Steps: len(buildSteps),
					Percent: &percent, Message: step.message, StartedAt: started,
				}
			})
			if !sleep(ctx, 150*time.Millisecond) {
				change(func(s *protocol.System) {
					s.Build = nil
					if s.State == protocol.SystemBuilding {
						s.State = protocol.SystemNotBuilt
					}
					delete(h.builds, id)
				})
				return
			}
		}
	}
	change(func(s *protocol.System) {
		built(s)
		delete(h.builds, id)
	})
}

// CancelBuild stops a build. A system that worked before still does.
func (h *Host) CancelBuild(_ context.Context, params protocol.SystemParams) (protocol.None, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	cancel := h.builds[params.System]
	if cancel == nil {
		return protocol.None{}, protocol.Errorf(protocol.CodeNotFound, "Nothing is being built")
	}
	cancel()
	return protocol.None{}, nil
}

// DeleteSystem forgets a built system.
func (h *Host) DeleteSystem(_ context.Context, params protocol.SystemParams) (protocol.None, error) {
	h.mu.Lock()
	system := h.system(params.System)
	var err error
	if system == nil {
		err = noSystem(params.System)
	} else if h.builds[params.System] != nil {
		err = protocol.Errorf(protocol.CodeConflict, "%s is being built", system.Name)
	} else {
		for _, m := range h.machines {
			if m.params.System == params.System {
				err = protocol.Errorf(protocol.CodeConflict, "A machine still uses %s", system.Name)
			}
		}
	}
	if err != nil {
		h.mu.Unlock()
		return protocol.None{}, err
	}
	system.State, system.DiskMb, system.BuiltAt = protocol.SystemNotBuilt, 0, time.Time{}
	now := *system
	h.mu.Unlock()
	h.send(protocol.SystemsChanged{System: now})
	return protocol.None{}, nil
}

func (h *Host) keep(m *machine, run int, kind, name, contentType string, content []byte) protocol.Artifact {
	hash := sha256.Sum256(content)
	h.mu.Lock()
	h.made++
	one := protocol.Artifact{
		ID:      protocol.ID(fmt.Sprintf("a_%d_%d", time.Now().UnixMilli(), h.made)),
		Machine: m.params.Machine, Run: run, Kind: kind, Name: name, Type: contentType,
		Size: int64(len(content)), SHA256: hex.EncodeToString(hash[:]), At: protocol.Now(),
	}
	h.artifacts = append(h.artifacts, artifact{one, content})
	h.mu.Unlock()
	h.send(protocol.ArtifactReady{Artifact: one})
	return one
}

// ListArtifacts lists what the server has not deleted yet.
func (h *Host) ListArtifacts(context.Context, protocol.None) (protocol.ArtifactListResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var result protocol.ArtifactListResult
	for _, one := range h.artifacts {
		result.Artifacts = append(result.Artifacts, one.Artifact)
	}
	return result, nil
}

// DeleteArtifact drops one the server has fetched.
func (h *Host) DeleteArtifact(_ context.Context, params protocol.ArtifactParams) (protocol.None, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	before := len(h.artifacts)
	h.artifacts = slices.DeleteFunc(h.artifacts, func(a artifact) bool { return a.ID == params.Artifact })
	if len(h.artifacts) == before {
		return protocol.None{}, protocol.Errorf(protocol.CodeNotFound, "There is no such artifact")
	}
	return protocol.None{}, nil
}

// OpenStream fills a stream with a screen, a terminal or a file.
func (h *Host) OpenStream(_ context.Context, target protocol.StreamTarget) (host.ServeStream, error) {
	if target.Kind == protocol.StreamArtifact {
		return h.streamArtifact(target)
	}
	m, err := h.machine(target.Machine)
	if err != nil {
		return nil, err
	}
	switch target.Kind {
	case protocol.StreamScreen:
		session, err := m.screen.show()
		if err != nil {
			return nil, err
		}
		return func(ctx context.Context, stream *host.Stream) error { return session.Serve(ctx, stream) }, nil
	case protocol.StreamTerminal:
		return m.terminal, nil
	case protocol.StreamFile:
		content := fmt.Sprintf("This is %s from a fake %s.\n", target.Path, m.system.Name)
		return func(ctx context.Context, stream *host.Stream) error {
			return stream.SendFile(ctx, strings.NewReader(content))
		}, nil
	}
	return nil, protocol.Errorf(protocol.CodeNotSupported, "This host has no stream called %s", target.Kind)
}

func (h *Host) streamArtifact(target protocol.StreamTarget) (host.ServeStream, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	at := slices.IndexFunc(h.artifacts, func(a artifact) bool { return a.ID == target.Artifact })
	if at < 0 {
		return nil, protocol.Errorf(protocol.CodeNotFound, "There is no such artifact")
	}
	content := h.artifacts[at].content
	var offset int64
	if target.Offset != nil {
		offset = *target.Offset
	}
	if offset < 0 || offset > int64(len(content)) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "The offset is past the end")
	}
	return func(ctx context.Context, stream *host.Stream) error {
		return stream.SendFile(ctx, bytes.NewReader(content[offset:]))
	}, nil
}

// sleep waits and says false when ctx ended first.
func sleep(ctx context.Context, wait time.Duration) bool {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// terminal is a shell that only pretends.
func (m *machine) terminal(ctx context.Context, stream *host.Stream) error {
	prompt := []byte("user@fake:~$ ")
	if err := stream.Send(ctx, prompt); err != nil {
		return err
	}
	var line []byte
	for {
		text, data, err := stream.ReceiveAny(ctx)
		if err != nil {
			return err
		}
		if text {
			continue
		}
		var out []byte
		for _, char := range data {
			switch {
			case char == '\r' || char == '\n':
				command := string(line)
				line = nil
				if command == "exit" {
					code := 0
					return stream.SendJSON(ctx, protocol.TerminalMessage{Type: "exit", ExitCode: &code})
				}
				_, output := pretend(command)
				out = append(out, "\r\n"+strings.ReplaceAll(output, "\n", "\r\n")...)
				out = append(out, prompt...)
			case char == 0x7f && len(line) > 0:
				line = line[:len(line)-1]
				out = append(out, "\b \b"...)
			case char >= 0x20 && char != 0x7f && len(line) < 4096:
				line = append(line, char)
				out = append(out, char)
			}
		}
		if len(out) > 0 {
			if err := stream.Send(ctx, out); err != nil {
				return err
			}
		}
	}
}

// pretend runs a command. "exit 3" ends with code 3, everything else works.
func pretend(command string) (code int, output string) {
	if _, err := fmt.Sscanf(command, "exit %d", &code); err == nil {
		return code, ""
	}
	if text, found := strings.CutPrefix(command, "echo "); found {
		return 0, text + "\n"
	}
	return 0, "A fake machine ran: " + command + "\n"
}
