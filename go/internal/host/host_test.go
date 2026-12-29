package host

import (
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/netwall"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/screen/screentest"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

// lab is a host with 5 GB of memory and machines that only exist here. The size
// of its system leaves room for four.
type lab struct {
	*Host
	t *testing.T

	mu       sync.Mutex
	offline  bool
	events   []protocol.Event
	usage    Usage
	open     map[string]*testMachine
	opened   []Spec
	fits     error
	prepares int
	old      bool
	renews   int
	broken   error
	started  time.Duration
}

const testSystem = "debian-13"

var small = protocol.MachineSize{CPUs: 1, MemoryMb: 1000 - overheadMb}

func newLab(t *testing.T, change func(*lab, *Config)) *lab {
	l := &lab{
		t: t, open: map[string]*testMachine{}, started: 100 * time.Millisecond,
		usage: Usage{Total: Room{5000, 100_000}, Free: Room{5000, 90_000}},
	}
	config := Config{
		Data:    t.TempDir(),
		Runners: map[string]Runner{protocol.Linux: l},
		Builder: testBuilder{}, Files: testFiles{},
		Usage: func() Usage {
			l.mu.Lock()
			defer l.mu.Unlock()
			return l.usage
		},
		Reserve: Room{1000, 5000},
		Log:     slog.New(slog.DiscardHandler),
		Screens: screen.Options{Log: slog.New(slog.DiscardHandler)},
	}
	if change != nil {
		change(l, &config)
	}
	h, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	l.Host = h
	h.Start(l.take)
	t.Cleanup(func() {
		h.Stop()
		l.mu.Lock()
		defer l.mu.Unlock()
		if len(l.open) > 0 {
			t.Errorf("machines are left: %v", l.open)
		}
		if len(h.claims) > 0 || len(h.spares) > 0 {
			t.Errorf("%d claims and %d spares are left", len(h.claims), len(h.spares))
		}
	})
	return l
}

func (l *lab) take(event protocol.Event) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.offline {
		return false
	}
	if state, ok := event.(protocol.State); ok {
		if err := state.Check(); err != nil {
			l.t.Error(err)
		}
	}
	l.events = append(l.events, event)
	return true
}

// heard is everything the server was told.
func (l *lab) heard() []protocol.Event {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.events)
}

// story is what happened to a machine, like "queued 1, starting, ready".
func (l *lab) story(id protocol.ID) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var words []string
	for _, event := range l.events {
		state, ok := event.(protocol.State)
		if !ok || state.Machine != id {
			continue
		}
		word := string(state.State)
		switch state.State {
		case protocol.Queued:
			word += fmt.Sprintf(" %d", state.Place)
		case protocol.Closing:
			word += " " + state.Reason
		case protocol.Failed:
			word += " " + state.Code
		}
		words = append(words, word)
	}
	return strings.Join(words, ", ")
}

func (l *lab) expect(id protocol.ID, want string) {
	l.t.Helper()
	synctest.Wait()
	if got := l.story(id); got != want {
		l.t.Errorf("%s:\n got %s\nwant %s", id, got, want)
	}
}

func (l *lab) start(id protocol.ID, change ...func(*protocol.OpenParams)) {
	l.t.Helper()
	params := protocol.OpenParams{
		Machine: id, System: testSystem, Size: small, Display: defaultDisplay,
		Network: protocol.NetworkPolicy{Mode: protocol.NetworkInternet},
	}
	for _, with := range change {
		with(&params)
	}
	if _, err := l.OpenMachine(l.t.Context(), params); err != nil {
		l.t.Fatal(err)
	}
}

func (l *lab) close(id protocol.ID) {
	l.t.Helper()
	if _, err := l.CloseMachine(l.t.Context(), protocol.MachineParams{Machine: id}); err != nil {
		l.t.Error(err)
	}
}

// find gives the copy behind a machine.
func (l *lab) of(id protocol.ID) *testMachine {
	l.Host.mu.Lock()
	defer l.Host.mu.Unlock()
	return l.machines[id].run.copy.(*testMachine)
}

func (l *lab) Fits(protocol.System, protocol.MachineSize) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.fits
}

func (l *lab) Prepare(ctx context.Context, _ protocol.System, _ protocol.MachineSize) error {
	if l.Fits(protocol.System{}, small) == nil {
		return nil
	}
	select {
	case <-time.After(time.Minute):
	case <-ctx.Done():
		return ctx.Err()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prepares++
	if l.broken == nil {
		l.fits = nil
	}
	return l.broken
}

func (l *lab) Old(protocol.System, protocol.MachineSize) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.old
}

