//go:build linux

package vm

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

const (
	page  = 4096
	chunk = 1 << 20
	// readable is the mode of installed and saved files. Machines get them as
	// open files, they can't get into the folders.
	readable = 0o444
)

// eachPart reads the parts of a file that have data, and leaves out holes.
func eachPart(ctx context.Context, file *os.File, do func(data []byte, at int64) error) error {
	buffer := make([]byte, chunk)
	for at := int64(0); ; {
		start, err := unix.Seek(int(file.Fd()), at, unix.SEEK_DATA)
		if errors.Is(err, unix.ENXIO) {
			return nil // Only holes from here.
		}
		if err != nil {
			return err
		}
		end, err := unix.Seek(int(file.Fd()), start, unix.SEEK_HOLE)
		if err != nil {
			return err
		}
		for at = start; at < end; {
			if err := ctx.Err(); err != nil {
				return err
			}
			n, err := file.ReadAt(buffer[:min(chunk, end-at)], at)
			if n == 0 {
				if errors.Is(err, io.EOF) {
					return nil
				}
				return err
			}
			if err := do(buffer[:n], at); err != nil {
				return err
			}
			at += int64(n)
		}
	}
}

func readAll(ctx context.Context, path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	return eachPart(ctx, file, func([]byte, int64) error { return nil })
}

// copySparse writes a new file that everyone may read and nobody may write.
// What is zero becomes a hole.
func copySparse(ctx context.Context, to string, from *os.File) (err error) {
	info, err := from.Stat()
	if err != nil {
		return err
	}
	file, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o400)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	if err := file.Chmod(readable); err != nil {
		return err
	}
	if err := file.Truncate(info.Size()); err != nil {
		return err
	}
	zero := make([]byte, page)
	return eachPart(ctx, from, func(data []byte, at int64) error {
		// Whole runs of pages with data are written at once.
		for start := 0; start < len(data); {
			end := start
			for end < len(data) && !bytes.Equal(data[end:min(end+page, len(data))], zero[:min(page, len(data)-end)]) {
				end = min(end+page, len(data))
			}
			if end > start {
				if _, err := file.WriteAt(data[start:end], at+int64(start)); err != nil {
					return err
				}
			}
			start = end + page
		}
		return nil
	})
}

func copyFile(ctx context.Context, to, from string) error {
	file, err := os.Open(from)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	return copySparse(ctx, to, file)
}
