package screen

import (
	"context"
	"errors"
	"image"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// maxAhead is how many pictures a viewer may be behind.
	maxAhead = 4
	// maxVideoAhead is the same for video, half a second. A picture of a video
	// can't be left out, so a viewer that is later than this gets tiles until
	// it caught up.
	maxVideoAhead = videoFPS / 2
	// exactTiles is how many tiles are sent exact at a time, so that anything
	// that moves can go in between.
	exactTiles = 64
	// maxMessage is where a picture is split into several messages.
	maxMessage = 4 << 20
	// maxSound is how many packets wait for a viewer, 200 ms.
	maxSound = 10
	// firstRetry is the wait before a viewer that was too slow gets video again.
	// It doubles each time up to maxRetry.
	firstRetry, maxRetry = 2 * time.Second, time.Minute
)

// viewer is one browser. Everything below wake is guarded by the lock of the
// session.
type viewer struct {
	session *Session
	stream  Viewer
	wake    chan struct{}

	want    protocol.ViewerControl
	started bool
	paused  bool
	pings   []uint64
	// The rest of what is due.
	modeDue, sizeDue, cursorDue, pointerDue bool
	clipboard                               []byte
	sound                                   [][]byte

	video    bool
	sequence uint32
	seen     uint32
	next     time.Duration

	layer *layer
	// again means the viewer needs the whole picture.
	again bool
	// sent is the version of each tile the viewer has, exact if it is not only
	// close to it.
	sent  []uint64
	exact []bool

	// follows is the video this viewer has had every picture of since a key
	// frame. 0 means none.
	follows uint64
	// filmed is the part the last picture of the video drew.
	filmed  image.Rectangle
	units   []unit[shot]
	retryAt time.Duration
	retry   time.Duration
}

// Serve runs until the viewer leaves, ctx ends or the session closes. A slow
// viewer gets fewer pictures and never slows the machine or anyone else.
func (s *Session) Serve(ctx context.Context, stream Viewer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	v := &viewer{session: s, stream: stream, wake: make(chan struct{}, 1), retry: firstRetry}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return v.sayEnded(ctx)
	}
	s.viewers[v] = true
	s.mu.Unlock()
	left := make(chan error, 1)
	go func() {
		left <- v.read(ctx)
		cancel()
	}()
	err := v.write(ctx)
	cancel()
	s.input.left(v)
	s.mu.Lock()
	delete(s.viewers, v)
	s.dropLayers()
	s.mu.Unlock()
	if reason := <-left; err == nil || errors.Is(err, context.Canceled) {
		err = reason
	}
	// Input that arrived while leaving.
	s.input.left(v)
	return err
}

func (v *viewer) sayEnded(ctx context.Context) error {
	data, err := protocol.EncodeControl(protocol.ControlEnded{Type: "ended", Code: "closed", Message: "The machine was closed"})
	if err != nil {
		return err
	}
	return v.stream.Send(ctx, data)
}

// read takes messages until the viewer leaves.
func (v *viewer) read(ctx context.Context) error {
	s := v.session
	for {
		data, err := v.stream.Receive(ctx)
		if err != nil {
			return err
		}
		message, err := protocol.ReadViewerFrame(data)
		if err != nil {
			return err
		}
		switch message := message.(type) {
		case nil:
		case protocol.ViewerControl:
			s.mu.Lock()
			v.control(message)
			s.mu.Unlock()
			poke(v.wake)
		case protocol.SetClipboard:
			err = s.source.SetClipboard(message.Text)
		case protocol.SetSize:
			err = s.source.SetSize(message)
		default:
			if pointer, ok := message.(protocol.PointerInput); ok {
				s.mu.Lock()
				s.movePointer(image.Pt(int(pointer.X), int(pointer.Y)))
				s.mu.Unlock()
			}
			err = s.input.take(v, message)
		}
		if err != nil {
			s.log.Debug("A viewer's input failed", "error", err)
		}
	}
}

func (v *viewer) control(message protocol.ViewerControl) {
	switch message.Type {
	case "start":
		v.want, v.started, v.paused = message, true, false
		v.modeDue, v.sizeDue, v.cursorDue, v.pointerDue = true, true, true, true
		v.again, v.follows, v.units = true, 0, nil
	case "pause":
		v.paused = true
		v.follows, v.units, v.sound = 0, nil, nil
	case "seen":
		if message.Sequence <= v.sequence {
			v.seen = max(v.seen, message.Sequence)
		}
	case "key_frame":
		v.again, v.follows, v.units = true, 0, nil
	case "ping":
		if len(v.pings) < 10 {
			v.pings = append(v.pings, message.ID)
		}
	}
}

