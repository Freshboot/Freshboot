package guest

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

func TestListApps(t *testing.T) {
	folder := t.TempDir()
	put := func(name, text string, mode os.FileMode) string {
		t.Helper()
		path := filepath.Join(folder, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), mode); err != nil {
			t.Fatal(err)
		}
		return path
	}
	program := put("opt/Editor/editor", "", 0o700)
	t.Setenv("XDG_DATA_HOME", filepath.Join(folder, "mine"))
	t.Setenv("XDG_DATA_DIRS", filepath.Join(folder, "all"))
	t.Setenv("PATH", filepath.Dir(program))
	file := put("mine/applications/editor.desktop", "[Desktop Entry]\nType=Application\nName=My Editor\nExec=env A=1 editor %U\n", 0o600)
	put("all/applications/editor.desktop", "[Desktop Entry]\nName=The same from the system\nExec=other\n", 0o600)
	put("all/applications/kde/tool.desktop", "[Desktop Entry]\nExec=\"/opt/A B/tool\" --x\nNoDisplay=true\n", 0o600)
	put("all/applications/readme.txt", "", 0o600)
	apps, err := listApps(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	find := func(id string) helper.App {
		t.Helper()
		at := slices.IndexFunc(apps, func(app helper.App) bool { return app.Kind == helper.AppMenu && app.ID == id })
		if at < 0 {
			t.Fatalf("%s is not in %+v", id, apps)
		}
		return apps[at]
	}
	editor := find("editor")
	if editor.Version == "" {
		t.Error("an update could not be noticed")
	}
	editor.Version = ""
	if want := (helper.App{Kind: helper.AppMenu, ID: "editor", Name: "My Editor", Path: program, Folder: filepath.Dir(program), File: file}); editor != want {
		t.Errorf("got %+v\nwant %+v", editor, want)
	}
	if tool := find("kde-tool"); tool.Path != "/opt/A B/tool" || !tool.Hidden || tool.Name != "kde-tool" {
		t.Errorf("got %+v", tool)
	}
}
