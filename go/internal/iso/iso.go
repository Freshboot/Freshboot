// Package iso reads and writes CD images: the ones that systems are installed
// from, and small ones with the answers to their questions.
package iso

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"maps"
	"math"
	"slices"
	"strings"
	"unicode/utf16"
)

const (
	sector = 2048
	// Where everything is, in sectors.
	atDescriptors = 16
	atTables      = 19
	// maxName is what Joliet allows.
	maxName = 64
)

// folder is one folder of the image that is written. Folders are in the order
// of the path tables: the ones above first, then by name.
type folder struct {
	path  string
	above int
	names []string
	// at and size are where its list is, once with short names and once with
	// Joliet.
	at, size [2]int
}

// Write makes an image with these files. Their names may have folders, with /
// between them. The names are kept as they are with Joliet, which Windows and
// Linux both read.
func Write(to io.Writer, label string, files map[string][]byte) error {
	names := slices.Sorted(maps.Keys(files))
	folders := []*folder{{}}
	where := map[string]int{"": 0}
	for _, name := range names {
		for part := range strings.SplitSeq(name, "/") {
			if part == "" || len(utf16.Encode([]rune(part))) > maxName || strings.ContainsAny(part, `\:;*?`) {
				return fmt.Errorf("%q can't be the name of a file on a CD", name)
			}
		}
		if len(files[name]) > math.MaxInt32 {
			return fmt.Errorf("%s is too large", name)
		}
	}
	// Level by level, so a folder always comes after the one above it.
	for depth, more := 1, true; more; depth++ {
		more = false
		for _, name := range names {
			parts := strings.Split(name, "/")
			if len(parts) <= depth {
				continue
			}
			more = true
			path := strings.Join(parts[:depth], "/")
			if _, there := where[path]; there {
				continue
			}
			if _, clash := files[path]; clash {
				return fmt.Errorf("%q is a file and a folder", path)
			}
			where[path] = len(folders)
			folders = append(folders, &folder{path: path, above: where[strings.Join(parts[:depth-1], "/")]})
		}
	}
	for _, name := range names {
		parent := folders[where[parentOf(name)]]
		parent.names = append(parent.names, name)
	}
	for _, one := range folders[1:] {
		parent := folders[one.above]
		parent.names = append(parent.names, one.path)
	}
	for _, one := range folders {
		slices.Sort(one.names)
	}

	starts := make(map[string]int, len(names))
	// The size of a list does not depend on where the files are.
	list := func(one *folder, long int) []byte {
		var out []byte
		add := func(name []byte, at, size int, flags byte) {
			entry := record(name, at, size, flags)
			if room := sector - len(out)%sector; len(entry) > room {
				out = append(out, make([]byte, room)...)
			}
			out = append(out, entry...)
		}
		parent := folders[one.above]
		add([]byte{0}, one.at[long], one.size[long], 2)
		add([]byte{1}, parent.at[long], parent.size[long], 2)
		for i, name := range one.names {
			at, isFolder := where[name]
			short := shortName(i, isFolder)
			if long == 1 {
				short = wide(baseOf(name))
			}
			if isFolder {
				add(short, folders[at].at[long], folders[at].size[long], 2)
			} else {
				add(short, starts[name], len(files[name]), 0)
			}
		}
		return pad(out)
	}
	var tableSize [2]int
	for long := range tableSize {
		tableSize[long] = len(table(binary.LittleEndian, folders, long))
	}
	next := atTables + 2*(sectors(tableSize[0])+sectors(tableSize[1]))
	for long := range 2 {
		for _, one := range folders {
			one.size[long] = len(list(one, long))
			one.at[long] = next
			next += one.size[long] / sector
		}
	}
	for _, name := range names {
		starts[name] = next
		next += sectors(len(files[name]))
	}

	var head bytes.Buffer
	head.Write(make([]byte, atDescriptors*sector))
	at := atTables
	for long, size := range tableSize {
		head.Write(descriptor(byte(long+1), label, next, at, sectors(size), size, folders[0].at[long], folders[0].size[long]))
		at += 2 * sectors(size)
	}
	head.Write(pad([]byte("\xffCD001\x01")))
	for long := range 2 {
		head.Write(pad(table(binary.LittleEndian, folders, long)))
		head.Write(pad(table(binary.BigEndian, folders, long)))
	}
	for long := range 2 {
		for _, one := range folders {
			head.Write(list(one, long))
		}
	}
	if _, err := to.Write(head.Bytes()); err != nil {
		return err
	}
	for _, name := range names {
		if _, err := to.Write(pad(files[name])); err != nil {
			return err
		}
	}
	return nil
}

