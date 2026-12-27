package screen

import (
	"encoding/binary"
	"errors"
	"os"
	"sync"
	"time"
)

// movie writes an MP4 with one picture and one sound track.
//
// While it is written it is a fragmented MP4: every second a piece is added that
// is complete by itself, so the file plays up to the last piece when the host
// crashes. At the end a normal index is added, and a header at the start that
// was kept free is turned into one big box around all pieces. Then it is a
// plain MP4 that players can jump around in.
type movie struct {
	mu sync.Mutex
	// began is the time of the first picture.
	began time.Duration
	video track
	sound track
	// early is sound from before the first picture.
	early   []sample
	waiting bool
	err     error

	// Only used by the goroutine that flushes and closes.
	file    *os.File
	pieces  uint32
	written int64
}

type sample struct {
	at   int64 // in units of the track, from the start
	key  bool
	data []byte
}

const (
	// pictureScale fits days into 32 bits.
	pictureScale = 10000
	// openAt is where the header is that is turned into a big box at the end.
	openAt = 24
	// soundLate is how late sound may come before silence takes its place.
	soundLate = 500 * time.Millisecond
	// maxEarly is how many packets of sound wait for the first picture.
	maxEarly = 50
)

// silence is an Opus packet of 20 ms with nothing in it.
var silence = []byte{0xfc, 0xff, 0xfe}

// track is one track with everything the index needs at the end.
type track struct {
	id    uint32
	scale int64
	// What a decoder of the picture needs, from the first key frame.
	sps, pps      []byte
	width, height int

	samples []sample // not written yet
	end     int64    // of all that was written

	sizes     []uint32
	durations []uint32
	keys      []uint32
	chunks    []chunk
}

type chunk struct {
	offset int64
	count  uint32
}

func createMovie(path string) (*movie, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	return &movie{file: file, waiting: true, video: track{id: 1, scale: pictureScale}, sound: track{id: 2, scale: soundRate}}, nil
}

func (m *movie) setSize(width, height int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.video.width, m.video.height = width, height
}

func (t *track) units(at time.Duration) int64 {
	return int64(at) * t.scale / int64(time.Second)
}

// addPicture takes one picture in Annex B form.
func (m *movie) addPicture(at time.Duration, key bool, data []byte) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var packed []byte
	eachNAL(data, func(nal []byte) {
		switch nal[0] & 0x1f {
		case nalSPS:
			if m.video.sps == nil {
				m.video.sps = nal
			}
		case nalPPS:
			if m.video.pps == nil {
				m.video.pps = nal
			}
		case nalKeyFrame, 1:
			packed = binary.BigEndian.AppendUint32(packed, uint32(len(nal)))
			packed = append(packed, nal...)
		}
	})
	if m.waiting {
		if !key || m.video.sps == nil || m.video.pps == nil {
			return
		}
		m.began, m.waiting = at, false
		for _, early := range m.early {
			m.putSound(time.Duration(early.at), early.data)
		}
		m.early = nil
	}
	start := m.video.units(at - m.began)
	if last := len(m.video.samples) - 1; last >= 0 {
		start = max(start, m.video.samples[last].at+1)
	}
	m.video.samples = append(m.video.samples, sample{at: max(start, m.video.end), key: key, data: packed})
}

// addSound takes one packet of 20 ms.
func (m *movie) addSound(at time.Duration, packet []byte) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.waiting {
		m.early = append(m.early, sample{at: int64(at), data: packet})
		m.early = m.early[max(0, len(m.early)-maxEarly):]
		return
	}
	m.putSound(at, packet)
}

// putSound adds a packet and fills the gap before it, since sound only comes
// while there is any. The caller holds the lock.
func (m *movie) putSound(at time.Duration, packet []byte) {
	start := m.sound.units(at - m.began)
	next := m.nextSound()
	if start < next-soundFrame/2 {
		return
	}
	m.fillSound(start - soundFrame/2)
	m.sound.samples = append(m.sound.samples, sample{at: m.nextSound(), key: true, data: packet})
}

