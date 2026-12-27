package iso

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strings"
	"unicode/utf16"
)

// Somebody else made the images that are read here, so nothing in them is
// trusted: every size has a limit.
const (
	maxFolder = 4 << 20
	maxParts  = 4096
	maxDepth  = 16
)

var errImage = errors.New("this is not a CD image that can be read")

// Disc is a CD image that is read. It knows UDF, which images of Windows have,
// Joliet, and the plain names from before that.
type Disc struct {
	// Label is the name of the CD.
	Label string

	from io.ReaderAt
	root entry
	// list reads a folder.
	list func(entry) ([]entry, error)
	// wide says that names have the letters of Joliet.
	wide bool
	// start is where the partition of UDF begins, in sectors.
	start int64
}

// entry is a file or folder.
type entry struct {
	name   string
	folder bool
	// at is where the description of a UDF file is, parts where its content is.
	at    int64
	parts []part
}

type part struct{ at, size int64 }

// Open reads what is on a CD.
func Open(from io.ReaderAt) (*Disc, error) {
	d := &Disc{from: from}
	for at := int64(atDescriptors); at < atDescriptors+32; at++ {
		block, err := d.read(at, sector)
		if err != nil {
			return nil, errImage
		}
		switch id := string(block[1:6]); {
		case id == "NSR02" || id == "NSR03":
			return d, d.openUDF()
		case id == "CD001" && block[0] == 2 && block[88] == '%' && block[89] == '/':
			d.wide = true
			d.openPlain(block)
		case id == "CD001" && (block[0] == 1 || block[0] == 2):
			if !d.wide {
				d.openPlain(block)
			}
		case id == "CD001" || id == "BEA01" || id == "BOOT2" || id == "TEA01":
		default:
			at = atDescriptors + 32
		}
	}
	if d.list == nil {
		return nil, errImage
	}
	return d, nil
}

func (d *Disc) read(at int64, size int) ([]byte, error) {
	out := make([]byte, size)
	_, err := d.from.ReadAt(out, at*sector)
	return out, err
}

func fromWide(text []byte) string {
	units := make([]uint16, len(text)/2)
	for i := range units {
		units[i] = binary.BigEndian.Uint16(text[2*i:])
	}
	return string(utf16.Decode(units))
}

// File opens a file. Folders are separated with /, and upper and lower case are
// the same.
func (d *Disc) File(path string) (*io.SectionReader, error) {
	found, err := d.find(path)
	if err != nil {
		return nil, err
	}
	if found.folder {
		return nil, fmt.Errorf("%s: %w", path, fs.ErrNotExist)
	}
	file := content{d.from, found.parts}
	return io.NewSectionReader(file, 0, file.size()), nil
}

// Files gives the names of the files in a folder, without the ones in folders
// below.
func (d *Disc) Files(path string) ([]string, error) {
	found, err := d.find(path)
	if err != nil {
		return nil, err
	}
	all, err := d.list(found)
	var names []string
	for _, one := range all {
		if !one.folder {
			names = append(names, one.name)
		}
	}
	return names, err
}

func (d *Disc) find(path string) (entry, error) {
	now := d.root
	names := strings.Split(path, "/")
	if len(names) > maxDepth {
		return now, fs.ErrNotExist
	}
next:
	for _, name := range names {
		all, err := d.list(now)
		if err != nil {
			return now, err
		}
		for _, one := range all {
			if strings.EqualFold(one.name, name) {
				now = one
				continue next
			}
		}
		return now, fmt.Errorf("%s: %w", path, fs.ErrNotExist)
	}
	if now.at > 0 {
		return d.describe(now)
	}
	return now, nil
}

// content is a file that is in several parts of the disc.
type content struct {
	from  io.ReaderAt
	parts []part
}

func (c content) size() (all int64) {
	for _, one := range c.parts {
		all += one.size
	}
	return all
}

