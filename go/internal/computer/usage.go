//go:build linux

// Package computer looks at the server that the host program runs on: how full
// it is, and if it can run machines.
package computer

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/host"
)

const mb = 1 << 20

// Meter measures how full the server is.
type Meter struct {
	// Data is the folder whose disk counts.
	Data string
	// root is another place for /proc and /sys in tests.
	root string

	mu      sync.Mutex
	at      time.Time
	busy    float64
	all     float64
	percent float64
}

// Usage is what Linux says right now. What can't be read counts as nothing free.
func (m *Meter) Usage() host.Usage {
	var usage host.Usage
	usage.Total.MemoryMb, usage.Free.MemoryMb = m.memory()
	var disk unix.Statfs_t
	if unix.Statfs(m.Data, &disk) == nil {
		usage.Total.DiskMb = int(disk.Blocks * uint64(disk.Bsize) / mb)
		usage.Free.DiskMb = int(disk.Bavail * uint64(disk.Bsize) / mb)
	}
	usage.CPUPercent = m.cpu()
	return usage
}

// memory is what the kernel and the container allow, whichever is less.
func (m *Meter) memory() (total, free int) {
	info := m.numbers("/proc/meminfo")
	total, free = int(info["MemTotal:"]>>10), int(info["MemAvailable:"]>>10)
	for _, group := range m.groups() {
		limit, err := strconv.ParseInt(m.read(group+"/memory.max"), 10, 64)
		if err != nil {
			continue // "max", or no limits at all
		}
		used, err := strconv.ParseInt(m.read(group+"/memory.current"), 10, 64)
		if err != nil {
			continue
		}
		// Files that were read are only kept as long as nobody needs the room.
		stat := m.numbers(group + "/memory.stat")
		used -= max(0, stat["file"]-stat["shmem"])
		total = min(total, int(limit/mb))
		free = min(free, int((limit-used)/mb))
	}
	return total, max(0, free)
}

// groups are the folders of our control group and everything above it. In a
// container the first is the whole container.
func (m *Meter) groups() []string {
	const top = "/sys/fs/cgroup"
	var all []string
	for line := range strings.Lines(m.read("/proc/self/cgroup")) {
		if own, found := strings.CutPrefix(line, "0::"); found {
			for path := filepath.Clean("/" + strings.TrimSpace(own)); ; path = filepath.Dir(path) {
				all = append(all, filepath.Join(top, path))
				if path == "/" {
					break
				}
			}
		}
	}
	return all
}

// cpu is the share of all processors that was busy since the last time.
func (m *Meter) cpu() float64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	if time.Since(m.at) < time.Second {
		return m.percent
	}
	line, _, _ := strings.Cut(m.read("/proc/stat"), "\n")
	fields := strings.Fields(line)
	if len(fields) < 9 {
		return 0
	}
	var all, idle float64
	// user nice system idle iowait irq softirq steal
	for i, field := range fields[1:9] {
		n, _ := strconv.ParseFloat(field, 64)
		all += n
		if i == 3 || i == 4 {
			idle += n
		}
	}
	busy := all - idle
	if !m.at.IsZero() && all > m.all {
		m.percent = math.Round(max(0, min(100, 100*(busy-m.busy)/(all-m.all))))
	}
	m.at, m.busy, m.all = time.Now(), busy, all
	return m.percent
}

func (m *Meter) read(path string) string {
	text, _ := os.ReadFile(m.root + path)
	return strings.TrimSpace(string(text))
}

// numbers reads lines with a name and a number.
func (m *Meter) numbers(path string) map[string]int64 {
	all := map[string]int64{}
	for line := range strings.Lines(m.read(path)) {
		if fields := strings.Fields(line); len(fields) >= 2 {
			if n, err := strconv.ParseInt(fields[1], 10, 64); err == nil {
				all[fields[0]] = n
			}
		}
	}
	return all
}