func parentOf(name string) string {
	return name[:max(0, strings.LastIndexByte(name, '/'))]
}

func baseOf(name string) string { return name[strings.LastIndexByte(name, '/')+1:] }

// shortName is for systems that don't know Joliet. Nobody reads these.
func shortName(number int, isFolder bool) []byte {
	if isFolder {
		return fmt.Appendf(nil, "DIR%05d", number)
	}
	return fmt.Appendf(nil, "FILE%04d.;1", number)
}

func sectors(size int) int { return (size + sector - 1) / sector }

func pad(data []byte) []byte {
	return append(slices.Clip(data), make([]byte, sectors(len(data))*sector-len(data))...)
}

func wide(text string) (out []byte) {
	for _, unit := range utf16.Encode([]rune(text)) {
		out = binary.BigEndian.AppendUint16(out, unit)
	}
	return out
}

// both writes a number the way of both kinds of processors.
func both(out []byte, number int) []byte {
	return binary.BigEndian.AppendUint32(binary.LittleEndian.AppendUint32(out, uint32(number)), uint32(number))
}

func bothShort(out []byte, number uint16) []byte {
	return binary.BigEndian.AppendUint16(binary.LittleEndian.AppendUint16(out, number), number)
}

func record(name []byte, at, size int, flags byte) []byte {
	out := []byte{0, 0}
	out = both(both(out, at), size)
	out = append(out, 126, 1, 1, 0, 0, 0, 0, flags, 0, 0) // The first day of 2026.
	out = append(bothShort(out, 1), byte(len(name)))
	out = append(out, name...)
	if len(out)%2 == 1 {
		out = append(out, 0)
	}
	out[0] = byte(len(out))
	return out
}

// table has every folder, for systems that find them that way, like Windows.
func table(order binary.AppendByteOrder, folders []*folder, long int) (out []byte) {
	for _, one := range folders {
		name := []byte{0}
		if one.path != "" {
			// The number only has to be the one that the list above has.
			at := slices.Index(folders[one.above].names, one.path)
			if name = shortName(at, true); long == 1 {
				name = wide(baseOf(one.path))
			}
		}
		out = append(out, byte(len(name)), 0)
		out = order.AppendUint16(order.AppendUint32(out, uint32(one.at[long])), uint16(one.above+1))
		if out = append(out, name...); len(name)%2 == 1 {
			out = append(out, 0)
		}
	}
	return out
}

// descriptor describes the whole CD, once with short names (1) and once with
// Joliet (2).
func descriptor(kind byte, label string, all, table, tableSectors, tableSize, folder, folderSize int) []byte {
	text := func(value string, size int) []byte {
		if kind == 2 {
			filled := wide(value + strings.Repeat(" ", size))
			return append(filled[:size&^1], make([]byte, size%2)...)
		}
		return []byte(value + strings.Repeat(" ", size))[:size]
	}
	out := append([]byte{kind}, "CD001\x01\x00"...)
	out = append(append(out, text("", 32)...), text(label, 32)...)
	out = both(append(out, make([]byte, 8)...), all)
	escape := make([]byte, 32)
	if kind == 2 {
		copy(escape, "%/E")
	}
	out = append(out, escape...)
	out = bothShort(bothShort(bothShort(out, 1), 1), sector)
	out = both(out, tableSize)
	out = binary.LittleEndian.AppendUint32(binary.LittleEndian.AppendUint32(out, uint32(table)), 0)
	out = binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(out, uint32(table+tableSectors)), 0)
	out = append(out, record([]byte{0}, folder, folderSize, 2)...)
	out = append(out, text("", 128*4+37*3)...)
	const never = "0000000000000000\x00"
	out = append(out, never+never+never+never+"\x01"...)
	return pad(out)
}
