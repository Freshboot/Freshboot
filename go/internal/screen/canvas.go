package screen

import (
	"encoding/binary"
	"image"
	"time"
)

// tileSize is the side of the squares changes are tracked in.
const tileSize = 64

// canvas is a copy of a picture that knows what changed when. It has red,
// green, blue and a full alpha, the way Go's encoders and ffmpeg want it.
type canvas struct {
	width, height int
	cols, rows    int
	pixels        []byte
	// version has the change that last touched each tile, and changed the time
	// of it. 0 means nothing was drawn yet.
	version []uint64
	changed []time.Duration
}

func newCanvas(width, height int) *canvas {
	cols, rows := (width+tileSize-1)/tileSize, (height+tileSize-1)/tileSize
	return &canvas{
		width: width, height: height, cols: cols, rows: rows,
		pixels:  make([]byte, width*height*4),
		version: make([]uint64, cols*rows),
		changed: make([]time.Duration, cols*rows),
	}
}

func (c *canvas) bounds() image.Rectangle { return image.Rect(0, 0, c.width, c.height) }

func (c *canvas) tile(at int) image.Rectangle {
	x, y := at%c.cols*tileSize, at/c.cols*tileSize
	return image.Rect(x, y, x+tileSize, y+tileSize).Intersect(c.bounds())
}

// eachTile calls do with every tile that touches the area.
func (c *canvas) eachTile(area image.Rectangle, do func(tile int)) {
	area = area.Intersect(c.bounds())
	if area.Empty() {
		return
	}
	for y := area.Min.Y / tileSize; y <= (area.Max.Y-1)/tileSize; y++ {
		for x := area.Min.X / tileSize; x <= (area.Max.X-1)/tileSize; x++ {
			do(y*c.cols + x)
		}
	}
}

// update takes over what is different in the given areas and says how many
// pixels are in the tiles that changed.
func (c *canvas) update(from Picture, areas []image.Rectangle, version uint64, now time.Duration) (changed int) {
	seen := make([]bool, len(c.version))
	for _, area := range areas {
		c.eachTile(area, func(tile int) {
			if seen[tile] {
				return
			}
			seen[tile] = true
			at := c.tile(tile)
			if c.take(from, at) || c.version[tile] == 0 {
				c.version[tile], c.changed[tile] = version, now
				changed += at.Dx() * at.Dy()
			}
		})
	}
	return changed
}

// take copies one area and says if anything was different.
func (c *canvas) take(from Picture, area image.Rectangle) bool {
	var different uint64
	length := area.Dx() * 4
	if from.RedFirst {
		for y := area.Min.Y; y < area.Max.Y; y++ {
			in := from.Pixels[y*from.Stride+area.Min.X*4:][:length]
			out := c.pixels[(y*c.width+area.Min.X)*4:][:length]
			for ; len(in) >= 4 && len(out) >= 4; in, out = in[4:], out[4:] {
				value := binary.LittleEndian.Uint32(in) | 0xff000000
				different |= uint64(value ^ binary.LittleEndian.Uint32(out))
				binary.LittleEndian.PutUint32(out, value)
			}
		}
		return different != 0
	}
	for y := area.Min.Y; y < area.Max.Y; y++ {
		in := from.Pixels[y*from.Stride+area.Min.X*4:][:length]
		out := c.pixels[(y*c.width+area.Min.X)*4:][:length]
		for len(in) >= 8 && len(out) >= 8 {
			value := binary.LittleEndian.Uint64(in)
			value = value&0x0000ff000000ff00 | value>>16&0x000000ff000000ff |
				value<<16&0x00ff000000ff0000 | 0xff000000ff000000
			different |= value ^ binary.LittleEndian.Uint64(out)
			binary.LittleEndian.PutUint64(out, value)
			in, out = in[8:], out[8:]
		}
		if len(in) >= 4 && len(out) >= 4 {
			value := binary.LittleEndian.Uint32(in)
			value = value&0xff00 | value>>16&0xff | value<<16&0xff0000 | 0xff000000
			different |= uint64(value ^ binary.LittleEndian.Uint32(out))
			binary.LittleEndian.PutUint32(out, value)
		}
	}
	return different != 0
}

