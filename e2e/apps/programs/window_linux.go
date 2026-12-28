package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
)

const traceback = "crash"

// x11 has only what one empty window needs, in the words of the X11 protocol.
type x11 struct {
	net.Conn
	in *bufio.Reader
}

// show opens a window and stays until it is closed.
func show(title string) {
	number, _, _ := strings.Cut(strings.TrimPrefix(os.Getenv("DISPLAY"), ":"), ".")
	conn, err := net.Dial("unix", "/tmp/.X11-unix/X"+number)
	check(err)
	x := x11{conn, bufio.NewReader(conn)}
	name, secret := cookie()
	x.send(binary.LittleEndian.AppendUint16([]byte{'l', 0, 11, 0, 0, 0}, uint16(len(name))),
		short(len(secret)), short(0), padded(name), padded(secret))
	head := x.read(8)
	setup := x.read(4 * int(binary.LittleEndian.Uint16(head[6:])))
	if head[0] != 1 {
		check(fmt.Errorf("the display said no: %q", setup))
	}
	window := binary.LittleEndian.Uint32(setup[4:])
	vendor := int(binary.LittleEndian.Uint16(setup[16:]))
	screen := 32 + (vendor+3)/4*4 + 8*int(setup[21])
	root := binary.LittleEndian.Uint32(setup[screen:])
	const white = 0xFFFFFF
	x.request(1, 0, long(window), long(root), short(200), short(200), short(480), short(320), short(0), short(1), long(0), long(2), long(white))
	const wmName, wmClass, text = 39, 67, 31
	x.property(window, wmName, text, title)
	x.property(window, wmClass, text, "freshboot-demo\x00Freshboot-demo\x00")
	// Toolkits say whose window it is, so this does too.
	x.request(16, 0, short(len("_NET_WM_PID")), short(0), padded("_NET_WM_PID"))
	reply := x.read(32)
	const cardinal = 6
	x.request(18, 0, long(window), reply[8:12], long(cardinal), []byte{32, 0, 0, 0}, long(1), long(uint32(os.Getpid())))
	x.request(8, 0, long(window))
	_, _ = io.Copy(io.Discard, x.in)
}

func (x x11) property(window, name, kind uint32, value string) {
	x.request(18, 0, long(window), long(name), long(kind), []byte{8, 0, 0, 0}, long(uint32(len(value))), padded(value))
}

func (x x11) request(code, detail byte, parts ...[]byte) {
	size := 1
	for _, part := range parts {
		size += len(part)
	}
	x.send(append([][]byte{{code, detail}, short(1 + size/4)}, parts...)...)
}

func (x x11) send(parts ...[]byte) {
	var all []byte
	for _, part := range parts {
		all = append(all, part...)
	}
	_, err := x.Write(all)
	check(err)
}

func (x x11) read(size int) []byte {
	data := make([]byte, size)
	_, err := io.ReadFull(x.in, data)
	check(err)
	return data
}

func short(n int) []byte   { return binary.LittleEndian.AppendUint16(nil, uint16(n)) }
func long(n uint32) []byte { return binary.LittleEndian.AppendUint32(nil, n) }

func padded(text string) []byte { return append([]byte(text), make([]byte, (4-len(text)%4)%4)...) }

// cookie is what the display asks for, from the file every X11 program reads.
func cookie() (name, secret string) {
	path := os.Getenv("XAUTHORITY")
	if path == "" {
		path = os.Getenv("HOME") + "/.Xauthority"
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", ""
	}
	field := func() string {
		if len(data) < 2 {
			return ""
		}
		size := min(int(binary.BigEndian.Uint16(data)), len(data)-2)
		value := string(data[2 : 2+size])
		data = data[2+size:]
		return value
	}
	for len(data) > 2 {
		data = data[2:] // The family of the address.
		_, _ = field(), field()
		if name, secret = field(), field(); name == "MIT-MAGIC-COOKIE-1" {
			return name, secret
		}
	}
	return "", ""
}
