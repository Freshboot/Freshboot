package guest

import (
	"errors"
	"os/user"
	"strconv"
	"sync"
	"time"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/xproto"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// x11 asks the X server and reads what every window manager writes there
// (EWMH).
type x11 struct{}

// xSession is one connection to the X server.
type xSession struct {
	*xgb.Conn
	root xproto.Window

	mu    sync.Mutex
	atoms map[string]xproto.Atom
}

var openX struct {
	sync.Mutex
	session *xSession
}

// connectX gives the connection for questions. It is kept, because a new one
// for each look would show up in the X server all the time.
func connectX() (*xSession, error) {
	openX.Lock()
	defer openX.Unlock()
	if x := openX.session; x != nil {
		if _, err := xproto.GetInputFocus(x.Conn).Reply(); err == nil {
			return x, nil
		}
		x.Close()
		openX.session = nil
	}
	x, err := newX()
	openX.session = x
	return x, err
}

func newX() (*xSession, error) {
	xgb.Logger.SetOutput(discard{})
	conn, err := xgb.NewConn()
	if err != nil {
		return nil, err
	}
	x := &xSession{Conn: conn, atoms: map[string]xproto.Atom{}}
	x.root = xproto.Setup(conn).DefaultScreen(conn).Root
	return x, nil
}

type discard struct{}

func (discard) Write(data []byte) (int, error) { return len(data), nil }

func (x *xSession) atom(name string) xproto.Atom {
	x.mu.Lock()
	defer x.mu.Unlock()
	if atom, ok := x.atoms[name]; ok {
		return atom
	}
	reply, err := xproto.InternAtom(x.Conn, false, uint16(len(name)), name).Reply()
	if err != nil {
		return 0
	}
	x.atoms[name] = reply.Atom
	return reply.Atom
}

// property reads at most 64 KiB, enough for titles and lists.
func (x *xSession) property(window xproto.Window, name string) []byte {
	reply, err := xproto.GetProperty(x.Conn, false, window, x.atom(name), xproto.GetPropertyTypeAny, 0, 16<<10).Reply()
	if err != nil {
		return nil
	}
	return reply.Value
}

func (x *xSession) numbers(window xproto.Window, name string) []uint32 {
	value := x.property(window, name)
	numbers := make([]uint32, len(value)/4)
	for i := range numbers {
		numbers[i] = xgb.Get32(value[4*i:])
	}
	return numbers
}

func (x *xSession) has(window xproto.Window, property, atom string) bool {
	wanted := uint32(x.atom(atom))
	for _, one := range x.numbers(window, property) {
		if one == wanted {
			return true
		}
	}
	return false
}

func (x11) windows() ([]helper.Window, error) {
	x, err := connectX()
	if err != nil {
		return nil, helper.ErrCantTell
	}
	if len(x.numbers(x.root, "_NET_SUPPORTING_WM_CHECK")) == 0 {
		return nil, helper.ErrCantTell // Nobody keeps a list.
	}
	windows := []helper.Window{}
	for _, id := range x.numbers(x.root, "_NET_CLIENT_LIST") {
		window := xproto.Window(id)
		if x.has(window, "_NET_WM_WINDOW_TYPE", "_NET_WM_WINDOW_TYPE_DESKTOP") ||
			x.has(window, "_NET_WM_WINDOW_TYPE", "_NET_WM_WINDOW_TYPE_DOCK") {
			continue
		}
		size, err := xproto.GetGeometry(x.Conn, xproto.Drawable(window)).Reply()
		if err != nil {
			continue // It is gone by now.
		}
		attributes, err := xproto.GetWindowAttributes(x.Conn, window).Reply()
		if err != nil {
			continue
		}
		title := x.property(window, "_NET_WM_NAME")
		if len(title) == 0 {
			title = x.property(window, "WM_NAME")
		}
		one := helper.Window{
			ID: strconv.FormatUint(uint64(id), 16), Title: string(title),
			Width: int(size.Width), Height: int(size.Height),
			Visible: attributes.MapState == xproto.MapStateViewable && !x.has(window, "_NET_WM_STATE", "_NET_WM_STATE_HIDDEN"),
		}
		if process := x.numbers(window, "_NET_WM_PID"); len(process) == 1 {
			one.Process = int(process[0])
		}
		windows = append(windows, one)
	}
	return windows, nil
}

// letUserIn allows this person by name. The key that programs use otherwise is
// stored under the computer name, and that changes in every copy.
func (x *xSession) letUserIn() {
	person, err := user.Current()
	if err != nil {
		return
	}
	const serverInterpreted = 5
	entry := "localuser\x00" + person.Username
	xproto.ChangeHosts(x.Conn, xproto.HostModeInsert, serverInterpreted, uint16(len(entry)), []byte(entry))
}

// xClipboard owns the clipboard with a connection of its own. On X11 the text
// stays with the program that copied it, so this lives until somebody else
// copies something.
var xClipboard struct {
	sync.Mutex
	owner *xSession
}

var errClipboard = errors.New("the clipboard does not answer")

func (x *xSession) window() (xproto.Window, error) {
	window, err := xproto.NewWindowId(x.Conn)
	if err != nil {
		return 0, err
	}
	return window, xproto.CreateWindowChecked(x.Conn, 0, window, x.root, 0, 0, 1, 1, 0,
		xproto.WindowClassInputOnly, 0, xproto.CwEventMask, []uint32{xproto.EventMaskPropertyChange}).Check()
}

func (x11) setClipboard(text string) error {
	x, err := newX()
	if err != nil {
		return err
	}
	window, err := x.window()
	if err != nil {
		x.Close()
		return err
	}
	selection := x.atom("CLIPBOARD")
	xproto.SetSelectionOwner(x.Conn, window, selection, xproto.TimeCurrentTime)
	if reply, err := xproto.GetSelectionOwner(x.Conn, selection).Reply(); err != nil || reply.Owner != window {
		x.Close()
		return errClipboard
	}
	go x.serveClipboard([]byte(text))
	xClipboard.Lock()
	defer xClipboard.Unlock()
	if xClipboard.owner != nil {
		xClipboard.owner.Close()
	}
	xClipboard.owner = x
	return nil
}

// serveClipboard gives the text to everyone who pastes.
func (x *xSession) serveClipboard(text []byte) {
	// Larger texts go in pieces, see INCR in the ICCCM.
	const piece = 128 << 10
	type transfer struct {
		window   xproto.Window
		property xproto.Atom
	}
	running := map[transfer][]byte{}
	texts := map[xproto.Atom]bool{
		x.atom("UTF8_STRING"): true, x.atom("text/plain;charset=utf-8"): true, xproto.AtomString: true,
	}
	for {
		event, problem := x.WaitForEvent()
		if event == nil && problem == nil {
			return
		}
		switch event := event.(type) {
		case xproto.SelectionClearEvent:
			x.Close()
			return
		case xproto.PropertyNotifyEvent:
			to := transfer{event.Window, event.Atom}
			rest, ok := running[to]
			if !ok || event.State != xproto.PropertyDelete {
				continue
			}
			next := rest[:min(len(rest), piece)]
			xproto.ChangeProperty(x.Conn, xproto.PropModeReplace, to.window, to.property,
				x.atom("UTF8_STRING"), 8, uint32(len(next)), next)
			if len(next) == 0 {
				delete(running, to)
			} else {
				running[to] = rest[len(next):]
			}
		case xproto.SelectionRequestEvent:
			property := event.Property
			if property == 0 {
				property = event.Target
			}
			switch {
			case event.Target == x.atom("TARGETS"):
				var list []byte
				for target := range texts {
					list = append(list, 0, 0, 0, 0)
					xgb.Put32(list[len(list)-4:], uint32(target))
				}
				xproto.ChangeProperty(x.Conn, xproto.PropModeReplace, event.Requestor, property,
					xproto.AtomAtom, 32, uint32(len(list)/4), list)
			case texts[event.Target] && len(text) <= piece:
				xproto.ChangeProperty(x.Conn, xproto.PropModeReplace, event.Requestor, property,
					event.Target, 8, uint32(len(text)), text)
			case texts[event.Target] && len(running) < 16:
				xproto.ChangeWindowAttributes(x.Conn, event.Requestor, xproto.CwEventMask,
					[]uint32{xproto.EventMaskPropertyChange})
				size := make([]byte, 4)
				xgb.Put32(size, uint32(len(text)))
				xproto.ChangeProperty(x.Conn, xproto.PropModeReplace, event.Requestor, property,
					x.atom("INCR"), 32, 1, size)
				running[transfer{event.Requestor, property}] = text
			default:
				property = 0
			}
			answer := xproto.SelectionNotifyEvent{
				Time: event.Time, Requestor: event.Requestor, Selection: event.Selection,
				Target: event.Target, Property: property,
			}
			xproto.SendEvent(x.Conn, false, event.Requestor, 0, string(answer.Bytes()))
		}
	}
}

func (x11) clipboard() (string, error) {
	x, err := newX()
	if err != nil {
		return "", err
	}
	defer x.Close()
	window, err := x.window()
	if err != nil {
		return "", err
	}
	selection, property := x.atom("CLIPBOARD"), x.atom("FRESHBOOT")
	owner, err := xproto.GetSelectionOwner(x.Conn, selection).Reply()
	if err != nil {
		return "", err
	}
	if owner.Owner == 0 {
		return "", nil // Nobody copied anything.
	}
	timeout := time.AfterFunc(5*time.Second, x.Close)
	defer timeout.Stop()
	xproto.ConvertSelection(x.Conn, window, selection, x.atom("UTF8_STRING"), property, xproto.TimeCurrentTime)

	var text []byte
	pieces := false
	for {
		event, problem := x.WaitForEvent()
		if event == nil && problem == nil {
			return "", errClipboard
		}
		switch event := event.(type) {
		case xproto.SelectionNotifyEvent:
			if event.Property == 0 {
				return "", nil // There is something, but not text.
			}
		case xproto.PropertyNotifyEvent:
			if !pieces || event.Atom != property || event.State != xproto.PropertyNewValue {
				continue
			}
		default:
			continue
		}
		reply, err := xproto.GetProperty(x.Conn, true, window, property, xproto.GetPropertyTypeAny,
			0, helper.MaxClipboard/4+1).Reply()
		if err != nil {
			return "", err
		}
		if reply.Type == x.atom("INCR") {
			pieces = true
			continue
		}
		text = append(text, reply.Value...)
		if !pieces || len(reply.Value) == 0 || len(text) > helper.MaxClipboard {
			return string(text), nil
		}
	}
}

// setScreenSize adds a mode when the display does not have it.
func (x11) setScreenSize(size protocol.Display) error {
	x, err := connectX()
	if err != nil {
		return err
	}
	if err := randr.Init(x.Conn); err != nil {
		return err
	}
	screen, err := randr.GetScreenResources(x.Conn, x.root).Reply()
	if err != nil {
		return err
	}
	for _, output := range screen.Outputs {
		info, err := randr.GetOutputInfo(x.Conn, output, screen.ConfigTimestamp).Reply()
		if err != nil || info.Connection != randr.ConnectionConnected || info.Crtc == 0 {
			continue
		}
		mode := randr.Mode(0)
		for _, one := range screen.Modes {
			if int(one.Width) == size.Width && int(one.Height) == size.Height {
				mode = randr.Mode(one.Id)
			}
		}
		if mode == 0 {
			if mode, err = x.newMode(size); err != nil {
				return err
			}
		}
		known := false
		for _, one := range info.Modes {
			known = known || one == mode
		}
		if !known {
			if err := randr.AddOutputModeChecked(x.Conn, output, mode).Check(); err != nil {
				return err
			}
		}
		return x.useMode(info.Crtc, output, mode, size)
	}
	return errors.New("there is no screen")
}

func (x *xSession) newMode(size protocol.Display) (randr.Mode, error) {
	width, height := uint16(size.Width), uint16(size.Height)
	name := strconv.Itoa(size.Width) + "x" + strconv.Itoa(size.Height) + "_freshboot"
	// The times only matter to a real monitor. These give 60 pictures a second.
	mode := randr.ModeInfo{
		Width: width, Height: height, NameLen: uint16(len(name)),
		HsyncStart: width + 48, HsyncEnd: width + 80, Htotal: width + 160,
		VsyncStart: height + 3, VsyncEnd: height + 8, Vtotal: height + 30,
	}
	mode.DotClock = uint32(mode.Htotal) * uint32(mode.Vtotal) * 60
	reply, err := randr.CreateMode(x.Conn, x.root, mode, name).Reply()
	if err != nil {
		return 0, err
	}
	return reply.Mode, nil
}

func (x *xSession) useMode(crtc randr.Crtc, output randr.Output, mode randr.Mode, size protocol.Display) error {
	// The screen has to be large enough for both sizes while they change.
	grow := func(width, height uint16) error {
		return randr.SetScreenSizeChecked(x.Conn, x.root, width, height,
			uint32(width)*254/960, uint32(height)*254/960).Check()
	}
	now, err := xproto.GetGeometry(x.Conn, xproto.Drawable(x.root)).Reply()
	if err != nil {
		return err
	}
	width, height := uint16(size.Width), uint16(size.Height)
	if err := grow(max(now.Width, width), max(now.Height, height)); err != nil {
		return err
	}
	reply, err := randr.SetCrtcConfig(x.Conn, crtc, xproto.TimeCurrentTime, xproto.TimeCurrentTime,
		0, 0, mode, randr.RotationRotate0, []randr.Output{output}).Reply()
	if err != nil {
		return err
	}
	if reply.Status != randr.SetConfigSuccess {
		return errors.New("the display refused this size")
	}
	return grow(width, height)
}
