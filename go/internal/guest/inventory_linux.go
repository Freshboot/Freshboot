package guest

import (
	"bufio"
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

const inventoryRoot = "/"

var inventoryParts = []func(context.Context) ([]inventory.Item, error){accounts, packages, services, startups, settings}

// skipInventory leaves out other disks, which are the ones the kernel makes up
// and mounted packages, and what every program writes all the time.
func skipInventory(path string, info, root fs.FileInfo) bool {
	switch path {
	case "/lost+found", "/tmp", "/var/tmp", "/var/log/journal":
		return true
	}
	return info.IsDir() && info.Sys().(*syscall.Stat_t).Dev != root.Sys().(*syscall.Stat_t).Dev
}

func hasSettings(path string) bool {
	for _, folder := range []string{"/etc/", "/home/", "/root/", "/usr/local/", "/opt/", "/var/spool/cron/"} {
		if strings.HasPrefix(path, folder) {
			return true
		}
	}
	return false
}

// goLast lets other programs run before this goroutine until the returned
// function is called.
func goLast() func() {
	runtime.LockOSThread()
	// The thread ends with the goroutine, since it can't go back.
	if unix.Setpriority(unix.PRIO_PROCESS, unix.Gettid(), 10) != nil {
		return runtime.UnlockOSThread
	}
	return func() {}
}

func accounts(context.Context) (items []inventory.Item, _ error) {
	for file, kind := range map[string]string{"/etc/passwd": "user ", "/etc/group": "group "} {
		text, err := os.ReadFile(file)
		if err != nil {
			return nil, err
		}
		for line := range strings.Lines(string(text)) {
			// The home and shell of a user, the members of a group.
			parts := strings.Split(strings.TrimSpace(line), ":")
			if len(parts) < 4 {
				continue
			}
			value := strings.Join(parts[max(3, len(parts)-2):], " ")
			items = append(items, inventory.Item{Kind: inventory.Account, Name: kind + parts[0], Value: value})
		}
	}
	return items, nil
}

func packages(ctx context.Context) (items []inventory.Item, _ error) {
	add := func(name, version string) {
		items = append(items, inventory.Item{Kind: inventory.Package, Name: name, Value: version})
	}
	for _, row := range table(ctx, "\t", "dpkg-query", "--show", "--showformat=${db:Status-Abbrev}\t${Package}:${Architecture}\t${Version}\n") {
		if len(row) == 3 && strings.HasPrefix(row[0], "ii") {
			add(row[1], row[2])
		}
	}
	for _, row := range table(ctx, "\t", "rpm", "--query", "--all", "--queryformat=%{NAME}.%{ARCH}\t%{EPOCHNUM}:%{VERSION}-%{RELEASE}\n") {
		if len(row) == 2 {
			add(row[0], row[1])
		}
	}
	// Name, version and revision, below a line of titles.
	for i, row := range table(ctx, "", "snap", "list", "--unicode=never", "--color=never") {
		if i > 0 && len(row) >= 3 {
			add("snap "+row[0], row[1]+" ("+row[2]+")")
		}
	}
	for _, row := range table(ctx, "\t", "flatpak", "list", "--columns=ref,version") {
		if len(row) == 2 {
			add("flatpak "+row[0], row[1])
		}
	}
	return items, nil
}

func services(ctx context.Context) (items []inventory.Item, _ error) {
	for _, of := range []struct{ prefix, option string }{{"", "--system"}, {"user ", "--global"}} {
		for _, row := range table(ctx, "", "systemctl", of.option, "list-unit-files", "--no-legend", "--no-pager", "--full") {
			if len(row) >= 2 {
				items = append(items, inventory.Item{Kind: inventory.Service, Name: of.prefix + row[0], Value: row[1]})
			}
		}
	}
	return items, nil
}

// homes are the folders of people.
func homes() []string {
	all, _ := filepath.Glob("/home/*")
	return append(all, "/root")
}

func startups(context.Context) (items []inventory.Item, _ error) {
	files, _ := filepath.Glob("/etc/xdg/autostart/*.desktop")
	for _, home := range homes() {
		more, _ := filepath.Glob(home + "/.config/autostart/*.desktop")
		files = append(files, more...)
	}
	for _, path := range files {
		file, err := os.Open(path)
		if err != nil {
			continue
		}
		values := map[string]string{}
		for lines := bufio.NewScanner(file); lines.Scan(); {
			line := strings.TrimSpace(lines.Text())
			if strings.HasPrefix(line, "[") && line != "[Desktop Entry]" {
				break
			}
			if name, value, found := strings.Cut(line, "="); found {
				values[strings.TrimSpace(name)] = strings.TrimSpace(value)
			}
		}
		_ = file.Close()
		if values["Hidden"] != "true" {
			items = append(items, inventory.Item{Kind: inventory.Startup, Name: path, Value: values["Exec"]})
		}
	}
	return items, nil
}

// settings are the ones of the desktop, which are all in one file. Every other
// setting on Linux is a file of its own.
func settings(ctx context.Context) (items []inventory.Item, _ error) {
	for _, home := range homes() {
		if _, err := os.Stat(home + "/.config/dconf/user"); err != nil {
			continue
		}
		user := filepath.Base(home)
		folder := ""
		for _, row := range table(ctx, "\n", "runuser", "-u", user, "--", "env", "HOME="+home, "XDG_CONFIG_HOME="+home+"/.config", "dconf", "dump", "/") {
			line := row[0]
			if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
				folder = strings.Trim(line, "[]/")
				if folder != "" {
					folder += "/"
				}
			} else if name, value, found := strings.Cut(line, "="); found {
				items = append(items, inventory.Item{Kind: inventory.Setting, Name: "dconf " + user + " /" + folder + name, Value: value})
			}
		}
	}
	return items, nil
}