func (m *movie) nextSound() int64 {
	return m.sound.end + int64(len(m.sound.samples))*soundFrame
}

func (m *movie) fillSound(until int64) {
	for next := m.nextSound(); next < until; next += soundFrame {
		m.sound.samples = append(m.sound.samples, sample{at: next, key: true, data: silence})
	}
}

func (m *movie) size() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.written
}

// flush writes what is complete. The last picture stays until it is known how
// long it was shown.
func (m *movie) flush(now time.Duration) error { return m.write(now, false) }

func (m *movie) write(now time.Duration, last bool) error {
	m.mu.Lock()
	if m.err != nil || m.waiting {
		defer m.mu.Unlock()
		return m.err
	}
	late := soundLate
	if last {
		late = 0
	}
	m.fillSound(m.sound.units(now - m.began - late))
	pictures, sounds := m.video.samples, m.sound.samples
	end := m.video.units(now - m.began)
	if !last && len(pictures) > 0 {
		pictures = pictures[:len(pictures)-1]
		end = m.video.samples[len(pictures)].at
	}
	m.video.samples = append([]sample(nil), m.video.samples[len(pictures):]...)
	m.sound.samples = nil
	if len(pictures) > 0 {
		m.video.count(pictures, max(end, pictures[len(pictures)-1].at+1))
	}
	if len(sounds) > 0 {
		m.sound.count(sounds, sounds[len(sounds)-1].at+soundFrame)
	}
	offset := m.written
	m.mu.Unlock()

	var out []byte
	if offset == 0 {
		// Two boxes that can be read over: the kind of file and free space.
		out = box(out, "ftyp", func(out []byte) []byte {
			return append(append(append(out, "isom"...), 0, 0, 2, 0), "isomiso6"...)
		})
		out = append(out, 0, 0, 0, 16)
		out = append(out, "free"...)
		out = append(out, make([]byte, 8)...)
		out = m.index(out, false)
	}
	if len(pictures)+len(sounds) > 0 {
		out = m.piece(out, offset, pictures, sounds)
	}
	_, err := m.file.Write(out)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.written += int64(len(out))
	m.err = err
	return err
}

// count keeps what the index needs of samples that end at a time.
func (t *track) count(samples []sample, end int64) {
	for i, s := range samples {
		until := end
		if i+1 < len(samples) {
			until = samples[i+1].at
		}
		if s.key && t.scale != soundRate {
			t.keys = append(t.keys, uint32(len(t.sizes)+1))
		}
		t.sizes = append(t.sizes, uint32(len(s.data)))
		t.durations = append(t.durations, uint32(until-s.at))
	}
	t.end = end
}

// close writes the rest and the index.
func (m *movie) close(now time.Duration) error {
	if err := m.write(now, true); err != nil {
		return errors.Join(err, m.file.Close())
	}
	if m.waiting {
		return errors.Join(errors.New("the screen never showed anything"), m.file.Close(), os.Remove(m.file.Name()))
	}
	index := m.index(nil, true)
	if _, err := m.file.Write(index); err != nil {
		return errors.Join(err, m.file.Close())
	}
	// From here on it is a plain MP4. One small write, so a crash leaves either.
	var big [16]byte
	binary.BigEndian.PutUint32(big[:], 1)
	copy(big[4:], "mdat")
	binary.BigEndian.PutUint64(big[8:], uint64(m.written-openAt))
	_, err := m.file.WriteAt(big[:], openAt)
	m.mu.Lock()
	m.written += int64(len(index))
	m.mu.Unlock()
	return errors.Join(err, m.file.Close())
}

// box adds an MP4 box around what fill adds.
func box(out []byte, kind string, fill func([]byte) []byte) []byte {
	at := len(out)
	out = append(append(out, 0, 0, 0, 0), kind...)
	out = fill(out)
	binary.BigEndian.PutUint32(out[at:], uint32(len(out)-at))
	return out
}

