package guest

import (
	"encoding/binary"
	"testing"
	"unicode/utf16"
)

func utf16z(text string) []byte {
	var data []byte
	for _, unit := range append(utf16.Encode([]rune(text)), 0) {
		data = binary.LittleEndian.AppendUint16(data, unit)
	}
	return data
}

// link builds a .lnk file from its parts.
func link(flags uint32, parts ...[]byte) []byte {
	data := make([]byte, 0x4C)
	binary.LittleEndian.PutUint32(data, 0x4C)
	binary.LittleEndian.PutUint32(data[0x14:], flags)
	for _, part := range parts {
		data = append(data, part...)
	}
	return data
}

func TestReadShortcut(t *testing.T) {
	const target = `C:\Program Files\Grüße\app.exe`
	order := binary.LittleEndian
	narrow := make([]byte, 0x1C)
	narrow = append(narrow, `C:\app.exe`+"\x00\x00"...)
	order.PutUint32(narrow, uint32(len(narrow)))
	order.PutUint32(narrow[4:], 0x1C)
	order.PutUint32(narrow[8:], 1)
	order.PutUint32(narrow[0x10:], 0x1C)
	order.PutUint32(narrow[0x18:], uint32(len(narrow)-1))

	unicode := append(make([]byte, 0x24), utf16z(target)...)
	unicode = append(unicode, 0, 0)
	order.PutUint32(unicode, uint32(len(unicode)))
	order.PutUint32(unicode[4:], 0x24)
	order.PutUint32(unicode[8:], 1)
	order.PutUint32(unicode[0x1C:], 0x24)
	order.PutUint32(unicode[0x20:], uint32(len(unicode)-2))

	name := append([]byte{2, 0}, utf16z("ab")[:4]...)
	variables := make([]byte, 0x314)
	order.PutUint32(variables, 0x314)
	order.PutUint32(variables[4:], 0xA0000001)
	copy(variables[8+260:], utf16z(`%ProgramFiles%\app.exe`))

	for title, test := range map[string]struct {
		data      []byte
		target    string
		installer bool
		ok        bool
	}{
		"narrow":        {link(2, narrow), `C:\app.exe`, false, true},
		"unicode":       {link(1|2, []byte{3, 0, 1, 2, 3}, unicode), target, false, true},
		"variables":     {link(4|0x80, name, variables), `%ProgramFiles%\app.exe`, false, true},
		"installer":     {link(0x1000), "", true, true},
		"empty":         {nil, "", false, false},
		"text":          {make([]byte, 200), "", false, false},
		"cut list":      {link(1, []byte{200, 0, 1}), "", false, false},
		"cut info":      {link(2, narrow[:20]), "", false, false},
		"huge info":     {link(2, append([]byte{255, 255, 255, 127}, make([]byte, 40)...)), "", false, false},
		"cut name":      {link(4|0x80, []byte{255, 255, 0}), "", false, false},
		"endless block": {link(0, make([]byte, 40)), "", false, true},
	} {
		found, ok := readShortcut(test.data)
		if ok != test.ok || ok && (found.Target != test.target || found.Installer != test.installer) {
			t.Errorf("%s: got %+v %v", title, found, ok)
		}
	}
}

func FuzzReadShortcut(f *testing.F) {
	f.Add(link(1|2|4|0x80, make([]byte, 100)))
	f.Fuzz(func(_ *testing.T, data []byte) { readShortcut(data) })
}
