package guest

import (
	"bytes"
	"encoding/binary"
	"unicode/utf16"
)

// shortcut is what a .lnk file says, as far as we need it.
type shortcut struct {
	// Target is empty when it is not a file, or when only Windows Installer
	// knows it.
	Target string
	// Installer means that Windows Installer looks up the target.
	Installer bool
}

// readShortcut reads a .lnk file, see the document MS-SHLLINK.
func readShortcut(data []byte) (found shortcut, ok bool) {
	order := binary.LittleEndian
	const header = 0x4C
	if len(data) < header || order.Uint32(data) != header {
		return found, false
	}
	flags := order.Uint32(data[0x14:])
	const hasList, hasInfo, unicode, byInstaller = 1, 2, 0x80, 0x1000
	found.Installer = flags&byInstaller != 0
	rest := data[header:]
	skip := func(n int) bool {
		if n < 0 || n > len(rest) {
			return false
		}
		rest = rest[n:]
		return true
	}
	if flags&hasList != 0 && (len(rest) < 2 || !skip(2+int(order.Uint16(rest)))) {
		return found, false
	}
	if flags&hasInfo != 0 {
		if len(rest) < 0x1C {
			return found, false
		}
		size := int(order.Uint32(rest))
		if size < 0x1C || size > len(rest) {
			return found, false
		}
		found.Target = infoTarget(rest[:size])
		skip(size)
	}
	// Name, relative path, folder, arguments and icon.
	for bit := uint32(4); bit <= 0x40; bit <<= 1 {
		if flags&bit == 0 {
			continue
		}
		if len(rest) < 2 {
			return found, false
		}
		size := int(order.Uint16(rest))
		if flags&unicode != 0 {
			size *= 2
		}
		if !skip(2 + size) {
			return found, false
		}
	}
	// A target with a variable in it is in a block of its own.
	const variables, blockSize = 0xA0000001, 0x314
	for found.Target == "" && len(rest) >= 8 {
		size := int(order.Uint32(rest))
		if size < 8 || size > len(rest) {
			break
		}
		if order.Uint32(rest[4:]) == variables && size >= blockSize {
			found.Target = wideText(rest[8+260 : 8+260+520])
		}
		skip(size)
	}
	return found, true
}

func infoTarget(info []byte) string {
	order := binary.LittleEndian
	const local = 1
	if order.Uint32(info[8:])&local == 0 {
		return ""
	}
	at := func(field int) []byte {
		if offset := int(order.Uint32(info[field:])); offset > 0 && offset < len(info) {
			return info[offset:]
		}
		return nil
	}
	if order.Uint32(info[4:]) >= 0x24 && len(info) >= 0x24 {
		if target := wideText(at(0x1C)); target != "" {
			return target + wideText(at(0x20))
		}
	}
	return plainText(at(0x10)) + plainText(at(0x18))
}

func plainText(data []byte) string {
	text, _, _ := bytes.Cut(data, []byte{0})
	return string(text)
}

func wideText(data []byte) string {
	var units []uint16
	for ; len(data) >= 2; data = data[2:] {
		unit := binary.LittleEndian.Uint16(data)
		if unit == 0 {
			break
		}
		units = append(units, unit)
	}
	return string(utf16.Decode(units))
}