// numbers adds 32 bit numbers.
func numbers(out []byte, values ...uint32) []byte {
	for _, value := range values {
		out = binary.BigEndian.AppendUint32(out, value)
	}
	return out
}

func table(kind string, values ...uint32) func([]byte) []byte {
	return func(out []byte) []byte {
		return box(out, kind, func(out []byte) []byte { return numbers(out, values...) })
	}
}

func boxes(kind string, parts ...func([]byte) []byte) func([]byte) []byte {
	return func(out []byte) []byte {
		return box(out, kind, func(out []byte) []byte {
			for _, part := range parts {
				out = part(out)
			}
			return out
		})
	}
}

// piece adds the samples of about a second with their own small index.
func (m *movie) piece(out []byte, offset int64, pictures, sounds []sample) []byte {
	m.pieces++
	start := len(out)
	// Filled in when the size of the index is known.
	var places [2]int
	run := func(t *track, samples []sample, place *int) func([]byte) []byte {
		if len(samples) == 0 {
			return func(out []byte) []byte { return out }
		}
		durations := t.durations[len(t.durations)-len(samples):]
		return boxes("traf",
			// The base of all offsets is the start of this piece.
			table("tfhd", 0x020000, t.id),
			func(out []byte) []byte {
				return box(out, "tfdt", func(out []byte) []byte {
					return binary.BigEndian.AppendUint64(numbers(out, 1<<24), uint64(samples[0].at))
				})
			},
			func(out []byte) []byte {
				return box(out, "trun", func(out []byte) []byte {
					// Offset, and for each sample duration, size and flags.
					out = numbers(out, 0x000701, uint32(len(samples)))
					*place = len(out)
					out = numbers(out, 0)
					for i, s := range samples {
						flags := uint32(0x01010000)
						if s.key {
							flags = 0x02000000
						}
						out = numbers(out, durations[i], uint32(len(s.data)), flags)
					}
					return out
				})
			})
	}
	out = boxes("moof", table("mfhd", 0, m.pieces),
		run(&m.video, pictures, &places[0]), run(&m.sound, sounds, &places[1]))(out)
	return box(out, "mdat", func(out []byte) []byte {
		for i, samples := range [][]sample{pictures, sounds} {
			if len(samples) == 0 {
				continue
			}
			binary.BigEndian.PutUint32(out[places[i]:], uint32(len(out)-start))
			t := []*track{&m.video, &m.sound}[i]
			t.chunks = append(t.chunks, chunk{offset: offset + int64(len(out)), count: uint32(len(samples))})
			for _, s := range samples {
				out = append(out, s.data...)
			}
		}
		return out
	})
}

var matrix = []uint32{0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000}

// index adds the description of both tracks. At the start it is empty and says
// that pieces follow, at the end it lists every sample.
func (m *movie) index(out []byte, whole bool) []byte {
	const scale = 1000
	parts := []func([]byte) []byte{}
	var longest uint32
	m.mu.Lock()
	tracks := []track{m.video, m.sound}
	m.mu.Unlock()
	for _, t := range tracks {
		if !whole {
			t.end, t.sizes, t.durations, t.keys, t.chunks = 0, nil, nil, nil, nil
		}
		length := uint32(t.end * scale / t.scale)
		longest = max(longest, length)
		parts = append(parts, t.describe(length))
	}
	head := append([]uint32{0, 0, 0, scale, longest, 0x10000, 0x01000000, 0, 0}, matrix...)
	head = append(head, 0, 0, 0, 0, 0, 0, 3)
	parts = append([]func([]byte) []byte{table("mvhd", head...)}, parts...)
	if !whole {
		parts = append(parts, boxes("mvex",
			table("trex", 0, m.video.id, 1, 0, 0, 0), table("trex", 0, m.sound.id, 1, 0, 0, 0)))
	}
	return boxes("moov", parts...)(out)
}

