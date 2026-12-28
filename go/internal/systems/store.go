package systems

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Files in the folder of a system. Next to them is one folder for each build:
// the one that is used, and one that is not finished.
const (
	recordFile = "system.json"
	logFile    = "build.log"
	// pictureFile is what a copy showed when the last build tried it.
	pictureFile = "screen.png"
)

// CleanFile is in the folder of a build. It has the list of a new machine, see
// package inventory, with gzip. The number goes up when machines list other
// things than before, so an old list is not compared with a new one.
const CleanFile = "clean-2.gz"

// record is what system.json has. It is the last thing a build writes, once a
// test copy was checked. A system without it is not built.
type record struct {
	// Folder is the build that is used.
	Folder string          `json:"folder"`
	System protocol.System `json:"system"`
}

// Store keeps built systems in the data folder.
type Store struct {
	root string

	mu sync.Mutex
	// uses counts who opens files in the folder of a build right now, and old
	// are the ones to delete once nobody does.
	uses map[string]int
	old  map[string]bool
}

// NewStore uses the folder systems in the data folder.
func NewStore(data string) *Store {
	return &Store{root: filepath.Join(data, "systems"), uses: map[string]int{}, old: map[string]bool{}}
}

func (s *Store) folder(id protocol.SystemID) string { return filepath.Join(s.root, string(id)) }

func (s *Store) read(id protocol.SystemID) (record, error) {
	var found record
	text, err := os.ReadFile(filepath.Join(s.folder(id), recordFile))
	if err != nil {
		return found, err
	}
	if err := protocol.Decode(text, &found); err != nil {
		return found, err
	}
	if found.System.ID != id || found.Folder == "" || filepath.Base(found.Folder) != found.Folder {
		return found, fmt.Errorf("%s has the file of another system", id)
	}
	return found, nil
}

// Use gives the folder with the files of a built system. They stay there until
// done is called, even when a new build takes over. Files that were opened can
// be used longer.
func (s *Store) Use(id protocol.SystemID) (dir string, done func(), err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found, err := s.read(id)
	if err != nil {
		return "", nil, err
	}
	dir = filepath.Join(s.folder(id), found.Folder)
	s.uses[dir]++
	return dir, sync.OnceFunc(func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.uses[dir]--
		if s.uses[dir] == 0 {
			delete(s.uses, dir)
			if s.old[dir] {
				delete(s.old, dir)
				_ = os.RemoveAll(dir) // The next start tries again.
			}
		}
	}), nil
}

// Put makes a finished build the one that is used, and deletes the one before.
func (s *Store) Put(system protocol.System, folder string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	before, _ := s.read(system.ID)
	if err := writeJSON(filepath.Join(s.folder(system.ID), recordFile), record{folder, system}); err != nil {
		return err
	}
	if before.Folder != "" && before.Folder != folder {
		return s.drop(filepath.Join(s.folder(system.ID), before.Folder))
	}
	return nil
}

// drop deletes the folder of a build. The caller holds the lock.
func (s *Store) drop(dir string) error {
	if s.uses[dir] > 0 {
		s.old[dir] = true
		return nil
	}
	return os.RemoveAll(dir)
}

// List gives every system of this version, and others that are still there.
func (s *Store) List() ([]protocol.System, error) {
	all := Catalog()
	entries, err := os.ReadDir(s.root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, entry := range entries {
		var id protocol.SystemID
		if id.UnmarshalText([]byte(entry.Name())) != nil {
			continue
		}
		found, err := s.read(id)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		at := slices.IndexFunc(all, func(one protocol.System) bool { return one.ID == id })
		switch {
		case err != nil && at >= 0:
			all[at].State = protocol.SystemFailed
			all[at].Error = protocol.Errorf("broken", "Its files can't be read. Build it again")
		case err != nil:
		case at >= 0:
			// What was built, with what this version knows about it.
			built := &all[at]
			built.State, built.Version = found.System.State, found.System.Version
			built.BuiltAt, built.DiskMb = found.System.BuiltAt, found.System.DiskMb
			built.Source, built.ExpiresAt = found.System.Source, found.System.ExpiresAt
		default:
			all = append(all, found.System)
		}
	}
	return all, nil
}

// Delete deletes a system with all its files.
func (s *Store) Delete(system protocol.System) (protocol.System, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	dir := s.folder(system.ID)
	// First this one, so half a system is never taken for a whole one.
	err := os.Remove(filepath.Join(dir, recordFile))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return system, err
	}
	system.State, system.Error, system.DiskMb = protocol.SystemNotBuilt, nil, 0
	system.BuiltAt, system.ExpiresAt, system.Source = time.Time{}, time.Time{}, nil
	return system, os.RemoveAll(dir)
}

func writeJSON(path string, value any) error {
	text, err := protocol.Encode(value)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path+".new", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(text)
	if err := errors.Join(err, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}
