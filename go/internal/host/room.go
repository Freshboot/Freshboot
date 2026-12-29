package host

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// overheadMb is what a machine takes besides its own memory: QEMU, its
	// pictures in this program and ffmpeg.
	overheadMb = 256
	// phoneOverheadMb is the same for a phone. The emulator has a graphics card
	// made of software, which needs more.
	phoneOverheadMb = 768
	// machineDisk is what a machine is expected to write at most, in MB. It may
	// write more, and then others have to wait.
	machineDisk = 4096
)

// Reasons for waiting, as they are in protocol.State.
const (
	waitMemory    = "no_memory"
	waitDisk      = "no_disk"
	waitPreparing = "preparing"
)

// claim is room that belongs to something, whether or not it takes it yet.
// Counting only what is in use would let the kernel kill machines later, when
// all of them start to use what they were promised.
type claim struct {
	room Room
	used Room
	// copy tells what is in use, nil when nothing is yet.
	copy interface{ Used() Room }
}

// kind is what can stand in for each other: a system in one size.
type kind struct {
	system protocol.SystemID
	size   protocol.MachineSize
}

func needs(system protocol.System, size protocol.MachineSize) Room {
	if system.Family == protocol.Android {
		return Room{size.MemoryMb + phoneOverheadMb, machineDisk}
	}
	return Room{size.MemoryMb + overheadMb, machineDisk}
}

// left is what nobody has a claim on. It can be less than nothing. The caller
// holds the lock.
func (h *Host) left(usage Usage) Room {
	free := Room{usage.Free.MemoryMb - h.config.Reserve.MemoryMb, usage.Free.DiskMb - h.config.Reserve.DiskMb}
	promised := 0
	for one := range h.claims {
		free.MemoryMb -= max(0, one.room.MemoryMb-one.used.MemoryMb)
		free.DiskMb -= max(0, one.room.DiskMb-one.used.DiskMb)
		promised += one.room.MemoryMb
	}
	if h.config.MemoryMb > 0 {
		free.MemoryMb = min(free.MemoryMb, h.config.MemoryMb-promised)
	}
	return free
}

// missing says what there is too little of, or nothing. The caller holds the
// lock.
func (h *Host) missing(need Room) string {
	left := h.left(h.config.Usage())
	switch {
	case left.MemoryMb < need.MemoryMb:
		return waitMemory
	case left.DiskMb < need.DiskMb:
		return waitDisk
	}
	return ""
}

func waitingFor(missing string, need Room) string {
	if missing == waitDisk {
		return fmt.Sprintf("Waiting for %s of disk space", gigabytes(need.DiskMb))
	}
	return fmt.Sprintf("Waiting for %s of memory", gigabytes(need.MemoryMb))
}

func gigabytes(mb int) string {
	if mb < 1024 {
		return fmt.Sprintf("%d MB", mb)
	}
	return fmt.Sprintf("%.3g GB", float64(mb)/1024)
}

// neverFits says why something can't get room even on an empty host.
func (h *Host) neverFits(need Room) string {
	total := h.config.Usage().Total
	memory := total.MemoryMb - h.config.Reserve.MemoryMb
	if h.config.MemoryMb > 0 {
		memory = min(memory, h.config.MemoryMb)
	}
	if need.MemoryMb > memory {
		return fmt.Sprintf("This needs %s of memory, and machines can only use %s on this server", gigabytes(need.MemoryMb), gigabytes(max(0, memory)))
	}
	if disk := total.DiskMb - h.config.Reserve.DiskMb; need.DiskMb > disk {
		return fmt.Sprintf("This needs %s of disk space, and machines can only use %s on this server", gigabytes(need.DiskMb), gigabytes(max(0, disk)))
	}
	return ""
}

// take gives room to something. The caller holds the lock and has asked missing.
func (h *Host) take(need Room) *claim {
	one := &claim{room: need}
	h.claims[one] = true
	return one
}

// release gives room back and lets the next in line have it.
func (h *Host) release(one *claim) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.claims, one)
	h.schedule()
}

