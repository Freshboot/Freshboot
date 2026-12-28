package guest

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/xml"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

var inventoryRoot = os.Getenv("SystemDrive") + `\`

var inventoryParts = []func(context.Context) ([]inventory.Item, error){
	accounts, programs, storeApps, owners, services, startups, tasks, environments, certificates, firewall, handlers, extensions, settings,
}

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

// madeAfterStart says if a file or folder is newer than the start of Windows. The
// time since then goes on in a copy, so this is before the copy was opened.
func madeAfterStart(info fs.FileInfo) bool {
	about, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && time.Unix(0, about.CreationTime.Nanoseconds()).After(time.Now().Add(-windows.DurationSinceBoot()))
}

// goLast lets other programs run before this goroutine until the returned
// function is called.
func goLast() func() {
	const lowest, normal = -2, 0
	runtime.LockOSThread()
	set := func(priority int) bool {
		thread, err := windows.GetCurrentThread()
		if err != nil {
			return false
		}
		result, _, _ := procSetThreadPriority.Call(uintptr(thread), uintptr(priority))
		return result != 0
	}
	set(lowest)
	return func() {
		// A thread that can't go back ends with its goroutine.
		if set(normal) {
			runtime.UnlockOSThread()
		}
	}
}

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

// owners are the files of programs that Windows Installer put there. It keeps
// the most important file of each part of a program.
func owners(ctx context.Context) (items []inventory.Item, _ error) {
	users, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UserData`, registry.READ|registry.WOW64_64KEY)
	if err != nil {
		return nil, nil //nolint:nilerr // Nothing was installed like that.
	}
	defer func() { _ = users.Close() }()
	eachKey(users, func(_ string, user registry.Key) {
		names := map[string]string{}
		if products, err := registry.OpenKey(user, "Products", registry.READ); err == nil {
			eachKey(products, func(id string, product registry.Key) {
				if about, err := registry.OpenKey(product, "InstallProperties", registry.READ); err == nil {
					names[id] = text(about, "DisplayName")
					_ = about.Close()
				}
			})
			_ = products.Close()
		}
		components, err := registry.OpenKey(user, "Components", registry.READ)
		if err != nil {
			return
		}
		defer func() { _ = components.Close() }()
		eachKey(components, func(_ string, component registry.Key) {
			products, _ := component.ReadValueNames(-1)
			for _, id := range products {
				path := text(component, id)
				// A shared file has a question mark in place of the colon. Those
				// that begin with digits are keys of the registry.
				if names[id] == "" || len(path) < 4 || path[1] != ':' && path[1] != '?' || strings.HasSuffix(path, `\`) || ctx.Err() != nil {
					continue
				}
				items = append(items, inventory.Item{Kind: inventory.Owner, Name: path[:1] + ":" + path[2:], Value: names[id]})
			}
		})
	})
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
		kind := "service"
		if number, _, err := key.GetIntegerValue("Type"); err == nil && number&0xF != 0 {
			kind = "driver"
		}
		value := inventory.Parts(serviceStarts[start], kind, text(key, "ObjectName"), text(key, "ImagePath"))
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

// task is what we read of the XML of a scheduled task.
type task struct {
	Triggers struct {
		Each []struct{ XMLName xml.Name } `xml:",any"`
	}
	Principals struct {
		Principal []struct {
			UserID  string `xml:"UserId"`
			GroupID string `xml:"GroupId"`
		}
	}
	Settings struct{ Enabled string }
	Actions  struct {
		Exec []struct{ Command, Arguments string }
		Com  []struct {
			ClassID string `xml:"ClassId"`
		} `xml:"ComHandler"`
	}
}

// readTask reads the file of a scheduled task, which is UTF-16 most of the time.
func readTask(content []byte) (value string, ok bool) {
	if len(content) >= 2 && content[0] == 0xFF && content[1] == 0xFE {
		wide := make([]uint16, 0, len(content)/2)
		for i := 2; i+1 < len(content); i += 2 {
			wide = append(wide, uint16(content[i])|uint16(content[i+1])<<8)
		}
		content = []byte(string(utf16.Decode(wide)))
	}
	var found task
	reader := xml.NewDecoder(bytes.NewReader(content))
	reader.CharsetReader = func(_ string, in io.Reader) (io.Reader, error) { return in, nil }
	if err := reader.Decode(&found); err != nil {
		return "", false
	}
	state, account := "enabled", ""
	if strings.EqualFold(strings.TrimSpace(found.Settings.Enabled), "false") {
		state = "disabled"
	}
	for _, principal := range found.Principals.Principal {
		account = cmp.Or(principal.UserID, principal.GroupID)
	}
	var when, does []string
	for _, trigger := range found.Triggers.Each {
		// Like LogonTrigger and CalendarTrigger.
		when = append(when, strings.ToLower(strings.TrimSuffix(trigger.XMLName.Local, "Trigger")))
	}
	for _, one := range found.Actions.Exec {
		does = append(does, strings.TrimSpace(one.Command+" "+one.Arguments))
	}
	for _, one := range found.Actions.Com {
		does = append(does, one.ClassID)
	}
	return inventory.Parts(state, strings.Join(when, ", "), account, strings.Join(does, "; ")), true
}

func tasks(context.Context) (items []inventory.Item, _ error) {
	root := inventoryRoot + `Windows\System32\Tasks`
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil //nolint:nilerr // It is gone.
		}
		if value, ok := readTask(readSome(path)); ok {
			items = append(items, inventory.Item{Kind: inventory.Task, Name: strings.TrimPrefix(path, root), Value: value})
		}
		return nil
	})
	return items, nil
}

// certificates are the ones for which this computer or a person trusts others.
// Windows gets the ones of its own program by itself, and keeps them elsewhere.
func certificates(context.Context) (items []inventory.Item, _ error) {
	for _, store := range []string{"ROOT", "TrustedPublisher", "TrustedPeople"} {
		for _, place := range places(`SOFTWARE\Microsoft\SystemCertificates\` + store + `\Certificates`) {
			if !strings.HasPrefix(place.name, "32 bit") { // The same ones once more.
				eachKey(place.key, func(id string, key registry.Key) {
					blob, _, _ := key.GetBinaryValue("Blob")
					items = append(items, inventory.Item{
						Kind: inventory.Certificate, Name: place.name + store + `\` + id, Value: certificateOf(certificateIn(blob)),
					})
				})
			}
			_ = place.key.Close()
		}
	}
	return items, nil
}

// certificateIn finds the certificate between the other properties Windows keeps
// with it. Each has a number, a second one that does not matter, and its length.
func certificateIn(blob []byte) []byte {
	const content = 32
	for len(blob) >= 12 {
		id, size := binary.LittleEndian.Uint32(blob), uint64(binary.LittleEndian.Uint32(blob[8:]))
		if blob = blob[12:]; size > uint64(len(blob)) {
			return nil
		}
		if id == content {
			return blob[:size]
		}
		blob = blob[size:]
	}
	return nil
}

// values gives every value of a key as items.
func values(kind byte, name string, key registry.Key, most int) (items []inventory.Item) {
	names, _ := key.ReadValueNames(-1)
	for _, one := range names {
		value, _, err := key.GetStringValue(one)
		if err != nil {
			value, _ = settingValue(key, one)
		}
		items = append(items, inventory.Item{Kind: kind, Name: name + one, Value: strings.ToValidUTF8(value[:min(len(value), most)], "")})
	}
	return items
}

func environments(context.Context) (items []inventory.Item, _ error) {
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`, registry.READ); err == nil {
		items = values(inventory.Environment, "", key, 8<<10)
		_ = key.Close()
	}
	for person, home := range people() {
		if key, err := registry.OpenKey(home, "Environment", registry.READ); err == nil {
			items = append(items, values(inventory.Environment, person+" ", key, 8<<10)...)
			_ = key.Close()
		}
		_ = home.Close()
	}
	return items, nil
}

func firewall(context.Context) (items []inventory.Item, _ error) {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules`, registry.READ)
	if err != nil {
		return nil, err
	}
	defer func() { _ = key.Close() }()
	return values(inventory.Firewall, "", key, 2000), nil
}

// allClasses calls do with the classes of the computer and of each person.
func allClasses(do func(person string, classes registry.Key)) {
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Classes`, registry.READ|registry.WOW64_64KEY); err == nil {
		do("", key)
		_ = key.Close()
	}
	for person, home := range people() {
		if key, err := registry.OpenKey(home, `Software\Classes`, registry.READ); err == nil {
			do(person+" ", key)
			_ = key.Close()
		}
		_ = home.Close()
	}
}

// below gives the default value of a key in another one.
func below(in registry.Key, path string) string {
	key, err := registry.OpenKey(in, path, registry.READ)
	if err != nil {
		return ""
	}
	defer func() { _ = key.Close() }()
	return text(key, "")
}

const openCommand = `\shell\open\command`

// handlers says which program opens a kind of file or link.
func handlers(ctx context.Context) (items []inventory.Item, _ error) {
	allClasses(func(person string, classes registry.Key) {
		names, _ := classes.ReadSubKeyNames(-1)
		for _, name := range names {
			if ctx.Err() != nil {
				return
			}
			add := func(what, who, command string) {
				items = append(items, inventory.Item{
					Kind: inventory.Handler, Name: inventory.Parts(what, person+who), Value: command[:min(len(command), maxValue)],
				})
			}
			key, err := registry.OpenKey(classes, name, registry.READ)
			if err != nil {
				continue
			}
			if strings.HasPrefix(name, ".") {
				who := map[string]bool{text(key, ""): true}
				if more, err := registry.OpenKey(key, "OpenWithProgids", registry.READ); err == nil {
					ids, _ := more.ReadValueNames(-1)
					for _, id := range ids {
						who[id] = true
					}
					_ = more.Close()
				}
				for id := range who {
					if id != "" {
						add(name, id, below(classes, id+openCommand))
					}
				}
			} else if _, _, err := key.GetValue("URL Protocol", nil); err == nil {
				add(name+":", name, below(key, openCommand[1:]))
			}
			_ = key.Close()
		}
	})
	return items, nil
}

// extensions are what the desktop loads or shows for files and folders.
func extensions(context.Context) (items []inventory.Item, _ error) {
	program := func(classes registry.Key, id string) string {
		return cmp.Or(below(classes, `CLSID\`+id+`\InprocServer32`), below(classes, `CLSID\`+id+`\LocalServer32`), id)
	}
	allClasses(func(person string, classes registry.Key) {
		for _, of := range []string{"*", "AllFilesystemObjects", "Directory", `Directory\Background`, "Drive", "Folder", "SystemFileAssociations"} {
			for _, kind := range []string{"ContextMenuHandlers", "PropertySheetHandlers", "CopyHookHandlers", "DragDropHandlers"} {
				if key, err := registry.OpenKey(classes, of+`\shellex\`+kind, registry.READ); err == nil {
					eachKey(key, func(name string, handler registry.Key) {
						id := cmp.Or(text(handler, ""), name)
						if !strings.HasPrefix(id, "{") {
							id = name
						}
						items = append(items, inventory.Item{
							Kind: inventory.Extension, Name: person + of + `\` + kind + `\` + name, Value: program(classes, id),
						})
					})
					_ = key.Close()
				}
			}
			if key, err := registry.OpenKey(classes, of+`\shell`, registry.READ); err == nil {
				eachKey(key, func(name string, verb registry.Key) {
					items = append(items, inventory.Item{
						Kind: inventory.Extension, Name: person + of + `\shell\` + name, Value: below(verb, "command"),
					})
				})
				_ = key.Close()
			}
		}
	})
	const icons = `SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers`
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, icons, registry.READ|registry.WOW64_64KEY); err == nil {
		eachKey(key, func(name string, one registry.Key) {
			items = append(items, inventory.Item{Kind: inventory.Extension, Name: `Icons\` + name, Value: text(one, "")})
		})
		_ = key.Close()
	}
	return items, nil
}

// microsoftKeys are the ones in the part of Microsoft where other programs put
// something. Windows changes the rest by itself all the time.
var microsoftKeys = []string{
	`Windows\CurrentVersion\App Paths`, `Windows\CurrentVersion\Policies`, `Windows\CurrentVersion\SharedDLLs`,
	`Windows\CurrentVersion\Explorer\Browser Helper Objects`, `Windows NT\CurrentVersion\Image File Execution Options`,
	`Active Setup\Installed Components`,
}

// settings are the parts of the registry where apps keep something. All of it
// would be half a million values that Windows changes by itself.
func settings(ctx context.Context) ([]inventory.Item, error) {
	s := settingsList{ctx: ctx}
	for _, place := range places("SOFTWARE") {
		eachKey(place.key, func(part string, key registry.Key) {
			switch strings.ToLower(part) {
			case "microsoft", "classes", "wow6432node":
			default:
				s.add(place.name+`Software\`+part, key, 0)
			}
		})
		_ = place.key.Close()
	}
	for _, path := range microsoftKeys {
		for _, place := range places(`SOFTWARE\Microsoft\` + path) {
			s.add(place.name+`Software\Microsoft\`+path, place.key, 0)
			_ = place.key.Close()
		}
	}
	allClasses(func(person string, classes registry.Key) { s.classes(person+`Classes\`, classes) })
	return s.items, ctx.Err()
}

type settingsList struct {
	ctx   context.Context
	items []inventory.Item
}

func (s *settingsList) full() bool { return len(s.items) >= maxSettings || s.ctx.Err() != nil }

// add takes a key with everything below it. The key itself is there too, with
// its default value, so an empty one that was left behind shows.
func (s *settingsList) add(path string, key registry.Key, depth int) {
	names, _ := key.ReadValueNames(-1)
	if !slices.Contains(names, "") {
		names = append(names, "")
	}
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

// classes are the kinds of files that a program knows, and the parts of programs
// that others can use, with the file they are in.
func (s *settingsList) classes(path string, all registry.Key) {
	add := func(name, value string) {
		if value != "" && !s.full() {
			s.items = append(s.items, inventory.Item{Kind: inventory.Setting, Name: path + name, Value: value[:min(len(value), maxValue)]})
		}
	}
	names, _ := all.ReadSubKeyNames(-1)
	for _, name := range names {
		if key, err := registry.OpenKey(all, name, registry.READ); err == nil {
			add(name, cmp.Or(below(key, openCommand[1:]), text(key, "")))
			_ = key.Close()
		}
	}
	if key, err := registry.OpenKey(all, "CLSID", registry.READ); err == nil {
		names, _ := key.ReadSubKeyNames(-1)
		for _, id := range names {
			if s.full() {
				break
			}
			add(`CLSID\`+id, cmp.Or(below(key, id+`\InprocServer32`), below(key, id+`\LocalServer32`)))
		}
		_ = key.Close()
	}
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
