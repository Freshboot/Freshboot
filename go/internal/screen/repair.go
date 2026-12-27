package screen

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"os"
)

// maxBox is the largest box of a piece that is read, far more than a second of
// video can be.
const maxBox = 64 << 20

// ErrNoPicture is a recording that was cut off before there was anything to see.
var ErrNoPicture = errors.New("there is nothing in the recording")

// Repair gives a recording that was cut off by a crash the index it lacks, so
// players know how long it is and can jump around in it. A part of a piece at
// the end is dropped. complete says that nothing had to be done.
func Repair(path string) (complete bool, err error) {
	file, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return false, err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	info, err := file.Stat()
	if err != nil {
		return false, err
	}
	var head [openAt + 16]byte
	if _, err := io.ReadFull(file, head[:]); err != nil {
		return false, ErrNoPicture
	}
	if string(head[openAt+4:openAt+8]) == "mdat" {
		return true, nil
	}

	m := &movie{video: track{id: 1, scale: pictureScale}, sound: track{id: 2, scale: soundRate}}
	// next reads the box at a place when all of it is there.
	next := func(at int64) (kind string, data []byte) {
		var header [8]byte
		if _, err := file.ReadAt(header[:], at); err != nil {
			return "", nil
		}
		size := int64(binary.BigEndian.Uint32(header[:]))
		if size < 8 || size > maxBox || at+size > info.Size() {
			return "", nil
		}
		data = make([]byte, size)
		if _, err := file.ReadAt(data, at); err != nil {
			return "", nil
		}
		return string(header[4:]), data
	}
	kind, moov := next(int64(len(head)))
	if kind != "moov" || !m.video.readEntry(moov) {
		return false, ErrNoPicture
	}
	end := int64(len(head) + len(moov))
	for {
		kind, moof := next(end)
		if kind != "moof" {
			break
		}
		after := end + int64(len(moof))
		kind, data := next(after)
		if kind != "mdat" || !m.readPiece(moof, end, after+int64(len(data))) {
			break
		}
		m.pieces++
		end = after + int64(len(data))
	}
	if m.pieces == 0 || len(m.video.sizes) == 0 {
		return false, ErrNoPicture
	}

	index := m.index(nil, true)
	if err := file.Truncate(end); err != nil {
		return false, err
	}
	if _, err := file.WriteAt(index, end); err != nil {
		return false, err
	}
	return false, closeBox(file, end)
}

// closeBox turns the space that was kept free into one big box up to end, which
// hides the small index and makes the file a plain MP4.
func closeBox(file *os.File, end int64) error {
	var big [16]byte
	binary.BigEndian.PutUint32(big[:], 1)
	copy(big[4:], "mdat")
	binary.BigEndian.PutUint64(big[8:], uint64(end-openAt))
	_, err := file.WriteAt(big[:], openAt)
	return err
}

// readEntry takes what a decoder needs from the index at the start.
func (t *track) readEntry(moov []byte) bool {
	// The size is 24 bytes into the entry of the picture.
	at := bytes.Index(moov, []byte("avc1"))
	if at < 0 || at+32 > len(moov) {
		return false
	}
	size := binary.BigEndian.Uint32(moov[at+28:])
	t.width, t.height = int(size>>16), int(size&0xffff)

	at = bytes.Index(moov, []byte("avcC"))
	if at < 0 {
		return false
	}
	rest := moov[at+4:]
	field := func(skip int) []byte {
		if len(rest) < skip+2 {
			return nil
		}
		length := int(binary.BigEndian.Uint16(rest[skip:]))
		if len(rest) < skip+2+length {
			return nil
		}
		value := rest[skip+2 : skip+2+length]
		rest = rest[skip+2+length:]
		return value
	}
	// Six bytes before the first one, a count before the second.
	t.sps = field(6)
	t.pps = field(1)
	return len(t.sps) >= 4 && len(t.pps) > 0
}

// eachBox calls a function with the content of every box in data.
func eachBox(data []byte, to func(kind string, content []byte)) {
	for len(data) >= 8 {
		size := int(binary.BigEndian.Uint32(data))
		if size < 8 || size > len(data) {
			return
		}
		to(string(data[4:8]), data[8:size])
		data = data[size:]
	}
}

// readPiece keeps what the index needs of a piece that starts at a place and
// ends at another.
func (m *movie) readPiece(moof []byte, start, end int64) bool {
	ok := true
	eachBox(moof[8:], func(kind string, traf []byte) {
		if kind != "traf" {
			return
		}
		var t *track
		var base int64
		eachBox(traf, func(kind string, data []byte) {
			switch {
			case kind == "tfhd" && len(data) >= 8:
				switch binary.BigEndian.Uint32(data[4:]) {
				case m.video.id:
					t = &m.video
				case m.sound.id:
					t = &m.sound
				}
			case kind == "tfdt" && len(data) >= 12:
				base = int64(binary.BigEndian.Uint64(data[4:]))
			case kind == "trun" && len(data) >= 12 && t != nil:
				count := int(binary.BigEndian.Uint32(data[4:]))
				offset := start + int64(binary.BigEndian.Uint32(data[8:]))
				if count <= 0 || count > (len(data)-12)/12 || offset >= end {
					ok = false
					return
				}
				t.chunks = append(t.chunks, chunk{offset: offset, count: uint32(count)})
				for i := range count {
					entry := data[12+i*12:]
					duration := binary.BigEndian.Uint32(entry)
					if t.scale != soundRate && binary.BigEndian.Uint32(entry[8:]) == 0x02000000 {
						t.keys = append(t.keys, uint32(len(t.sizes)+1))
					}
					t.durations = append(t.durations, duration)
					t.sizes = append(t.sizes, binary.BigEndian.Uint32(entry[4:]))
					base += int64(duration)
				}
				t.end = base
			}
		})
	})
	return ok
}
