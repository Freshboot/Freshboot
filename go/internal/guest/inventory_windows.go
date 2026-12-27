package guest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

var inventoryRoot = os.Getenv("SystemDrive") + `\`

var inventoryParts = []func(context.Context) ([]inventory.Item, error){accounts, programs, storeApps, services, startups, settings}

const (
	// maxValue is how much of a value in the registry is in the list. The rest
	// only counts for its hash.
	maxValue = 200
	// maxSettings and maxKeys stop at a registry that somebody filled.
	maxSettings = 200_000
	maxKeys     = 50
)

// skipInventory leaves out links to other folders and WinSxS, so nothing is there
// twice. WinSxS has another name for every file of Windows, and more than half of
// all files.
func skipInventory(path string, info, _ fs.FileInfo) bool {
	switch strings.ToLower(info.Name()) {
	case "pagefile.sys", "swapfile.sys", "hiberfil.sys", "system volume information", "$recycle.bin":
		return len(path) <= len(inventoryRoot)+len(info.Name())
	case "winsxs":
		return strings.EqualFold(path, inventoryRoot+`Windows\WinSxS`)
	}
	return info.Mode()&fs.ModeIrregular != 0
}

func hasSettings(path string) bool {
	path = strings.ToLower(path[len(inventoryRoot):])
	return strings.HasPrefix(path, `users\`) || strings.HasPrefix(path, `programdata\`)
}

func goLast() func() { return func() {} }

// people are the registry keys of the persons who are signed in, by their name in
// the list.
func people() map[string]registry.Key {
	names, _ := registry.USERS.ReadSubKeyNames(-1)
	all := map[string]registry.Key{}
	for _, name := range names {
		sid, err := windows.StringToSid(name)
		if err != nil || !strings.HasPrefix(name, "S-1-5-21-") {
			continue // The accounts of the system, and the keys with their classes.
		}
		account, _, _, err := sid.LookupAccount("")
		if err != nil {
			account = name
		}
		if key, err := registry.OpenKey(registry.USERS, name, registry.READ); err == nil {
			all[account] = key
		}
	}
	return all
}

// place is a key where settings of the computer or of a person are.
type place struct {
	name string
	key  registry.Key
}

// places opens the same key for the computer, for its 32 bit programs and for
// every person.
func places(path string) (all []place) {
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.READ|registry.WOW64_64KEY); err == nil {
		all = append(all, place{"", key})
	}
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.READ|registry.WOW64_32KEY); err == nil {
		all = append(all, place{"32 bit ", key})
	}
	for name, person := range people() {
		if key, err := registry.OpenKey(person, path, registry.READ); err == nil {
			all = append(all, place{name + " ", key})
		}
		_ = person.Close()
	}
	return all
}

func text(key registry.Key, name string) string {
	value, _, _ := key.GetStringValue(name)
	return value
}

func eachKey(in registry.Key, do func(name string, key registry.Key)) {
	names, _ := in.ReadSubKeyNames(-1)
	for _, name := range names {
		if key, err := registry.OpenKey(in, name, registry.READ); err == nil {
			do(name, key)
			_ = key.Close()
		}
	}
}

// accounts are the local users and groups.
func accounts(context.Context) (items []inventory.Item, _ error) {
	var buffer *byte
	var count, total uint32
	if err := windows.NetUserEnum(nil, 10, 0, &buffer, 1<<20, &count, &total, nil); err != nil {
		return nil, err
	}
	for _, user := range unsafe.Slice((*windows.UserInfo10)(unsafe.Pointer(buffer)), count) {
		items = append(items, inventory.Item{Kind: inventory.Account, Name: "user " + windows.UTF16PtrToString(user.Name)})
	}
	_ = windows.NetApiBufferFree(buffer)

	var groups *byte
	if status, _, _ := procNetLocalGroupEnum.Call(0, 0, pointer(&groups), 1<<20, pointer(&count), pointer(&total), 0); status != 0 {
		return nil, windows.Errno(status)
	}
	defer func() { _ = windows.NetApiBufferFree(groups) }()
	// Both structures only have one name.
	for _, group := range unsafe.Slice((**uint16)(unsafe.Pointer(groups)), count) {
		var members *byte
		var many uint32
		if status, _, _ := procNetLocalGroupGetMembers.Call(0, pointer(group), 3, pointer(&members), 1<<20, pointer(&many), pointer(&total), 0); status != 0 {
			continue
		}
		var names []string
		for _, member := range unsafe.Slice((**uint16)(unsafe.Pointer(members)), many) {
			// The computer has another name in each copy.
			_, name, _ := strings.Cut(windows.UTF16PtrToString(member), `\`)
			names = append(names, name)
		}
		_ = windows.NetApiBufferFree(members)
		slices.Sort(names)
		items = append(items, inventory.Item{Kind: inventory.Account, Name: "group " + windows.UTF16PtrToString(group), Value: strings.Join(names, ",")})
	}
	return items, nil
}

// programs are what the settings of Windows list as installed.
func programs(context.Context) (items []inventory.Item, _ error) {
	for _, place := range places(`SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`) {
		eachKey(place.key, func(id string, key registry.Key) {
			name := text(key, "DisplayName")
			if name == "" {
				name = id
			}
			items = append(items, inventory.Item{Kind: inventory.Package, Name: place.name + name, Value: text(key, "DisplayVersion")})
		})
		_ = place.key.Close()
	}
	return items, nil
}

// storeApps are the MSIX packages of each person.
func storeApps(context.Context) (items []inventory.Item, _ error) {
	const path = `Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`
	for person, home := range people() {
		if key, err := registry.OpenKey(home, path, registry.READ); err == nil {
			names, _ := key.ReadSubKeyNames(-1)
			for _, name := range names {
				// Name, version, processor, resource and publisher.
				parts := strings.Split(name, "_")
				if len(parts) != 5 {
					continue
				}
				id := strings.Join([]string{parts[0], parts[2], parts[3], parts[4]}, "_")
				items = append(items, inventory.Item{Kind: inventory.Package, Name: person + " " + id, Value: parts[1]})
			}
			_ = key.Close()
		}
		_ = home.Close()
	}
	return items, nil
}

var serviceStarts = []string{"boot", "system", "automatic", "manual", "disabled"}

func services(context.Context) (items []inventory.Item, _ error) {
	all, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services`, registry.READ)
	if err != nil {
		return nil, err
	}
	defer func() { _ = all.Close() }()
	eachKey(all, func(name string, key registry.Key) {
		start, _, err := key.GetIntegerValue("Start")
		if err != nil || start >= uint64(len(serviceStarts)) {
			return
		}
		value := strings.TrimSpace(serviceStarts[start] + " " + text(key, "ImagePath"))
		items = append(items, inventory.Item{Kind: inventory.Service, Name: name, Value: value})
	})
	return items, nil
}

