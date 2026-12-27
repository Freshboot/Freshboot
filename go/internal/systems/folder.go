package systems

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// infoFile has the protocol.System of a built system. It is written last, once
// a test copy was checked. A folder without it is not a system.
const infoFile = "system.json"

// Dir is the folder of a system.
func Dir(data string, id protocol.SystemID) string {
	return filepath.Join(data, "systems", string(id))
}

// Write says that the system in its folder is complete.
func Write(data string, system protocol.System) error {
	text, err := protocol.Encode(system)
	if err != nil {
		return err
	}
	path := filepath.Join(Dir(data, system.ID), infoFile)
	if err := os.WriteFile(path+".new", text, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

// Folder keeps systems in the data folder. It implements Builder.
type Folder struct{ Data string }

// List implements Builder. A system that is there but not in the catalog of this
// version can still be used.
func (f Folder) List() ([]protocol.System, error) {
	all := Catalog()
	folders, err := os.ReadDir(filepath.Join(f.Data, "systems"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, folder := range folders {
		text, err := os.ReadFile(filepath.Join(f.Data, "systems", folder.Name(), infoFile))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		var system protocol.System
		if err == nil {
			err = protocol.Decode(text, &system)
		}
		at := slices.IndexFunc(all, func(s protocol.System) bool { return string(s.ID) == folder.Name() })
		switch {
		case err != nil && at >= 0:
			all[at].State = protocol.SystemFailed
			all[at].Error = protocol.Errorf("broken", "Its files can't be read. Build it again")
		case err != nil || string(system.ID) != folder.Name():
		case at >= 0:
			all[at] = system
		default:
			all = append(all, system)
		}
	}
	return all, nil
}

// Build implements Builder.
func (Folder) Build(_ context.Context, system protocol.System, _ []protocol.Accepted, _ func(protocol.BuildProgress)) (protocol.System, error) {
	return system, protocol.Errorf(protocol.CodeNotSupported, "This version can't build systems yet")
}

// Delete implements Builder.
func (f Folder) Delete(system protocol.System) (protocol.System, error) {
	dir := Dir(f.Data, system.ID)
	// First this one, so half a system is never taken for a whole one.
	err := os.Remove(filepath.Join(dir, infoFile))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return system, err
	}
	system.State, system.Error, system.DiskMb = protocol.SystemNotBuilt, nil, 0
	system.BuiltAt = protocol.System{}.BuiltAt
	return system, os.RemoveAll(dir)
}
