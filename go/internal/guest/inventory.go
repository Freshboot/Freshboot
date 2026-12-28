package guest

import (
	"bufio"
	"cmp"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

// maxHashed is the largest file whose content is read for the list. Only
// folders where people and programs keep settings are read at all.
const maxHashed = 64 << 10

// walkers is how many folders are read at the same time. Most of the time goes
// into waiting for the disk.
const walkers = 16

// disk is what an earlier list found on the disk. A system is saved with it, so
// a machine only reads the folders that changed since. That matters on Windows,
// where the processors are busy for a minute after a large app was installed.
// It stays the same list, since a file that a program keeps open is only noted
// when it is first changed.
type disk struct {
	mu      sync.Mutex
	at      position
	folders map[string][]inventory.Item
	// read are the folders of the list that is made now.
	read map[string][]inventory.Item
	// changed are the names in each folder that the system noted since. The ones
	// that were made or got this name are true. All names are in lower case.
	changed map[string]map[string]bool
	tasks   map[string]string
}

var earlier disk

// look reads what changed since the earlier list. Without an answer from the
// system everything is read, and that becomes the earlier list.
func (d *disk) look() {
	if d.folders != nil {
		changed, err := d.at.changes()
		if err == nil {
			d.changed = changed
			return
		}
	}
	d.folders, d.tasks = nil, map[string]string{}
	at, err := journalNow()
	if err != nil {
		at = position{}
	}
	d.at = at
}

// keep remembers a whole list for the next ones.
func (d *disk) keep(whole bool) {
	if d.folders == nil && whole && d.at != (position{}) {
		d.folders = d.read
	}
	d.read, d.changed = nil, nil
}

// same says if a file is as it was for the earlier list.
func (d *disk) same(path string) bool {
	name := strings.ToLower(filepath.Base(path))
	_, changed := d.changed[strings.ToLower(filepath.Dir(path))][name]
	return d.folders != nil && !changed
}

// takeInventory sends the list of everything in the system. Without an earlier
// list it reads the names and dates of all files, so it takes some seconds.
func takeInventory(c *call) (any, error) {
	c.listen()
	earlier.mu.Lock()
	defer earlier.mu.Unlock()
	earlier.look()
	var work sync.WaitGroup
	found := make([][]inventory.Item, len(inventoryParts)+1)
	problems := make([]error, len(found))
	take := func(at int, do func() ([]inventory.Item, error)) {
		work.Go(func() {
			// It must not slow down the person who uses the machine.
			defer goLast()()
			found[at], problems[at] = do()
		})
	}
	for i, part := range inventoryParts {
		take(i, func() ([]inventory.Item, error) { return part(c.ctx) })
	}
	take(len(inventoryParts), func() ([]inventory.Item, error) { return earlier.walk(c.ctx, inventoryRoot) })
	work.Wait()
	err := errors.Join(problems...)
	earlier.keep(err == nil)
	if err != nil {
		return nil, err
	}
	items := slices.Concat(found...)
	slices.SortStableFunc(items, inventory.Compare)
	// Two programs can give the same thing twice.
	items = slices.CompactFunc(items, func(a, b inventory.Item) bool { return inventory.Compare(a, b) == 0 })

	out := bufio.NewWriterSize(c.output(helper.KindData), helper.MaxData)
	list := inventory.NewWriter(out)
	for _, item := range items {
		if err := list.Write(item); err != nil {
			return nil, err
		}
	}
	if err := list.Flush(); err != nil {
		return nil, err
	}
	return nil, out.Flush()
}

// walk goes through every file on the disk of a folder.
func (d *disk) walk(ctx context.Context, from string) (items []inventory.Item, err error) {
	root, err := os.Lstat(from)
	if err != nil {
		return nil, err
	}
	var (
		mu    sync.Mutex
		news  = sync.NewCond(&mu)
		left  = []folder{{path: from}}
		busy  int
		tasks sync.WaitGroup
		all   = map[string][]inventory.Item{}
	)
	for range walkers {
		tasks.Go(func() {
			defer goLast()()
			mu.Lock()
			defer mu.Unlock()
			for {
				for len(left) == 0 && busy > 0 {
					news.Wait()
				}
				if len(left) == 0 || ctx.Err() != nil {
					news.Broadcast()
					return
				}
				next := left[len(left)-1]
				left = left[:len(left)-1]
				busy++
				mu.Unlock()
				found, below := d.readFolder(next, root)
				mu.Lock()
				busy--
				all[strings.ToLower(next.path)] = found
				items, left = append(items, found...), append(left, below...)
				news.Broadcast()
			}
		})
	}
	tasks.Wait()
	d.read = all
	return items, ctx.Err()
}

// folder is one to read. A fresh one was not there for the earlier list. The clean
// list has nothing in there, so its files need no hash.
type folder struct {
	path  string
	fresh bool
}

// readFolder gives what is in a folder, and the folders in it.
func (d *disk) readFolder(in folder, root fs.FileInfo) (items []inventory.Item, folders []folder) {
	key := strings.ToLower(in.path)
	before, known := d.folders[key]
	changed := d.changed[key]
	known = known && !in.fresh
	below := func(path string) {
		name := strings.ToLower(filepath.Base(path))
		_, there := d.folders[strings.ToLower(path)]
		folders = append(folders, folder{path, d.folders != nil && (in.fresh || changed[name] || !there)})
	}
	if known && len(changed) == 0 {
		for _, item := range before {
			if item.Kind == inventory.Folder {
				below(item.Name)
			}
		}
		return before, folders
	}
	hashes := map[string]string{}
	if known {
		for _, item := range before {
			if d.same(item.Name) {
				hashes[item.Name] = item.Hash
			}
		}
	}
	// It may be gone, or nobody may read it.
	entries, _ := os.ReadDir(in.path)
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		name := filepath.Join(in.path, entry.Name())
		if skipInventory(name, info, root) {
			continue
		}
		item := inventory.Item{Kind: inventory.File, Name: name, Mode: unixMode(info.Mode())}
		switch {
		case info.IsDir():
			item.Kind = inventory.Folder
			below(name)
		case info.Mode()&fs.ModeSymlink != 0:
			item.Kind = inventory.Link
			item.Value, _ = os.Readlink(name)
		case info.Mode().IsRegular():
			item.Size, item.Time = info.Size(), info.ModTime().UnixMilli()
			if hash, ok := hashes[name]; ok {
				item.Hash = hash
			} else if !in.fresh && item.Size <= maxHashed && hasSettings(name) {
				item.Hash = hashFile(name)
			}
		default:
			continue // Sockets and devices.
		}
		items = append(items, item)
	}
	return items, folders
}