func (l *lab) Renew(ctx context.Context, _ protocol.System, _ protocol.MachineSize) error {
	select {
	case <-time.After(4 * time.Minute):
	case <-ctx.Done():
		return ctx.Err()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.old = false
	l.renews++
	return nil
}

func (l *lab) Open(ctx context.Context, spec Spec) (Machine, error) {
	select {
	case <-time.After(l.started):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.open[string(spec.Name)] != nil {
		return nil, errors.New("the name is taken")
	}
	m := &testMachine{lab: l, spec: spec, done: make(chan struct{})}
	m.source.Show(image.NewRGBA(image.Rect(0, 0, spec.Display.Width, spec.Display.Height)))
	l.open[string(spec.Name)] = m
	l.opened = append(l.opened, spec)
	return m, nil
}

type testMachine struct {
	Machine
	lab    *lab
	spec   Spec
	source screentest.Source
	setup  Setup
	policy protocol.NetworkPolicy
	done   chan struct{}
	err    error
	once   sync.Once

	// puts are the files that were copied in, in order.
	puts []string
	// refuse is what Accepts says, seen what Launch does.
	refuse error
	seen   Seen
	uninst error
}

func (m *testMachine) Warm(context.Context) error { return nil }
func (m *testMachine) Ready(ctx context.Context, setup Setup) error {
	m.setup = setup
	select {
	case <-time.After(50 * time.Millisecond):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (m *testMachine) Screen() screen.Source                          { return &m.source }
func (m *testMachine) Network() netwall.Link                          { return m }
func (m *testMachine) Used() Room                                     { return Room{} }
func (m *testMachine) Done() <-chan struct{}                          { return m.done }
func (m *testMachine) Err() error                                     { return m.err }
func (m *testMachine) SetConditions(protocol.NetworkConditions) error { return nil }
func (m *testMachine) SetPolicy(policy protocol.NetworkPolicy) error  { m.policy = policy; return nil }
func (m *testMachine) end(err error)                                  { m.once.Do(func() { m.err = err; close(m.done) }) }
func (m *testMachine) Close() error {
	m.end(nil)
	m.lab.mu.Lock()
	defer m.lab.mu.Unlock()
	delete(m.lab.open, string(m.spec.Name))
	return nil
}

func (m *testMachine) PutFile(_ context.Context, file protocol.FileRef, folder string, content io.Reader) (string, error) {
	_, err := io.Copy(io.Discard, content)
	m.lab.mu.Lock()
	defer m.lab.mu.Unlock()
	m.puts = append(m.puts, folder+"/"+file.Name)
	return "/home/user/" + file.Name, err
}

func (m *testMachine) Accepts(protocol.InstallParams) error { return m.refuse }

func (m *testMachine) Install(ctx context.Context, _ string, params protocol.InstallParams, _ func(string)) (result protocol.InstallResult, err error) {
	if params.Mode == protocol.InstallCopy {
		return protocol.InstallResult{Message: "The file is on the desktop"}, nil
	}
	select {
	case <-time.After(10 * time.Second):
		return result, nil
	case <-ctx.Done():
		return result, ctx.Err()
	}
}

// Changes takes five seconds and finds the file that was copied in, and another.
func (m *testMachine) Changes(ctx context.Context) (*changes.Report, error) {
	select {
	case <-time.After(5 * time.Second):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return &changes.Report{Entries: []changes.Entry{
		{Section: changes.Files, Change: changes.Added, Name: "/home/user/setup.deb"},
		{Section: changes.Files, Change: changes.Added, Name: "/usr/bin/app"},
	}}, nil
}

func (m *testMachine) Launch(context.Context, protocol.LaunchParams) (Seen, error) {
	return m.seen, nil
}

func (m *testMachine) Uninstall(context.Context, protocol.UninstallParams) (protocol.UninstallResult, error) {
	return protocol.UninstallResult{}, m.uninst
}

func (m *testMachine) Apps(context.Context) ([]protocol.App, error) { return nil, nil }

func (m *testMachine) Logs(_ context.Context, since time.Time, each func(protocol.LogEntry) bool) error {
	for _, entry := range []protocol.LogEntry{
		// Like the lines of the build of a system, which are in every copy.
		{At: protocol.Now().Add(-time.Hour), Level: "info", Source: "test", Text: "from before the machine"},
		{At: protocol.Now(), Level: "info", Source: "test", Text: "from the machine"},
	} {
		if !entry.At.Before(since) && !each(entry) {
			break
		}
	}
	return nil
}

type testFiles struct{}

func (testFiles) Get(context.Context, protocol.FileRef, func(int64)) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("content")), nil
}

type testBuilder struct{}

func (testBuilder) List() ([]protocol.System, error) {
	return []protocol.System{{
		ID: testSystem, Name: "Debian 13", Family: protocol.Linux, Form: protocol.Desktop,
		State: protocol.SystemReady, Sizes: []protocol.MachineSize{small, {CPUs: 2, MemoryMb: 9000}},
	}}, nil
}

func (testBuilder) Wait(systems.Order) error { return nil }

func (testBuilder) Forget(protocol.SystemID) {}

func (testBuilder) Unfinished() []systems.Order { return nil }

// Written says that the first build has written everything it needs.
func (testBuilder) Written(id protocol.SystemID) int { return systems.DiskToBuild(id) }

func (testBuilder) Log(protocol.SystemID, int64) (none protocol.SystemsLogResult, _ error) {
	return none, nil
}

func (testBuilder) Build(ctx context.Context, _ systems.Order, _ systems.Watch) (system protocol.System, _ error) {
	select {
	case <-time.After(time.Minute):
		return system, errors.New("no")
	case <-ctx.Done():
		return system, ctx.Err()
	}
}

func (testBuilder) Delete(system protocol.System) (protocol.System, error) {
	system.State = protocol.SystemNotBuilt
	return system, nil
}

func code(err error) string {
	known := new(protocol.Error)
	if errors.As(err, &known) {
		return known.Code
	}
	return fmt.Sprint(err)
}

func TestMachinesOpenDifferentAndClose(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		l.start("b")
		time.Sleep(time.Second)
		a, b := l.of("a").setup.Name, l.of("b").setup.Name
		if a == b || !strings.HasPrefix(a, "FB-") || len(a) != 7 {
			t.Errorf("the names are %s and %s", a, b)
		}
		var timing *protocol.Timing
		for _, event := range l.heard() {
			if state, ok := event.(protocol.State); ok && state.State == protocol.Ready {
				timing = state.Timing
			}
		}
		if timing == nil || timing.TotalMs != 150 || timing.Parts["copy"] != 100 || timing.Parts["screen"] != 100 || timing.Parts["identity"] != 150 {
			t.Errorf("the times are %+v", timing)
		}
		l.close("a")
		l.expect("a", "starting, ready, closing asked, closed")
		if _, err := l.CloseMachine(t.Context(), protocol.MachineParams{Machine: "a"}); code(err) != protocol.CodeNotFound {
			t.Errorf("closing twice: %v", err)
		}
	})
}

func TestRequestsThatMakeNoSense(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		for want, change := range map[string]func(*protocol.OpenParams){
			protocol.CodeNotFound:   func(p *protocol.OpenParams) { p.System = "beos" },
			protocol.CodeBadRequest: func(p *protocol.OpenParams) { p.Size.MemoryMb++ },
			protocol.CodeNoRoom:     func(p *protocol.OpenParams) { p.Size = protocol.MachineSize{CPUs: 2, MemoryMb: 9000} },
		} {
			params := protocol.OpenParams{Machine: "x", System: testSystem, Size: small, Network: protocol.NetworkPolicy{Mode: protocol.NetworkOff}}
			change(&params)
			if _, err := l.OpenMachine(t.Context(), params); code(err) != want {
				t.Errorf("got %v, want %s", err, want)
			}
		}
		params := protocol.OpenParams{Machine: "x", System: testSystem, Size: small, Network: protocol.NetworkPolicy{
			Mode: protocol.NetworkInternet, Allow: []protocol.NetworkAllow{{Address: "127.0.0.1"}},
		}}
		if _, err := l.OpenMachine(t.Context(), params); code(err) != protocol.CodeBadRequest {
			t.Errorf("a rule that opens the host was taken: %v", err)
		}
	})
}

