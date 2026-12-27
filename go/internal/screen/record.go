package screen

import (
	"bytes"
	"errors"
	"image"
	"image/png"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// stillEvery is how often a picture that stands still is written again, so
	// a recording that is cut off only lacks its last moments.
	stillEvery = 2 * time.Second
	// pieceLength is how much of a recording is written at a time.
	pieceLength = time.Second
)

// Limits end a recording by themselves. Zero means no limit.
type Limits struct {
	Length time.Duration
	Bytes  int64
}

// Recording writes the screen of one machine to a file.
type Recording struct {
	session *Session
	wake    chan struct{}
	stop    chan struct{}
	once    sync.Once
	done    chan struct{}
	err     error
	limited bool
	limits  Limits
	file    *movie
}

// Record starts writing an MP4 file that also plays after a crash. It ends with
// Stop, a limit or Close, whether or not anyone watches.
func (s *Session) Record(path string, limits Limits) (*Recording, error) {
	if s.ffmpeg == "" {
		return nil, protocol.Errorf(protocol.CodeNotSupported, "This host has no ffmpeg, so it can't record")
	}
	file, err := createMovie(path)
	if err != nil {
		return nil, err
	}
	r := &Recording{
		session: s, wake: make(chan struct{}, 1), stop: make(chan struct{}),
		done: make(chan struct{}), limits: limits, file: file,
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		_ = file.close(0)
		return nil, ErrClosed
	}
	s.recordings[r] = true
	go r.run()
	return r, nil
}

// Stop ends the recording and returns when the file is complete.
func (r *Recording) Stop() error {
	r.once.Do(func() { close(r.stop) })
	<-r.done
	return r.err
}

// Incomplete says that the file lacks the end of what there was to see, after a
// limit or a problem. Ask once Done is closed.
func (r *Recording) Incomplete() bool { return r.limited || r.err != nil }

// Done is closed when the recording has ended, for whatever reason.
func (r *Recording) Done() <-chan struct{} { return r.done }

func (r *Recording) hear(at time.Duration, packet []byte) { r.file.addSound(at, packet) }

func (r *Recording) run() {
	defer close(r.done)
	s := r.session
	r.err = r.write()
	s.mu.Lock()
	delete(s.recordings, r)
	s.mu.Unlock()
	if r.err != nil {
		s.log.Warn("A recording failed", "error", r.err)
	}
}

func (r *Recording) write() error {
	s := r.session
	var encode *encoder[time.Duration]
	var stage *stage
	var began, fed time.Duration
	var version uint64
	var pointer image.Point
	var shape []byte
	restarted := 0
	timer := time.NewTimer(0)
	defer timer.Stop()
	piece := time.NewTicker(pieceLength)
	defer piece.Stop()

	var problem error
loop:
	for {
		var gone chan struct{}
		if encode != nil {
			gone = encode.gone
		}
		select {
		case <-r.stop:
			break loop
		case <-piece.C:
			if problem = r.file.flush(Now()); problem != nil {
				break loop
			}
		case <-gone:
			// Go on with a new one, unless it never works.
			worked, err := encode.failure()
			if restarted++; !worked || restarted > maxFailures {
				problem = err
				break loop
			}
			encode, fed = nil, 0
		case <-r.wake:
		case <-timer.C:
		}

		now := Now()
		if began != 0 && r.limits.Length > 0 && now-began >= r.limits.Length ||
			r.limits.Bytes > 0 && r.file.size() >= r.limits.Bytes {
			r.limited = true
			break
		}
		if left := fed + time.Second/recordingFPS - now; fed != 0 && left > 0 {
			timer.Reset(left)
			continue
		}
		s.mu.Lock()
		if !s.ready() {
			s.mu.Unlock()
			timer.Reset(time.Hour)
			continue
		}
		cursor := s.cursor
		changed := s.version != version || s.pointer != pointer || !bytes.Equal(cursor.PNG, shape)
		if left := fed + stillEvery - now; !changed && left > 0 || encode != nil && encode.behind() >= maxInEncoder {
			s.mu.Unlock()
			timer.Reset(min(max(left, time.Second/recordingFPS), stillEvery))
			continue
		}
		if stage == nil {
			stage = newStage(s.picture.width, s.picture.height)
		}
		stage.draw(s.picture, s.version != version || fed == 0)
		version, pointer = s.version, s.pointer
		s.mu.Unlock()
		if !bytes.Equal(cursor.PNG, shape) {
			shape = cursor.PNG
			stage.setCursor(cursor)
		}
		if encode == nil {
			r.file.setSize(stage.width, stage.height)
			settings := encoderSettings{program: s.ffmpeg, kind: EncoderSoftware, width: stage.width, height: stage.height, recording: true}
			var err error
			if encode, err = startEncoder(settings, func(ready unit[time.Duration]) {
				r.file.addPicture(ready.from, ready.key, ready.data)
				poke(r.wake)
			}); err != nil {
				problem = err
				break
			}
		}
		if began == 0 {
			began = now
		}
		fed = now
		// A failed write shows as an encoder that is gone.
		_ = encode.write(stage.withPointer(pointer), now)
		timer.Reset(time.Second / recordingFPS)
	}
	if encode != nil {
		encode.finish()
	}
	return errors.Join(problem, r.file.close(Now()))
}

