package screen

import (
	"os"

	"golang.org/x/sys/unix"
)

// widen makes for fewer, larger writes. It works without, only slower.
func widen(pipe *os.File) {
	if raw, err := pipe.SyscallConn(); err == nil {
		_ = raw.Control(func(fd uintptr) { _, _ = unix.FcntlInt(fd, unix.F_SETPIPE_SZ, 1<<20) })
	}
}