func TestMachinesWaitForRoomInOrder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		for i := range 6 {
			l.start(protocol.ID(fmt.Sprintf("m%d", i)))
		}
		time.Sleep(time.Second)
		l.expect("m3", "starting, ready")
		l.expect("m4", "queued 1")
		l.expect("m5", "queued 2")
		// A wipe keeps its place, and one that waits can be closed.
		if _, err := l.WipeMachine(t.Context(), protocol.MachineParams{Machine: "m0"}); err != nil {
			t.Error(err)
		}
		l.expect("m4", "queued 1")
		l.close("m4")
		l.expect("m4", "queued 1, closing asked, closed")
		l.expect("m5", "queued 2, queued 1")
		l.close("m1")
		time.Sleep(time.Second)
		l.expect("m5", "queued 2, queued 1, starting, ready")
		list, err := l.ListMachines(t.Context(), protocol.None{})
		if err != nil || len(list.Machines) != 4 {
			t.Errorf("%d machines are listed: %v", len(list.Machines), err)
		}
	})
}

func TestMemoryLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(_ *lab, c *Config) { c.MemoryMb = 1500 })
		l.start("a")
		l.start("b")
		l.expect("b", "queued 1")
		l.close("a")
		time.Sleep(time.Second)
		l.expect("b", "queued 1, starting, ready")
	})
}

