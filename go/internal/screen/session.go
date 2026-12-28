package screen

import (
	"context"
	"errors"
	"fmt"
	"image"
	"log/slog"
	"math"
	"os/exec"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// settle is how long an area stands still before it is sent exact.
	settle = 200 * time.Millisecond
	// The picture counts as moving when more than startMoving of the screen
	// changed lately, until it is less than stopMoving. 1 is the whole screen.
	startMoving, stopMoving = 1.5, 0.3
	// bigChange is more than a clock, a cursor or a line of text.
	bigChange = 0.01
	// maxLoad keeps a long film from counting for long after it ended.
	maxLoad = 3
	// standsStill is how long nothing at all changes before it stops to count
	// as moving.
	standsStill = 250 * time.Millisecond
	// movingMemory is how fast old changes stop to count.
	movingMemory = 300 * time.Millisecond
	// maxClipboard is the longest text passed on, in bytes.
	maxClipboard = 256 << 10
)

// ErrClosed means the machine or its screen is gone.
var ErrClosed = protocol.Errorf(protocol.CodeNotFound, "The screen of this machine is closed")

// Options are the settings of a Session. The zero value works.
type Options struct {
	// FFmpeg is the program for video, "ffmpeg" when empty. Without it viewers
	// get tiles and nothing can be recorded.
	FFmpeg string
	// Encoder is EncoderSoftware when empty.
	Encoder string
	Log     *slog.Logger
}

// Check says if the settings make sense.
func (o Options) Check() error {
	switch o.Encoder {
	case "", EncoderSoftware, EncoderVAAPI, EncoderNVENC:
		return nil
	}
	return fmt.Errorf("there is no video encoder called %q, use %s, %s or %s", o.Encoder, EncoderSoftware, EncoderVAAPI, EncoderNVENC)
}

// Session shows one Source to many viewers and records it.
type Session struct {
	source Source
	ffmpeg string
	log    *slog.Logger
	done   chan struct{}
	work   sync.WaitGroup
	input  controls
	sound  sound
	live   live

	mu      sync.Mutex
	closed  bool
	picture *canvas
	// drawn is closed at the first picture.
	drawn    chan struct{}
	rotation int
	version  uint64
	// changedAt is when the newest version was drawn.
	changedAt time.Duration
	load      float64
	loadAt    time.Duration
	moving    bool
	// painted adds up everything that was drawn, in whole screens.
	painted    float64
	paintedAt  time.Duration
	layers     map[int]*layer
	cursor     protocol.CursorShape
	pointer    image.Point
	viewers    map[*viewer]bool
	recordings map[*Recording]bool
}

// New starts listening to a source. Close closes both.
func New(source Source, options Options) (*Session, error) {
	if options.FFmpeg == "" {
		options.FFmpeg = "ffmpeg"
	}
	if options.Encoder == "" {
		options.Encoder = EncoderSoftware
	}
	if options.Log == nil {
		options.Log = slog.Default()
	}
	program, err := exec.LookPath(options.FFmpeg)
	if err != nil {
		options.Log.Debug("There is no ffmpeg, so no video and no recordings", "error", err)
	}
	s := &Session{
		source: source, ffmpeg: program, log: options.Log,
		done: make(chan struct{}), drawn: make(chan struct{}),
		layers: map[int]*layer{}, viewers: map[*viewer]bool{}, recordings: map[*Recording]bool{},
	}
	s.input.source = source
	s.live = live{kind: options.Encoder, wake: make(chan struct{}, 1), broken: err != nil}
	s.work.Go(s.runLive)
	if err := source.Listen(s); err != nil {
		_ = s.Close()
		return nil, err
	}
	return s, nil
}

// Close ends every viewer and recording, then closes the source.
func (s *Session) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	recordings := make([]*Recording, 0, len(s.recordings))
	for recording := range s.recordings {
		recordings = append(recordings, recording)
	}
	close(s.done)
	s.mu.Unlock()
	var problems []error
	for _, recording := range recordings {
		problems = append(problems, recording.Stop())
	}
	s.work.Wait()
	return errors.Join(append(problems, s.source.Close())...)
}

// Input is for commands from the API, through the same path as viewers.
func (s *Session) Input(event any) error { return s.input.take(nil, event) }

// Screenshot gives the current picture as PNG. It waits for the first one.
func (s *Session) Screenshot(ctx context.Context) ([]byte, error) {
	picture, err := s.Picture(ctx)
	if err != nil {
		return nil, err
	}
	return encodePNG(picture)
}