func (t *track) describe(length uint32) func([]byte) []byte {
	isSound := t.scale == soundRate
	head := []uint32{3, 0, 0, t.id, 0, length, 0, 0, 0, 0}
	handler, name, media := "vide", "Screen", table("vmhd", 1, 0, 0)
	if isSound {
		head[9] = 0x01000000
		handler, name, media = "soun", "Sound", table("smhd", 0, 0)
	}
	head = append(append(head, matrix...), uint32(t.width)<<16, uint32(t.height)<<16)
	return boxes("trak", table("tkhd", head...), boxes("mdia",
		table("mdhd", 0, 0, 0, uint32(t.scale), uint32(t.end), 0x55c40000),
		func(out []byte) []byte {
			return box(out, "hdlr", func(out []byte) []byte {
				out = append(numbers(out, 0, 0), handler...)
				return append(append(numbers(out, 0, 0, 0), name...), 0)
			})
		},
		boxes("minf", media,
			boxes("dinf", func(out []byte) []byte {
				return box(out, "dref", func(out []byte) []byte { return table("url ", 1)(numbers(out, 0, 1)) })
			}),
			t.samplesTable(isSound))))
}

func (t *track) samplesTable(isSound bool) func([]byte) []byte {
	entry := t.pictureEntry
	if isSound {
		entry = soundEntry
	}
	// Runs of the same duration, and of chunks with the same count.
	times := []uint32{0, 0}
	for _, duration := range t.durations {
		if last := len(times) - 1; times[1] == 0 || times[last] != duration {
			times[1]++
			times = append(times, 1, duration)
		} else {
			times[last-1]++
		}
	}
	groups := []uint32{0, 0}
	offsets := []uint32{0, uint32(len(t.chunks))}
	for i, c := range t.chunks {
		if groups[1] == 0 || groups[len(groups)-2] != c.count {
			groups[1]++
			groups = append(groups, uint32(i+1), c.count, 1)
		}
		offsets = append(offsets, uint32(c.offset>>32), uint32(c.offset))
	}
	parts := []func([]byte) []byte{
		func(out []byte) []byte {
			return box(out, "stsd", func(out []byte) []byte { return entry(numbers(out, 0, 1)) })
		},
		table("stts", times...),
		table("stsc", groups...),
		table("stsz", append([]uint32{0, 0, uint32(len(t.sizes))}, t.sizes...)...),
		table("co64", offsets...),
	}
	if len(t.keys) > 0 {
		parts = append(parts, table("stss", append([]uint32{0, uint32(len(t.keys))}, t.keys...)...))
	}
	return boxes("stbl", parts...)
}

func (t *track) pictureEntry(out []byte) []byte {
	return box(out, "avc1", func(out []byte) []byte {
		out = numbers(out, 0, 1, 0, 0, 0, 0, uint32(t.width)<<16|uint32(t.height), 0x480000, 0x480000, 0)
		out = append(out, 0, 1)
		out = append(out, make([]byte, 32)...)
		out = append(out, 0, 24, 0xff, 0xff)
		out = box(out, "avcC", func(out []byte) []byte {
			out = append(out, 1, t.sps[1], t.sps[2], t.sps[3], 0xff, 0xe1)
			out = append(binary.BigEndian.AppendUint16(out, uint16(len(t.sps))), t.sps...)
			return append(binary.BigEndian.AppendUint16(append(out, 1), uint16(len(t.pps))), t.pps...)
		})
		return box(out, "colr", func(out []byte) []byte {
			return append(append(out, "nclx"...), 0, 1, 0, 13, 0, 1, 0)
		})
	})
}

func soundEntry(out []byte) []byte {
	return box(out, "Opus", func(out []byte) []byte {
		out = numbers(out, 0, 1, 0, 0, soundChannels<<16|16, 0, soundRate<<16)
		return box(out, "dOps", func(out []byte) []byte {
			out = append(out, 0, soundChannels, 0, soundDelay)
			return append(numbers(out, soundRate), 0, 0, 0)
		})
	})
}
