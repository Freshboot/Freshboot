package guest

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// setIdentity uses only direct calls. Starting PowerShell alone takes longer
// than everything here. The random numbers of Windows get new data from the
// virtual hardware (vmgenid), no program may add some. The time comes last,
// because the whole desktop starts to work when it changes.
func setIdentity(identity helper.Identity, now func() time.Time) error {
	if err := errors.Join(allow("SeSystemtimePrivilege"), allow("SeTimeZonePrivilege")); err != nil {
		return err
	}
	named := make(chan error, 1)
	go func() {
		named <- errors.Join(setName(identity.Name), setMachineID(identity.Seed))
	}()
	zone, err := timeZone(identity.TimeZone)
	if err := errors.Join(err, <-named); err != nil {
		return err
	}
	if _, err := ask(procSetDynamicZone, pointer(&zone)); err != nil {
		return fmt.Errorf("set the time zone: %w", err)
	}
	return setTime(now())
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

// timeZones are all that Windows knows, by their names. Reading them takes long
// in a new copy, and is done before the system is saved.
var timeZones = sync.OnceValue(func() map[string]dynamicTimeZone {
	all := map[string]dynamicTimeZone{}
	for index := uintptr(0); ; index++ {
		var info dynamicTimeZone
		if result, _, _ := procEnumDynamicZone.Call(index, pointer(&info)); result != 0 {
			return all
		}
		all[windows.UTF16ToString(info.key[:])] = info
	}
})

// timeZone lets the ICU of Windows translate the name, so there is no table to
// keep up to date.
func timeZone(zone string) (dynamicTimeZone, error) {
	unknown := protocol.Errorf(protocol.CodeBadRequest, "This system does not know the time zone %s", zone)
	if err := procZoneByName.Find(); err != nil {
		return dynamicTimeZone{}, err
	}
	name := make([]uint16, 128)
	problem := int32(0)
	size, _, _ := procZoneByName.Call(pointer(wide(zone)), ^uintptr(0), pointer(&name[0]), uintptr(len(name)), pointer(&problem))
	if problem > 0 {
		return dynamicTimeZone{}, unknown
	}
	wanted := windows.UTF16ToString(name)
	if int32(size) <= 0 {
		// Some names for UTC have no partner in ICU.
		if zone != "UTC" && zone != "Etc/UTC" {
			return dynamicTimeZone{}, unknown
		}
		wanted = "UTC"
	}
	info, found := timeZones()[wanted]
	if !found {
		return dynamicTimeZone{}, unknown
	}
	return info, nil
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

// setName renames the computer. The first two are what Windows takes over when
// it starts, and what SetComputerNameEx writes. That takes ten times as long,
// since it asks other services. The last two are what programs get when they
// ask, so they see the new name at once. ARCHITECTURE.md says what stays old
// until a restart.
func setName(name string) error {
	const (
		names   = `SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName`
		network = `SYSTEM\CurrentControlSet\Services\Tcpip\Parameters`
	)
	return errors.Join(
		setValue(names, "ComputerName", strings.ToUpper(name)),
		setValue(network, "NV Hostname", name),
		setValue(activeNameKey, "ComputerName", strings.ToUpper(name)),
		setValue(network, "Hostname", name),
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