func startups(context.Context) (items []inventory.Item, _ error) {
	for _, part := range []string{"Run", "RunOnce"} {
		for _, place := range places(`SOFTWARE\Microsoft\Windows\CurrentVersion\` + part) {
			names, _ := place.key.ReadValueNames(-1)
			for _, name := range names {
				items = append(items, inventory.Item{Kind: inventory.Startup, Name: place.name + part + " " + name, Value: text(place.key, name)})
			}
			_ = place.key.Close()
		}
	}
	const folder = `Microsoft\Windows\Start Menu\Programs\StartUp\*`
	files, _ := filepath.Glob(filepath.Join(os.Getenv("ProgramData"), folder))
	more, _ := filepath.Glob(inventoryRoot + `Users\*\AppData\Roaming\` + folder)
	for _, path := range append(files, more...) {
		if !strings.EqualFold(filepath.Base(path), "desktop.ini") {
			items = append(items, inventory.Item{Kind: inventory.Startup, Name: path})
		}
	}
	return items, nil
}

// settings are the parts of the registry where apps keep something. All of it
// would be half a million values that Windows changes by itself.
func settings(ctx context.Context) ([]inventory.Item, error) {
	s := settingsList{ctx: ctx}
	software := func(name string, in registry.Key) {
		eachKey(in, func(part string, key registry.Key) {
			switch strings.ToLower(part) {
			case "microsoft", "classes", "wow6432node":
			default:
				s.add(name+part, key, 0)
			}
		})
	}
	for _, place := range places("SOFTWARE") {
		software(place.name+`Software\`, place.key)
		_ = place.key.Close()
	}
	for person, home := range people() {
		if key, err := registry.OpenKey(home, "Environment", registry.READ); err == nil {
			s.add(person+" Environment", key, 0)
			_ = key.Close()
		}
		if key, err := registry.OpenKey(home, `Software\Classes`, registry.READ); err == nil {
			s.classes(person+` Classes\`, key)
			_ = key.Close()
		}
		_ = home.Close()
	}
	for name, path := range map[string]string{
		"Environment": `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`,
		"Firewall":    `SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules`,
		"App Paths":   `SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths`,
	} {
		if key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.READ|registry.WOW64_64KEY); err == nil {
			s.add(name, key, 0)
			_ = key.Close()
		}
	}
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Classes`, registry.READ|registry.WOW64_64KEY); err == nil {
		s.classes(`Classes\`, key)
		_ = key.Close()
	}
	return s.items, ctx.Err()
}

type settingsList struct {
	ctx   context.Context
	items []inventory.Item
}

func (s *settingsList) full() bool { return len(s.items) >= maxSettings || s.ctx.Err() != nil }

// add takes a key with everything below it.
func (s *settingsList) add(path string, key registry.Key, depth int) {
	names, _ := key.ReadValueNames(-1)
	for _, name := range names {
		if s.full() {
			return
		}
		item := inventory.Item{Kind: inventory.Setting, Name: path + `\` + name}
		item.Value, item.Hash = settingValue(key, name)
		s.items = append(s.items, item)
	}
	if depth < maxKeys {
		eachKey(key, func(name string, below registry.Key) { s.add(path+`\`+name, below, depth+1) })
	}
}

// classes says which program opens a kind of file or address. The parts of
// programs that only other programs use are left out.
func (s *settingsList) classes(path string, all registry.Key) {
	eachKey(all, func(name string, key registry.Key) {
		if s.full() {
			return
		}
		value := text(key, "")
		if command, err := registry.OpenKey(key, `shell\open\command`, registry.READ); err == nil {
			value = text(command, "")
			_ = command.Close()
		}
		if value != "" {
			s.items = append(s.items, inventory.Item{Kind: inventory.Setting, Name: path + name, Value: value[:min(len(value), maxValue)]})
		}
	})
}

// settingValue is a value as text, with a hash when that is not all of it.
func settingValue(key registry.Key, name string) (value, hash string) {
	size, kind, err := key.GetValue(name, nil)
	if err != nil {
		return "", ""
	}
	raw := make([]byte, size)
	if size, _, err = key.GetValue(name, raw); err != nil {
		return "", ""
	}
	raw = raw[:min(size, len(raw))]
	switch kind {
	case registry.SZ, registry.EXPAND_SZ:
		value = text(key, name)
	case registry.MULTI_SZ:
		lines, _, _ := key.GetStringsValue(name)
		value = strings.Join(lines, "; ")
	case registry.DWORD, registry.QWORD:
		number, _, _ := key.GetIntegerValue(name)
		return strconv.FormatUint(number, 10), ""
	default:
		value = hex.EncodeToString(raw[:min(len(raw), maxValue)])
	}
	if len(value) > maxValue || len(raw) > maxValue {
		sum := sha256.Sum256(raw)
		value, hash = value[:min(len(value), maxValue)], hex.EncodeToString(sum[:inventory.HashSize])
	}
	return strings.ToValidUTF8(value, ""), hash
}