func (c content) ReadAt(into []byte, at int64) (done int, err error) {
	for _, one := range c.parts {
		if at >= one.size {
			at -= one.size
			continue
		}
		n, err := c.from.ReadAt(into[done:done+int(min(int64(len(into)-done), one.size-at))], one.at+at)
		done += n
		if done == len(into) {
			return done, nil
		}
		if err != nil {
			return done, err
		}
		at = 0
	}
	return done, io.EOF
}

func (d *Disc) all(parts []part) ([]byte, error) {
	file := content{d.from, parts}
	if file.size() > maxFolder {
		return nil, errImage
	}
	out := make([]byte, file.size())
	if n, err := file.ReadAt(out, 0); n < len(out) {
		return nil, err
	}
	return out, nil
}

func (d *Disc) openPlain(block []byte) {
	d.Label = strings.TrimRight(d.text(block[40:72]), " \x00")
	d.root, _ = d.plain(block[156:190])
	d.list = d.plainFolder
}

func (d *Disc) text(from []byte) string {
	if d.wide {
		return fromWide(from)
	}
	return string(from)
}

// plain reads an entry of a folder and says how long it is.
func (d *Disc) plain(from []byte) (one entry, size int) {
	if len(from) < 34 || int(from[0]) > len(from) || 33+int(from[32]) > int(from[0]) {
		return one, 0
	}
	name, _, _ := strings.Cut(d.text(from[33:33+int(from[32])]), ";")
	if name == "\x00" || name == "\x01" {
		name = "" // The folder itself and the one above it.
	}
	at, long := binary.LittleEndian.Uint32(from[2:]), binary.LittleEndian.Uint32(from[10:])
	return entry{name: name, folder: from[25]&2 != 0, parts: []part{{int64(at) * sector, int64(long)}}}, int(from[0])
}

func (d *Disc) plainFolder(folder entry) ([]entry, error) {
	if !folder.folder {
		return nil, fs.ErrNotExist
	}
	text, err := d.all(folder.parts)
	if err != nil {
		return nil, err
	}
	var all []entry
	for at := 0; at < len(text); {
		if text[at] == 0 { // The rest of the sector is empty.
			at = (at/sector + 1) * sector
			continue
		}
		one, size := d.plain(text[at:])
		if size == 0 {
			return nil, errImage
		}
		at += size
		if one.name != "" {
			all = append(all, one)
		}
	}
	return all, nil
}

// Kinds of descriptors in ECMA-167, the standard behind UDF.
const (
	udfPartition    = 5
	udfVolume       = 6
	udfEnd          = 8
	udfFileSet      = 256
	udfName         = 257
	udfFile         = 261
	udfExtendedFile = 266
)

func (d *Disc) tagged(at int64) (block []byte, kind uint16, err error) {
	block, err = d.read(at, sector)
	if err != nil {
		return nil, 0, err
	}
	return block, binary.LittleEndian.Uint16(block), nil
}

func (d *Disc) openUDF() error {
	u32 := binary.LittleEndian.Uint32
	anchor, kind, err := d.tagged(256)
	if err != nil || kind != 2 {
		return errImage
	}
	at, count := int64(u32(anchor[20:])), int64(u32(anchor[16:])/sector)
	set := int64(-1)
	for i := range min(count, 64) {
		block, kind, err := d.tagged(at + i)
		if err != nil {
			return errImage
		}
		if kind == udfEnd {
			break
		}
		switch kind {
		case udfPartition:
			d.start = int64(u32(block[188:]))
		case udfVolume:
			// Only sectors of the size of a CD and one plain partition.
			if u32(block[212:]) != sector || block[440] != 1 {
				return errImage
			}
			d.Label = udfText(block[84 : 84+128][:min(int(block[84+127]), 127)])
			set = int64(u32(block[248+4:]))
		}
	}
	if set < 0 || d.start == 0 {
		return errImage
	}
	block, kind, err := d.tagged(d.start + set)
	if err != nil || kind != udfFileSet {
		return errImage
	}
	d.root = entry{folder: true, at: d.start + int64(u32(block[400+4:]))}
	d.list = d.udfFolder
	return nil
}

