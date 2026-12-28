package host

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"slices"
	"strings"
	"time"

	"golang.org/x/image/draw"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// A screen is still when nothing large changed for stillFor. A wait looks at
	// least settleTime, so what was just asked for can start to show.
	stillFor   = 800 * time.Millisecond
	settleTime = 700 * time.Millisecond
	// windowEvery is the pause between two looks for a window.
	windowEvery = 300 * time.Millisecond
)

// Look implements Backend: the screen as a small picture that is not kept.
func (h *Host) Look(_ context.Context, params protocol.LookParams) (protocol.LookResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.LookResult, error) {
		picture, err := r.session.Picture(ctx)
		if err != nil {
			return protocol.LookResult{}, err
		}
		return look(picture, params.MaxEdge)
	})
}

// look scales a picture down and encodes it small enough for one message.
func look(picture *image.RGBA, maxEdge int) (protocol.LookResult, error) {
	size := picture.Bounds().Size()
	result := protocol.LookResult{Width: size.X, Height: size.Y, ImageWidth: size.X, ImageHeight: size.Y, Type: "image/png"}
	var shown image.Image = picture
	if long := max(size.X, size.Y); maxEdge > 0 && long > maxEdge {
		result.ImageWidth = max(1, (size.X*maxEdge+long/2)/long)
		result.ImageHeight = max(1, (size.Y*maxEdge+long/2)/long)
		small := image.NewRGBA(image.Rect(0, 0, result.ImageWidth, result.ImageHeight))
		draw.CatmullRom.Scale(small, small.Rect, picture, picture.Bounds(), draw.Src, nil)
		shown = small
	}
	var out bytes.Buffer
	encoder := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := encoder.Encode(&out, shown); err != nil {
		return result, err
	}
	// Photos and films don't fit as PNG.
	for quality := 85; out.Len() > protocol.MaxLookImage && quality > 20; quality -= 30 {
		out.Reset()
		result.Type = "image/jpeg"
		if err := jpeg.Encode(&out, shown, &jpeg.Options{Quality: quality}); err != nil {
			return result, err
		}
	}
	if out.Len() > protocol.MaxLookImage {
		return result, protocol.Errorf(protocol.CodeTooLarge, "The picture of the screen is too large")
	}
	result.Image = out.Bytes()
	return result, nil
}

// Wait implements Backend.
func (h *Host) Wait(_ context.Context, params protocol.WaitParams) (protocol.WaitResult, error) {
	length := seconds(min(params.TimeoutSeconds, 120))
	return ask(h, params.Machine, length+shortTime, func(ctx context.Context, r *run) (protocol.WaitResult, error) {
		ctx, cancel := context.WithTimeout(ctx, length)
		defer cancel()
		var result protocol.WaitResult
		var err error
		switch params.Until {
		case protocol.UntilStill:
			result.Happened = r.still(ctx)
		case protocol.UntilWindow:
			result.Window, err = r.window(ctx, params.Title)
			result.Happened = result.Window != nil
		default:
			err = protocol.Errorf(protocol.CodeNotSupported, "This host does not know the wait %s", params.Until)
		}
		// The time running out is an answer, a closing machine is not.
		if r.ctx.Err() != nil {
			return result, errClosed
		}
		return result, err
	})
}

func (r *run) still(ctx context.Context) bool {
	began := time.Now()
	ticker := time.NewTicker(stillFor / 10)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
		if _, quiet := r.session.Painted(); quiet >= stillFor && time.Since(began) >= settleTime {
			return true
		}
	}
}

