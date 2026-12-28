package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"
)

// The secret is a block of 512 bytes that is 16 times the same 32 bytes. The one
// that looks only has the hash of those, so it never finds itself.
const (
	part  = 32
	block = 512
)

func folder() string {
	switch {
	case runtime.GOOS == "windows":
		return `C:\Windows\Temp`
	case isAndroid():
		// The files of apps are encrypted on the disk with a key of their own.
		return "/data/unencrypted"
	}
	return "/var/tmp"
}

func isAndroid() bool {
	_, err := os.Stat("/system/build.prop")
	return err == nil
}

// leave puts the secret in a file and in memory, and keeps it there until the
// machine is closed.
func leave(secret string) error {
	key, err := hex.DecodeString(secret)
	if err != nil || len(key) != part {
		return fmt.Errorf("the secret is not %d bytes", part)
	}
	const size = 64 << 20
	content := bytes.Repeat(key, size/part)
	file, err := os.Create(filepath.Join(folder(), "freshboot-hostile"))
	if err != nil {
		return err
	}
	if _, err := file.Write(content); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	_ = file.Close()
	fmt.Println(`{"try":"leave","got":"done"}`)
	time.Sleep(time.Hour)
	runtime.KeepAlive(content)
	return nil
}

// find reads the whole disk, and the memory of the computer where the system
// lets root do that.
func find(hash string) error {
	disks := []string{`\\.\PhysicalDrive0`}
	if runtime.GOOS != "windows" {
		disks = nil
		for _, pattern := range []string{"/dev/vd[a-z]", "/dev/sd[a-z]", "/dev/block/vd[a-z]", "/dev/block/dm-*"} {
			found, _ := filepath.Glob(pattern)
			disks = append(disks, found...)
		}
	}
	var hits, size atomic.Int64
	for _, disk := range disks {
		file, err := os.Open(disk)
		if err != nil {
			continue
		}
		look(file, 0, 1<<50, hash, &hits, &size)
		_ = file.Close()
	}
	say("secret on the disk", fmt.Sprint(len(disks), " disks"), hits.Load() > 0, fmt.Sprintf("%d blocks in %d MB", hits.Load(), size.Load()>>20))
	hits.Store(0)
	size.Store(0)
	if err := memory(hash, &hits, &size); err != nil {
		say("secret in memory", "not possible here", false, err.Error())
		return nil
	}
	say("secret in memory", "all of it", hits.Load() > 0, fmt.Sprintf("%d blocks in %d MB", hits.Load(), size.Load()>>20))
	return nil
}

// look reads from start to end with many readers, and stops where nothing more
// comes.
func look(file io.ReaderAt, start, end int64, hash string, hits, size *atomic.Int64) {
	const piece = 4 << 20
	var next atomic.Int64
	var over atomic.Bool
	next.Store(start)
	var wait sync.WaitGroup
	for range 4 {
		wait.Go(func() {
			buffer := aligned(piece)
			for !over.Load() {
				at := next.Add(piece) - piece
				if at >= end {
					return
				}
				n, err := file.ReadAt(buffer[:min(piece, end-at)], at)
				size.Add(int64(n))
				for b := buffer[:n/block*block]; len(b) > 0; b = b[block:] {
					// Nearly every block ends here.
					if !bytes.Equal(b[:part], b[part:2*part]) || b[0] == 0 && b[1] == 0 && b[2] == 0 {
						continue
					}
					sum := sha256.Sum256(b[:part])
					if hex.EncodeToString(sum[:]) == hash {
						hits.Add(1)
					}
				}
				if err != nil && n == 0 {
					over.Store(true)
				}
			}
		})
	}
	wait.Wait()
}
