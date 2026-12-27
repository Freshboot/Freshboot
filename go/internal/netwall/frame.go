package netwall

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"sync"

	"gvisor.dev/gvisor/pkg/tcpip/header"
)

const (
	// QEMU puts the length of each frame in front of it.
	prefixSize = 4
	// QEMU's own limit for a frame (NET_BUFSIZE). More means the stream is broken.
	maxStreamFrame = 4096 + 65536

	mtu          = 1500
	maxFrameSize = header.EthernetMinimumSize + mtu
)

// frame is one Ethernet frame with its length in front, the way QEMU wants it.
type frame struct {
	data [prefixSize + maxFrameSize]byte
	size int
}

var framePool = sync.Pool{New: func() any { return new(frame) }}

// newFrame gives a frame of this size, at most maxFrameSize. Its content is
// whatever was there before.
func newFrame(size int) *frame {
	f := framePool.Get().(*frame)
	f.size = size
	binary.BigEndian.PutUint32(f.data[:prefixSize], uint32(size))
	return f
}

func (f *frame) free() { framePool.Put(f) }

func (f *frame) ethernet() []byte { return f.data[prefixSize : prefixSize+f.size] }
func (f *frame) stream() []byte   { return f.data[:prefixSize+f.size] }

// readFrame reads the next frame. Frames that can't be real are skipped. An
// error means the stream is over or broken.
func readFrame(r *bufio.Reader) (*frame, error) {
	for {
		var prefix [prefixSize]byte
		if _, err := io.ReadFull(r, prefix[:]); err != nil {
			return nil, err
		}
		size := binary.BigEndian.Uint32(prefix[:])
		if size > maxStreamFrame {
			return nil, fmt.Errorf("a frame of %d bytes is too long", size)
		}
		if size < header.EthernetMinimumSize || size > maxFrameSize {
			if _, err := r.Discard(int(size)); err != nil {
				return nil, err
			}
			continue
		}
		f := newFrame(int(size))
		if _, err := io.ReadFull(r, f.ethernet()); err != nil {
			f.free()
			return nil, err
		}
		return f, nil
	}
}
