package host

import (
	"context"
	"errors"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const (
	// openTime is how long a copy may take to get ready.
	openTime        = time.Minute
	openTimeAndroid = 4 * time.Minute
	// warnBefore is how long before a limit people are told.
	warnBefore = 2 * time.Minute
	// keepGone is how long the end of a machine is remembered when there was no
	// connection to tell it, and maxGone is how many.
	keepGone = time.Hour
	maxGone  = 500
	// maxStates is how many states of a run are kept.
	maxStates = 500
	// maxNotes is how many of our own lines are kept, with those of installers.
	maxNotes = 10_000
)

// defaultDisplay is the screen every saved system has.
var defaultDisplay = protocol.Display{Width: 1280, Height: 800}

var (
	errClosed   = protocol.Errorf(protocol.CodeCancelled, "The machine was closed")
	errStopping = protocol.Errorf(protocol.CodeNotReady, "This host is about to stop")
)

// machine is what the server knows by one id. It has a new run after each wipe.
type machine struct {
	host   *Host
	params protocol.OpenParams
	system protocol.System
	// turn is held by whoever ends a run.
	turn sync.Mutex

	// The rest is behind the lock of the host.
	run    *run
	limits protocol.Limits
}

func (m *machine) kind() kind { return kind{m.params.System, m.params.Size} }

// run is one copy, from the first request until everything it had is gone.
type run struct {
	machine *machine
	number  int
	// ctx ends when the run does.
	ctx  context.Context
	stop context.CancelFunc
	logs *connectionLog
	// began is when the copy was made.
	began time.Time
	// shown is closed when session is there. opened is closed when the copy is
	// ready or never will be.
	shown, opened chan struct{}

	// The rest is behind the lock of the host. Copy and session never change
	// once they are set.
	states    []protocol.State
	count     int // Of all states, also the ones that are not kept.
	notes     []protocol.LogEntry
	claim     *claim
	name      string
	copy      Machine
	session   *screen.Session
	recording *recording
	ending    bool
	// busy counts what works in the machine right now.
	busy     int
	usedAt   time.Time
	limitsAt time.Time
	warned   string
	// early is the file that came with the machine.
	early *early
	// unwatch ends the watch over the app that was opened last.
	unwatch context.CancelFunc
	// drawing is closed when the picture of the app that opened last is taken.
	drawing chan struct{}
	// changes has a lock of its own.
	changes looks
}

type goneMachine struct {
	protocol.ListedMachine
	at time.Time
}

// OpenMachine implements Backend.
func (h *Host) OpenMachine(_ context.Context, params protocol.OpenParams) (none protocol.None, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	system, err := h.system(params.System)
	switch {
	case err != nil:
		return none, err
	case h.stopping:
		return none, errStopping
	case system.State != protocol.SystemReady:
		return none, protocol.Errorf(protocol.CodeNotReady, "%s is not built on this host", system.Name)
	case h.config.Runners[system.Family] == nil:
		return none, protocol.Errorf(protocol.CodeNotSupported, "This host can't run %s", system.Name)
	case h.machines[params.Machine] != nil:
		return none, protocol.Errorf(protocol.CodeConflict, "This machine is open already")
	case !slices.Contains(system.Sizes, params.Size):
		return none, protocol.Errorf(protocol.CodeBadRequest, "%s has no size with %d processors and %d MB", system.Name, params.Size.CPUs, params.Size.MemoryMb)
	}
	if err := netwallCheck(params.Network); err != nil {
		return none, err
	}
	if message := h.neverFits(needs(*system, params.Size)); message != "" {
		return none, protocol.Errorf(protocol.CodeNoRoom, "%s", message)
	}
	m := &machine{host: h, params: params, system: *system, limits: params.Limits}
	h.machines[params.Machine] = m
	h.enter(m, 1, nil)
	return none, nil
}

// enter puts a new run in line. The caller holds the lock.
func (h *Host) enter(m *machine, number int, room *claim) {
	name := h.newName()
	r := &run{
		machine: m, number: number, claim: room, name: name,
		shown: make(chan struct{}), opened: make(chan struct{}),
		logs:    &connectionLog{machine: m.params.Machine, run: number, own: name},
		changes: looks{one: make(chan struct{}, 1)},
	}
	r.ctx, r.stop = context.WithCancel(h.ctx)
	m.run = r
	h.logs = append(h.logs, r.logs)
	h.queue = append(h.queue, r)
	h.schedule()
}

// newName makes a computer name like FB-7K2Q, without letters that look like
// others.
func (h *Host) newName() string {
	const letters = "23456789ABCDEFGHJKMNPQRSTVWXYZ"
	for {
		name := []byte("FB-0000")
		for i := range 4 {
			name[3+i] = letters[rand.IntN(len(letters))]
		}
		taken := false
		for _, m := range h.machines {
			taken = taken || m.run != nil && m.run.name == string(name)
		}
		if !taken {
			return string(name)
		}
	}
}

func (r *run) last() *protocol.State {
	if len(r.states) == 0 {
		return nil
	}
	return &r.states[len(r.states)-1]
}

// to reports a new state. It refuses one that may not follow the current one or
// comes without its proof. The caller holds the lock.
func (r *run) to(state protocol.State) error {
	h := r.machine.host
	state.Machine, state.Run, state.At = r.machine.params.Machine, r.number, protocol.Now()
	if err := state.Check(); err != nil {
		return err
	}
	if now := r.last(); now != nil {
		if !protocol.MayFollow(now.State, state.State) {
			return protocol.Errorf(protocol.CodeNotReady, "The machine is %s, it can't go to %s", now.State, state.State)
		}
		if state.State == protocol.Queued {
			r.states = r.states[:0] // Only the newest place in line matters.
		}
	}
	if len(r.states) >= maxStates {
		r.states = slices.Delete(r.states, 1, 2)
	}
	r.states = append(r.states, state)
	r.count++
	level := "info"
	if state.State == protocol.Failed {
		level = "error"
	}
	r.noted(protocol.LogEntry{
		At: state.At, Level: level, Source: "freshboot",
		Text: strings.TrimSpace(string(state.State) + " " + state.Message),
	})
	if !h.send(state) && state.State == protocol.Closed {
		h.gone = append(h.gone, goneMachine{protocol.ListedMachine{System: r.machine.params.System, States: r.states}, time.Now()})
		h.gone = h.gone[max(0, len(h.gone)-maxGone):]
	}
	return nil
}

// noted adds a line to the log of the run. The caller holds the lock.
func (r *run) noted(entry protocol.LogEntry) {
	r.notes = append(r.notes, entry)
	r.notes = r.notes[max(0, len(r.notes)-maxNotes):]
}

// note is noted for a machine.
func (r *run) note(entry protocol.LogEntry) {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	r.noted(entry)
}

// failed reports a failure. The caller holds the lock.
func (r *run) failed(step protocol.StateName, problem *protocol.Error, usable bool) {
	h := r.machine.host
	err := r.to(protocol.State{State: protocol.Failed, Step: step, Code: problem.Code, Message: problem.Message, Details: problem.Details, Usable: &usable})
	if err != nil {
		h.log.Debug("a failure came too late", "error", err)
		return
	}
	if session := r.session; session != nil {
		h.work.Go(func() { r.shoot(session, protocol.MomentFailed) })
	}
	if usable {
		h.work.Go(r.failureLogs)
	}
}

// begin opens the copy. The caller holds the lock and gave the run its claim,
// or there is a spare.
func (r *run) begin() {
	h := r.machine.host
	unused := h.usableSpare(r.machine.kind())
	if unused != nil {
		h.spares = slices.DeleteFunc(h.spares, func(s *spare) bool { return s == unused })
		delete(h.claims, r.claim) // A wiped machine has one.
		r.claim = unused.claim
		unused.logs.to(r.logs)
		unused.stop()
	}
	_ = r.to(protocol.State{State: protocol.Starting})
	began := time.Now()
	r.began = began.Truncate(time.Millisecond)
	h.opening++
	h.work.Go(func() {
		err := r.open(began, unused)
		close(r.opened)
		h.mu.Lock()
		h.opening--
		h.opened = time.Now()
		h.schedule()
		h.mu.Unlock()
		if err == nil {
			r.watch()
		} else {
			r.broke(protocol.Starting, err)
		}
	})
}

// open makes the copy and brings up everything around it, as much as possible
// at the same time.
func (r *run) open(began time.Time, unused *spare) error {
	h, m := r.machine.host, r.machine
	limit := openTime
	if m.system.Family == protocol.Android {
		limit = openTimeAndroid
	}
	ctx, cancel := context.WithTimeout(r.ctx, limit)
	defer cancel()

	parts := map[string]int64{}
	took := func() int64 { return time.Since(began).Milliseconds() }
	var copy Machine
	var err error
	if unused != nil {
		copy = unused.copy
	} else {
		copy, err = h.config.Runners[m.system.Family].Open(ctx, Spec{
			Name:   protocol.ID(strings.ToLower(r.name) + "-" + string(m.params.Machine)),
			System: m.system, Size: m.params.Size, Display: m.params.Display,
			Network: m.params.Network, Log: r.logs.add,
		})
	}
	if err != nil {
		return err
	}
	parts["copy"] = took()
	h.mu.Lock()
	r.copy, r.claim.copy = copy, copy
	h.mu.Unlock()
	if unused != nil {
		if err := copy.Network().SetPolicy(m.params.Network); err != nil {
			return err
		}
	}

	ready := make(chan error, 1)
	var identity int64
	go func() {
		err := copy.Ready(ctx, Setup{Name: r.name, TimeZone: m.params.TimeZone, Locale: m.params.Locale, Display: m.params.Display, Note: r.note})
		identity = took()
		ready <- err
	}()
	session, err := screen.New(&watched{Source: copy.Screen(), used: r.used}, h.config.Screens)
	if err != nil {
		cancel()
		return errors.Join(err, <-ready)
	}
	h.mu.Lock()
	r.session = session
	h.mu.Unlock()
	close(r.shown)
	for drawn, left := session.Drawn(), 2; left > 0; left-- {
		select {
		case <-drawn:
			parts["screen"], drawn = took(), nil
		case err := <-ready:
			if err != nil {
				return err
			}
			parts["identity"], ready = identity, nil
		case <-copy.Done():
			return errors.Join(errors.New("the machine ended while it started"), copy.Err())
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	r.usedAt, r.limitsAt = time.Now(), time.Now()
	if m.params.File != nil {
		r.early = &early{file: *m.params.File, done: make(chan struct{})}
		h.work.Go(r.copyEarly)
	}
	return r.to(protocol.State{State: protocol.Ready, Timing: &protocol.Timing{TotalMs: took(), Parts: parts}})
}

// watch waits for a copy that ends by itself.
func (r *run) watch() {
	if r.machine.params.Record {
		r.machine.host.work.Go(r.recordFromTheStart)
	}
	select {
	case <-r.ctx.Done():
	case <-r.copy.Done():
		if err := r.copy.Err(); errors.Is(err, ErrTurnedOff) {
			_ = r.machine.end(r, protocol.CloseTurnedOff)
		} else if r.ctx.Err() == nil {
			r.broke(protocol.StepRunning, err)
		}
	}
}

// broke reports that the copy is lost and closes the machine.
func (r *run) broke(step protocol.StateName, err error) {
	h := r.machine.host
	h.mu.Lock()
	if !r.ending {
		problem := &protocol.Error{Code: "machine_failed", Message: "The machine stopped working"}
		known := new(protocol.Error)
		switch {
		case errors.As(err, &known):
			problem = known
		case errors.Is(err, context.DeadlineExceeded):
			problem = protocol.Errorf(protocol.CodeTimedOut, "The machine did not get ready in time")
		case step == protocol.Starting:
			problem.Message = "The machine could not be opened"
		}
		switch now := r.last().State; now {
		case protocol.Copying, protocol.Installing, protocol.Opening:
			step = now
		}
		h.log.Error("a machine broke", "machine", r.machine.params.Machine, "step", step, "error", err)
		r.failed(step, problem, false)
	}
	h.mu.Unlock()
	_ = r.machine.end(r, protocol.CloseBroken)
}

// end closes the machine for good. With a run it only does that when the
// machine still is in it.
func (m *machine) end(only *run, reason string) error {
	m.turn.Lock()
	defer m.turn.Unlock()
	h := m.host
	h.mu.Lock()
	r := m.run
	known := h.machines[m.params.Machine] == m
	h.mu.Unlock()
	if !known {
		return errNoMachine
	}
	if only != nil && r != only {
		return nil
	}
	room := r.close(reason)
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.machines, m.params.Machine)
	delete(h.claims, room)
	h.schedule()
	return nil
}

// close ends a run and deletes everything it had. Its claim is left. The caller
// has the turn.
func (r *run) close(reason string) *claim {
	h := r.machine.host
	h.mu.Lock()
	r.ending = true
	_ = r.to(protocol.State{State: protocol.Closing, Reason: reason})
	at := slices.Index(h.queue, r)
	if at >= 0 {
		h.queue = slices.Delete(h.queue, at, at+1)
	}
	drawing := r.drawing
	h.mu.Unlock()
	// An app that just opened is still drawing itself, and that picture is the
	// proof. Somebody who asks to close waits the few seconds it takes.
	if drawing != nil && reason == protocol.CloseAsked {
		<-drawing
	}
	r.stop()
	if at < 0 {
		<-r.opened
	}
	h.mu.Lock()
	copy, session := r.copy, r.session
	// Only a machine that was ready can be asked for its logs.
	var answers Machine
	if slices.ContainsFunc(r.states, func(s protocol.State) bool { return s.State == protocol.Ready }) {
		answers = copy
	}
	h.mu.Unlock()
	// The proof of what was there, while it still is there.
	r.shoot(session, protocol.MomentClosing)
	if at < 0 {
		r.closingLogs(answers)
	}
	if session != nil {
		// Viewers hear that it is over and recordings are finished. That may
		// take a moment longer than the machine.
		h.work.Go(func() { _ = session.Close() })
	}
	if copy != nil {
		if err := copy.Close(); err != nil {
			h.log.Error("could not clean up a machine", "machine", r.machine.params.Machine, "error", err)
		}
	}
	h.flushConnections()
	h.mu.Lock()
	defer h.mu.Unlock()
	r.logs.ended = true
	if r.claim != nil {
		r.claim.copy, r.claim.used = nil, Room{}
	}
	_ = r.to(protocol.State{State: protocol.Closed})
	return r.claim
}

var errNoMachine = protocol.Errorf(protocol.CodeNotFound, "There is no such machine")

func (h *Host) find(id protocol.ID) (*machine, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if m := h.machines[id]; m != nil {
		return m, nil
	}
	return nil, errNoMachine
}

// WipeMachine implements Backend. The new copy takes over the room of the old
// one, so nobody can get in between.
func (h *Host) WipeMachine(_ context.Context, params protocol.MachineParams) (protocol.WipeResult, error) {
	m, err := h.find(params.Machine)
	if err != nil {
		return protocol.WipeResult{}, err
	}
	m.turn.Lock()
	defer m.turn.Unlock()
	h.mu.Lock()
	known, stopping := h.machines[params.Machine] == m, h.stopping
	r := m.run
	h.mu.Unlock()
	if !known {
		return protocol.WipeResult{}, errNoMachine
	}
	if stopping {
		return protocol.WipeResult{}, errStopping
	}
	room := r.close(protocol.CloseAsked)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.enter(m, r.number+1, room)
	return protocol.WipeResult{Run: r.number + 1}, nil
}

// CloseMachine implements Backend. It returns when everything is gone.
func (h *Host) CloseMachine(_ context.Context, params protocol.MachineParams) (protocol.None, error) {
	m, err := h.find(params.Machine)
	if err != nil {
		return protocol.None{}, err
	}
	return protocol.None{}, m.end(nil, protocol.CloseAsked)
}

// ListMachines implements Backend.
func (h *Host) ListMachines(context.Context, protocol.None) (protocol.MachineListResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.gone = slices.DeleteFunc(h.gone, func(g goneMachine) bool { return time.Since(g.at) > keepGone })
	var result protocol.MachineListResult
	for _, g := range h.gone {
		result.Machines = append(result.Machines, g.ListedMachine)
	}
	for _, m := range h.machines {
		result.Machines = append(result.Machines, protocol.ListedMachine{System: m.params.System, States: slices.Clone(m.run.states)})
	}
	return result, nil
}

// SetLimits implements Backend. New limits count from now.
func (h *Host) SetLimits(_ context.Context, params protocol.LimitsParams) (none protocol.None, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.machines[params.Machine]
	if m == nil {
		return none, errNoMachine
	}
	m.limits = params.Limits
	m.run.limitsAt, m.run.usedAt, m.run.warned = time.Now(), time.Now(), ""
	return none, nil
}

// checkLimits warns people before a limit and gives the runs whose time is up.
// The caller holds the lock.
func (h *Host) checkLimits(now time.Time) map[*run]string {
	due := map[*run]string{}
	for _, m := range h.machines {
		r := m.run
		if r.ending || !usable(r.last()) {
			continue
		}
		var end time.Time
		var reason string
		var length time.Duration
		limit := func(why string, seconds int, from time.Time) {
			long := time.Duration(seconds) * time.Second
			if at := from.Add(long); seconds > 0 && (end.IsZero() || at.Before(end)) {
				end, reason, length = at, why, long
			}
		}
		limit(protocol.CloseLifetime, m.limits.LifetimeSeconds, r.limitsAt)
		if r.busy == 0 {
			limit(protocol.CloseIdle, m.limits.IdleSeconds, r.usedAt)
		}
		switch left := end.Sub(now); {
		case end.IsZero():
		case left <= 0:
			due[r] = reason
		case left < min(warnBefore, length/2) && r.warned != reason:
			r.warned = reason
			h.send(protocol.ClosingSoon{
				Machine: m.params.Machine, Run: r.number, Reason: reason, ClosesAt: end.UTC().Truncate(time.Millisecond),
			})
		}
	}
	return due
}

// usable says whether a machine in this state can do things.
func usable(state *protocol.State) bool {
	if state == nil {
		return false
	}
	switch state.State {
	case protocol.Queued, protocol.Starting, protocol.Closing, protocol.Closed:
		return false
	case protocol.Failed:
		return *state.Usable
	}
	return true
}

// used notes that somebody does something in the machine.
func (r *run) used() {
	h := r.machine.host
	h.mu.Lock()
	defer h.mu.Unlock()
	r.usedAt = time.Now()
	if r.warned == protocol.CloseIdle {
		r.warned = ""
	}
}

// use gives a run that can do things. It does not count as idle until done is
// called.
func (h *Host) use(id protocol.ID) (r *run, done func(), err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.machines[id]
	if m == nil {
		return nil, nil, errNoMachine
	}
	r = m.run
	if r.ending || !usable(r.last()) {
		return nil, nil, protocol.Errorf(protocol.CodeNotReady, "The machine is not ready")
	}
	r.busy++
	return r, func() {
		r.used()
		h.mu.Lock()
		defer h.mu.Unlock()
		r.busy--
	}, nil
}

// problem makes the errors of a machine that was closed meanwhile clear.
func (r *run) problem(err error) error {
	known := new(protocol.Error)
	switch {
	case err == nil:
		return nil
	case r.ctx.Err() != nil:
		return errClosed
	case errors.As(err, &known):
		return known
	case errors.Is(err, context.DeadlineExceeded):
		return protocol.Errorf(protocol.CodeTimedOut, "It took too long")
	}
	return err
}

// watched is a screen that says when somebody uses it.
type watched struct {
	screen.Source
	used func()
}

func (w *watched) Input(event any) error {
	w.used()
	return w.Source.Input(event)
}