// watchRoom warns when the computer runs low although we counted, for example
// because of another program. The caller holds the lock.
func (h *Host) watchRoom(usage Usage) {
	low := ""
	switch reserve := h.config.Reserve; {
	case usage.Free.MemoryMb < reserve.MemoryMb/2:
		low = fmt.Sprintf("Only %s of memory are free on this server", gigabytes(usage.Free.MemoryMb))
	case usage.Free.DiskMb < reserve.DiskMb/2:
		low = fmt.Sprintf("Only %s of disk space are free on this server", gigabytes(usage.Free.DiskMb))
	case h.problem != "" && (usage.Free.MemoryMb < reserve.MemoryMb || usage.Free.DiskMb < reserve.DiskMb):
		return // Not good yet, so it does not go back and forth.
	}
	if low != "" {
		// New machines wait by themselves, since nothing is left.
		for _, s := range slices.Clone(h.spares) {
			h.dropSpare(s)
		}
	}
	if (low == "") != (h.problem == "") {
		h.problem = low
		if low != "" {
			h.log.Warn("this server runs low", "problem", low)
		}
		h.send(h.health(usage))
	}
}

// schedule opens what can open, in the order it was asked for, and tells the
// others why they wait. The caller holds the lock.
func (h *Host) schedule() {
	if h.stopping {
		return
	}
	if len(h.queue) > 0 || h.opening > 0 {
		h.putOff()
	}
	full := ""
	for at := 0; at < len(h.queue); {
		r := h.queue[at]
		if r.ending {
			at++
			continue
		}
		reason, message := h.holdup(r, &full)
		if reason == "" {
			h.queue = slices.Delete(h.queue, at, at+1)
			r.begin()
			continue
		}
		at++
		if now := r.last(); now == nil || now.Place != at || now.Reason != reason || now.Message != message {
			_ = r.to(protocol.State{State: protocol.Queued, Place: at, Reason: reason, Message: message})
		}
	}
	h.prepareNext()
	h.fillSpares()
}

// holdup says why a run can't start yet. Full is set once somebody waits for
// room, so nobody overtakes them.
func (h *Host) holdup(r *run, full *string) (reason, message string) {
	need := needs(r.machine.system, r.machine.params.Size)
	p := h.preparation(r.machine.kind(), r.machine.system)
	if !p.ready {
		p.wanted = true
		if p.missing != "" {
			return p.missing, waitingFor(p.missing, need)
		}
		return waitPreparing, fmt.Sprintf("%s is being saved for this server, it opens fast after that", r.machine.system.Name)
	}
	if r.claim != nil {
		return "", ""
	}
	if *full == "" {
		if h.usableSpare(r.machine.kind()) != nil {
			return "", ""
		}
		*full = h.missing(need)
		if *full == "" {
			r.claim = h.take(need)
			return "", ""
		}
		h.makeRoom(need)
	}
	return *full, waitingFor(*full, need)
}

// makeRoom closes spares until something fits. The caller holds the lock.
func (h *Host) makeRoom(need Room) {
	left := h.left(h.config.Usage())
	for _, s := range slices.Clone(h.spares) {
		if !s.closing && (left.MemoryMb < need.MemoryMb || left.DiskMb < need.DiskMb) {
			h.dropSpare(s)
		}
		if s.closing {
			left.MemoryMb += s.claim.room.MemoryMb
			left.DiskMb += s.claim.room.DiskMb
		}
	}
}

// fitsWithoutSpares says if something fits once all spares are closed. The
// caller holds the lock.
func (h *Host) fitsWithoutSpares(need Room) bool {
	left := h.left(h.config.Usage())
	for _, s := range h.spares {
		left.MemoryMb += s.claim.room.MemoryMb
		left.DiskMb += s.claim.room.DiskMb
	}
	return left.MemoryMb >= need.MemoryMb && left.DiskMb >= need.DiskMb
}

