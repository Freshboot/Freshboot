package main

import (
	"runtime"
	"syscall"
	"unsafe"
)

// wer lets Windows Error Reporting see the crash.
const traceback = "wer"

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	register = user32.NewProc("RegisterClassExW")
	create   = user32.NewProc("CreateWindowExW")
	next     = user32.NewProc("GetMessageW")
	dispatch = user32.NewProc("DispatchMessageW")
	quit     = user32.NewProc("PostQuitMessage")
	other    = user32.NewProc("DefWindowProcW")
)

type class struct {
	size, style                        uint32
	proc                               uintptr
	extra, windowExtra                 int32
	instance, icon, cursor, background uintptr
	menu, name                         *uint16
	smallIcon                          uintptr
}

type message struct {
	window       uintptr
	message      uint32
	wide, long   uintptr
	time         uint32
	x, y, unused int32
}

// show opens a window and stays until it is closed.
func show(title string) {
	runtime.LockOSThread()
	name, err := syscall.UTF16PtrFromString("FreshbootDemo")
	check(err)
	text, err := syscall.UTF16PtrFromString(title)
	check(err)
	kind := class{name: name, background: 6, proc: syscall.NewCallback(func(window, message, wide, long uintptr) uintptr {
		const destroyed = 2
		if message == destroyed {
			_, _, _ = quit.Call(0)
			return 0
		}
		result, _, _ := other.Call(window, message, wide, long)
		return result
	})}
	kind.size = uint32(unsafe.Sizeof(kind))
	if done, _, err := register.Call(uintptr(unsafe.Pointer(&kind))); done == 0 {
		check(err)
	}
	const visibleWithFrame = 0x10CF0000
	window, _, err := create.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(text)), visibleWithFrame, 200, 200, 480, 320, 0, 0, 0, 0)
	if window == 0 {
		check(err)
	}
	var one message
	for {
		if more, _, _ := next.Call(uintptr(unsafe.Pointer(&one)), 0, 0, 0); int32(more) <= 0 {
			return
		}
		_, _, _ = dispatch.Call(uintptr(unsafe.Pointer(&one)))
	}
}
