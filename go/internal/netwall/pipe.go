package netwall

import (
	"math/rand/v2"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// The most bytes that wait in one direction. More are dropped, like in a
	// router.
	pipeBytes = 8 << 20
	// How long frames may wait for a slow line before new ones are dropped.
	// Without it a slow connection would answer after many seconds.
	lineWait = 300 * time.Millisecond
	// A slow line still takes this many bytes, or TCP could not start.
	lineBytes = 32 << 10
	// The most frames handed over at once.
	pipeBatch = 256
)

// line is how one direction behaves.
type line struct {
	offline bool
	delay   time.Duration
	jitter  time.Duration
	loss    float64
	// bytes a second, 0 for no limit
	rate float64
}

// lines splits the conditions into the two directions. Delay and jitter are for
// the way there and back, so each direction gets half.
func lines(c protocol.NetworkConditions) (up, down line) {
	up = line{
		offline: c.Offline,
		delay:   time.Duration(c.DelayMs) * time.Millisecond / 2,
		jitter:  time.Duration(c.JitterMs) * time.Millisecond / 2,
		loss:    c.LossPercent / 100,
	}
	down = up
	up.rate = float64(c.UpKbps) * 1000 / 8
	down.rate = float64(c.DownKbps) * 1000 / 8
	return up, down
}

type waiting struct {
	frame *frame
	due   time.Time
}

// pipe carries frames in one direction and makes them late, slow or lost.
type pipe struct {
	deliver func([]*frame)
	wake    chan struct{}

	mu   sync.Mutex
	line line
	// queue[head:] still waits.
	queue []waiting
	head  int
	bytes int
	// free is when the slow line has sent all it took.
	free time.Time
	// last is when the newest frame comes out. Frames never overtake.
	last time.Time
}

func newPipe(l line, deliver func([]*frame)) *pipe {
	return &pipe{line: l, deliver: deliver, wake: make(chan struct{}, 1)}
}

// push takes over the frame. It never blocks.
func (p *pipe) push(f *frame) {
	size := len(f.ethernet())
	p.mu.Lock()
	due, ok := p.schedule(size)
	if !ok || p.bytes+size > pipeBytes {
		p.mu.Unlock()
		f.free()
		return
	}
	p.bytes += size
	p.queue = append(p.queue, waiting{f, due})
	first := len(p.queue)-p.head == 1
	p.mu.Unlock()
	if first {
		p.signal()
	}
}

// schedule says when a frame of this size comes out, or that it is lost.
func (p *pipe) schedule(size int) (time.Time, bool) {
	l := p.line
	if l.offline || l.loss > 0 && rand.Float64() < l.loss {
		return time.Time{}, false
	}
	if l.rate == 0 && l.delay == 0 && l.jitter == 0 {
		return time.Time{}, true
	}
	due := time.Now()
	if l.rate > 0 {
		if p.free.Before(due) {
			p.free = due
		}
		backlog := p.free.Sub(due).Seconds() * l.rate
		if backlog+float64(size) > max(l.rate*lineWait.Seconds(), lineBytes) {
			return time.Time{}, false
		}
		p.free = p.free.Add(time.Duration(float64(size) / l.rate * float64(time.Second)))
		due = p.free
	}
	due = due.Add(l.delay)
	if l.jitter > 0 {
		due = due.Add(time.Duration((rand.Float64()*2 - 1) * float64(l.jitter)))
	}
	if due.Before(p.last) {
		due = p.last
	}
	p.last = due
	return due, true
}

// set changes the line. Frames that wait come out at once, or are lost when the
// line is cut.
func (p *pipe) set(l line) {
	p.mu.Lock()
	p.line = l
	p.free, p.last = time.Time{}, time.Time{}
	if l.offline {
		p.drop()
	}
	for i := p.head; i < len(p.queue); i++ {
		p.queue[i].due = time.Time{}
	}
	p.mu.Unlock()
	p.signal()
}

func (p *pipe) drop() {
	for _, w := range p.queue[p.head:] {
		w.frame.free()
	}
	clear(p.queue)
	p.queue, p.head, p.bytes = p.queue[:0], 0, 0
}

func (p *pipe) signal() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// run hands over frames when they are due, until done.
func (p *pipe) run(done <-chan struct{}) {
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	defer func() {
		p.mu.Lock()
		p.line.offline = true
		p.drop()
		p.mu.Unlock()
	}()
	batch := make([]*frame, 0, pipeBatch)
	for {
		var wait time.Duration
		batch, wait = p.take(batch[:0])
		if len(batch) > 0 {
			p.deliver(batch)
			select {
			case <-done:
				return
			default:
				continue
			}
		}
		timer.Reset(wait)
		select {
		case <-done:
			return
		case <-p.wake:
		case <-timer.C:
		}
	}
}

// take moves frames that are due to batch, or says how long to wait.
func (p *pipe) take(batch []*frame) ([]*frame, time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.head == len(p.queue) {
		return batch, time.Hour
	}
	var now time.Time
	for p.head < len(p.queue) && len(batch) < pipeBatch {
		w := p.queue[p.head]
		if !w.due.IsZero() {
			if now.IsZero() {
				now = time.Now()
			}
			if w.due.After(now) {
				if len(batch) == 0 {
					return batch, w.due.Sub(now)
				}
				break
			}
		}
		batch = append(batch, w.frame)
		p.bytes -= len(w.frame.ethernet())
		p.queue[p.head] = waiting{}
		p.head++
	}
	if p.head == len(p.queue) {
		p.queue, p.head = p.queue[:0], 0
	} else if p.head > 1024 && p.head*2 > len(p.queue) {
		rest := copy(p.queue, p.queue[p.head:])
		clear(p.queue[rest:])
		p.queue, p.head = p.queue[:rest], 0
	}
	return batch, 0
}
