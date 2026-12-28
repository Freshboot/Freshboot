//go:build linux

package vm

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// The busy parts of a new copy are huge pages, see touched.go. Linux gives them
// at once while it has free ones. When its free memory is in small pieces or full
// of files, it has to make them first, which can take seconds. So we make it do
// that while nobody waits: enough for one copy of each system.

const (
	stockEvery = 15 * time.Second
	// stockRest is the pause after we made some, and stockGiveUp after that did
	// not help.
	stockRest, stockGiveUp = time.Minute, 10 * time.Minute
	// stockQuiet is how long nothing may have opened.
	stockQuiet = 10 * time.Second
	// stockShare is how much of the memory of the server it is at most: one part
	// of it.
	stockShare = 8
)

// keepStock looks after the free huge pages until ctx ends.
func (e *Engine) keepStock(ctx context.Context) {
	wait := stockEvery
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		want := e.wantedParts()
		wait = stockEvery
		if freeParts() >= want || !e.quiet() {
			continue
		}
		wait = stockRest
		if err := e.makeParts(ctx, want); err != nil {
			e.config.Log.Warn("could not make huge pages", "error", err)
			wait = stockGiveUp
		} else if e.quiet() && freeParts() < want/2 {
			wait = stockGiveUp
		}
	}
}

// quiet says if nothing opened lately.
func (e *Engine) quiet() bool {
	return time.Since(time.Unix(0, e.lastOpen.Load())) > stockQuiet
}

// wantedParts is how many busy parts one copy of each system needs together.
func (e *Engine) wantedParts() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	want := 0
	for dir := range e.states {
		if info, err := os.Stat(filepath.Join(dir, busyFile)); err == nil {
			want += int(info.Size() / 4)
		}
	}
	var server unix.Sysinfo_t
	if unix.Sysinfo(&server) != nil {
		return 0
	}
	return min(want, int(server.Totalram*uint64(server.Unit)/stockShare/partSize))
}

// makeParts takes so many huge pages and gives them back.
func (e *Engine) makeParts(ctx context.Context, count int) error {
	memory, err := unix.Mmap(-1, 0, count*partSize, unix.PROT_READ|unix.PROT_WRITE,
		unix.MAP_PRIVATE|unix.MAP_ANONYMOUS|unix.MAP_NORESERVE)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Munmap(memory) }()
	if err := unix.Madvise(memory, unix.MADV_HUGEPAGE); err != nil {
		return err
	}
	const step = 16 * partSize
	for at := 0; at < len(memory); at += step {
		// Whoever opens a machine now needs the processors and the memory.
		if ctx.Err() != nil || !e.quiet() {
			return nil
		}
		if err := unix.Madvise(memory[at:min(at+step, len(memory))], unix.MADV_POPULATE_WRITE); err != nil {
			return err
		}
	}
	return nil
}

// freeParts is how many huge pages are free.
func freeParts() int {
	list, err := os.ReadFile("/proc/buddyinfo")
	if err != nil {
		return 0
	}
	return countParts(string(list))
}

// countParts reads /proc/buddyinfo. A line has how many free blocks a zone has of
// each size, from one page, each twice as large as the one before.
func countParts(list string) int {
	const first = 4 // Node 0, zone Normal
	free := 0
	for line := range strings.Lines(list) {
		fields := strings.Fields(line)
		for i := first; i < len(fields); i++ {
			count, err := strconv.Atoi(fields[i])
			if size := pageSize << (i - first); err == nil && size >= partSize {
				free += count * (size / partSize)
			}
		}
	}
	return free
}
