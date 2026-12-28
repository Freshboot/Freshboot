//go:build linux

package android

import (
	"context"
	"maps"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/helper"
)

var (
	versionLine    = regexp.MustCompile(`(?m)^\s+versionName=(.+)$`)
	permissionLine = regexp.MustCompile(`^      ([A-Za-z0-9_.]{1,200})(?:$|:)`)
)

// maxPermissions is more than any app asks for.
const maxPermissions = 500

// Changes implements host.Machine. An app on Android can only change its own
// folders, so the list has the apps, how large they are and what they ask for.
func (m *machine) Changes(ctx context.Context) (*changes.Report, error) {
	began := time.Now()
	all, err := m.apps(ctx)
	if err != nil {
		return nil, err
	}
	report := &changes.Report{}
	for _, id := range slices.Sorted(maps.Keys(all)) {
		about, err := m.ask(ctx, "dumpsys package "+id)
		if err != nil {
			return nil, err
		}
		size, err := m.ask(ctx, "du -sk "+quote(path.Dir(all[id])))
		if err != nil {
			return nil, err
		}
		m.mu.Lock()
		name := m.labels[id]
		m.mu.Unlock()
		if name == "" {
			name = m.label(ctx, id, all[id])
		}
		e := changes.Entry{Section: changes.Programs, Change: changes.Added, Name: id, Title: helper.Clean(name, 200)}
		e.Value, e.Permissions = readPackage(about)
		number, _, _ := strings.Cut(strings.TrimSpace(size), "\t")
		if kilobytes, err := strconv.ParseInt(number, 10, 64); err == nil && kilobytes >= 0 && kilobytes < 1<<40 {
			e.Size = kilobytes << 10
		}
		report.Entries = append(report.Entries, e)
	}
	report.TookMs = time.Since(began).Milliseconds()
	return report, nil
}

// readPackage finds the version and the permissions an app asks for in what
// dumpsys says about it.
func readPackage(text string) (version string, permissions []string) {
	if found := versionLine.FindStringSubmatch(text); found != nil {
		version = helper.Clean(strings.TrimSpace(found[1]), 100)
	}
	asked := false
	for line := range strings.Lines(text) {
		line = strings.TrimRight(line, "\r\n")
		if strings.TrimSpace(line) == "requested permissions:" {
			asked = true
			continue
		}
		found := permissionLine.FindStringSubmatch(line)
		if asked && found == nil {
			break
		}
		if asked && len(permissions) < maxPermissions {
			permissions = append(permissions, found[1])
		}
	}
	slices.Sort(permissions)
	return version, slices.Compact(permissions)
}
