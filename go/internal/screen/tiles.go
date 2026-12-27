package screen

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"sync"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	jpegQuality = 80
	// sharpTiles is how many tiles may change for the change to be sent exact at
	// once, if it takes less than sharpBytes per pixel. Typed text does, photos
	// don't.
	sharpTiles = 24
	sharpBytes = 0.5
	// partRows is how many rows of tiles are encoded in one go.
	partRows = 4
	// maxCached is how many bytes of encoded parts a layer keeps for other
	// viewers of the same picture.
	maxCached = 4 << 20
)

// layer is a picture in one size, for all viewers that want this size.
type layer struct {
	*canvas
	// scaled is nil for the full size.
	scaled *scaled
	cache  map[partKey]*part
	cached int
}

func newLayer(full *canvas, width int) *layer {
	if width == full.width {
		return &layer{canvas: full, cache: map[partKey]*part{}}
	}
	small := newScaled(full, width)
	return &layer{canvas: small.canvas, scaled: small, cache: map[partKey]*part{}}
}

// quality is how a part is wanted.
type quality int

const (
	rough quality = iota
	sharp
	sharpIfSmall
)

type partKey struct {
	area    image.Rectangle
	version uint64
	wish    quality
}

// part is one rectangle of a picture on its way to being encoded, by the first
// viewer that needs it.
type part struct {
	area   image.Rectangle
	pixels []byte
	wish   quality

	once   sync.Once
	format byte
	data   []byte
	err    error
}

// part takes a copy of a rectangle. The caller holds the lock of the session.
func (l *layer) part(area image.Rectangle, wish quality, share bool) *part {
	key := partKey{area: area, wish: wish}
	l.eachTile(area, func(tile int) { key.version = max(key.version, l.version[tile]) })
	if found := l.cache[key]; found != nil {
		return found
	}
	p := &part{area: area, wish: wish, pixels: takeBuffer(area.Dx() * area.Dy() * 4)}
	l.copyArea(area, p.pixels)
	if share {
		if l.cached > maxCached {
			l.cache, l.cached = map[partKey]*part{}, 0
		}
		l.cache[key] = p
		// The real size is not known yet. A tenth is close enough.
		l.cached += len(p.pixels) / 10
	}
	return p
}

func (p *part) encode() ([]byte, error) {
	p.once.Do(func() {
		size := image.Rect(0, 0, p.area.Dx(), p.area.Dy())
		picture := &image.RGBA{Pix: p.pixels, Stride: size.Max.X * 4, Rect: size}
		if p.wish != rough {
			p.format = protocol.TilePNG
			p.data, p.err = encodePNG(picture)
		}
		if p.wish == rough || p.wish == sharpIfSmall && float64(len(p.data)) > sharpBytes*float64(size.Max.X*size.Max.Y) {
			var out bytes.Buffer
			p.format = protocol.TileJPEG
			p.err = jpeg.Encode(&out, picture, &jpeg.Options{Quality: jpegQuality})
			p.data = out.Bytes()
		}
		giveBuffer(p.pixels)
		p.pixels = nil
	})
	return p.data, p.err
}

type pngBuffers struct{ pool sync.Pool }

func (b *pngBuffers) Get() *png.EncoderBuffer {
	buffer, _ := b.pool.Get().(*png.EncoderBuffer)
	return buffer
}

func (b *pngBuffers) Put(buffer *png.EncoderBuffer) { b.pool.Put(buffer) }

var pngEncoder = png.Encoder{CompressionLevel: png.BestSpeed, BufferPool: &pngBuffers{}}

func encodePNG(picture image.Image) ([]byte, error) {
	var out bytes.Buffer
	err := pngEncoder.Encode(&out, picture)
	return out.Bytes(), err
}

// encodeParts encodes several parts side by side.
func encodeParts(parts []*part) ([]protocol.Tile, error) {
	var work sync.WaitGroup
	room := make(chan struct{}, 4)
	for _, p := range parts[1:] {
		room <- struct{}{}
		work.Go(func() {
			_, _ = p.encode()
			<-room
		})
	}
	_, _ = parts[0].encode()
	work.Wait()
	tiles := make([]protocol.Tile, 0, len(parts))
	for _, p := range parts {
		data, err := p.encode()
		if err != nil {
			return nil, err
		}
		tiles = append(tiles, protocol.Tile{
			X: uint16(p.area.Min.X), Y: uint16(p.area.Min.Y),
			Width: uint16(p.area.Dx()), Height: uint16(p.area.Dy()),
			Format: p.format, Data: data,
		})
	}
	return tiles, nil
}

var buffers sync.Pool

// takeBuffer gives a buffer with old content.
func takeBuffer(size int) []byte {
	if buffer, _ := buffers.Get().(*[]byte); buffer != nil && cap(*buffer) >= size {
		return (*buffer)[:size]
	}
	return make([]byte, size)
}

func giveBuffer(buffer []byte) { buffers.Put(&buffer) }