func (v *viewer) hear(at time.Duration, packet []byte) {
	if !v.started || v.paused || !v.want.Audio {
		return
	}
	if len(v.sound) >= maxSound {
		v.sound = v.sound[1:]
	}
	v.sound = append(v.sound, protocol.Audio{Time: micros(at), Data: packet}.Encode())
	poke(v.wake)
}

// write sends what is due until ctx ends.
func (v *viewer) write(ctx context.Context) error {
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		messages, picture, wait := v.due()
		for _, message := range messages {
			if err := v.stream.Send(ctx, message); err != nil {
				return err
			}
		}
		if picture != nil {
			if err := v.show(ctx, picture); err != nil {
				return err
			}
			continue
		}
		timer.Reset(wait)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-v.session.done:
			return v.sayEnded(ctx)
		case <-v.wake:
		case <-timer.C:
		}
	}
}

// due takes everything the viewer should get now. Without a picture it says how
// long to wait for the next one, if nothing changes before.
func (v *viewer) due() (messages [][]byte, picture *outgoing, wait time.Duration) {
	const long = time.Hour
	s := v.session
	s.mu.Lock()
	defer s.mu.Unlock()
	say := func(control any) {
		if data, err := protocol.EncodeControl(control); err == nil {
			messages = append(messages, data)
		}
	}
	for _, id := range v.pings {
		say(protocol.ControlPong{Type: "pong", ID: id})
	}
	v.pings = nil
	if v.clipboard != nil && v.started {
		messages, v.clipboard = append(messages, v.clipboard), nil
	}
	if !v.started || v.paused || !s.ready() {
		return messages, nil, long
	}

	if l := s.layer(v.want.MaxWidth); l != v.layer {
		v.layer, v.sizeDue, v.again = l, true, true
		v.follows, v.units = 0, nil
		s.dropLayers()
	}
	if v.again {
		v.again = false
		v.sent, v.exact = make([]uint64, len(v.layer.version)), make([]bool, len(v.layer.version))
	}
	if video := v.wantsVideo(); v.modeDue || v.video != video || (video && v.sizeDue) {
		v.video, v.modeDue = video, false
		mode := protocol.ControlMode{Type: "mode", Mode: protocol.ModeTiles, Audio: v.want.Audio}
		if video {
			mode.Mode = protocol.ModeVideo
			mode.Codec = encoderSettings{width: s.picture.width, height: s.picture.height}.codec()
		}
		say(mode)
	}
	if v.sizeDue {
		v.sizeDue = false
		messages = append(messages, protocol.ScreenSize{
			Width: uint16(s.picture.width), Height: uint16(s.picture.height),
			PictureWidth: uint16(v.layer.width), PictureHeight: uint16(v.layer.height),
			ScalePercent: 100, Rotation: uint16(s.rotation),
		}.Encode())
	}
	if v.cursorDue {
		v.cursorDue = false
		if s.cursor.Width == 0 || s.cursor.Height == 0 {
			messages = append(messages, protocol.CursorHidden())
		} else {
			messages = append(messages, s.cursor.Encode())
		}
	}
	if v.pointerDue {
		v.pointerDue = false
		messages = append(messages, protocol.CursorMoved(uint16(s.pointer.X), uint16(s.pointer.Y)))
	}
	messages = append(messages, v.sound...)
	v.sound = nil
	picture, wait = v.pick(Now())
	return messages, picture, wait
}

// wantsVideo takes the first mode of the viewer that is possible. There is one
// video for all, in full size and at full speed. Who wants less gets tiles.
func (v *viewer) wantsVideo() bool {
	for _, mode := range v.want.Modes {
		if mode == protocol.ModeTiles {
			return false
		}
		if mode == protocol.ModeVideo && !v.session.live.broken && v.layer.scaled == nil && v.want.MaxFPS >= videoFPS {
			return true
		}
	}
	return false
}

