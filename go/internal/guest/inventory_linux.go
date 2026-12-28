package guest

import (
	"context"
	"encoding/pem"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

const inventoryRoot = "/"

var inventoryParts = []func(context.Context) ([]inventory.Item, error){
	accounts, packages, services, startups, crons, environments, certificates, handlers, firewall, settings,
}

// skipInventory leaves out other disks, which are the ones the kernel makes up
// and mounted packages, and what every program writes all the time.
func skipInventory(path string, info, root fs.FileInfo) bool {
	switch path {
	case "/lost+found", "/tmp", "/var/tmp", "/var/log/journal":
		return true
	}
	return info.IsDir() && info.Sys().(*syscall.Stat_t).Dev != root.Sys().(*syscall.Stat_t).Dev && !likeRoot(path)
}

// likeRoot says if a folder is on the same kind of disk as the system. Fedora has
// /home and /var on parts of the same one, which look like other disks.
func likeRoot(path string) bool {
	var here, root unix.Statfs_t
	return unix.Statfs(path, &here) == nil && unix.Statfs(inventoryRoot, &root) == nil && here.Type == root.Type
}

func hasSettings(path string) bool {
	for _, folder := range []string{"/etc/", "/home/", "/root/", "/usr/local/", "/opt/", "/var/spool/cron/"} {
		if strings.HasPrefix(path, folder) {
			return true
		}
	}
	return false
}

// position is a place in the notes of a system about its files. Linux has none,
// and reading everything is fast.
type position struct{}

func journalNow() (position, error)                           { return position{}, nil }
func (position) changes() (map[string]map[string]bool, error) { return nil, nil }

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

// unitFolders are where systemd looks for units, in its order. The second ones
// are for the services of each person.
var unitFolders = map[string][]string{
	"":      {"/etc/systemd/system", "/run/systemd/system", "/usr/local/lib/systemd/system", "/usr/lib/systemd/system"},
	"user ": {"/etc/systemd/user", "/run/systemd/user", "/usr/local/lib/systemd/user", "/usr/lib/systemd/user"},
}

func services(ctx context.Context) (items []inventory.Item, _ error) {
	for prefix, option := range map[string]string{"": "--system", "user ": "--global"} {
		for _, row := range table(ctx, "", "systemctl", option, "list-unit-files", "--no-legend", "--no-pager", "--full") {
			if len(row) < 2 {
				continue
			}
			account, command := unitOf(row[0], unitFolders[prefix])
			if prefix != "" {
				account = "user"
			}
			kind := strings.TrimPrefix(filepath.Ext(row[0]), ".")
			items = append(items, inventory.Item{
				Kind: inventory.Service, Name: prefix + row[0], Value: inventory.Parts(row[1], kind, account, command),
			})
		}
	}
	return items, nil
}

// unitOf gives the account and the command, or the times, of a unit.
func unitOf(name string, folders []string) (account, command string) {
	account = "root"
	for _, folder := range folders {
		text := readSome(filepath.Join(folder, name))
		if text == nil {
			continue
		}
		var does []string
		for line := range strings.Lines(string(text)) {
			key, value, _ := strings.Cut(strings.TrimSpace(line), "=")
			switch {
			case value == "":
			case key == "User":
				account = value
			case key == "ExecStart", strings.HasPrefix(key, "On") && filepath.Ext(name) == ".timer":
				does = append(does, value)
			}
		}
		return account, cut(strings.Join(does, "; "))
	}
	return account, ""
}

const maxText = 500

func cut(text string) string { return strings.ToValidUTF8(text[:min(len(text), maxText)], "") }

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
		values := desktopEntry(path)
		if len(values) > 0 && values["Hidden"] != "true" {
			items = append(items, inventory.Item{Kind: inventory.Startup, Name: path, Value: values["Exec"]})
		}
	}
	return items, nil
}

// linesOf gives the lines of a file that say something.
func linesOf(path string) (lines []string) {
	for line := range strings.Lines(string(readSome(path))) {
		if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
			lines = append(lines, line)
		}
	}
	return lines
}

// crons are the tasks of cron. The timers of systemd are with the services.
func crons(context.Context) (items []inventory.Item, _ error) {
	add := func(path, when, account, command string) {
		items = append(items, inventory.Item{
			Kind: inventory.Task, Name: path, Value: inventory.Parts("enabled", when, account, cut(command)),
		})
	}
	for _, every := range []string{"hourly", "daily", "weekly", "monthly"} {
		files, _ := filepath.Glob("/etc/cron." + every + "/*")
		for _, path := range files {
			if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0 {
				add(path, every, "root", path)
			}
		}
	}
	files, _ := filepath.Glob("/etc/cron.d/*")
	for _, path := range append(files, "/etc/crontab") {
		if lines := linesOf(path); len(lines) > 0 {
			add(path, "", cronAccount(lines), strings.Join(lines, "; "))
		}
	}
	for _, folder := range []string{"/var/spool/cron/crontabs", "/var/spool/cron"} {
		files, _ := filepath.Glob(folder + "/*")
		for _, path := range files {
			if lines := linesOf(path); len(lines) > 0 {
				add(path, "", filepath.Base(path), strings.Join(lines, "; "))
			}
		}
	}
	return items, nil
}