func TestWipeStopsWhatRuns(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		name := l.of("a").setup.Name
		ended := make(chan error)
		go func() {
			_, err := l.Install(t.Context(), protocol.InstallParams{Machine: "a", TimeoutSeconds: 60})
			ended <- err
		}()
		time.Sleep(time.Second)
		wiped, err := l.WipeMachine(t.Context(), protocol.MachineParams{Machine: "a"})
		if err != nil || wiped.Run != 2 {
			t.Errorf("wipe: %+v, %v", wiped, err)
		}
		if err := <-ended; code(err) != protocol.CodeCancelled {
			t.Errorf("the install went on: %v", err)
		}
		time.Sleep(time.Second)
		l.expect("a", "starting, ready, copying, installing, closing asked, closed, starting, ready")
		if l.of("a").setup.Name == name {
			t.Error("the new copy has the old name")
		}
	})
}

func TestInstallThatTakesTooLong(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		if _, err := l.Install(t.Context(), protocol.InstallParams{Machine: "a", TimeoutSeconds: 1}); code(err) != protocol.CodeTimedOut {
			t.Errorf("install: %v", err)
		}
		if _, err := l.Install(t.Context(), protocol.InstallParams{Machine: "a", TimeoutSeconds: 60}); err != nil {
			t.Errorf("another try: %v", err)
		}
		l.expect("a", "starting, ready, copying, installing, failed timed_out, copying, installing, ready")
	})
}

func TestMachinesThatEndByThemselves(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		for _, id := range []protocol.ID{"off", "crash", "busy"} {
			l.start(id)
		}
		time.Sleep(time.Second)
		go func() {
			_, _ = l.Install(t.Context(), protocol.InstallParams{Machine: "busy", TimeoutSeconds: 60})
		}()
		time.Sleep(time.Second)
		l.of("off").end(ErrTurnedOff)
		l.of("crash").end(errors.New("QEMU is gone"))
		l.of("busy").end(errors.New("QEMU is gone"))
		l.expect("off", "starting, ready, closing turned_off, closed")
		l.expect("crash", "starting, ready, failed machine_failed, closing broken, closed")
		time.Sleep(time.Second)
		if got := l.story("busy"); !strings.HasSuffix(got, "installing, failed machine_failed, closing broken, closed") {
			t.Errorf("busy: %s", got)
		}
	})
}

func TestMachineThatNeverGetsReady(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(l *lab, _ *Config) { l.started = time.Hour })
		l.start("a")
		time.Sleep(2 * openTime)
		l.expect("a", "starting, failed timed_out, closing broken, closed")
	})
}

func TestLimits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a", func(p *protocol.OpenParams) { p.Limits.IdleSeconds = 600 })
		time.Sleep(5 * time.Minute)
		// Typing counts as using it.
		l.Host.mu.Lock()
		session := l.machines["a"].run.session
		l.Host.mu.Unlock()
		if err := session.Input(protocol.KeyInput{Code: 30, Down: true}); err != nil {
			t.Error(err)
		}
		time.Sleep(7 * time.Minute)
		l.expect("a", "starting, ready")
		time.Sleep(4 * time.Minute)
		l.expect("a", "starting, ready, closing idle, closed")
		warnings := 0
		for _, event := range l.heard() {
			if _, ok := event.(protocol.ClosingSoon); ok {
				warnings++
			}
		}
		if warnings != 1 {
			t.Errorf("%d warnings before closing", warnings)
		}

		l.start("b")
		time.Sleep(time.Hour)
		if _, err := l.SetLimits(t.Context(), protocol.LimitsParams{Machine: "b", Limits: protocol.Limits{LifetimeSeconds: 60}}); err != nil {
			t.Error(err)
		}
		time.Sleep(50 * time.Second)
		l.expect("b", "starting, ready")
		time.Sleep(12 * time.Second)
		l.expect("b", "starting, ready, closing lifetime, closed")
	})
}

