package guest

import (
	"context"
	"runtime"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// This reads the screen with UI Automation, the part of Windows that screen
// readers use. It is COM, so methods are called by their place in the table of
// an object, in the order of UIAutomationClient.h.
const (
	automationElementFromHandle = 6
	automationControlView       = 18
	automationCacheRequest      = 20
	cacheAddProperty            = 3
	elementFindAllBuildCache    = 8
	elementCachedProperty       = 12
	arrayLength                 = 3
	arrayElement                = 4
	unknownRelease              = 2
)

// Properties of an element, as UI Automation numbers them.
const (
	propertyRectangle   = 30001
	propertyControlType = 30003
	propertyName        = 30005
	propertyFocus       = 30008
	propertyEnabled     = 30010
	propertyPassword    = 30019
	propertyOffscreen   = 30022
	propertyCanSelect   = 30036
	propertyCanToggle   = 30041
	propertyCanValue    = 30043
	propertyValue       = 30045
	propertySelected    = 30079
	propertyToggleState = 30086
)

var uiProperties = []uintptr{
	propertyRectangle, propertyControlType, propertyName, propertyFocus, propertyEnabled, propertyPassword,
	propertyOffscreen, propertyCanSelect, propertyCanToggle, propertyCanValue, propertyValue, propertySelected, propertyToggleState,
}

const (
	scopeSubtree = 7
	// mostWindows and mostPerWindow keep a strange program from taking forever.
	mostWindows   = 40
	mostPerWindow = 3000
	mostText      = 1000
)

var (
	ole32    = windows.NewLazySystemDLL("ole32.dll")
	oleaut32 = windows.NewLazySystemDLL("oleaut32.dll")

	procCoCreateInstance   = ole32.NewProc("CoCreateInstance")
	procVariantClear       = oleaut32.NewProc("VariantClear")
	procSafeArrayAccess    = oleaut32.NewProc("SafeArrayAccessData")
	procSafeArrayUnaccess  = oleaut32.NewProc("SafeArrayUnaccessData")
	procWindowFromPoint    = user32.NewProc("WindowFromPoint")
	procGetAncestor        = user32.NewProc("GetAncestor")
	procSetThreadAwareness = user32.NewProc("SetThreadDpiAwarenessContext")

	classAutomation = windows.GUID{Data1: 0xff48dba4, Data2: 0x60ef, Data3: 0x4201, Data4: [8]byte{0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e}}
	idAutomation    = windows.GUID{Data1: 0x30cbe57d, Data2: 0xd9d0, Data3: 0x452a, Data4: [8]byte{0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee}}
)

// comObject is any COM object: it starts with its table of methods.
type comObject struct{ methods *[64]uintptr }

func (o *comObject) call(method int, arguments ...uintptr) error {
	all := append([]uintptr{uintptr(unsafe.Pointer(o))}, arguments...)
	result, _, _ := syscall.SyscallN(o.methods[method], all...)
	if int32(result) < 0 {
		return windows.Errno(result)
	}
	return nil
}

func (o *comObject) release() {
	if o != nil {
		_, _, _ = syscall.SyscallN(o.methods[unknownRelease], uintptr(unsafe.Pointer(o)))
	}
}

// get calls a method whose last argument takes an object.
func (o *comObject) get(method int, arguments ...uintptr) (*comObject, error) {
	var found *comObject
	err := o.call(method, append(arguments, uintptr(unsafe.Pointer(&found)))...)
	if err == nil && found == nil {
		err = windows.ERROR_NOT_FOUND
	}
	return found, err
}

// variant is the VARIANT of COM.
type variant struct {
	kind  uint16
	_     [3]uint16
	value uintptr
	_     uintptr
}

const (
	variantInt   = 3
	variantText  = 8
	variantBool  = 11
	variantReal  = 5
	variantArray = 0x2000
)

// property reads one of the cached properties of an element.
func (o *comObject) property(id uintptr, read func(*variant)) {
	var value variant
	if o.call(elementCachedProperty, id, uintptr(unsafe.Pointer(&value))) != nil {
		return
	}
	read(&value)
	_, _, _ = procVariantClear.Call(uintptr(unsafe.Pointer(&value)))
}

func (o *comObject) number(id uintptr) (number int) {
	o.property(id, func(v *variant) {
		if v.kind == variantInt {
			number = int(int32(v.value))
		}
	})
	return number
}

func (o *comObject) is(id uintptr) (yes bool) {
	o.property(id, func(v *variant) { yes = v.kind == variantBool && int16(v.value) != 0 })
	return yes
}

func (o *comObject) text(id uintptr) (text string) {
	o.property(id, func(v *variant) {
		if v.kind != variantText || v.value == 0 {
			return
		}
		// A BSTR has its length in bytes right before it.
		start := *(*unsafe.Pointer)(unsafe.Pointer(&v.value))
		length := *(*uint32)(unsafe.Add(start, -4)) / 2
		text = string(utf16.Decode(unsafe.Slice((*uint16)(start), min(length, mostText))))
	})
	return text
}

func (o *comObject) rectangle() (area [4]float64) {
	o.property(propertyRectangle, func(v *variant) {
		if v.kind != variantArray|variantReal || v.value == 0 {
			return
		}
		var data unsafe.Pointer
		if result, _, _ := procSafeArrayAccess.Call(v.value, uintptr(unsafe.Pointer(&data))); int32(result) < 0 || data == nil {
			return
		}
		copy(area[:], unsafe.Slice((*float64)(data), 4))
		_, _, _ = procSafeArrayUnaccess.Call(v.value)
	})
	return area
}

var uiRoles = map[int]string{
	50000: "button", 50002: "checkbox", 50003: "combobox", 50004: "field", 50005: "link", 50006: "image",
	50007: "item", 50008: "list", 50009: "menu", 50011: "menuitem", 50013: "radio", 50015: "slider",
	50019: "tab", 50020: "text", 50023: "list", 50024: "item", 50028: "list", 50029: "item", 50030: "field",
	50031: "button", 50032: "window", 50035: "item", 50036: "list",
}

// listElements reads what is on the screen. A program that hangs can hang this
// too, so it runs beside and may be given up.
func listElements(ctx context.Context) (protocol.ElementsResult, error) {
	type answer struct {
		result protocol.ElementsResult
		err    error
	}
	done := make(chan answer, 1)
	go func() {
		// COM belongs to a thread. This one is not used again.
		runtime.LockOSThread()
		result, err := readScreen()
		done <- answer{result, err}
	}()
	select {
	case a := <-done:
		return a.result, a.err
	case <-ctx.Done():
		return protocol.ElementsResult{}, protocol.Errorf(protocol.CodeTimedOut, "A program on the screen does not answer")
	}
}

func readScreen() (protocol.ElementsResult, error) {
	result := protocol.ElementsResult{Elements: []protocol.Element{}}
	if procSetThreadAwareness.Find() == nil {
		// Real pixels, also when the screen is scaled.
		_, _, _ = procSetThreadAwareness.Call(^uintptr(3)) // PER_MONITOR_AWARE_V2
	}
	if err := windows.CoInitializeEx(0, windows.COINIT_MULTITHREADED); err != nil {
		return result, err
	}
	defer windows.CoUninitialize()
	var automation *comObject
	const inProcess = 1
	if made, _, _ := procCoCreateInstance.Call(uintptr(unsafe.Pointer(&classAutomation)), 0, inProcess,
		uintptr(unsafe.Pointer(&idAutomation)), uintptr(unsafe.Pointer(&automation))); int32(made) < 0 {
		return result, windows.Errno(made)
	}
	defer automation.release()
	condition, err := automation.get(automationControlView)
	if err != nil {
		return result, err
	}
	defer condition.release()
	cache, err := automation.get(automationCacheRequest)
	if err != nil {
		return result, err
	}
	defer cache.release()
	for _, property := range uiProperties {
		if err := cache.call(cacheAddProperty, property); err != nil {
			return result, err
		}
	}
	all, err := enumerate(func(callback uintptr) error { return windows.EnumWindows(callback, nil) })
	if err != nil {
		return result, err
	}
	read := 0
	for _, window := range all {
		if !windows.IsWindowVisible(window) || isCloaked(window) {
			continue
		}
		var area struct{ left, top, right, bottom int32 }
		if _, err := ask(procGetWindowRect, uintptr(window), pointer(&area)); err != nil || area.right <= area.left || area.bottom <= area.top {
			continue
		}
		if read == mostWindows || len(result.Elements) >= 2*protocol.MaxElements {
			result.More = true
			break
		}
		read++
		readWindow(automation, condition, cache, window, &result)
	}
	return result, nil
}

// readWindow adds what of a window can be seen. A window that goes away while it
// is read adds less.
func readWindow(automation, condition, cache *comObject, window windows.HWND, result *protocol.ElementsResult) {
	root, err := automation.get(automationElementFromHandle, uintptr(window))
	if err != nil {
		return
	}
	defer root.release()
	list, err := root.get(elementFindAllBuildCache, scopeSubtree, uintptr(unsafe.Pointer(condition)), uintptr(unsafe.Pointer(cache)))
	if err != nil {
		return
	}
	defer list.release()
	var length int32
	if list.call(arrayLength, uintptr(unsafe.Pointer(&length))) != nil {
		return
	}
	if length > mostPerWindow {
		length, result.More = mostPerWindow, true
	}
	for i := range length {
		element, err := list.get(arrayElement, uintptr(i))
		if err != nil {
			continue
		}
		if one, shown := readElement(element, window); shown {
			result.Elements = append(result.Elements, one)
		}
		element.release()
	}
}

func readElement(element *comObject, window windows.HWND) (protocol.Element, bool) {
	var one protocol.Element
	area := element.rectangle()
	if element.is(propertyOffscreen) || area[2] < 2 || area[3] < 2 {
		return one, false
	}
	one.X, one.Y = int(area[0]), int(area[1])
	one.Width, one.Height = int(area[2]), int(area[3])
	// UI Automation also lists what other windows cover. A click only reaches
	// what is in front at its middle.
	x, y := int32(one.X+one.Width/2), int32(one.Y+one.Height/2)
	hit, _, _ := procWindowFromPoint.Call(uintptr(uint32(x)) | uintptr(uint32(y))<<32)
	const root = 2
	if top, _, _ := procGetAncestor.Call(hit, root); windows.HWND(top) != window {
		return one, false
	}
	one.Role = uiRoles[element.number(propertyControlType)]
	if one.Role == "" {
		one.Role = "other"
	}
	one.Name = helper.Clean(element.text(propertyName), mostText)
	one.Disabled = !element.is(propertyEnabled)
	one.Focused = element.is(propertyFocus)
	switch {
	case element.is(propertyCanToggle):
		one.Value = map[int]string{0: "off", 1: "on", 2: "partly"}[element.number(propertyToggleState)]
	case element.is(propertyCanSelect) && element.is(propertySelected):
		one.Value = "selected"
	case element.is(propertyPassword):
		one.Value = "hidden"
	case one.Role == "field" || one.Role == "combobox":
		if element.is(propertyCanValue) {
			one.Value = helper.Clean(element.text(propertyValue), mostText)
		}
	}
	return one, true
}