// cronAccount is who the first command in a file of the system runs as. It comes
// after five fields for the time, or one like @daily.
func cronAccount(lines []string) string {
	for _, line := range lines {
		words := strings.Fields(line)
		at := 5
		if strings.HasPrefix(line, "@") {
			at = 1
		}
		if len(words) > at+1 && !strings.Contains(words[0], "=") {
			return words[at]
		}
	}
	return ""
}

// environments are the files that set variables, with the lines about PATH for
// the ones that also do other things.
func environments(context.Context) (items []inventory.Item, _ error) {
	for _, pattern := range []string{"/etc/environment", "/etc/environment.d/*.conf", "/usr/lib/environment.d/*.conf"} {
		files, _ := filepath.Glob(pattern)
		for _, path := range files {
			for _, line := range linesOf(path) {
				name, value, found := strings.Cut(line, "=")
				if found {
					items = append(items, inventory.Item{Kind: inventory.Environment, Name: path + " " + name, Value: cut(value)})
				}
			}
		}
	}
	scripts, _ := filepath.Glob("/etc/profile.d/*")
	scripts = append(scripts, "/etc/profile", "/etc/bash.bashrc", "/etc/bashrc")
	for _, home := range homes() {
		for _, name := range []string{".profile", ".bash_profile", ".bashrc", ".zshrc", ".zprofile", ".zshenv"} {
			scripts = append(scripts, filepath.Join(home, name))
		}
		more, _ := filepath.Glob(home + "/.config/environment.d/*.conf")
		scripts = append(scripts, more...)
	}
	for _, path := range scripts {
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			continue
		}
		var about []string
		for _, line := range linesOf(path) {
			if strings.Contains(line, "PATH=") {
				about = append(about, line)
			}
		}
		items = append(items, inventory.Item{Kind: inventory.Environment, Name: path, Value: cut(strings.Join(about, "; "))})
	}
	return items, nil
}

// certificates are the ones somebody added to those of the system.
func certificates(context.Context) (items []inventory.Item, _ error) {
	for _, folder := range []string{"/usr/local/share/ca-certificates", "/etc/pki/ca-trust/source/anchors", "/usr/share/pki/ca-trust-source/anchors"} {
		_ = filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return nil //nolint:nilerr // Most systems only have one of the folders.
			}
			content := readSome(path)
			if block, _ := pem.Decode(content); block != nil {
				content = block.Bytes
			}
			if name := certificateOf(content); name != "" {
				items = append(items, inventory.Item{Kind: inventory.Certificate, Name: path, Value: name})
			}
			return nil
		})
	}
	return items, nil
}

// handlers are the apps for each kind of file and link.
func handlers(context.Context) (items []inventory.Item, _ error) {
	folders := []string{"/usr/local/share", "/usr/share", "/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop"}
	for _, home := range homes() {
		folders = append(folders, home+"/.local/share", home+"/.local/share/flatpak/exports/share")
	}
	for _, folder := range folders {
		files, _ := filepath.Glob(folder + "/applications/*.desktop")
		for _, path := range files {
			values := desktopEntry(path)
			for _, kind := range strings.Split(values["MimeType"], ";") {
				kind = strings.TrimSpace(kind)
				if kind == "" {
					continue
				}
				if scheme, found := strings.CutPrefix(kind, "x-scheme-handler/"); found {
					kind = scheme + ":"
				}
				items = append(items, inventory.Item{
					Kind: inventory.Handler, Name: inventory.Parts(kind, path), Value: cut(values["Exec"]),
				})
			}
		}
	}
	return items, nil
}

var firewallRule = regexp.MustCompile(`<(?:service|port|source-port|forward-port|rule|protocol)\b[^>]*>`)

// firewall are the rules in the files of ufw and firewalld, which are the ones
// that stay.
func firewall(context.Context) (items []inventory.Item, _ error) {
	add := func(path, rule string) {
		items = append(items, inventory.Item{Kind: inventory.Firewall, Name: path + " " + cut(rule), Value: cut(rule)})
	}
	for _, path := range []string{"/etc/ufw/user.rules", "/etc/ufw/user6.rules"} {
		for line := range strings.Lines(string(readSome(path))) {
			if rule, found := strings.CutPrefix(line, "### tuple ### "); found {
				add(path, strings.TrimSpace(rule))
			}
		}
	}
	files, _ := filepath.Glob("/etc/firewalld/zones/*.xml")
	for _, path := range files {
		for _, rule := range firewallRule.FindAllString(string(readSome(path)), -1) {
			add(path, rule)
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