func unixMode(mode fs.FileMode) uint32 {
	bits := uint32(mode.Perm())
	for flag, bit := range map[fs.FileMode]uint32{fs.ModeSetuid: 0o4000, fs.ModeSetgid: 0o2000, fs.ModeSticky: 0o1000} {
		if mode&flag != 0 {
			bits |= bit
		}
	}
	return bits
}

func hashFile(path string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	hash := sha256.New()
	if _, err := io.Copy(hash, io.LimitReader(file, maxHashed)); err != nil {
		return ""
	}
	return hex.EncodeToString(hash.Sum(nil)[:inventory.HashSize])
}

// table runs a program and gives the words of each line it prints. A program
// that is not there gives nothing.
func table(ctx context.Context, separator string, line ...string) [][]string {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	text, err := exec.CommandContext(ctx, line[0], line[1:]...).Output()
	if err != nil {
		return nil
	}
	var rows [][]string
	for row := range strings.Lines(string(text)) {
		row = strings.TrimRight(row, "\r\n")
		if separator == "" {
			rows = append(rows, strings.Fields(row))
		} else {
			rows = append(rows, strings.Split(row, separator))
		}
	}
	return rows
}

// readSome gives a small file, and nothing for one that is large or gone.
func readSome(path string) []byte {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer func() { _ = file.Close() }()
	text, err := io.ReadAll(io.LimitReader(file, maxHashed+1))
	if err != nil || len(text) > maxHashed {
		return nil
	}
	return text
}

// certificateOf says who a certificate is for.
func certificateOf(content []byte) string {
	one, err := x509.ParseCertificate(content)
	if err != nil {
		return ""
	}
	return cmp.Or(one.Subject.CommonName, one.Subject.String())
}
