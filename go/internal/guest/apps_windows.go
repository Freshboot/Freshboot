package guest

import (
	"context"
	"encoding/xml"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

// listApps looks at the start menu, the desktop, the packages of the store, the
// list of installed programs and the services.
func listApps(context.Context) ([]helper.App, error) {
	var apps []helper.App
	for _, id := range []*windows.KNOWNFOLDERID{
		windows.FOLDERID_CommonPrograms, windows.FOLDERID_Programs, windows.FOLDERID_PublicDesktop, windows.FOLDERID_Desktop,
	} {
		if folder, err := windows.KnownFolderPath(id, 0); err == nil {
			apps = append(apps, shortcuts(folder)...)
		}
	}
	apps = append(apps, packagedApps()...)
	apps = append(apps, removable()...)
	return append(apps, installedServices()...), nil
}

func shortcuts(folder string) (apps []helper.App) {
	_ = filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.EqualFold(filepath.Ext(path), ".lnk") || len(apps) >= helper.MaxApps {
			return nil //nolint:nilerr // What can't be read is not there for people either.
		}
		app := helper.App{Kind: helper.AppMenu, ID: path, Name: strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))}
		data, err := os.ReadFile(path)
		if err != nil || len(data) > 1<<20 {
			return nil //nolint:nilerr // The same.
		}
		if link, ok := readShortcut(data); ok {
			app.Path = link.Target
			if link.Installer {
				app.Path = installerTarget(path)
			}
			app.Path = expand(app.Path)
		}
		if info, err := entry.Info(); err == nil {
			app.Version = info.ModTime().UTC().Format("2006-01-02T15:04:05.000")
		}
		if app.Path != "" {
			app.Folder = filepath.Dir(app.Path)
		}
		app.Hidden = app.Path != "" && !strings.EqualFold(filepath.Ext(app.Path), ".exe")
		apps = append(apps, app)
		return nil
	})
	return apps
}

func expand(path string) string {
	if !strings.Contains(path, "%") {
		return path
	}
	if full, err := registry.ExpandString(path); err == nil {
		return full
	}
	return path
}

// installerTarget asks Windows Installer what a shortcut of it opens.
func installerTarget(path string) string {
	product, feature, component := make([]uint16, 39), make([]uint16, 39), make([]uint16, 39)
	if procMsiShortcutTarget.Find() != nil {
		return ""
	}
	if status, _, _ := procMsiShortcutTarget.Call(pointer(wide(path)), pointer(&product[0]), pointer(&feature[0]), pointer(&component[0])); status != 0 {
		return ""
	}
	target := make([]uint16, 1024)
	size := uint32(len(target))
	const local = 3
	if state, _, _ := procMsiComponentPath.Call(pointer(&product[0]), pointer(&component[0]), pointer(&target[0]), pointer(&size)); int32(state) != local {
		return ""
	}
	return windows.UTF16ToString(target)
}

// packagedApps are the MSIX packages of the person.
func packagedApps() (apps []helper.App) {
	const path = `Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`
	all, err := registry.OpenKey(registry.CURRENT_USER, path, registry.READ)
	if err != nil {
		return nil
	}
	defer func() { _ = all.Close() }()
	eachKey(all, func(name string, key registry.Key) {
		// Name, version, processor, resource and publisher.
		parts := strings.Split(name, "_")
		folder := text(key, "PackageRootFolder")
		if len(parts) != 5 || folder == "" {
			return
		}
		family := parts[0] + "_" + parts[4]
		apps = append(apps, helper.App{Kind: helper.AppPackage, ID: name, Name: parts[0], Folder: folder, Version: parts[1]})
		data, err := os.ReadFile(filepath.Join(folder, "AppxManifest.xml"))
		if err != nil {
			return
		}
		var manifest struct {
			Name         string `xml:"Properties>DisplayName"`
			Applications []struct {
				ID      string `xml:"Id,attr"`
				Program string `xml:"Executable,attr"`
				Visual  struct {
					Name  string `xml:"DisplayName,attr"`
					Entry string `xml:"AppListEntry,attr"`
				} `xml:"VisualElements"`
			} `xml:"Applications>Application"`
		}
		if xml.Unmarshal(data, &manifest) != nil {
			return
		}
		for _, one := range manifest.Applications {
			app := helper.App{
				Kind: helper.AppMenu, ID: family + "!" + one.ID, Name: parts[0], Folder: folder, Version: parts[1],
				Hidden: strings.EqualFold(one.Visual.Entry, "none"),
			}
			if one.Program != "" {
				app.Path = filepath.Join(folder, one.Program)
			}
			for _, shown := range []string{one.Visual.Name, manifest.Name} {
				// Otherwise it is only a key for a text somewhere else.
				if shown != "" && !strings.HasPrefix(shown, "ms-resource:") {
					app.Name = shown
					break
				}
			}
			apps = append(apps, app)
		}
	})
	return apps
}

// removable is the list of installed programs in the settings of Windows.
func removable() (apps []helper.App) {
	const path = `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
	for _, place := range []struct {
		root   registry.Key
		name   string
		access uint32
	}{
		{registry.LOCAL_MACHINE, "machine", registry.READ | registry.WOW64_64KEY},
		{registry.LOCAL_MACHINE, "machine32", registry.READ | registry.WOW64_32KEY},
		{registry.CURRENT_USER, "user", registry.READ},
	} {
		all, err := registry.OpenKey(place.root, path, place.access)
		if err != nil {
			continue
		}
		eachKey(all, func(id string, key registry.Key) {
			app := helper.App{
				Kind: helper.AppPackage, ID: place.name + `\` + id, Name: text(key, "DisplayName"), Version: text(key, "DisplayVersion"),
				Folder: strings.Trim(text(key, "InstallLocation"), `"`), Remove: expand(text(key, "UninstallString")),
			}
			icon, _, _ := strings.Cut(strings.Trim(text(key, "DisplayIcon"), `"`), `,`)
			if strings.EqualFold(filepath.Ext(strings.Trim(icon, `"`)), ".exe") {
				app.Path = strings.Trim(icon, `"`)
			}
			if quiet := text(key, "QuietUninstallString"); quiet != "" {
				app.Remove, app.Quietly = expand(quiet), true
			}
			if number, _, err := key.GetIntegerValue("WindowsInstaller"); err == nil && number == 1 {
				app.Remove, app.Quietly = "msiexec.exe /x "+id+" /qn /norestart", true
			}
			hidden, _, _ := key.GetIntegerValue("SystemComponent")
			app.Hidden = hidden == 1 || app.Name == "" || app.Remove == ""
			if app.Name == "" {
				app.Name = id
			}
			apps = append(apps, app)
		})
		_ = all.Close()
	}
	return apps
}

func installedServices() (apps []helper.App) {
	all, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services`, registry.READ)
	if err != nil {
		return nil
	}
	defer func() { _ = all.Close() }()
	eachKey(all, func(name string, key registry.Key) {
		const programs = windows.SERVICE_WIN32_OWN_PROCESS | windows.SERVICE_WIN32_SHARE_PROCESS
		if kind, _, err := key.GetIntegerValue("Type"); err != nil || kind&programs == 0 {
			return // A driver.
		}
		shown := text(key, "DisplayName")
		if shown == "" || strings.HasPrefix(shown, "@") {
			shown = name
		}
		apps = append(apps, helper.App{Kind: helper.AppService, ID: name, Name: shown, Path: text(key, "ImagePath")})
	})
	return apps
}
