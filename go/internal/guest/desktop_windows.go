package guest

import (
	"cmp"
	"errors"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func sessionStart() {}

// newIdentity tells running programs about the new name and time zone. The
// taskbar and the start menu read their environment again, so apps started
// there get the right COMPUTERNAME.
func newIdentity() {
	const everyone, settingChange, timeChange, abortIfHung = 0xFFFF, 0x001A, 0x001E, 0x0002
	_, _, _ = procSendMessageTimeout.Call(everyone, settingChange, 0, pointer(wide("Environment")), abortIfHung, 200, 0)
	_, _, _ = procSendMessageTimeout.Call(everyone, timeChange, 0, 0, abortIfHung, 200, 0)
}

func personFolder(folder string) (string, error) {
	id := windows.FOLDERID_Desktop
	if folder == protocol.FolderDownloads {
		id = windows.FOLDERID_Downloads
	}
	return windows.KnownFolderPath(id, windows.KF_FLAG_CREATE)
}

// found collects the answers of EnumWindows. Windows only allows a limited
// number of callbacks in the life of a program, so each is made once.
var found struct {
	sync.Mutex
	windows []windows.HWND
}

var collectWindow = sync.OnceValue(func() uintptr {
	return syscall.NewCallback(func(window windows.HWND, _ uintptr) uintptr {
		found.windows = append(found.windows, window)
		return 1
	})
})

func enumerate(list func(callback uintptr) error) ([]windows.HWND, error) {
	found.Lock()
	defer found.Unlock()
	found.windows = nil
	err := list(collectWindow())
	return found.windows, err
}

func listWindows() ([]helper.Window, error) {
	all, err := enumerate(func(callback uintptr) error { return windows.EnumWindows(callback, nil) })
	if err != nil {
		return nil, err
	}
	list := []helper.Window{}
	// The list goes from the front to the back. What is behind the desktop can't
	// be seen, and that is where a window goes that may not come to the front.
	behind := false
	listed := map[windows.HWND]int{}
	owners := []windows.HWND{}
	for _, window := range all {
		// Every program has many windows that were never meant to be seen.
		if !windows.IsWindowVisible(window) || isCloaked(window) {
			continue
		}
		class := className(window)
		switch class {
		case "Progman", "WorkerW":
			behind = true
			continue
		case "Shell_TrayWnd", "Shell_SecondaryTrayWnd":
			continue
		}
		var area struct{ left, top, right, bottom int32 }
		if _, err := ask(procGetWindowRect, uintptr(window), pointer(&area)); err != nil {
			continue // It is gone by now.
		}
		width, height := int(area.right-area.left), int(area.bottom-area.top)
		if width <= 0 || height <= 0 {
			continue
		}
		title := make([]uint16, 1024)
		_, _, _ = procGetWindowText.Call(uintptr(window), pointer(&title[0]), uintptr(len(title)))
		small, _, _ := procIsIconic.Call(uintptr(window))
		id := windowProcess(window)
		message := ""
		if class == "#32770" {
			message = messageIn(window)
		}
		owner, _, _ := procGetWindow.Call(uintptr(window), 4) // GW_OWNER
		listed[window] = len(list)
		owners = append(owners, windows.HWND(owner))
		list = append(list, helper.Window{
			Class: class, Message: message,
			ID:    strconv.FormatUint(uint64(window), 16),
			Title: helper.Clean(windows.UTF16ToString(title), 1000), Program: programName(int(id)), Process: int(id),
			Width: width, Height: height, Visible: small == 0 && !behind,
		})
	}
	for i, owner := range owners {
		at, found := listed[owner]
		// Some programs own their windows with one nobody can see.
		list[i].Owned = found && list[at].Visible
	}
	return list, nil
}

// isCloaked is true for windows that count as visible but are not shown, like
// store apps that wait in the background.
func isCloaked(window windows.HWND) bool {
	cloaked := uint32(0)
	err := windows.DwmGetWindowAttribute(window, windows.DWMWA_CLOAKED, unsafe.Pointer(&cloaked), 4)
	return err == nil && cloaked != 0
}

func className(window windows.HWND) string {
	name := make([]uint16, 256)
	if _, err := windows.GetClassName(window, &name[0], int32(len(name))); err != nil {
		return ""
	}
	return windows.UTF16ToString(name)
}

// windowProcess looks inside the frame of store apps, which belongs to Windows.
func windowProcess(window windows.HWND) uint32 {
	var id uint32
	_, _ = windows.GetWindowThreadProcessId(window, &id)
	if className(window) != "ApplicationFrameWindow" {
		return id
	}
	children, _ := enumerate(func(callback uintptr) error {
		windows.EnumChildWindows(window, callback, nil)
		return nil
	})
	for _, child := range children {
		if className(child) == "Windows.UI.Core.CoreWindow" {
			_, _ = windows.GetWindowThreadProcessId(child, &id)
		}
	}
	return id
}

// messageIn gives the text of a message box, and nothing for every other
// dialog. A message box only has an icon, a text and buttons. The newer kind
// draws everything itself, so its text can't be read.
func messageIn(window windows.HWND) string {
	children, _ := enumerate(func(callback uintptr) error {
		windows.EnumChildWindows(window, callback, nil)
		return nil
	})
	text, buttons, drawn, strange := "", 0, false, false
	for _, child := range children {
		switch className(child) {
		case "Static":
			text = strings.TrimSpace(text + " " + controlText(child))
		case "Button":
			// The ids of OK, Cancel, Yes and so on.
			if id, _, _ := procGetDlgCtrlID.Call(uintptr(child)); id < 1 || id > 11 {
				strange = true
			}
			buttons++
		case "DirectUIHWND":
			drawn = true
		case "CtrlNotifySink", "ScrollBar", "SysLink":
			// These are in every newer kind of message, mostly hidden. The dialogs
			// for files have more next to them.
		default:
			return ""
		}
	}
	if drawn {
		// The newer kind draws its text itself, and nobody can read it.
		if strings.Contains(programName(int(windowProcess(window))), "explorer") {
			return ""
		}
		return " "
	}
	if buttons == 0 || buttons > 4 || strange {
		return ""
	}
	return cmp.Or(helper.Clean(text, 2000), " ")
}

// controlText asks a control for its text. A program that hangs does not
// answer, and nobody waits for that.
func controlText(control windows.HWND) string {
	const getText, abortIfHung = 0x000D, 0x0002
	text := make([]uint16, 2048)
	_, _, _ = procSendMessageTimeout.Call(uintptr(control), getText, uintptr(len(text)), pointer(&text[0]), abortIfHung, 200, 0)
	return windows.UTF16ToString(text)
}

const clipboardText = 13 // CF_UNICODETEXT

// withClipboard opens the clipboard, which only one program can do at a time.
func withClipboard(do func() error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var err error
	for range 50 {
		if _, err = ask(procOpenClipboard, 0); err == nil {
			defer func() { _, _, _ = procCloseClipboard.Call() }()
			return do()
		}
		time.Sleep(20 * time.Millisecond)
	}
	return err
}

func clipboard() (string, error) {
	text := ""
	return text, withClipboard(func() error {
		data, err := ask(procGetClipboardData, clipboardText)
		if err != nil {
			return nil //nolint:nilerr // Empty, or something that is not text.
		}
		address, err := ask(procGlobalLock, data)
		if err != nil {
			return err
		}
		defer func() { _, _, _ = procGlobalUnlock.Call(data) }()
		size, _, _ := procGlobalSize.Call(data)
		// More than this is too much anyway.
		units := unsafe.Slice(*(**uint16)(unsafe.Pointer(&address)), min(size/2, helper.MaxClipboard+1))
		text = strings.ReplaceAll(windows.UTF16ToString(units), "\r\n", "\n")
		return nil
	})
}

func setClipboard(text string) error {
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\n", "\r\n")
	units, err := windows.UTF16FromString(strings.ReplaceAll(text, "\x00", ""))
	if err != nil {
		return err
	}
	return withClipboard(func() error {
		if _, err := ask(procEmptyClipboard); err != nil {
			return err
		}
		const movable = 0x0002
		data, err := ask(procGlobalAlloc, movable, uintptr(len(units)*2))
		if err != nil {
			return err
		}
		address, err := ask(procGlobalLock, data)
		if err == nil {
			copy(unsafe.Slice(*(**uint16)(unsafe.Pointer(&address)), len(units)), units)
			_, _, _ = procGlobalUnlock.Call(data)
			_, err = ask(procSetClipboardData, clipboardText, data)
		}
		if err != nil {
			_, _, _ = procGlobalFree.Call(data) // Otherwise it belongs to Windows now.
		}
		return err
	})
}

// keyboardInput is INPUT with a KEYBDINPUT in it, on 64 bit Windows.
type keyboardInput struct {
	kind        uint32
	_           uint32
	key, scan   uint16
	flags, time uint32
	extra       uintptr
	_           uint64 // MOUSEINPUT is larger.
}

// typeText sends the characters themselves, so the keyboard layout doesn't
// matter.
func typeText(text string) error {
	const keyboard, released, unicode = 1, 0x0002, 0x0004
	const enter, tab = 0x0D, 0x09
	var inputs []keyboardInput
	for _, unit := range utf16.Encode([]rune(text)) {
		input := keyboardInput{kind: keyboard, scan: unit, flags: unicode}
		switch unit {
		case '\n':
			input = keyboardInput{kind: keyboard, key: enter}
		case '\t':
			input = keyboardInput{kind: keyboard, key: tab}
		}
		inputs = append(inputs, input)
		input.flags |= released
		inputs = append(inputs, input)
	}
	if len(inputs) == 0 {
		return nil
	}
	sent, _, err := procSendInput.Call(uintptr(len(inputs)), pointer(&inputs[0]), unsafe.Sizeof(inputs[0]))
	if int(sent) != len(inputs) {
		return err
	}
	return nil
}

// devMode is DEVMODEW for a display.
type devMode struct {
	deviceName                                              [32]uint16
	specVersion, driverVersion, size, driverExtra           uint16
	fields                                                  uint32
	x, y                                                    int32
	orientation, fixedOutput                                uint32
	color, duplex, yResolution, ttOption, collate           int16
	formName                                                [32]uint16
	logPixels                                               uint16
	bitsPerPixel, width, height, flags, frequency           uint32
	icmMethod, icmIntent, mediaType, ditherType, res1, res2 uint32
	panningWidth, panningHeight                             uint32
}

func setScreenSize(size protocol.Display) error {
	mode := devMode{}
	mode.size = uint16(unsafe.Sizeof(mode))
	const current = 0xFFFFFFFF
	if _, err := ask(procEnumDisplaySettings, 0, current, pointer(&mode)); err != nil {
		return err
	}
	const widthField, heightField = 0x80000, 0x100000
	mode.width, mode.height, mode.fields = uint32(size.Width), uint32(size.Height), widthField|heightField
	if result, _, _ := procChangeDisplaySetting.Call(0, pointer(&mode), 0, 0, 0); result != 0 {
		return protocol.Errorf(protocol.CodeNotSupported, "The display does not have this size")
	}
	return nil
}

// opened keeps the processes we opened. As long as somebody has a handle, the
// exit code can still be read and the id is not given to another process.
var opened struct {
	sync.Mutex
	handles []windows.Handle
}

func keepOpen(handle windows.Handle) {
	opened.Lock()
	defer opened.Unlock()
	if len(opened.handles) == 64 {
		_ = windows.CloseHandle(opened.handles[0])
		opened.handles = opened.handles[1:]
	}
	opened.handles = append(opened.handles, handle)
}

// shellExecuteInfo is SHELLEXECUTEINFOW.
type shellExecuteInfo struct {
	size         uint32
	mask         uint32
	window       windows.HWND
	verb         *uint16
	file         *uint16
	parameters   *uint16
	directory    *uint16
	show         int32
	instance     windows.Handle
	idList       uintptr
	class        *uint16
	key          windows.Handle
	hotKey       uint32
	iconOrScreen windows.Handle
	process      windows.Handle
}

func openTarget(target protocol.LaunchTarget, arguments []string) (int, error) {
	file := target.URL
	switch target.Kind {
	case protocol.LaunchApp:
		// Start menu entries have a path, everything else has its id here.
		file = target.ID
		if !isFullPath(file) {
			file = `shell:AppsFolder\` + file
		}
	case protocol.LaunchPath:
		file = target.Path
		if !isFullPath(file) {
			return 0, protocol.Errorf(protocol.CodeBadRequest, "The path has to be complete")
		}
		if _, err := os.Stat(file); err != nil {
			return 0, fileError(err)
		}
	}
	quoted := make([]string, len(arguments))
	for i, argument := range arguments {
		quoted[i] = windows.EscapeArg(argument)
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const apartment = windows.COINIT_APARTMENTTHREADED | windows.COINIT_DISABLE_OLE1DDE
	if err := windows.CoInitializeEx(0, apartment); err == nil || errors.Is(err, syscall.Errno(windows.S_FALSE)) {
		defer windows.CoUninitialize()
	}
	useFreshEnvironment()
	home, _ := os.UserHomeDir()
	const keepProcess, noAsync, noDialogs, unicode = 0x40, 0x100, 0x400, 0x4000
	info := shellExecuteInfo{
		mask: keepProcess | noAsync | noDialogs | unicode,
		file: wide(file), parameters: wide(strings.Join(quoted, " ")), directory: wide(home),
		show: windows.SW_SHOWNORMAL,
	}
	info.size = uint32(unsafe.Sizeof(info))
	mayComeToTheFront()
	if _, err := ask(procShellExecuteEx, pointer(&info)); err != nil {
		return 0, protocol.Errorf("launch_failed", "Windows could not open this: %v", err)
	}
	if info.process == 0 {
		return 0, nil // A program that was already running took over.
	}
	id, err := windows.GetProcessId(info.process)
	keepOpen(info.process)
	return int(id), err
}

// mayComeToTheFront gives what is opened next the right that a click gives. Only
// the program with the last input may pass it on, and an empty one is enough.
// Without it the window ends up behind the desktop.
func mayComeToTheFront() {
	const anyProcess = ^uintptr(0)
	input := keyboardInput{kind: 0} // The mouse, which doesn't move.
	_, _, _ = procSendInput.Call(1, pointer(&input), unsafe.Sizeof(input))
	_, _, _ = procAllowSetForeground.Call(anyProcess)
}

func isFullPath(path string) bool {
	return len(path) > 3 && path[1] == ':' && (path[2] == '\\' || path[2] == '/') || strings.HasPrefix(path, `\\`)
}

// useFreshEnvironment gives this program what a newly opened one would get.
// What it opens takes it over from here.
func useFreshEnvironment() {
	fresh := environment()
	keep := map[string]bool{}
	for _, entry := range fresh {
		if name, value, ok := strings.Cut(entry, "="); ok && name != "" {
			keep[strings.ToUpper(name)] = true
			_ = os.Setenv(name, value)
		}
	}
	for _, entry := range os.Environ() {
		if name, _, ok := strings.Cut(entry, "="); ok && name != "" && !keep[strings.ToUpper(name)] {
			_ = os.Unsetenv(name)
		}
	}
}
