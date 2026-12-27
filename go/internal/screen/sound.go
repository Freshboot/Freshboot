package screen

import (
	"sync"
	"time"

	"github.com/pion/opus"
)

const (
	soundRate = 48000
	// soundFrame is 20 ms, the length of one packet.
	soundFrame    = soundRate / 50
	soundLength   = 20 * time.Millisecond
	soundBitrate  = 128000
	soundChannels = 2
	// soundDelay is how many samples decoded sound is late.
	soundDelay = 120
	// quiet is the loudest sample that counts as silence.
	quiet = 8
	// quietFrames is how many silent packets follow a sound, so it can fade.
	quietFrames = 10
	// soundJump is how far the clock may be off before it is set again.
	soundJump = 60 * time.Millisecond
)

// sound cuts samples into packets of 20 ms and leaves out silence.
type sound struct {
	mu      sync.Mutex
	encoder *opus.Encoder
	samples []float32
	at      time.Duration
	silent  int
	packet  [1500]byte
}

func (s *sound) take(at time.Duration, samples []int16, send func(time.Duration, []byte)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.encoder == nil {
		encoder, err := opus.NewEncoder(opus.WithChannels(soundChannels), opus.WithBitrate(soundBitrate))
		if err != nil {
			return
		}
		s.encoder, s.silent = encoder, quietFrames
	}
	waiting := time.Duration(len(s.samples)/soundChannels) * time.Second / soundRate
	if off := at - (s.at + waiting); off > soundJump || off < -soundJump {
		// A machine that is a virtual machine in one is often a bit slow, so this
		// also happens while sound plays. Then nothing of it may be lost.
		if off > time.Second || off < -time.Second {
			s.samples, waiting = s.samples[:0], 0
		}
		s.at = at - waiting
	}
	for _, sample := range samples {
		s.samples = append(s.samples, float32(sample)/32768)
	}
	const size = soundFrame * soundChannels
	rest := s.samples
	for ; len(rest) >= size; rest = rest[size:] {
		frame, at := rest[:size], s.at
		s.at += soundLength
		s.silent++
		for _, sample := range frame {
			if sample > quiet/32768.0 || sample < -quiet/32768.0 {
				s.silent = 0
				break
			}
		}
		if s.silent > quietFrames {
			s.silent = quietFrames + 1
			continue
		}
		if length, err := s.encoder.EncodeFloat32(frame, s.packet[:]); err == nil {
			send(at, append([]byte(nil), s.packet[:length]...))
		}
	}
	s.samples = s.samples[:copy(s.samples, rest)]
}
