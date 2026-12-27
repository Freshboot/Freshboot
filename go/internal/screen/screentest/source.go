// Package screentest is a screen that shows what Go code draws. Tests and the
// fake host use it.
package screentest

import (
	"image"
	"math"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// Source implements screen.Source.
type Source struct {
	// These are called with what viewers do, when set.
	OnInput     func(event any)
	OnSize      func(protocol.SetSize)
	OnClipboard func(string)

	mu       sync.Mutex
	listener screen.Listener
	picture  screen.Picture
}

// Listen implements screen.Source.
func (s *Source) Listen(listener screen.Listener) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.listener = listener
	if s.picture.Pixels != nil {
		listener.Size(s.picture.Width, s.picture.Height, 0)
		listener.Update(s.picture, []image.Rectangle{image.Rect(0, 0, s.picture.Width, s.picture.Height)})
	}
	return nil
}

// Show draws a picture that starts at 0, 0.
func (s *Source) Show(picture *image.RGBA) {
	s.mu.Lock()
	defer s.mu.Unlock()
	size := picture.Rect.Size()
	resized := s.picture.Width != size.X || s.picture.Height != size.Y
	if resized {
		s.picture = screen.Picture{Pixels: make([]byte, size.X*size.Y*4), Stride: size.X * 4, Width: size.X, Height: size.Y}
	}
	for at := 0; at+3 < len(s.picture.Pixels); at += 4 {
		from, to := picture.Pix[at:at+4], s.picture.Pixels[at:at+4]
		to[0], to[1], to[2] = from[2], from[1], from[0]
	}
	if s.listener == nil {
		return
	}
	if resized {
		s.listener.Size(size.X, size.Y, 0)
	}
	s.listener.Update(s.picture, []image.Rectangle{picture.Rect})
}

// Tell calls the listener with everything that is not a picture.
func (s *Source) Tell(do func(screen.Listener)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listener != nil {
		do(s.listener)
	}
}

// Input implements screen.Source.
func (s *Source) Input(event any) error {
	if s.OnInput != nil {
		s.OnInput(event)
	}
	return nil
}

// SetSize implements screen.Source.
func (s *Source) SetSize(size protocol.SetSize) error {
	if s.OnSize != nil {
		s.OnSize(size)
	}
	return nil
}

// SetClipboard implements screen.Source.
func (s *Source) SetClipboard(text string) error {
	if s.OnClipboard != nil {
		s.OnClipboard(text)
	}
	return nil
}

// Close implements screen.Source.
func (s *Source) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.listener = nil
	return nil
}

// Clip is one picture of a film: soft colors that flow, a hard edge that moves
// and some grain.
func Clip(number int, size image.Point) *image.RGBA {
	out := image.NewRGBA(image.Rectangle{Max: size})
	time := float64(number) / 30
	columns := make([]float64, size.X)
	for x := range columns {
		columns[x] = math.Sin(float64(x)/90+time*2) * 60
	}
	grain := uint32(number)*2654435761 + 1
	box := image.Rect(0, 0, size.X/6, size.Y/6).Add(image.Pt(number*7%size.X, size.Y/2+int(math.Sin(time)*float64(size.Y)/4)))
	for y := range size.Y {
		row := math.Cos(float64(y)/70+time) * 60
		for x, column := range columns {
			grain ^= grain << 13
			grain ^= grain >> 17
			grain ^= grain << 5
			noise := byte(grain & 7)
			at := out.Pix[out.PixOffset(x, y):][:4]
			at[0], at[1], at[2], at[3] = byte(120+column)+noise, byte(120+row)+noise, byte(120+(column+row)/2)+noise, 0xff
			if image.Pt(x, y).In(box) {
				at[0], at[1], at[2] = 0xff, 0xc1, 0x07
			}
		}
	}
	return out
}

// Tone is a 440 Hz tone that starts at a time of the clock.
func Tone(at, length time.Duration) []int16 {
	samples := make([]int16, 0, 2*int(length*48/time.Millisecond))
	for i := range cap(samples) / 2 {
		value := int16(8000 * math.Sin(2*math.Pi*440*(at.Seconds()+float64(i)/48000)))
		samples = append(samples, value, value)
	}
	return samples
}
