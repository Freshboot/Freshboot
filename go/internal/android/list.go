//go:build linux

package android

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// listFiles prints six fields for each file. The first one is like drwxr-xr-x. No name can have the zero
	// between them. Dalvik only has compiled apps, which change by themselves.
	listFiles = `for from in /data /system /system_ext /product /vendor /odm; do ` +
		`find "$from" -xdev -path /data/dalvik-cache -prune -o -mindepth 1 -printf '%M\0%m\0%s\0%T@\0%p\0%l\0' 2>/dev/null; done; true`
	listPackages = "cmd package list packages --show-versioncode"
	// maxField is the longest name in a list, and maxItems the most of them. The
	// phone may lie.
	maxField = 8 << 10
	maxItems = 1 << 20
)

// settingsTables are where Android keeps settings.
var settingsTables = []string{"global", "secure", "system"}

// inventory lists everything in the phone.
func (m *machine) inventory(ctx context.Context, add func(inventory.Item) error) error {
	items, err := m.listFiles(ctx)
	if err != nil {
		return err
	}
	out, err := m.sure(ctx, listPackages)
	if err != nil {
		return err
	}
	for line := range strings.Lines(out) {
		name, version, found := strings.Cut(strings.TrimPrefix(strings.TrimSpace(line), "package:"), " versionCode:")
		if found && packageID.MatchString(name) {
			items = append(items, inventory.Item{Kind: inventory.Package, Name: name, Value: version})
		}
	}
	for _, table := range settingsTables {
		out, err := m.sure(ctx, "cmd settings list "+table)
		if err != nil {
			return err
		}
		for line := range strings.Lines(out) {
			if name, value, found := strings.Cut(strings.TrimRight(line, "\r\n"), "="); found {
				items = append(items, inventory.Item{Kind: inventory.Setting, Name: table + " " + name, Value: value})
			}
		}
	}
	slices.SortStableFunc(items, inventory.Compare)
	items = slices.CompactFunc(items, func(a, b inventory.Item) bool { return inventory.Compare(a, b) == 0 })
	for _, item := range items {
		if err := add(item); err != nil {
			return err
		}
	}
	return nil
}

func (m *machine) listFiles(ctx context.Context) (items []inventory.Item, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	read, write := io.Pipe()
	ended := make(chan error, 1)
	go func() {
		_, err := m.call(ctx, shell{line: as(protocol.AsAdmin, listFiles), out: write})
		ended <- errors.Join(err, write.Close())
	}()
	items, err = readFiles(read)
	_ = read.Close()
	if err != nil {
		cancel()
	}
	return items, errors.Join(err, <-ended)
}

// readFiles reads what listFiles prints.
func readFiles(from io.Reader) (items []inventory.Item, err error) {
	in := bufio.NewReaderSize(from, maxField)
	for {
		var fields [6]string
		for i := range fields {
			text, err := in.ReadSlice(0)
			if errors.Is(err, io.EOF) && i == 0 && len(text) == 0 {
				return items, nil
			}
			if err != nil {
				return nil, fmt.Errorf("could not read the list of files: %w", err)
			}
			fields[i] = string(text[:len(text)-1])
		}
		if len(items) >= maxItems {
			return nil, errors.New("there are too many files")
		}
		mode, _ := strconv.ParseUint(fields[1], 8, 12)
		item := inventory.Item{Name: fields[4], Mode: uint32(mode)}
		switch fields[0][:min(1, len(fields[0]))] {
		case "d":
			item.Kind = inventory.Folder
		case "l":
			item.Kind, item.Value = inventory.Link, fields[5]
		case "-":
			item.Kind = inventory.File
			item.Size, _ = strconv.ParseInt(fields[2], 10, 64)
			changed, _ := strconv.ParseFloat(fields[3], 64)
			item.Time = int64(changed * 1000)
		default:
			continue // Sockets and devices.
		}
		items = append(items, item)
	}
}