func oneSpare(_ *lab, c *Config) { c.Spares = func(protocol.System) int { return 1 } }

func TestSparesAreUsedOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, oneSpare)
		time.Sleep(time.Second)
		l.mu.Lock()
		first := l.opened[0]
		l.mu.Unlock()
		if first.Network.Mode != protocol.NetworkOff {
			t.Error("a spare has a network")
		}
		l.start("a")
		time.Sleep(spareWait - time.Second)
		l.mu.Lock()
		if len(l.opened) != 1 {
			t.Error("the next spare did not wait until the machine was used")
		}
		l.mu.Unlock()
		time.Sleep(3 * time.Second)
		l.mu.Lock()
		if len(l.opened) != 2 {
			t.Error("there is no next spare")
		}
		l.mu.Unlock()
		if l.of("a").spec.Name != first.Name || l.of("a").policy.Mode != protocol.NetworkInternet {
			t.Error("the spare was not used, or without its network")
		}
		l.start("b")
		time.Sleep(time.Second)
		if l.of("a") == l.of("b") {
			t.Error("a spare was used twice")
		}
		l.of("a").spec.Log(protocol.Connection{ID: 1, Address: "203.0.113.1"})
		time.Sleep(time.Second)
		// Numbers of the host can arrive at the same moment.
		if !slices.ContainsFunc(l.heard(), func(event protocol.Event) bool {
			connections, ok := event.(protocol.Connections)
			return ok && connections.Machine == "a"
		}) {
			t.Error("the connection of a spare got lost")
		}
	})
}

func TestSparesMakeRoom(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(l *lab, c *Config) {
			oneSpare(l, c)
			c.MemoryMb = 2000
		})
		time.Sleep(time.Second)
		l.start("a")
		time.Sleep(time.Second)
		l.start("b")
		time.Sleep(time.Second)
		l.expect("b", "starting, ready")
		if len(l.open) != 2 {
			t.Errorf("%d machines are open", len(l.open))
		}
	})
}

// bigUnsaved adds a system that has to be saved and needs more room than a
// spare leaves.
type bigUnsaved struct {
	testBuilder
	*lab
}

const bigSystem = "ubuntu-26.04"

func (bigUnsaved) List() ([]protocol.System, error) {
	list, err := testBuilder{}.List()
	big := list[0]
	big.ID, big.Sizes = bigSystem, []protocol.MachineSize{{CPUs: 1, MemoryMb: 1500 - overheadMb}}
	return append(list, big), err
}

func (b bigUnsaved) Fits(system protocol.System, size protocol.MachineSize) error {
	if system.ID == bigSystem {
		return b.lab.Fits(system, size)
	}
	return nil
}

func (b bigUnsaved) Prepare(ctx context.Context, system protocol.System, size protocol.MachineSize) error {
	if system.ID == bigSystem {
		return b.lab.Prepare(ctx, system, size)
	}
	return nil
}

func TestSparesWaitUntilSystemsAreSaved(t *testing.T) {
	for range 10 { // Which system comes first is chance.
		synctest.Test(t, func(t *testing.T) {
			l := newLab(t, func(l *lab, c *Config) {
				c.Spares = func(system protocol.System) int {
					if system.ID == testSystem {
						return 1
					}
					return 0
				}
				c.MemoryMb = 2000
				l.fits = errors.New("the system was saved with another version of the helper")
				b := bigUnsaved{lab: l}
				c.Builder, c.Runners = b, map[string]Runner{protocol.Linux: b}
			})
			time.Sleep(2 * time.Minute)
			l.mu.Lock()
			defer l.mu.Unlock()
			if l.prepares != 1 || len(l.open) != 1 {
				t.Errorf("saved %d times, and %d spares are open", l.prepares, len(l.open))
			}
		})
	}
}

