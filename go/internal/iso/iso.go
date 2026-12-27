// Package iso writes CD images, to hand files to a system that is being
// installed.
package iso

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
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
	atFolders     = 23
	// maxName is what Joliet allows.
	maxName = 64
)

// Write makes an image with these files in one folder. The names are kept as
// they are with Joliet, which Windows and Linux both read.
func Write(to io.Writer, label string, files map[string][]byte) error {
	names := make([]string, 0, len(files))
	for name, content := range files {
		if name == "" || len(utf16.Encode([]rune(name))) > maxName || strings.ContainsAny(name, `/\:;*?`) {
			return fmt.Errorf("%q can't be the name of a file on a CD", name)
		}
		if len(content) > math.MaxInt32 {
			return fmt.Errorf("%s is too large", name)
		}
		names = append(names, name)
	}
	slices.Sort(names)

	// The size of a folder does not depend on where the files are.
	folder := func(at, size int, long bool, starts []int) []byte {
		var out []byte
		add := func(name []byte, at, size int, flags byte) {
			one := record(name, at, size, flags)
			if room := sector - len(out)%sector; len(one) > room {
				out = append(out, make([]byte, room)...)
			}
			out = append(out, one...)
		}
		add([]byte{0}, at, size, 2)
		add([]byte{1}, at, size, 2)
		for i, name := range names {
			short := fmt.Appendf(nil, "FILE%04d.;1", i)
			if long {
				short = wide(name)
			}
			add(short, starts[i], len(files[name]), 0)
		}
		return pad(out)
	}
	starts := make([]int, len(names))
	shortSize, longSize := len(folder(0, 0, false, starts)), len(folder(0, 0, true, starts))
	atLong := atFolders + shortSize/sector
	next := atLong + longSize/sector
	for i, name := range names {
		starts[i] = next
		next += sectors(len(files[name]))
	}

	var head bytes.Buffer
	head.Write(make([]byte, atDescriptors*sector))
	head.Write(descriptor(1, label, next, atTables, atFolders, shortSize))
	head.Write(descriptor(2, label, next, atTables+2, atLong, longSize))
	head.Write(pad([]byte("\xffCD001\x01")))
	for _, at := range []int{atFolders, atLong} {
		head.Write(table(binary.LittleEndian, at))
		head.Write(table(binary.BigEndian, at))
	}
	head.Write(folder(atFolders, shortSize, false, starts))
	head.Write(folder(atLong, longSize, true, starts))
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

func table(order binary.AppendByteOrder, at int) []byte {
	return pad(append(order.AppendUint16(order.AppendUint32([]byte{1, 0}, uint32(at)), 1), 0, 0))
}

// descriptor describes the whole CD, once with short names (1) and once with
// Joliet (2).
func descriptor(kind byte, label string, all, table, folder, folderSize int) []byte {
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
	out = both(out, 10) // The size of a path table with one folder.
	out = binary.LittleEndian.AppendUint32(binary.LittleEndian.AppendUint32(out, uint32(table)), 0)
	out = binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(out, uint32(table+1)), 0)
	out = append(out, record([]byte{0}, folder, folderSize, 2)...)
	out = append(out, text("", 128*4+37*3)...)
	const never = "0000000000000000\x00"
	out = append(out, never+never+never+never+"\x01"...)
	return pad(out)
}
