package guest

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// setIdentity uses only direct calls. Starting PowerShell alone takes longer
// than everything here. The random numbers of Windows get new data from the
// virtual hardware (vmgenid), no program may add some.
func setIdentity(identity helper.Identity, now func() time.Time) error {
	if err := errors.Join(allow("SeSystemtimePrivilege"), allow("SeTimeZonePrivilege")); err != nil {
		return err
	}
	return errors.Join(
		setTimeZone(identity.TimeZone),
		setTime(now()),
		setName(identity.Name),
		setMachineID(identity.Seed),
	)
}

func afterIdentity() {}

// allow turns on a right that SYSTEM has but does not use by itself.
func allow(name string) error {
	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_QUERY, &token); err != nil {
		return err
	}
	defer func() { _ = token.Close() }()
	rights := windows.Tokenprivileges{PrivilegeCount: 1}
	rights.Privileges[0].Attributes = windows.SE_PRIVILEGE_ENABLED
	if err := windows.LookupPrivilegeValue(nil, wide(name), &rights.Privileges[0].Luid); err != nil {
		return err
	}
	return windows.AdjustTokenPrivileges(token, false, &rights, 0, nil, nil)
}

func setTime(now time.Time) error {
	now = now.UTC()
	value := windows.Systemtime{
		Year: uint16(now.Year()), Month: uint16(now.Month()), DayOfWeek: uint16(now.Weekday()), Day: uint16(now.Day()),
		Hour: uint16(now.Hour()), Minute: uint16(now.Minute()), Second: uint16(now.Second()),
		Milliseconds: uint16(now.Nanosecond() / 1e6),
	}
	if _, err := ask(procSetSystemTime, pointer(&value)); err != nil {
		return fmt.Errorf("set the time: %w", err)
	}
	return nil
}

// dynamicTimeZone is DYNAMIC_TIME_ZONE_INFORMATION.
type dynamicTimeZone struct {
	windows.Timezoneinformation
	key             [128]uint16
	dynamicDisabled byte
	_               [3]byte
}

// setTimeZone lets the ICU of Windows translate the name, so there is no table
// to keep up to date.
func setTimeZone(zone string) error {
	unknown := protocol.Errorf(protocol.CodeBadRequest, "This system does not know the time zone %s", zone)
	if err := procZoneByName.Find(); err != nil {
		return err
	}
	name := make([]uint16, 128)
	problem := int32(0)
	size, _, _ := procZoneByName.Call(pointer(wide(zone)), ^uintptr(0), pointer(&name[0]), uintptr(len(name)), pointer(&problem))
	if problem > 0 {
		return unknown
	}
	wanted := windows.UTF16ToString(name)
	if int32(size) <= 0 {
		// Some names for UTC have no partner in ICU.
		if zone != "UTC" && zone != "Etc/UTC" {
			return unknown
		}
		wanted = "UTC"
	}
	for index := uintptr(0); ; index++ {
		var info dynamicTimeZone
		if result, _, _ := procEnumDynamicZone.Call(index, pointer(&info)); result != 0 {
			return unknown
		}
		if windows.UTF16ToString(info.key[:]) != wanted {
			continue
		}
		if _, err := ask(procSetDynamicZone, pointer(&info)); err != nil {
			return fmt.Errorf("set the time zone: %w", err)
		}
		return nil
	}
}

const activeNameKey = `SYSTEM\CurrentControlSet\Control\ComputerName\ActiveComputerName`

func activeName() string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, activeNameKey, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer func() { _ = key.Close() }()
	name, _, _ := key.GetStringValue("ComputerName")
	return name
}

// setName renames the computer. Windows takes the name over when it starts.
// These keys are what programs get when they ask, so they see the new one at
// once. ARCHITECTURE.md says what stays old until a restart.
func setName(name string) error {
	const physicalHostname = 5
	if _, err := ask(procSetComputerNameEx, physicalHostname, pointer(wide(name))); err != nil {
		return fmt.Errorf("set the name: %w", err)
	}
	const network = `SYSTEM\CurrentControlSet\Services\Tcpip\Parameters`
	return errors.Join(
		setValue(activeNameKey, "ComputerName", strings.ToUpper(name)),
		setValue(network, "Hostname", name),
		setValue(network, "NV Hostname", name),
	)
}

// setMachineID changes the id that programs use to tell computers apart.
func setMachineID(seed []byte) error {
	sum := sha256.Sum256(append([]byte("machine-id"), seed...))
	id := *(*windows.GUID)(unsafe.Pointer(&sum[0]))
	id.Data3, id.Data4[0] = id.Data3&0x0FFF|0x4000, id.Data4[0]&0x3F|0x80
	text := id.String()
	return setValue(`SOFTWARE\Microsoft\Cryptography`, "MachineGuid", strings.ToLower(text[1:len(text)-1]))
}

func setValue(path, name, value string) error {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	defer func() { _ = key.Close() }()
	return key.SetStringValue(name, value)
}
