//go:build linux

package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// serverUser is who the server runs as. The program freshboot-server switches
// to it. It is not in /etc/passwd, and machines have ids from 60000 up.
const serverUser = 8400

// serverFolders belong to the server. src/backend/db/data-dir.ts says what is
// in them, and a new one has to be in both places.
var serverFolders = []string{"db", "apps", "results", "uploads", "keys"}

// hostRights is all the host program can do as root: give files and processes
// to the user of a machine, look after them, and end them.
var hostRights = map[string]uintptr{
	"chown": unix.CAP_CHOWN, "dac_override": unix.CAP_DAC_OVERRIDE, "fowner": unix.CAP_FOWNER,
	"kill": unix.CAP_KILL, "setgid": unix.CAP_SETGID, "setuid": unix.CAP_SETUID,
}

// hostCommand starts the host program without the rights it does not need.
func hostCommand() []string {
	keep := "-all"
	for name := range hostRights {
		keep += ",+" + name
	}
	return []string{"setpriv", "--bounding-set=" + keep, "--inh-caps=-all", "--no-new-privs", "freshboot-host"}
}

// dropRights keeps what the host program needs, and what it takes to start a
// program with fewer rights than we have.
func dropRights() error {
	keep := map[uintptr]bool{unix.CAP_SETPCAP: true}
	for _, right := range hostRights {
		keep[right] = true
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var sets [2]unix.CapUserData
	if err := unix.Capget(&header, &sets[0]); err != nil {
		return err
	}
	var kept [2]uint32
	for right := range uintptr(unix.CAP_LAST_CAP + 1) {
		if keep[right] {
			kept[right/32] |= 1 << (right % 32)
			continue
		}
		// An older kernel does not know the newest ones, that is EINVAL.
		// Go has many threads, and each has its own rights.
		_, _, err := syscall.AllThreadsSyscall(unix.SYS_PRCTL, unix.PR_CAPBSET_DROP, right, 0)
		if err != 0 && err != unix.EINVAL {
			return err
		}
	}
	for i := range sets {
		sets[i].Permitted &= kept[i]
		sets[i].Effective = sets[i].Permitted
		sets[i].Inheritable = 0
	}
	//nolint:gosec // The kernel reads both during the call.
	_, _, err := syscall.AllThreadsSyscall(unix.SYS_CAPSET,
		uintptr(unsafe.Pointer(&header)), uintptr(unsafe.Pointer(&sets[0])), 0)
	if err != 0 {
		return err
	}
	return nil
}

func explain(folder string, err error) error {
	switch {
	case errors.Is(err, unix.EROFS):
		return fmt.Errorf("%s is read only. Mount it without :ro: %w", folder, err)
	case errors.Is(err, unix.ENOSPC), errors.Is(err, unix.EDQUOT):
		return fmt.Errorf("the disk of %s is full: %w", folder, err)
	}
	return fmt.Errorf("can't write to %s. Use a Docker volume, or a folder on a disk of this computer that root may change. "+
		"With SELinux, add :Z to the folder: %w", folder, err)
}

// prepareData makes the folders of the server and gives them to it. The rest of
// the data folder belongs to root, so the server can't get at the systems.
func prepareData(folder string, server, root bool) error {
	//nolint:gosec // Machines run as other users and have to get to their folders.
	if err := os.MkdirAll(folder, 0o755); err != nil {
		return explain(folder, err)
	}
	info, err := os.Stat(folder)
	if err != nil {
		return explain(folder, err)
	}
	if root && info.Mode()&0o001 == 0 {
		if err := os.Chmod(folder, info.Mode().Perm()|0o011); err != nil {
			return explain(folder, err)
		}
	}
	test, err := os.CreateTemp(folder, ".write-*")
	if err != nil {
		return explain(folder, err)
	}
	_, err = test.WriteString("Freshboot")
	if err = errors.Join(err, test.Close(), os.Remove(test.Name())); err != nil {
		return explain(folder, err)
	}
	if !server || !root {
		return nil
	}
	for _, name := range serverFolders {
		path := filepath.Join(folder, name)
		if err := os.Mkdir(path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return explain(folder, err)
		}
		if err := giveToServer(path); err != nil {
			return explain(folder, err)
		}
	}
	return nil
}

// giveToServer changes the owner of a folder and all in it, for example after
// the data was copied from another computer.
func giveToServer(path string) error {
	var info unix.Stat_t
	if err := unix.Lstat(path, &info); err != nil {
		return err
	}
	if info.Mode&unix.S_IFMT != unix.S_IFDIR {
		return fmt.Errorf("%s is not a folder", path)
	}
	if info.Uid == serverUser && info.Gid == serverUser {
		return nil
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	// The folder itself is last, so this starts again when it was interrupted.
	err = fs.WalkDir(root.FS(), ".", func(inside string, _ fs.DirEntry, err error) error {
		if err != nil || inside == "." {
			return err
		}
		return root.Lchown(inside, serverUser, serverUser)
	})
	if err := errors.Join(err, root.Close()); err != nil {
		return err
	}
	return os.Lchown(path, serverUser, serverUser)
}