// preparation says whether copies of a system in one size open fast.
type preparation struct {
	system  protocol.System
	ready   bool
	running bool
	// wanted is set when somebody waits for it.
	wanted bool
	// warmed is set when it was read into memory.
	warmed bool
	// missing is what it waits for itself.
	missing string
	// old is set when it should be prepared again, once nobody needs the host.
	old bool
	// stop ends that when somebody does.
	stop context.CancelFunc
}

// renewEvery is how often we look for systems that were prepared long ago.
const renewEvery = time.Hour

// findOld looks for them while the host has nothing to do.
func (h *Host) findOld() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.machines) > 0 || len(h.builds) > 0 {
		return
	}
	for key, p := range h.prepared {
		if p.ready && !p.running {
			p.old = h.config.Runners[p.system.Family].Old(p.system, key.size)
		}
	}
	h.schedule()
}

// putOff leaves old systems for later, since somebody opens a machine. The
// caller holds the lock.
func (h *Host) putOff() {
	for _, p := range h.prepared {
		p.old = false
		if p.stop != nil {
			p.stop()
		}
	}
}

// preparation starts to look after a system. The caller holds the lock.
func (h *Host) preparation(key kind, system protocol.System) *preparation {
	p := h.prepared[key]
	if p == nil {
		p = &preparation{system: system}
		p.ready = h.config.Runners[system.Family].Fits(system, key.size) == nil
		h.prepared[key] = p
	}
	return p
}

// prepareSystem gets the default size of a built system ready before anybody
// asks for it. The caller holds the lock.
func (h *Host) prepareSystem(system protocol.System) {
	if system.State == protocol.SystemReady && h.config.Runners[system.Family] != nil {
		h.preparation(kind{system.ID, system.Sizes[0]}, system)
	}
}

// prepareNext works on one system at a time, first on one somebody waits for.
// The caller holds the lock.
func (h *Host) prepareNext() {
	var next *preparation
	var key kind
	for k, p := range h.prepared {
		if p.running {
			return
		}
		if (!p.ready || !p.warmed) && (next == nil || next.old || p.wanted && !next.wanted) || p.old && next == nil {
			next, key = p, k
		}
	}
	if next == nil {
		return
	}
	renews := next.ready && next.warmed
	var room *claim
	if !next.ready || renews {
		need := needs(next.system, key.size)
		if next.missing = h.missing(need); next.missing != "" {
			if next.wanted || h.fitsWithoutSpares(need) {
				h.makeRoom(need)
			}
			return
		}
		room = h.take(need)
	}
	next.running, next.old = true, false
	if renews {
		ctx, stop := context.WithCancel(h.ctx)
		next.stop = stop
		h.work.Go(func() {
			err := h.config.Runners[next.system.Family].Renew(ctx, next.system, key.size)
			h.mu.Lock()
			defer h.mu.Unlock()
			if err != nil && ctx.Err() == nil {
				h.log.Warn("could not prepare an old system again", "system", key.system, "error", err)
			}
			stop()
			delete(h.claims, room)
			next.running, next.stop = false, nil
			h.schedule()
		})
		return
	}
	h.work.Go(func() {
		err := h.config.Runners[next.system.Family].Prepare(h.ctx, next.system, key.size)
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.claims, room)
		next.running, next.ready, next.warmed = false, err == nil, true
		if err != nil {
			// Whoever asks next tries again.
			delete(h.prepared, key)
			if h.ctx.Err() == nil {
				h.log.Error("could not prepare a system", "system", key.system, "error", err)
				h.failQueued(key, protocol.Errorf("prepare_failed", "%s could not be saved for this server: %v", next.system.Name, err))
			}
		}
		h.schedule()
	})
}

// failQueued ends everyone who waits for a system. The caller holds the lock.
func (h *Host) failQueued(key kind, err *protocol.Error) {
	for _, r := range slices.Clone(h.queue) {
		if r.machine.kind() == key {
			h.queue = slices.DeleteFunc(h.queue, func(other *run) bool { return other == r })
			close(r.opened)
			r.failed(protocol.Starting, err, false)
			h.work.Go(func() { _ = r.machine.end(r, protocol.CloseBroken) })
		}
	}
}

