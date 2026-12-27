package guest

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

// maxHashed is the largest file whose content is read for the list. Only
// folders where people and programs keep settings are read at all.
const maxHashed = 64 << 10

// takeInventory sends the list of everything in the system. It reads the names
// and dates of all files, so it takes some seconds.
func takeInventory(c *call) (any, error) {
	c.listen()
	// It must not slow down the person who uses the machine.
	defer goLast()()
	var items []inventory.Item
	for _, part := range inventoryParts {
		found, err := part(c.ctx)
		if err != nil {
			return nil, err
		}
		items = append(items, found...)
	}
	slices.SortStableFunc(items, inventory.Compare)
	// Two programs can give the same thing twice.
	items = slices.CompactFunc(items, func(a, b inventory.Item) bool { return inventory.Compare(a, b) == 0 })

	out := bufio.NewWriterSize(c.output(helper.KindData), helper.MaxData)
	list := inventory.NewWriter(out)
	other := 0
	before := func(item inventory.Item) error {
		for ; other < len(items) && inventory.Compare(items[other], item) < 0; other++ {
			if err := list.Write(items[other]); err != nil {
				return err
			}
		}
		return nil
	}
	err := walk(c.ctx, inventoryRoot, func(item inventory.Item) error {
		if err := before(item); err != nil {
			return err
		}
		return list.Write(item)
	})
	if err != nil {
		return nil, err
	}
	for _, item := range items[other:] {
		if err := list.Write(item); err != nil {
			return nil, err
		}
	}
	if err := list.Flush(); err != nil {
		return nil, err
	}
	return nil, out.Flush()
}

// walk goes through every file on the disk of a folder, in the order of a list.
func walk(ctx context.Context, from string, each func(inventory.Item) error) error {
	root, err := os.Lstat(from)
	if err != nil {
		return err
	}
	var folder func(path string) error
	folder = func(path string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := os.ReadDir(path)
		if err != nil && len(entries) == 0 {
			return nil //nolint:nilerr // It may be gone, or nobody may read it.
		}
		for _, entry := range entries {
			info, err := entry.Info()
			if err != nil {
				continue
			}
			name := filepath.Join(path, entry.Name())
			if skipInventory(name, info, root) {
				continue
			}
			item := inventory.Item{Kind: inventory.File, Name: name, Mode: unixMode(info.Mode())}
			switch {
			case info.IsDir():
				item.Kind = inventory.Folder
			case info.Mode()&fs.ModeSymlink != 0:
				item.Kind = inventory.Link
				item.Value, _ = os.Readlink(name)
			case info.Mode().IsRegular():
				item.Size, item.Time = info.Size(), info.ModTime().UnixMilli()
				if item.Size <= maxHashed && hasSettings(name) {
					item.Hash = hashFile(name)
				}
			default:
				continue // Sockets and devices.
			}
			if err := each(item); err != nil {
				return err
			}
			if item.Kind == inventory.Folder {
				if err := folder(name); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return folder(from)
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
