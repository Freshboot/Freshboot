package guest

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// Calls that golang.org/x/sys/windows does not have.
var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	advapi32 = windows.NewLazySystemDLL("advapi32.dll")
	wevtapi  = windows.NewLazySystemDLL("wevtapi.dll")
	ntdll    = windows.NewLazySystemDLL("ntdll.dll")
	msi      = windows.NewLazySystemDLL("msi.dll")
	icu      = windows.NewLazySystemDLL("icu.dll")
	netapi32 = windows.NewLazySystemDLL("netapi32.dll")

	procGetWindowText        = user32.NewProc("GetWindowTextW")
	procGetWindowRect        = user32.NewProc("GetWindowRect")
	procIsIconic             = user32.NewProc("IsIconic")
	procGetWindow            = user32.NewProc("GetWindow")
	procGetDlgCtrlID         = user32.NewProc("GetDlgCtrlID")
	procOpenClipboard        = user32.NewProc("OpenClipboard")
	procCloseClipboard       = user32.NewProc("CloseClipboard")
	procEmptyClipboard       = user32.NewProc("EmptyClipboard")
	procGetClipboardData     = user32.NewProc("GetClipboardData")
	procSetClipboardData     = user32.NewProc("SetClipboardData")
	procSendInput            = user32.NewProc("SendInput")
	procAllowSetForeground   = user32.NewProc("AllowSetForegroundWindow")
	procSendMessageTimeout   = user32.NewProc("SendMessageTimeoutW")
	procEnumDisplaySettings  = user32.NewProc("EnumDisplaySettingsW")
	procChangeDisplaySetting = user32.NewProc("ChangeDisplaySettingsExW")

	procGlobalAlloc          = kernel32.NewProc("GlobalAlloc")
	procGlobalFree           = kernel32.NewProc("GlobalFree")
	procGlobalLock           = kernel32.NewProc("GlobalLock")
	procGlobalUnlock         = kernel32.NewProc("GlobalUnlock")
	procGlobalSize           = kernel32.NewProc("GlobalSize")
	procSetSystemTime        = kernel32.NewProc("SetSystemTime")
	procGetProcessIoCounters = kernel32.NewProc("GetProcessIoCounters")
	procSetThreadPriority    = kernel32.NewProc("SetThreadPriority")
	procSetDynamicZone       = kernel32.NewProc("SetDynamicTimeZoneInformation")

	procEnumDynamicZone = advapi32.NewProc("EnumDynamicTimeZoneInformation")

	procShellExecuteEx = shell32.NewProc("ShellExecuteExW")

	procEvtQuery                 = wevtapi.NewProc("EvtQuery")
	procEvtNext                  = wevtapi.NewProc("EvtNext")
	procEvtRender                = wevtapi.NewProc("EvtRender")
	procEvtClose                 = wevtapi.NewProc("EvtClose")
	procEvtOpenPublisherMetadata = wevtapi.NewProc("EvtOpenPublisherMetadata")
	procEvtFormatMessage         = wevtapi.NewProc("EvtFormatMessage")

	procMsiShortcutTarget = msi.NewProc("MsiGetShortcutTargetW")
	procMsiComponentPath  = msi.NewProc("MsiGetComponentPathW")

	procResumeProcess = ntdll.NewProc("NtResumeProcess")

	procNetLocalGroupEnum       = netapi32.NewProc("NetLocalGroupEnum")
	procNetLocalGroupGetMembers = netapi32.NewProc("NetLocalGroupGetMembers")

	procZoneByName = icu.NewProc("ucal_getWindowsTimeZoneID")
)

// ask calls something that gives zero when it fails.
func ask(proc *windows.LazyProc, arguments ...uintptr) (uintptr, error) {
	if err := proc.Find(); err != nil {
		return 0, err
	}
	result, _, err := proc.Call(arguments...)
	if result == 0 {
		return 0, err
	}
	return result, nil
}

func pointer[T any](to *T) uintptr { return uintptr(unsafe.Pointer(to)) }

// wide is text for Windows. A text with a zero in it is cut there.
func wide(text string) *uint16 {
	for i := range len(text) {
		if text[i] == 0 {
			text = text[:i]
			break
		}
	}
	converted, _ := windows.UTF16PtrFromString(text)
	return converted
}
