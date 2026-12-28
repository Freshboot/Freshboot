package guest

import (
	"cmp"
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

// menuFolders are where desktops look for apps, in their order. Those of
// flatpak and snap are always there: a session that began before they were used
// for the first time does not have them.
func menuFolders() []string {
	home, _ := os.UserHomeDir()
	folders := []string{cmp.Or(os.Getenv("XDG_DATA_HOME"), filepath.Join(home, ".local/share"))}
	folders = append(folders, filepath.SplitList(cmp.Or(os.Getenv("XDG_DATA_DIRS"), "/usr/local/share:/usr/share"))...)
	for _, more := range []string{
		filepath.Join(home, ".local/share/flatpak/exports/share"), "/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop",
	} {
		if !slices.ContainsFunc(folders, func(one string) bool { return filepath.Clean(one) == more }) {
			folders = append(folders, more)
		}
	}
	return folders
}

// listApps looks at the menu and the services. Packages are only asked for when
// one is removed.
func listApps(context.Context) ([]helper.App, error) {
	var apps []helper.App
	known := map[string]bool{}
	for _, folder := range menuFolders() {
		root := filepath.Join(folder, "applications")
		_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() || filepath.Ext(path) != ".desktop" || len(apps) >= helper.MaxApps {
				return nil //nolint:nilerr // What can't be read is not there for people either.
			}
			// The id of an app in a folder below has the folder in it.
			name, _ := filepath.Rel(root, path)
			id := strings.TrimSuffix(strings.ReplaceAll(name, "/", "-"), ".desktop")
			if known[id] {
				return nil
			}
			known[id] = true
			values := desktopEntry(path)
			app := helper.App{
				Kind: helper.AppMenu, ID: id, Name: cmp.Or(values["Name"], id), Path: programOf(values["Exec"]), File: path,
				Hidden: values["NoDisplay"] == "true" || values["Hidden"] == "true" ||
					cmp.Or(values["Type"], "Application") != "Application",
			}
			if info, err := os.Stat(path); err == nil {
				app.Version = info.ModTime().UTC().Format("2006-01-02T15:04:05.000")
				if target, err := filepath.EvalSymlinks(app.Path); err == nil && filepath.Dir(target) != "/usr/bin" {
					app.Folder = filepath.Dir(target)
				}
			}
			apps = append(apps, app)
			return nil
		})
	}
	for _, folder := range []string{"/etc/systemd/system", "/usr/lib/systemd/system"} {
		files, _ := filepath.Glob(folder + "/*.service")
		for _, path := range files {
			id := strings.TrimSuffix(filepath.Base(path), ".service")
			if !known["service "+id] {
				known["service "+id] = true
				apps = append(apps, helper.App{Kind: helper.AppService, ID: id, Name: id})
			}
		}
	}
	return apps, nil
}

// programOf finds the program in the Exec line of a .desktop file.
func programOf(line string) string {
	var words []string
	if rest, quoted := strings.CutPrefix(line, `"`); quoted {
		program, _, _ := strings.Cut(rest, `"`)
		words = []string{program}
	} else {
		words = strings.Fields(line)
	}
	if len(words) > 0 && filepath.Base(words[0]) == "env" {
		words = slices.DeleteFunc(words[1:], func(word string) bool { return strings.Contains(word, "=") || strings.HasPrefix(word, "-") })
	}
	if len(words) == 0 {
		return ""
	}
	if filepath.IsAbs(words[0]) {
		return words[0]
	}
	for _, folder := range filepath.SplitList(cmp.Or(os.Getenv("PATH"), "/usr/local/bin:/usr/bin:/bin")) {
		path := filepath.Join(folder, words[0])
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return path
		}
	}
	return words[0]
}