// An old system is saved again when nobody needs the host, and whoever comes in
// the meantime does not wait for that.
func TestRenewsOldSystems(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(l *lab, _ *Config) { l.old = true })
		renewed := func(times int) {
			t.Helper()
			l.mu.Lock()
			defer l.mu.Unlock()
			if l.renews != times {
				t.Errorf("saved %d times again, not %d", l.renews, times)
			}
		}
		l.start("a")
		time.Sleep(renewEvery + 10*time.Minute)
		renewed(0)
		l.close("a")
		// The next look finds nobody, but then somebody comes.
		time.Sleep(renewEvery - 9*time.Minute)
		l.start("b")
		time.Sleep(3 * time.Second)
		l.expect("b", "starting, ready")
		time.Sleep(10 * time.Minute)
		renewed(0)
		l.close("b")
		time.Sleep(renewEvery)
		renewed(1)
		time.Sleep(2 * renewEvery)
		renewed(1)
	})
}

func TestLowMemory(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, oneSpare)
		l.start("a")
		time.Sleep(5 * time.Second)
		l.mu.Lock()
		if len(l.open) != 2 {
			t.Errorf("%d machines are open", len(l.open))
		}
		l.usage.Free.MemoryMb = 300
		l.mu.Unlock()
		time.Sleep(2 * time.Second)
		l.start("b")
		time.Sleep(time.Minute)
		l.expect("a", "starting, ready")
		l.expect("b", "queued 1")
		l.mu.Lock()
		if len(l.open) != 1 {
			t.Errorf("the spare was kept")
		}
		l.usage.Free.MemoryMb = 4000
		l.mu.Unlock()
		time.Sleep(time.Minute)
		l.expect("b", "queued 1, starting, ready")
		var problems []string
		for _, event := range l.heard() {
			if health, ok := event.(protocol.Health); ok && (len(problems) == 0 || problems[len(problems)-1] != health.Problem) {
				problems = append(problems, health.Problem)
			}
		}
		if len(problems) < 2 || !slices.Contains(problems, "Only 300 MB of memory are free on this server") || problems[len(problems)-1] != "" {
			t.Errorf("the server heard %q", problems)
		}
	})
}

func TestHealthComesAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		machines := func() []int {
			time.Sleep(2 * tickEvery)
			var seen []int
			for _, event := range l.heard() {
				if health, ok := event.(protocol.Health); ok {
					seen = append(seen, health.Machines)
				}
			}
			return seen
		}
		l.Hello()
		if got := machines(); !slices.Equal(got, []int{0}) {
			t.Errorf("a new connection heard %d", got)
		}
		l.start("a")
		if got := machines(); !slices.Equal(got, []int{0, 1}) {
			t.Errorf("after a machine opened the server heard %d", got)
		}
	})
}

func TestSystemsAreSavedFirst(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(l *lab, _ *Config) { l.fits = errors.New("another processor") })
		l.start("a")
		l.start("b")
		l.expect("b", "queued 2")
		time.Sleep(2 * time.Minute)
		l.expect("a", "queued 1, starting, ready")
		l.expect("b", "queued 2, starting, ready")
		if l.prepares != 1 {
			t.Errorf("it was saved %d times", l.prepares)
		}
	})
}

func TestSystemThatCanNotBeSaved(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(l *lab, _ *Config) { l.fits, l.broken = errors.New("never"), errors.New("no") })
		l.start("a")
		time.Sleep(2 * time.Minute)
		l.expect("a", "queued 1, failed prepare_failed, closing broken, closed")
	})
}

func TestNewsWaitForTheServer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		offline := func(is bool) {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.offline = is
		}
		offline(true)
		copy := l.of("a")
		for id := range uint64(700) {
			copy.spec.Log(protocol.Connection{ID: id})
			copy.spec.Log(protocol.Connection{ID: id, BytesUp: 5})
		}
		l.close("a")
		time.Sleep(time.Minute)
		offline(false)
		list, err := l.ListMachines(t.Context(), protocol.None{})
		if err != nil || len(list.Machines) != 1 || list.Machines[0].States[3].State != protocol.Closed {
			t.Errorf("the end of the machine is not listed: %+v, %v", list, err)
		}
		time.Sleep(time.Second)
		got := 0
		for _, event := range l.heard() {
			if some, ok := event.(protocol.Connections); ok {
				got += len(some.Connections)
				if len(some.Connections) > maxConnections || some.Connections[0].BytesUp != 5 {
					t.Error("the connections do not fit")
				}
			}
		}
		if got != 700 {
			t.Errorf("%d connections arrived", got)
		}
		time.Sleep(2 * keepGone)
		if list, _ := l.ListMachines(t.Context(), protocol.None{}); len(list.Machines) != 0 {
			t.Error("a machine is listed for ever")
		}
	})
}