// stage is the picture of a recording. It keeps the size it began with, since
// many players can't change it. A screen that grew is drawn smaller.
type stage struct {
	*canvas
	// out is the picture with the pointer.
	out    []byte
	cursor *image.RGBA
	hot    image.Point
	// from and at say how the screen fits on the stage.
	from  *canvas
	small *scaled
	at    image.Point
}

func newStage(width, height int) *stage {
	return &stage{canvas: newCanvas(even(width), even(height))}
}

// draw takes over the screen. The caller holds the lock of the session.
func (s *stage) draw(screen *canvas, changed bool) {
	if s.from != screen {
		s.from, s.small, changed = screen, nil, true
		if screen.width > s.width || screen.height > s.height {
			width := max(1, min(s.width, screen.width*s.height/screen.height))
			s.small = newScaled(screen, width)
			for s.small.height > s.height {
				width--
				s.small = newScaled(screen, width)
			}
			s.at = image.Pt((s.width-width)/2, (s.height-s.small.height)/2)
		} else {
			s.at = image.Pt((s.width-screen.width)/2, (s.height-screen.height)/2)
		}
		for i := range s.pixels {
			s.pixels[i] = 0
			if i%4 == 3 {
				s.pixels[i] = 0xff
			}
		}
	}
	if !changed {
		return
	}
	if s.small != nil {
		// Versions start again with a new screen, so all of it is drawn.
		s.small.sync(^uint64(0))
		s.small.upTo = 0
		screen = s.small.canvas
	}
	for y := range screen.height {
		copy(s.pixels[((s.at.Y+y)*s.width+s.at.X)*4:], screen.pixels[y*screen.width*4:][:screen.width*4])
	}
}

func (s *stage) setCursor(shape protocol.CursorShape) {
	s.cursor, s.hot = nil, image.Pt(int(shape.HotX), int(shape.HotY))
	if len(shape.PNG) == 0 {
		return
	}
	picture, err := png.Decode(bytes.NewReader(shape.PNG))
	if err != nil {
		return
	}
	s.cursor = image.NewRGBA(picture.Bounds())
	for y := range s.cursor.Rect.Dy() {
		for x := range s.cursor.Rect.Dx() {
			s.cursor.Set(x, y, picture.At(x, y))
		}
	}
}

// withPointer gives the picture with the pointer drawn into it.
func (s *stage) withPointer(at image.Point) []byte {
	if s.cursor == nil {
		return s.pixels
	}
	s.out = append(s.out[:0], s.pixels...)
	if s.small != nil {
		at = image.Pt(at.X*s.small.width/s.from.width, at.Y*s.small.height/s.from.height)
	}
	at = at.Add(s.at).Sub(s.hot)
	for y := range s.cursor.Rect.Dy() {
		for x := range s.cursor.Rect.Dx() {
			to := at.Add(image.Pt(x, y))
			if !to.In(s.bounds()) {
				continue
			}
			from := s.cursor.Pix[s.cursor.PixOffset(x, y):][:4]
			out := s.out[(to.Y*s.width+to.X)*4:][:3]
			left := 255 - uint32(from[3])
			for i := range out {
				out[i] = byte(uint32(from[i]) + uint32(out[i])*left/255)
			}
		}
	}
	return s.out
}
