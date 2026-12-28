//go:build linux

package process

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// ToDisk waits until everything in a folder is on the disk. Without it a server
// that loses power can come back with files that have their size but not their
// content. Call it before anything says that the folder is complete.
func ToDisk(folder string) error {
	dir, err := os.Open(folder) //nolint:gosec // Our own folder.
	if err != nil {
		return err
	}
	return errors.Join(unix.Syncfs(int(dir.Fd())), dir.Close())
}