func TestStopAndLost(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// Room for two, so the third waits.
		l := newLab(t, func(_ *lab, c *Config) { c.MemoryMb = 2000 })
		for _, id := range []protocol.ID{"a", "b", "c"} {
			l.start(id)
		}
		time.Sleep(time.Second)
		l.Lost()
		l.expect("a", "starting, ready, closing server_lost, closed")
		l.expect("c", "queued 1, closing server_lost, closed")
		l.start("d")
		l.Stop()
		l.expect("d", "starting, closing host_stopped, closed")
		if _, err := l.OpenMachine(t.Context(), protocol.OpenParams{Machine: "e", System: testSystem, Size: small}); code(err) != protocol.CodeNotReady {
			t.Errorf("a machine opened while the host stops: %v", err)
		}
	})
}

func TestBuilds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, func(_ *lab, c *Config) { c.MemoryMb = 1500 })
		l.start("a")
		if _, err := l.DeleteSystem(t.Context(), protocol.SystemParams{System: testSystem}); code(err) != protocol.CodeConflict {
			t.Errorf("a system in use was deleted: %v", err)
		}
		if _, err := l.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: testSystem}); err != nil {
			t.Error(err)
		}
		system := func() protocol.System {
			synctest.Wait()
			list, err := l.ListSystems(t.Context(), protocol.None{})
			if err != nil {
				t.Error(err)
			}
			return list.Systems[0]
		}
		if now := system(); now.State != protocol.SystemReady || now.Build == nil || !strings.HasPrefix(now.Build.Message, "Waiting for") || !strings.HasSuffix(now.Build.Message, "is free for it now") {
			t.Errorf("the build did not wait for memory: %+v", now)
		}
		l.close("a")
		time.Sleep(2 * time.Minute)
		// The old one still works.
		if now := system(); now.State != protocol.SystemReady || now.Build != nil || now.Error == nil {
			t.Errorf("after a failed build: %+v", now)
		}
		if _, err := l.DeleteSystem(t.Context(), protocol.SystemParams{System: testSystem}); err != nil {
			t.Error(err)
		}
		if now := system(); now.State != protocol.SystemNotBuilt {
			t.Errorf("after deleting: %+v", now)
		}
	})
}

// What a build has written is not free anymore, so it does not count again.
func TestRoomBesideABuild(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		free := func(disk int) {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.usage.Free.DiskMb = l.config.Reserve.DiskMb + disk
		}
		time.Sleep(2 * tickEvery) // Until the system is prepared.
		free(systems.DiskToBuild(testSystem))
		if _, err := l.BuildSystem(t.Context(), protocol.SystemsBuildParams{System: testSystem}); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if len(l.builds) != 1 || len(l.claims) != 1 {
			t.Fatalf("%d builds have %d claims", len(l.builds), len(l.claims))
		}
		free(machineDisk)
		time.Sleep(2 * tickEvery)
		l.start("a")
		time.Sleep(tickEvery)
		l.expect("a", "starting, ready")
		l.close("a")
	})
}

// restarted is a builder with a build that the last host program left.
type restarted struct {
	testBuilder
	written int
	kept    []string
}

func (r *restarted) Unfinished() []systems.Order   { return []systems.Order{{System: testSystem}} }
func (r *restarted) Written(protocol.SystemID) int { return r.written }
func (r *restarted) Wait(order systems.Order) error {
	r.kept = append(r.kept, "wait "+string(order.System))
	return nil
}
func (r *restarted) Forget(id protocol.SystemID) { r.kept = append(r.kept, "forget "+string(id)) }

func TestBuildsAfterARestart(t *testing.T) {
	all := systems.DiskToBuild(testSystem)
	for name, test := range map[string]struct {
		written int
		waits   bool
	}{
		"it has most of it already": {written: all - 100},
		"it never began":            {waits: true},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b := &restarted{written: test.written}
				l := newLab(t, func(l *lab, c *Config) {
					c.Builder = b
					l.usage.Free.DiskMb = c.Reserve.DiskMb + machineDisk
				})
				time.Sleep(3 * tickEvery)
				list, err := l.ListSystems(t.Context(), protocol.None{})
				if err != nil {
					t.Fatal(err)
				}
				now := list.Systems[0].Build
				if waits := now != nil && now.Step == "wait"; waits != test.waits {
					t.Errorf("it waits: %+v", now)
				}
				if _, err := l.CancelBuild(t.Context(), protocol.SystemParams{System: testSystem}); err != nil {
					t.Fatal(err)
				}
				synctest.Wait()
				var want []string
				if test.waits {
					want = []string{"wait " + testSystem, "forget " + testSystem}
				}
				if !slices.Equal(b.kept, want) {
					t.Errorf("the builder was told %v", b.kept)
				}
			})
		})
	}
}

