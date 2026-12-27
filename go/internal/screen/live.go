package screen

import (
	"slices"
	"time"
)

const (
	// idleEncoder is how long an encoder waits for the picture to move again.
	idleEncoder = 10 * time.Second
	// maxInEncoder is how many pictures may be in the encoder at once.
	maxInEncoder = 2
	// keyEvery is the least time between two new encoders, since viewers that
	// join each need a key frame.
	keyEvery = time.Second
	// maxFailures is how often in a row video may fail before it stays off.
	maxFailures = 3
)

// shot is what was known when a picture went into an encoder.
type shot struct {
	number  uint64
	from    *canvas
	version []uint64
	at      time.Duration
}

// live is the one video all viewers share. It runs only while the picture moves
// and someone wants video. The rest goes as tiles, which is sharper and faster.
type live struct {
	wake chan struct{}
	// The rest is guarded by the lock of the session.
	kind     string
	number   uint64
	failures int
	broken   bool
}

// feeder owns the encoder of the live video.
type feeder struct {
	*Session
	current *encoder[shot]
	frame   []byte
	// fed is the version the encoder got last, and used the time of it.
	fed  uint64
	used time.Duration
}

// runLive feeds the encoder until the session closes.
func (s *Session) runLive() {
	f := &feeder{Session: s}
	defer f.stop()
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		timer.Reset(f.step(Now()))
		var gone chan struct{}
		if f.current != nil {
			gone = f.current.gone
		}
		select {
		case <-s.done:
			return
		case <-s.live.wake:
		case <-gone:
		case <-timer.C:
		}
	}
}

func (f *feeder) stop() {
	if f.current != nil {
		f.work.Go(f.current.finish)
		f.current = nil
	}
}

// step feeds a picture if it is time to, and says when to look again.
func (f *feeder) step(now time.Duration) time.Duration {
	if f.current != nil && f.current.dead() {
		f.videoFailed(f.current)
		f.current = nil
	}
	f.mu.Lock()
	f.settleLoad(now)
	wanted, needKey, retryIn := f.videoWanted(now)
	if !wanted || !f.moving || f.live.broken || !f.ready() {
		f.mu.Unlock()
		if f.current == nil {
			return time.Hour
		}
		if left := f.used + idleEncoder - now; left > 0 {
			return left
		}
		f.stop()
		return time.Hour
	}
	if left := f.used + time.Second/videoFPS - now; left > 0 {
		f.mu.Unlock()
		return left
	}
	if f.version == f.fed && !needKey || f.current != nil && f.current.behind() >= maxInEncoder {
		f.mu.Unlock()
		// A change or a finished picture wakes us. When neither comes the
		// picture has stopped moving.
		return min(retryIn, settle)
	}

	settings := encoderSettings{program: f.ffmpeg, kind: f.live.kind, width: f.picture.width, height: f.picture.height}
	fresh := f.current == nil || f.current.encoderSettings != settings ||
		needKey && time.Since(f.current.started) > keyEvery
	if fresh {
		f.live.number++
	}
	taken := shot{number: f.live.number, from: f.picture, version: slices.Clone(f.picture.version), at: f.changedAt}
	f.frame = f.picture.even(f.frame)
	f.fed, f.used = f.version, now
	f.mu.Unlock()

	if fresh {
		f.stop()
		started, err := startEncoder(settings, f.publish)
		if err != nil {
			f.log.Error("Video does not work", "error", err)
			f.mu.Lock()
			f.live.broken = true
			f.wakeAll()
			f.mu.Unlock()
			return time.Hour
		}
		f.current = started
	}
	// A failed write shows as a dead encoder in the next step.
	_ = f.current.write(f.frame, taken)
	return time.Second / videoFPS
}

// videoWanted says if anyone wants video, if someone lacks a key frame, and when
// to look again otherwise. The caller holds the lock.
func (s *Session) videoWanted(now time.Duration) (wanted, needKey bool, wait time.Duration) {
	wait = time.Hour
	for v := range s.viewers {
		if !v.video || v.paused {
			continue
		}
		wanted = true
		if v.follows != 0 {
			continue
		}
		if left := v.retryAt - now; left > 0 {
			wait = min(wait, left)
		} else {
			needKey = true
		}
	}
	return wanted, needKey, wait
}

// publish gives an encoded picture to everyone who can use it.
func (s *Session) publish(ready unit[shot]) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.live.failures = 0
	poke(s.live.wake)
	if ready.from.from != s.picture || ready.from.number != s.live.number {
		return
	}
	now := Now()
	for v := range s.viewers {
		if !v.video || v.paused || v.again || v.layer == nil || v.layer.canvas != s.picture {
			continue
		}
		if v.follows != ready.from.number {
			if !ready.key || now < v.retryAt {
				continue
			}
			v.follows, v.units = ready.from.number, nil
		}
		if int(v.sequence-v.seen)+len(v.units) >= maxVideoAhead {
			// Too slow. It gets tiles, and later another try.
			v.follows, v.units = 0, nil
			v.retryAt = now + v.retry
			v.retry = min(2*v.retry, maxRetry)
			continue
		}
		v.units = append(v.units, ready)
		poke(v.wake)
	}
}

func (s *Session) videoFailed(gone *encoder[shot]) {
	_, err := gone.failure()
	s.log.Warn("The video encoder ended", "error", err, "encoder", gone.kind)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.live.failures++
	s.live.number++
	if s.live.failures >= maxFailures {
		s.live.failures = 0
		if s.live.kind == EncoderSoftware {
			s.live.broken = true
		}
		s.live.kind = EncoderSoftware
	}
	for v := range s.viewers {
		v.follows, v.units = 0, nil
	}
	s.wakeAll()
}
