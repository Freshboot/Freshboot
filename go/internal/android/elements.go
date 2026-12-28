//go:build linux

package android

import (
	"cmp"
	"context"
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// uiFile is where the phone writes what is on its screen. It is not where the
// files of people are, so the list of changes never has it.
const uiFile = "/data/local/tmp/freshboot-ui.xml"

// Windows implements host.Machine. A phone shows one app at a time.
func (m *machine) Windows(ctx context.Context) ([]protocol.ScreenWindow, error) {
	out, err := m.ask(ctx, focusLine)
	if err != nil {
		return nil, err
	}
	found := focused.FindStringSubmatch(out)
	if found == nil {
		return []protocol.ScreenWindow{}, nil
	}
	owner, _, _ := strings.Cut(found[1], "/")
	m.mu.Lock()
	title := cmp.Or(m.labels[owner], found[1])
	m.mu.Unlock()
	m.screen.mu.Lock()
	defer m.screen.mu.Unlock()
	return []protocol.ScreenWindow{{Title: title, Program: owner, Width: m.screen.shown.width, Height: m.screen.shown.height}}, nil
}

// Elements implements host.Machine with uiautomator, which is part of Android.
func (m *machine) Elements(ctx context.Context) (protocol.ElementsResult, error) {
	var none protocol.ElementsResult
	// It gives up on a screen that keeps moving, so it gets a second try.
	line := "rm -f " + uiFile + "; uiautomator dump " + uiFile + " >/dev/null 2>&1 || uiautomator dump " + uiFile +
		" >/dev/null 2>&1; cat " + uiFile + "; rm -f " + uiFile
	out, err := m.sure(ctx, line)
	if err != nil {
		return none, protocol.Errorf(protocol.CodeNotReady, "The phone could not read its screen. It may be moving, so try again")
	}
	return uiElements(strings.NewReader(out))
}

var bounds = regexp.MustCompile(`^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$`)

// uiElements reads what uiautomator wrote.
func uiElements(from io.Reader) (protocol.ElementsResult, error) {
	result := protocol.ElementsResult{Elements: []protocol.Element{}}
	decoder := xml.NewDecoder(from)
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return result, nil
		}
		if err != nil {
			return result, protocol.Errorf(protocol.CodeNotReady, "The phone could not read its screen. It may be moving, so try again")
		}
		node, start := token.(xml.StartElement)
		if !start || node.Name.Local != "node" {
			continue
		}
		is := map[string]string{}
		for _, attribute := range node.Attr {
			is[attribute.Name.Local] = attribute.Value
		}
		at := bounds.FindStringSubmatch(is["bounds"])
		if at == nil {
			continue
		}
		var n [4]int
		for i := range n {
			n[i], _ = strconv.Atoi(at[i+1])
		}
		// The last part of the class says what it is, like Button.
		class := is["class"][strings.LastIndexByte(is["class"], '.')+1:]
		element := protocol.Element{
			Role: role(class, is["clickable"] == "true" || is["long-clickable"] == "true", is["checkable"] == "true"),
			Name: cmp.Or(is["content-desc"], is["text"]),
			X:    n[0], Y: n[1], Width: n[2] - n[0], Height: n[3] - n[1],
			Disabled: is["enabled"] == "false",
			Focused:  is["focused"] == "true",
		}
		switch {
		case element.Role == "field":
			element.Name = cmp.Or(is["content-desc"], is["hint"])
			element.Value = is["text"]
			if is["password"] == "true" {
				element.Value = strings.Repeat("*", min(len(is["text"]), 8))
			}
		case is["checkable"] == "true" && is["checked"] == "true":
			element.Value = "on"
		case is["checkable"] == "true":
			element.Value = "off"
		}
		if element.Name == "" && (element.Role == "button" || element.Role == "item") {
			// A button with only a picture is often known by its id.
			_, element.Name, _ = strings.Cut(is["resource-id"], ":id/")
		}
		if len(result.Elements) == 4*protocol.MaxElements {
			result.More = true
			return result, nil
		}
		result.Elements = append(result.Elements, element)
	}
}

func role(class string, clickable, checkable bool) string {
	switch {
	case strings.HasSuffix(class, "EditText"):
		return "field"
	case strings.HasSuffix(class, "Switch") || class == "ToggleButton":
		return "switch"
	case class == "CheckBox":
		return "checkbox"
	case class == "RadioButton":
		return "radio"
	case class == "SeekBar":
		return "slider"
	case class == "Spinner":
		return "combobox"
	case strings.HasSuffix(class, "Button"):
		return "button"
	case checkable:
		return "checkbox"
	case clickable:
		return "item"
	case strings.HasSuffix(class, "TextView"):
		return "text"
	case strings.HasSuffix(class, "ImageView"):
		return "image"
	}
	return "other"
}