// Many people click everything at once. Nothing may be left or stuck.
func TestEverythingAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, oneSpare)
		var people sync.WaitGroup
		for person := range 12 {
			people.Go(func() {
				id := protocol.ID(fmt.Sprintf("m%d", person))
				for range 15 {
					if _, err := l.OpenMachine(t.Context(), protocol.OpenParams{
						Machine: id, System: testSystem, Size: small, Display: protocol.Display{Width: 64, Height: 64},
						Network: protocol.NetworkPolicy{Mode: protocol.NetworkInternet},
					}); err != nil {
						t.Error(err)
						return
					}
					for range rand.IntN(4) {
						time.Sleep(time.Duration(rand.IntN(400)) * time.Millisecond)
						switch rand.IntN(4) {
						case 0:
							_, _ = l.WipeMachine(t.Context(), protocol.MachineParams{Machine: id})
						case 1:
							_, _ = l.Screenshot(t.Context(), protocol.MachineParams{Machine: id})
						case 2:
							_, _ = l.Logs(t.Context(), protocol.LogsParams{Machine: id})
						case 3:
							_, _ = l.ListMachines(t.Context(), protocol.None{})
						}
					}
					var closers sync.WaitGroup
					for range 2 {
						closers.Go(func() { _, _ = l.CloseMachine(t.Context(), protocol.MachineParams{Machine: id}) })
					}
					closers.Wait()
				}
			})
		}
		people.Wait()
		time.Sleep(time.Second)
		if len(l.machines) != 0 || len(l.queue) != 0 {
			t.Errorf("%d machines and %d in line are left", len(l.machines), len(l.queue))
		}
		runs := map[string][]protocol.StateName{}
		for _, event := range l.heard() {
			if state, ok := event.(protocol.State); ok {
				key := fmt.Sprint(state.Machine, state.Run)
				if past := runs[key]; len(past) > 0 && past[len(past)-1] != protocol.Closed && !protocol.MayFollow(past[len(past)-1], state.State) {
					t.Errorf("%s went from %s to %s", key, past[len(past)-1], state.State)
				}
				runs[key] = append(runs[key], state.State)
			}
		}
		for key, states := range runs {
			if states[len(states)-1] != protocol.Closed {
				t.Errorf("%s ended as %v", key, states)
			}
		}
	})
}

func TestLogsAreInOrder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t, nil)
		l.start("a")
		time.Sleep(time.Second)
		result, err := l.Logs(t.Context(), protocol.LogsParams{Machine: "a"})
		if err != nil {
			t.Fatal(err)
		}
		file, err := l.artifacts.open(result.Artifact.ID, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = file.Close() }()
		content, err := io.ReadAll(file)
		lines := strings.Split(strings.TrimSpace(string(content)), "\n")
		if err != nil || len(lines) != 3 || !strings.Contains(lines[1], "ready") || !strings.Contains(lines[2], "from the machine") {
			t.Errorf("the log is %s", content)
		}
	})
}

func TestSystemFilesListsOnlyImages(t *testing.T) {
	var data string
	l := newLab(t, func(_ *lab, c *Config) { data = c.Data })
	list := func() []protocol.File {
		t.Helper()
		found, err := l.SystemFiles(t.Context(), protocol.None{})
		if err != nil {
			t.Fatal(err)
		}
		return found.Files
	}
	if files := list(); len(files) != 0 {
		t.Errorf("without a folder there are files: %v", files)
	}
	folder := filepath.Join(data, "iso")
	if err := os.MkdirAll(filepath.Join(folder, "folder.iso"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Win11.iso", "OTHER.ISO", "notes.txt", "bad\nname.iso"} {
		if err := os.WriteFile(filepath.Join(folder, name), []byte("image"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	want := []protocol.File{{Name: "OTHER.ISO", Size: 5}, {Name: "Win11.iso", Size: 5}}
	if files := list(); !slices.Equal(files, want) {
		t.Errorf("the files are %v, want %v", files, want)
	}
}