// window waits for a window with the title, or for a new one without a title.
func (r *run) window(ctx context.Context, title string) (*protocol.ScreenWindow, error) {
	title = strings.ToLower(title)
	var before []protocol.ScreenWindow
	for first := true; ctx.Err() == nil; first = false {
		windows, err := r.copy.Windows(ctx)
		if err != nil && ctx.Err() == nil {
			return nil, err
		}
		for _, one := range cleanScreenWindows(windows) {
			if title != "" {
				if strings.Contains(strings.ToLower(one.Title), title) || strings.Contains(strings.ToLower(one.Program), title) {
					return &one, nil
				}
			} else if !first && !slices.ContainsFunc(before, func(old protocol.ScreenWindow) bool {
				return old.Title == one.Title && old.Program == one.Program
			}) {
				return &one, nil
			}
		}
		if first {
			before = cleanScreenWindows(windows)
		}
		select {
		case <-ctx.Done():
		case <-time.After(windowEvery):
		}
	}
	return nil, nil
}

// Windows implements Backend.
func (h *Host) Windows(_ context.Context, params protocol.MachineParams) (protocol.WindowsResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.WindowsResult, error) {
		windows, err := r.copy.Windows(ctx)
		return protocol.WindowsResult{Windows: cleanScreenWindows(windows)}, err
	})
}

// cleanScreenWindows bounds what a machine says about its windows.
func cleanScreenWindows(windows []protocol.ScreenWindow) []protocol.ScreenWindow {
	clean := []protocol.ScreenWindow{}
	for _, one := range windows[:min(len(windows), protocol.MaxScreenWindows)] {
		clean = append(clean, protocol.ScreenWindow{
			Title:   line(one.Title),
			Program: line(one.Program),
			Width:   max(0, min(one.Width, 0xffff)),
			Height:  max(0, min(one.Height, 0xffff)),
		})
	}
	return clean
}

// line makes text of a machine one short line.
func line(text string) string {
	return helper.Clean(strings.Join(strings.Fields(helper.Clean(text, 4*protocol.MaxElementText)), " "), protocol.MaxElementText)
}

// Elements implements Backend.
func (h *Host) Elements(_ context.Context, params protocol.MachineParams) (protocol.ElementsResult, error) {
	return ask(h, params.Machine, shortTime, func(ctx context.Context, r *run) (protocol.ElementsResult, error) {
		found, err := r.copy.Elements(ctx)
		if errors.Is(err, helper.ErrCantTell) {
			return found, protocol.Errorf(protocol.CodeNotSupported, "This system can't tell what is on its screen as text")
		}
		if err != nil {
			return found, err
		}
		width, height := r.session.Bounds()
		return trimElements(found, image.Rect(0, 0, width, height)), nil
	})
}

// Parts that are worth a line also without a name, since they can be used.
var useful = map[string]bool{
	"button": true, "link": true, "field": true, "checkbox": true, "radio": true,
	"switch": true, "combobox": true, "slider": true, "tab": true, "menuitem": true, "item": true,
}

var plain = map[string]bool{"window": true, "text": true, "list": true, "menu": true, "image": true, "other": true}

// trimElements keeps what can be seen and is worth telling, cut to the screen.
func trimElements(found protocol.ElementsResult, screen image.Rectangle) protocol.ElementsResult {
	result := protocol.ElementsResult{
		Width: screen.Dx(), Height: screen.Dy(), Elements: []protocol.Element{}, More: found.More,
	}
	seen := map[protocol.Element]bool{}
	for _, one := range found.Elements {
		area := image.Rect(one.X, one.Y, one.X+max(0, one.Width), one.Y+max(0, one.Height)).Intersect(screen)
		if area.Dx() < 2 || area.Dy() < 2 {
			continue
		}
		if !useful[one.Role] && !plain[one.Role] {
			one.Role = "other"
		}
		one.Name, one.Value = line(one.Name), line(one.Value)
		if one.Name == "" && one.Value == "" && !useful[one.Role] {
			continue
		}
		one.X, one.Y, one.Width, one.Height = area.Min.X, area.Min.Y, area.Dx(), area.Dy()
		if seen[one] {
			continue
		}
		seen[one] = true
		if len(result.Elements) == protocol.MaxElements {
			result.More = true
			break
		}
		result.Elements = append(result.Elements, one)
	}
	return result
}