// spare is an open machine nobody has used yet. It is used once.
type spare struct {
	kind    kind
	claim   *claim
	logs    *logSwitch
	stop    context.CancelFunc
	copy    Machine
	ready   bool
	closing bool
}

const (
	// spareWait is the pause after a machine opened.
	spareWait = 10 * time.Second
	// spareRetry is the pause after a spare that did not work.
	spareRetry = time.Minute
	spareTime  = 10 * time.Minute
)

func (h *Host) usableSpare(key kind) *spare {
	for _, s := range h.spares {
		if s.kind == key && s.ready && !s.closing {
			return s
		}
	}
	return nil
}

// fillSpares opens one more spare when there is room and nobody waits. That
// takes a lot of the processor, so a machine that opens gets it first, and
// somebody who just got one can use it before. The caller holds the lock.
func (h *Host) fillSpares() {
	if len(h.queue) > 0 || h.opening > 0 || h.problem != "" || time.Since(h.opened) < spareWait {
		return
	}
	for key, p := range h.prepared {
		// The room goes to a system that has to be saved first.
		if (!p.ready || p.old) && !p.running && h.fitsWithoutSpares(needs(p.system, key.size)) {
			return
		}
	}
	for _, system := range h.systems {
		key := kind{system.ID, system.Sizes[0]}
		p := h.prepared[key]
		if system.State != protocol.SystemReady || p == nil || !p.ready {
			continue
		}
		have := 0
		for _, s := range h.spares {
			if s.kind == key {
				have++
			}
		}
		need := needs(system, key.size)
		if have >= h.config.Spares(system) || h.missing(need) != "" {
			continue
		}
		h.spareNumber++
		ctx, stop := context.WithCancel(h.ctx)
		s := &spare{kind: key, claim: h.take(need), logs: &logSwitch{}, stop: stop}
		h.spares = append(h.spares, s)
		spec := Spec{
			Name: protocol.ID(fmt.Sprintf("spare-%d", h.spareNumber)), System: system, Size: key.size,
			Display: defaultDisplay, Network: protocol.NetworkPolicy{Mode: protocol.NetworkOff}, Log: s.logs.add,
		}
		h.work.Go(func() { h.openSpare(ctx, s, spec) })
	}
}

// openSpare opens a spare and looks after it until it is used or closed.
func (h *Host) openSpare(ctx context.Context, s *spare, spec Spec) {
	copy, err := h.config.Runners[spec.System.Family].Open(ctx, spec)
	if err == nil {
		h.mu.Lock()
		s.copy, s.claim.copy = copy, copy
		h.mu.Unlock()
		warming, cancel := context.WithTimeout(ctx, spareTime)
		err = copy.Warm(warming)
		cancel()
	}
	if err == nil {
		h.mu.Lock()
		s.ready = true
		h.schedule()
		h.mu.Unlock()
		h.log.Info("a spare machine is ready", "system", spec.System.ID)
		select {
		case <-ctx.Done():
		case <-copy.Done():
			err = errors.Join(errors.New("it ended"), copy.Err())
		}
	}
	h.mu.Lock()
	at := slices.Index(h.spares, s)
	h.mu.Unlock()
	if at < 0 {
		return // It has a user now.
	}
	if err != nil && ctx.Err() == nil {
		h.log.Warn("a spare machine did not work", "system", spec.System.ID, "error", err)
	}
	h.mu.Lock()
	s.closing = true
	h.mu.Unlock()
	if copy != nil {
		if err := copy.Close(); err != nil {
			h.log.Error("could not clean up a spare machine", "error", err)
		}
	}
	h.mu.Lock()
	delete(h.claims, s.claim)
	s.claim.room = Room{}
	h.mu.Unlock()
	if err != nil && ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case <-time.After(spareRetry):
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.spares = slices.DeleteFunc(h.spares, func(other *spare) bool { return other == s })
	h.schedule()
}

// dropSpare closes a spare in the background. The caller holds the lock.
func (h *Host) dropSpare(s *spare) {
	s.closing = true
	s.stop()
}