// copyArea copies an area into a buffer without gaps.
func (c *canvas) copyArea(area image.Rectangle, into []byte) {
	for y := area.Min.Y; y < area.Max.Y; y++ {
		from := (y*c.width + area.Min.X) * 4
		into = into[copy(into, c.pixels[from:from+area.Dx()*4]):]
	}
}

// scaled is a smaller copy of a canvas, for the wall.
type scaled struct {
	*canvas
	from *canvas
	upTo uint64
}

func newScaled(from *canvas, width int) *scaled {
	height := max(1, (from.height*width+from.width/2)/from.width)
	return &scaled{canvas: newCanvas(width, height), from: from}
}

// sync brings the copy up to date with everything up to a version.
func (s *scaled) sync(version uint64) {
	if s.upTo == version {
		return
	}
	stale := make([]bool, len(s.version))
	for tile, at := range s.from.version {
		if at <= s.upTo {
			continue
		}
		area := s.from.tile(tile)
		s.eachTile(image.Rect(
			area.Min.X*s.width/s.from.width-1, area.Min.Y*s.height/s.from.height-1,
			area.Max.X*s.width/s.from.width+1, area.Max.Y*s.height/s.from.height+1,
		), func(small int) {
			stale[small] = true
			s.version[small] = max(s.version[small], at)
			s.changed[small] = max(s.changed[small], s.from.changed[tile])
		})
	}
	for tile, is := range stale {
		if is {
			s.shrink(s.tile(tile))
		}
	}
	s.upTo = version
}

// shrink draws an area again. Each pixel is the average of what it stands for,
// so drawing it in parts gives the same as drawing it at once.
func (s *scaled) shrink(area image.Rectangle) {
	from := s.from
	for y := area.Min.Y; y < area.Max.Y; y++ {
		top := y * from.height / s.height
		bottom := max(top+1, (y+1)*from.height/s.height)
		for x := area.Min.X; x < area.Max.X; x++ {
			left := x * from.width / s.width
			right := max(left+1, (x+1)*from.width/s.width)
			var red, green, blue uint32
			for row := top; row < bottom; row++ {
				line := from.pixels[(row*from.width+left)*4 : (row*from.width+right)*4]
				for ; len(line) >= 4; line = line[4:] {
					red += uint32(line[0])
					green += uint32(line[1])
					blue += uint32(line[2])
				}
			}
			count := uint32((bottom - top) * (right - left))
			out := s.pixels[(y*s.width+x)*4:][:4]
			out[0], out[1], out[2], out[3] = byte(red/count), byte(green/count), byte(blue/count), 0xff
		}
	}
}

// join turns tiles into as few rectangles as is easy, at most maxRows tiles
// high so several can be encoded side by side.
func (c *canvas) join(tiles []int, maxRows int) []image.Rectangle {
	var out []image.Rectangle
	for at := 0; at < len(tiles); {
		end := at + 1
		for end < len(tiles) && tiles[end] == tiles[end-1]+1 && tiles[end]%c.cols != 0 {
			end++
		}
		run := c.tile(tiles[at]).Union(c.tile(tiles[end-1]))
		at = end
		joined := false
		for i := range out {
			above := &out[i]
			if above.Max.Y == run.Min.Y && above.Min.X == run.Min.X && above.Max.X == run.Max.X && above.Dy() < maxRows*tileSize {
				above.Max.Y, joined = run.Max.Y, true
				break
			}
		}
		if !joined {
			out = append(out, run)
		}
	}
	return out
}

// even gives the whole picture with even sides, as an encoder wants it. The last
// column and row are doubled when needed.
func (c *canvas) even(into []byte) []byte {
	width, height := even(c.width), even(c.height)
	if len(into) != width*height*4 {
		into = make([]byte, width*height*4)
	}
	if width == c.width && height == c.height {
		copy(into, c.pixels)
		return into
	}
	for y := range height {
		line := c.pixels[min(y, c.height-1)*c.width*4:][:c.width*4]
		out := into[y*width*4:][:width*4]
		if copy(out, line); width > c.width {
			copy(out[c.width*4:], line[len(line)-4:])
		}
	}
	return into
}