// udfText reads a name. The first byte says how wide its letters are.
func udfText(text []byte) string {
	if len(text) == 0 {
		return ""
	}
	if text[0] == 16 {
		return fromWide(text[1:])
	}
	letters := make([]rune, 0, len(text))
	for _, letter := range text[1:] {
		letters = append(letters, rune(letter))
	}
	return string(letters)
}

// describe finds out where the content of a file is.
func (d *Disc) describe(one entry) (entry, error) {
	u32 := binary.LittleEndian.Uint32
	block, kind, err := d.tagged(one.at)
	if err != nil {
		return one, err
	}
	head := 176
	if kind == udfExtendedFile {
		head = 216
	} else if kind != udfFile {
		return one, errImage
	}
	attributes, long := int64(u32(block[head-8:])), int64(u32(block[head-4:]))
	from := int64(head) + attributes
	if from+long > sector {
		return one, errImage
	}
	left := int64(binary.LittleEndian.Uint64(block[56:]))
	if left < 0 {
		return one, errImage
	}
	where := block[from : from+long]
	step, before := 8, 0
	one.parts = nil
	switch block[34] & 7 {
	case 0: // Short ones.
	case 1:
		step = 16
	case 3: // A small file is right here.
		one.parts = []part{{one.at*sector + from, min(left, long)}}
		return one, nil
	default:
		return one, errImage
	}
	for len(where) >= step && left > 0 {
		size, at := int64(u32(where)&(1<<30-1)), int64(u32(where[4:]))
		kind := u32(where) >> 30
		if size == 0 {
			break
		}
		if kind == 3 { // The list goes on somewhere else.
			next, tag, err := d.tagged(d.start + at)
			if before++; err != nil || tag != 258 || before > 64 {
				return one, errImage
			}
			where = next[24 : 24+min(int64(u32(next[20:])), sector-24)]
			continue
		}
		if kind != 0 || len(one.parts) == maxParts {
			return one, errImage
		}
		size = min(size, left)
		one.parts = append(one.parts, part{(d.start + at) * sector, size})
		left -= size
		where = where[step:]
	}
	if left > 0 {
		return one, errImage
	}
	return one, nil
}

func (d *Disc) udfFolder(folder entry) ([]entry, error) {
	if !folder.folder {
		return nil, fs.ErrNotExist
	}
	folder, err := d.describe(folder)
	if err != nil {
		return nil, err
	}
	text, err := d.all(folder.parts)
	if err != nil {
		return nil, err
	}
	var all []entry
	for len(text) >= 38 {
		if binary.LittleEndian.Uint16(text) != udfName {
			return nil, errImage
		}
		name, extra := int(text[19]), int(binary.LittleEndian.Uint16(text[36:]))
		size := (38 + extra + name + 3) &^ 3
		if 38+extra+name > len(text) {
			return nil, errImage
		}
		flags := text[18]
		if flags&(4|8) == 0 { // Not deleted and not the folder above.
			all = append(all, entry{
				name: udfText(text[38+extra : 38+extra+name]), folder: flags&2 != 0,
				at: d.start + int64(binary.LittleEndian.Uint32(text[24:])),
			})
		}
		text = text[min(size, len(text)):]
	}
	return all, nil
}

// ReadFile gives a small file as a whole.
func (d *Disc) ReadFile(path string, limit int64) ([]byte, error) {
	file, err := d.File(path)
	if err != nil {
		return nil, err
	}
	if file.Size() > limit {
		return nil, fmt.Errorf("%s is too large", path)
	}
	var out bytes.Buffer
	_, err = io.Copy(&out, file)
	return out.Bytes(), err
}
