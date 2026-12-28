package guest

import (
	"encoding/binary"
	"errors"
	"os"
	"strings"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

// position is a place in the journal of the disk with Windows. NTFS notes there
// which files were made, changed and deleted.
type position struct {
	journal uint64
	next    int64
}

const (
	queryJournal = 0x900f4 // FSCTL_QUERY_USN_JOURNAL
	readJournal  = 0x900bb // FSCTL_READ_USN_JOURNAL

	// madeHere are the reasons for a new name: USN_REASON_FILE_CREATE and
	// USN_REASON_RENAME_NEW_NAME.
	madeHere = 0x100 | 0x2000
)

func openVolume() (windows.Handle, error) {
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	return windows.CreateFile(wide(`\\.\`+strings.TrimSuffix(inventoryRoot, `\`)), windows.GENERIC_READ, share, nil, windows.OPEN_EXISTING, 0, 0)
}

// journalNow is the end of the journal.
func journalNow() (at position, err error) {
	volume, err := openVolume()
	if err != nil {
		return at, err
	}
	defer func() { _ = windows.CloseHandle(volume) }()
	// The number, the first place and the next one, and more that we don't need.
	var about [7]uint64
	var size uint32
	err = windows.DeviceIoControl(volume, queryJournal, nil, 0, (*byte)(unsafe.Pointer(&about)), uint32(unsafe.Sizeof(about)), &size, nil)
	return position{about[0], int64(about[2])}, err
}

// changes reads the journal from here to its end. It fails when the journal was
// made again or no longer goes back that far.
func (p position) changes() (map[string]map[string]bool, error) {
	volume, err := openVolume()
	if err != nil {
		return nil, err
	}
	defer func() { _ = windows.CloseHandle(volume) }()
	type name struct {
		folder uint64
		name   string
	}
	names := map[name]bool{}
	from := struct {
		start         int64
		reasons, only uint32
		timeout, wait uint64
		journal       uint64
	}{start: p.next, reasons: ^uint32(0), journal: p.journal}
	buffer := make([]byte, 256<<10)
	for {
		var size uint32
		err := windows.DeviceIoControl(volume, readJournal, (*byte)(unsafe.Pointer(&from)), uint32(unsafe.Sizeof(from)), &buffer[0], uint32(len(buffer)), &size, nil)
		if err != nil {
			return nil, err
		}
		if size <= 8 {
			break
		}
		from.start = int64(binary.LittleEndian.Uint64(buffer))
		for rest := buffer[8:size]; len(rest) >= 60; {
			// USN_RECORD_V2. The name is the last part.
			length := int(binary.LittleEndian.Uint32(rest))
			nameSize, nameAt := int(binary.LittleEndian.Uint16(rest[56:])), int(binary.LittleEndian.Uint16(rest[58:]))
			if length < 60 || length > len(rest) || nameAt+nameSize > length || binary.LittleEndian.Uint16(rest[4:]) != 2 {
				return nil, errors.New("the journal of the disk has an unknown format")
			}
			text := make([]uint16, nameSize/2)
			for i := range text {
				text[i] = binary.LittleEndian.Uint16(rest[nameAt+2*i:])
			}
			one := name{binary.LittleEndian.Uint64(rest[16:]), strings.ToLower(string(utf16.Decode(text)))}
			names[one] = names[one] || binary.LittleEndian.Uint32(rest[40:])&madeHere != 0
			rest = rest[length:]
		}
	}
	paths, changed := map[uint64]string{}, map[string]map[string]bool{}
	for one, made := range names {
		path, asked := paths[one.folder]
		if !asked {
			if path, err = folderByID(volume, one.folder); err != nil {
				return nil, err
			}
			paths[one.folder] = path
		}
		if path == "" {
			continue
		}
		if changed[path] == nil {
			changed[path] = map[string]bool{}
		}
		changed[path][one.name] = made
	}
	return changed, nil
}

// folderByID is where a folder is now, in lower case. One that was deleted gives
// nothing, since the folder it was in changed too.
func folderByID(volume windows.Handle, id uint64) (string, error) {
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	about := struct {
		size, kind uint32
		id         [2]uint64
	}{size: 24, id: [2]uint64{id}}
	handle, _, err := procOpenFileByID.Call(uintptr(volume), pointer(&about), 0, share, 0, windows.FILE_FLAG_BACKUP_SEMANTICS)
	if windows.Handle(handle) == windows.InvalidHandle {
		return "", unlessGone(err)
	}
	defer func() { _ = windows.CloseHandle(windows.Handle(handle)) }()
	var path [windows.MAX_LONG_PATH]uint16
	size, err := windows.GetFinalPathNameByHandle(windows.Handle(handle), &path[0], uint32(len(path)), 0)
	if err != nil {
		return "", unlessGone(err)
	}
	if int(size) > len(path) {
		return "", errors.New("the path of a folder is too long")
	}
	return strings.ToLower(strings.TrimPrefix(windows.UTF16ToString(path[:]), `\\?\`)), nil
}

// unlessGone leaves out what Windows says about a folder that was deleted, or
// will be when the last program closes it.
func unlessGone(err error) error {
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) || errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_DELETE_PENDING) || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