// pick chooses the next picture. The caller holds the lock.
func (v *viewer) pick(now time.Duration) (*outgoing, time.Duration) {
	const long = time.Hour
	s := v.session
	if len(v.units) > 0 {
		next := v.units[0]
		v.units = v.units[1:]
		return v.videoPicture(next), 0
	}
	if v.sequence-v.seen >= maxAhead {
		return nil, long
	}
	if now < v.next {
		return nil, v.next - now
	}
	s.settleLoad(now)
	byVideo := v.video && s.moving && v.follows != 0

	var dirty, still []int
	rest, wait := 0, long
	for tile, version := range v.layer.version {
		old := version > v.sent[tile]
		if !old && v.exact[tile] {
			continue
		}
		rest++
		if byVideo && (old || v.layer.tile(tile).Overlaps(v.filmed)) {
			// The next picture would draw over it. Look again when there was
			// none for a while.
			wait = min(wait, max(time.Millisecond, s.changedAt+standsStill-now))
			continue
		}
		if old {
			dirty = append(dirty, tile)
		} else if left := v.layer.changed[tile] + settle - now; left > 0 {
			wait = min(wait, left)
		} else if len(still) < exactTiles {
			still = append(still, tile)
		}
	}
	switch {
	case len(dirty) > 0:
		return v.tiles(dirty, false, rest, now), 0
	case len(still) > 0:
		return v.tiles(still, true, rest, now), 0
	}
	return nil, wait
}

// tiles makes a picture out of tiles. Rest is how many tiles were not exact.
func (v *viewer) tiles(tiles []int, exact bool, rest int, now time.Duration) *outgoing {
	at := now
	if !exact {
		at = v.session.changedAt
	}
	v.sequence++
	v.next = now + time.Second/time.Duration(min(max(v.want.MaxFPS, 1), videoFPS))
	out := &outgoing{sequence: v.sequence, at: at, last: len(tiles) == rest}
	wish := rough
	if exact {
		wish = sharp
	} else if len(tiles) <= sharpTiles {
		wish = sharpIfSmall
	}
	for _, area := range v.layer.join(tiles, partRows) {
		out.parts = append(out.parts, v.layer.part(area, wish, len(v.session.viewers) > 1))
	}
	for _, tile := range tiles {
		v.sent[tile], v.exact[tile] = v.layer.version[tile], false
	}
	return out
}

// videoPicture passes on one picture of the video. Only the part that is new
// for this viewer is to be drawn, so sharp text next to it stays sharp.
func (v *viewer) videoPicture(from unit[shot]) *outgoing {
	var area image.Rectangle
	for tile, version := range from.from.version {
		if version > v.sent[tile] {
			area = area.Union(v.layer.tile(tile))
		}
	}
	v.layer.eachTile(area, func(tile int) {
		v.sent[tile], v.exact[tile] = from.from.version[tile], false
	})
	v.filmed = area
	v.sequence++
	return &outgoing{sequence: v.sequence, at: from.from.at, video: &from, area: area}
}

// outgoing is one picture for one viewer, encoded outside the lock.
type outgoing struct {
	sequence uint32
	at       time.Duration

	video *unit[shot]
	area  image.Rectangle

	parts []*part
	// last means there was nothing else left to send.
	last bool
}

func (v *viewer) show(ctx context.Context, picture *outgoing) error {
	if picture.video != nil {
		return v.stream.Send(ctx, protocol.Video{
			Sequence: picture.sequence, Time: micros(picture.at), KeyFrame: picture.video.key,
			X: uint16(picture.area.Min.X), Y: uint16(picture.area.Min.Y),
			Width: uint16(picture.area.Dx()), Height: uint16(picture.area.Dy()),
			Data: picture.video.data,
		}.Encode())
	}
	tiles, err := encodeParts(picture.parts)
	if err != nil {
		return err
	}
	lossless := picture.last
	v.session.mu.Lock()
	for _, p := range picture.parts {
		if p.format != protocol.TilePNG {
			lossless = false
			continue
		}
		v.layer.eachTile(p.area, func(tile int) { v.exact[tile] = true })
	}
	v.session.mu.Unlock()
	for len(tiles) > 0 {
		count, size := 0, 0
		for count < len(tiles) && (count == 0 || size+len(tiles[count].Data) <= maxMessage) {
			size += len(tiles[count].Data)
			count++
		}
		message := protocol.Tiles{
			Sequence: picture.sequence, Time: micros(picture.at),
			Lossless: lossless, More: count < len(tiles), Tiles: tiles[:count],
		}
		if err := v.stream.Send(ctx, message.Encode()); err != nil {
			return err
		}
		tiles = tiles[count:]
	}
	return nil
}