// Picture gives a copy of the screen as it is now. It waits for the first one.
func (s *Session) Picture(ctx context.Context) (*image.RGBA, error) {
	select {
	case <-s.drawn:
	case <-s.done:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return s.copied(), nil
}

// Snapshot takes the picture as it is now, without waiting, and gives what
// turns it into a PNG. It is nil before the first picture.
func (s *Session) Snapshot() func() ([]byte, error) {
	picture := s.copied()
	if picture == nil {
		return nil
	}
	return func() ([]byte, error) { return encodePNG(picture) }
}

func (s *Session) copied() *image.RGBA {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.picture == nil || !isClosed(s.drawn) {
		return nil
	}
	picture := image.NewRGBA(s.picture.bounds())
	copy(picture.Pix, s.picture.pixels)
	return picture
}

func isClosed(done <-chan struct{}) bool {
	select {
	case <-done:
		return true
	default:
		return false
	}
}

// Drawn is closed once there is a picture.
func (s *Session) Drawn() <-chan struct{} { return s.drawn }

// Bounds is how large the screen is, 0 before the first picture.
func (s *Session) Bounds() (width, height int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.picture == nil {
		return 0, 0
	}
	return s.picture.width, s.picture.height
}

// Size is a Listener call.
func (s *Session) Size(width, height, rotation int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rotation = rotation
	if s.picture == nil || s.picture.width != width || s.picture.height != height {
		s.picture = newCanvas(width, height)
		s.layers = map[int]*layer{}
	}
	s.wakeAll()
}

// Update is a Listener call.
func (s *Session) Update(picture Picture, changed []image.Rectangle) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.picture == nil || s.picture.width != picture.Width || s.picture.height != picture.Height {
		return
	}
	now := Now()
	area := s.picture.update(picture, changed, s.version+1, now)
	if area == 0 {
		return
	}
	s.version++
	s.changedAt = now
	s.settleLoad(now)
	share := float64(area) / float64(picture.Width*picture.Height)
	s.load = min(maxLoad, s.load+share)
	s.painted += share
	if share >= bigChange {
		s.paintedAt = now
	}
	s.moving = s.moving || s.load >= startMoving
	if s.version == 1 {
		close(s.drawn)
	}
	s.wakeAll()
}

// Painted says how much was drawn since the start, where 1 is a whole screen,
// and how long ago the last big change was. A clock or a cursor is not big.
func (s *Session) Painted() (screens float64, quiet time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.painted, Now() - s.paintedAt
}

// settleLoad lets old changes count less. The caller holds the lock.
func (s *Session) settleLoad(now time.Duration) {
	s.load *= math.Exp(-float64(now-s.loadAt) / float64(movingMemory))
	s.loadAt = now
	s.moving = s.moving && s.load >= stopMoving && now-s.changedAt < standsStill
}

// ready says if there is a whole picture. The caller holds the lock.
func (s *Session) ready() bool {
	if s.picture == nil {
		return false
	}
	for _, version := range s.picture.version {
		if version == 0 {
			return false
		}
	}
	return true
}

// Cursor is a Listener call.
func (s *Session) Cursor(shape protocol.CursorShape) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cursor = shape
	for v := range s.viewers {
		v.cursorDue = true
	}
	s.wakeAll()
}

// Pointer is a Listener call.
func (s *Session) Pointer(x, y int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.movePointer(image.Pt(x, y))
}

func (s *Session) movePointer(to image.Point) {
	if s.pointer == to {
		return
	}
	s.pointer = to
	for v := range s.viewers {
		v.pointerDue = true
	}
	s.wakeAll()
}

// Clipboard is a Listener call.
func (s *Session) Clipboard(text string) {
	if len(text) > maxClipboard {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for v := range s.viewers {
		v.clipboard = protocol.EncodeClipboard(text)
	}
	s.wakeAll()
}

// Audio is a Listener call.
func (s *Session) Audio(at time.Duration, samples []int16) {
	s.sound.take(at, samples, func(at time.Duration, packet []byte) {
		s.mu.Lock()
		defer s.mu.Unlock()
		for v := range s.viewers {
			v.hear(at, packet)
		}
		for recording := range s.recordings {
			recording.hear(at, packet)
		}
	})
}

// wakeAll tells everyone to look again. The caller holds the lock.
func (s *Session) wakeAll() {
	for v := range s.viewers {
		poke(v.wake)
	}
	for recording := range s.recordings {
		poke(recording.wake)
	}
	poke(s.live.wake)
}

func poke(wake chan struct{}) {
	select {
	case wake <- struct{}{}:
	default:
	}
}

// layer gives the picture as wide as a viewer wants it, never wider than it is.
// The caller holds the lock.
func (s *Session) layer(maxWidth int) *layer {
	width := s.picture.width
	if maxWidth > 0 {
		width = min(width, max(maxWidth, 16))
	}
	l := s.layers[width]
	if l == nil {
		l = newLayer(s.picture, width)
		s.layers[width] = l
	}
	if l.scaled != nil {
		l.scaled.sync(s.version)
	}
	return l
}

// dropLayers forgets sizes nobody looks at. The caller holds the lock.
func (s *Session) dropLayers() {
	used := map[*layer]bool{}
	for v := range s.viewers {
		used[v.layer] = true
	}
	for width, l := range s.layers {
		if !used[l] {
			delete(s.layers, width)
		}
	}
}
