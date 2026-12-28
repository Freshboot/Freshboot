// Package changes finds what is different in a machine from the clean list of its
// system: what an installer added, changed and removed, and what is left after
// an uninstall. See "Changes" in ARCHITECTURE.md for the format it writes.
package changes

import (
	"cmp"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// What happened to something.
const (
	Added   = "added"
	Changed = "changed"
	Removed = "removed"
)

// Sections of a report, in their order.
const (
	Programs     = "programs"
	Services     = "services"
	Drivers      = "drivers"
	Startup      = "startup"
	Tasks        = "tasks"
	Environment  = "environment"
	Firewall     = "firewall"
	Certificates = "certificates"
	Handlers     = "handlers"
	Extensions   = "extensions"
	Accounts     = "accounts"
	Files        = "files"
	Folders      = "folders"
	Settings     = "settings"
)

var sections = []string{
	Programs, Services, Drivers, Startup, Tasks, Environment, Firewall, Certificates, Handlers, Extensions, Accounts,
	Files, Folders, Settings,
}

// Marks are things a person may want to look at. They don't say that something
// is bad.
const (
	StartsByItself = "starts_by_itself"
	RunsAsSystem   = "runs_as_system"
	Certificate    = "certificate"
	Path           = "path"
	FirewallPort   = "firewall_port"
	Setuid         = "setuid"
	SoftwareSource = "software_source"
	Driver         = "driver"
)

// Why something is hidden.
const (
	// Idle changes in a machine where nobody does anything.
	Idle = "idle"
	// System is what the system notes for itself, like a list of packages.
	System = "system"
	// Ours is what Freshboot did in the machine.
	Ours = "freshboot"
)

// Entry is one thing that is different.
type Entry struct {
	Section string `json:"section"`
	Change  string `json:"change"`
	Name    string `json:"name"`
	// Title is the name for people, when there is another one.
	Title string `json:"title,omitzero"`
	// Size is in bytes. After a change, WasSize is the one before.
	Size    int64 `json:"size,omitzero"`
	WasSize int64 `json:"wasSize,omitzero"`
	// Value is the version, command, target or content, and Was the one before.
	Value string `json:"value,omitzero"`
	Was   string `json:"was,omitzero"`
	// Start says when a service or task runs, and Account as whom.
	Start   string `json:"start,omitzero"`
	Account string `json:"account,omitzero"`
	// Personal is something in the profile of a person, which many programs
	// leave there on purpose.
	Personal bool `json:"personal,omitzero"`
	// By is the installed program it belongs to, only when the system knows it.
	By          string   `json:"by,omitzero"`
	Marks       []string `json:"marks,omitzero"`
	Permissions []string `json:"permissions,omitzero"`
	Hidden      string   `json:"hidden,omitzero"`

	was, now *inventory.Item
}

// most is how many differences are kept. A large program has 30,000 files.
const most = 200_000

// Comparison reads the two lists side by side.
type Comparison struct {
	clean  *inventory.Reader
	next   *inventory.Item
	found  []Entry
	owners map[string]string
	cut    bool
}

// Compare begins with the clean list. Then Add gets every item of the machine,
// in order.
func Compare(clean io.Reader) *Comparison {
	return &Comparison{clean: inventory.NewReader(clean), owners: map[string]string{}}
}

func (c *Comparison) advance() (bool, error) {
	if c.next != nil {
		return true, nil
	}
	item, err := c.clean.Next()
	if errors.Is(err, io.EOF) {
		return false, nil
	}
	c.next = &item
	return err == nil, err
}

// Add takes the next item of the machine.
func (c *Comparison) Add(now inventory.Item) error {
	if now.Kind == inventory.Owner && len(c.owners) < most {
		c.owners[strings.ToLower(now.Name)] = now.Value
	}
	for {
		there, err := c.advance()
		if err != nil {
			return err
		}
		order := 1
		if there {
			order = inventory.Compare(*c.next, now)
		}
		switch {
		case order < 0:
			c.differs(c.next, nil)
			c.next = nil
		case order == 0:
			if !same(*c.next, now) {
				c.differs(c.next, &now)
			}
			c.next = nil
			return nil
		default:
			c.differs(nil, &now)
			return nil
		}
	}
}

// End says that the list of the machine is over.
func (c *Comparison) End() ([]Entry, error) {
	for {
		there, err := c.advance()
		if err != nil {
			return nil, err
		}
		if !there {
			break
		}
		c.differs(c.next, nil)
		c.next = nil
	}
	for i := range c.found {
		e := &c.found[i]
		if e.now != nil && (e.Section == Files || e.Section == Folders) {
			e.By = cmp.Or(c.owners[strings.ToLower(e.Name)], storePackage(e.Name))
		}
	}
	slices.SortStableFunc(c.found, func(a, b Entry) int {
		return cmp.Compare(slices.Index(sections, a.Section), slices.Index(sections, b.Section))
	})
	return c.found, nil
}

// Cut says that there were more differences than a report can have.
func (c *Comparison) Cut() bool { return c.cut }

// storePackage gives the package of a file that Windows put into the folder for
// apps of the store. Nobody else can write there.
func storePackage(path string) string {
	const folder = `C:\Program Files\WindowsApps\`
	if len(path) <= len(folder) || !strings.EqualFold(path[:len(folder)], folder) {
		return ""
	}
	name, _, _ := strings.Cut(path[len(folder):], `\`)
	id, _, versioned := strings.Cut(name, "_")
	if !versioned {
		return ""
	}
	return id
}

// same says if nothing happened to an item.
func same(was, now inventory.Item) bool {
	if was.Kind != now.Kind || was.Mode != now.Mode || was.Size != now.Size || was.Value != now.Value {
		return false
	}
	if was.Hash != "" && now.Hash != "" {
		return was.Hash == now.Hash // It was only written again.
	}
	if was.Kind == inventory.File {
		return was.Time == now.Time // A file in a new folder has no hash.
	}
	return was.Hash == now.Hash
}

func (c *Comparison) differs(was, now *inventory.Item) {
	if len(c.found) >= most {
		c.cut = true
		return
	}
	if e, ok := entry(was, now); ok {
		c.found = append(c.found, e)
	}
}

var simple = map[byte]string{
	inventory.Account: Accounts, inventory.Certificate: Certificates, inventory.Environment: Environment,
	inventory.File: Files, inventory.Link: Files, inventory.Folder: Folders, inventory.Extension: Extensions,
	inventory.Firewall: Firewall, inventory.Handler: Handlers, inventory.Package: Programs, inventory.Setting: Settings,
	inventory.Startup: Startup, inventory.Service: Services, inventory.Task: Tasks,
}

var packageOfLinux = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9+._~-]*)(?::(?:amd64|arm64|all)|\.(?:x86_64|aarch64|noarch))$`)

// entry makes one of the two items. One of them can be nil.
func entry(was, now *inventory.Item) (e Entry, ok bool) {
	e = Entry{Change: Changed, was: was, now: now}
	item := now
	switch {
	case was == nil:
		e.Change = Added
	case now == nil:
		e.Change, item = Removed, was
	}
	e.Section, ok = simple[item.Kind]
	e.Name, e.Size = clean(item.Name), item.Size
	if was != nil && now != nil {
		e.WasSize, e.Was = was.Size, clean(oneLine(was.Value))
	}
	e.Personal = personal(*item)
	e.Value = clean(oneLine(item.Value))
	switch item.Kind {
	case inventory.Service:
		parts := split(item.Value, 4)
		e.Start, e.Account, e.Value = clean(parts[0]), clean(parts[2]), clean(parts[3])
		switch parts[1] {
		case "driver":
			e.Section = Drivers
		case "timer":
			e.Section = Tasks
		}
	case inventory.Task:
		parts := split(item.Value, 4)
		e.Start, e.Account, e.Value = clean(parts[1]), clean(parts[2]), clean(parts[3])
		if parts[0] == "disabled" {
			e.Start = parts[0]
		}
	case inventory.Package:
		// Everybody has the packages for their own processor, so only the
		// name is for people. The version of an rpm starts with its epoch.
		if name := packageOfLinux.FindStringSubmatch(e.Name); name != nil {
			e.Title = name[1]
			e.Value, e.Was = strings.TrimPrefix(e.Value, "0:"), strings.TrimPrefix(e.Was, "0:")
		}
	case inventory.Handler:
		what, who, _ := strings.Cut(item.Name, "\n")
		e.Name, e.Title = clean(what), clean(who)
	case inventory.Firewall:
		if title := ruleField(item.Value, "Name"); title != "" && !strings.HasPrefix(title, "@") {
			e.Title = clean(title)
		}
	}
	if now != nil {
		e.Marks = marks(e)
	}
	return e, ok
}

func split(value string, count int) []string {
	parts := strings.SplitN(value, "\n", count)
	return append(parts, make([]string, count-len(parts))...)
}

func oneLine(value string) string {
	parts := strings.Split(value, "\n")
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), ", ")
}

// clean makes text of the machine safe to show in one line.
func clean(text string) string {
	return strings.Map(func(char rune) rune {
		if char < ' ' || char == 0x7F || char >= 0x80 && char < 0xA0 || char >= 0x202A && char <= 0x202E || char >= 0x2066 && char <= 0x2069 {
			return '\uFFFD'
		}
		return char
	}, strings.ToValidUTF8(text, "\uFFFD"))
}

// ruleField reads one field of a firewall rule of Windows, which is like
// v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=8080|Name=Example|
func ruleField(rule, name string) string {
	for part := range strings.SplitSeq(rule, "|") {
		if value, found := strings.CutPrefix(part, name+"="); found {
			return value
		}
	}
	return ""
}

func windowsName(item inventory.Item) bool {
	return len(item.Name) > 2 && item.Name[1:3] == `:\`
}

// installFolders are in a profile, but programs are installed there.
var installFolders = []string{
	`\AppData\Local\Programs\`, `\AppData\Roaming\Microsoft\Windows\Start Menu\`, `\Desktop\`, `\AppData\Local\Microsoft\WindowsApps\`,
}

var installFoldersLinux = []string{"/.local/bin/", "/.local/share/applications/", "/.config/autostart/", "/.config/systemd/", "/Desktop/"}

func personal(item inventory.Item) bool {
	switch item.Kind {
	case inventory.File, inventory.Folder, inventory.Link:
		if windowsName(item) {
			return inProfile(strings.ToLower(item.Name)+`\`, `c:\users\`, `\`, installFolders) &&
				!strings.HasPrefix(strings.ToLower(item.Name), `c:\users\public`)
		}
		return strings.HasPrefix(item.Name, "/root/") || inProfile(item.Name+"/", "/home/", "/", installFoldersLinux)
	case inventory.Setting:
		if strings.HasPrefix(item.Name, "dconf ") {
			return true
		}
		person, _, found := strings.Cut(item.Name, ` Software\`)
		return found && person != "32 bit" && !strings.Contains(person, `\`)
	}
	return false
}

func inProfile(path, homes, separator string, except []string) bool {
	rest, found := strings.CutPrefix(path, homes)
	if !found {
		return false
	}
	_, rest, _ = strings.Cut(rest, separator)
	return rest != "" && !slices.ContainsFunc(except, func(folder string) bool {
		if separator == `\` {
			folder = strings.ToLower(folder)
		}
		return strings.HasPrefix(separator+rest, folder)
	})
}

// marks are for what is there now.
func marks(e Entry) (all []string) {
	mark := func(name string, is bool) {
		if is {
			all = append(all, name)
		}
	}
	now := *e.now
	switch now.Kind {
	case inventory.Service:
		parts := split(now.Value, 4)
		start, kind, account := parts[0], parts[1], parts[2]
		mark(Driver, kind == "driver")
		starts := slices.Contains([]string{"automatic", "boot", "system", "enabled", "enabled-runtime"}, start)
		mark(StartsByItself, starts)
		// Windows runs a service without an account as the system.
		mark(RunsAsSystem, start != "disabled" && start != "masked" && (kind == "service" || kind == "timer") && isSystem(account))
	case inventory.Task:
		parts := split(now.Value, 4)
		mark(StartsByItself, parts[0] != "disabled" && (parts[1] != "" || strings.HasPrefix(now.Name, "/")))
		mark(RunsAsSystem, parts[0] != "disabled" && parts[2] != "" && isSystem(parts[2]))
	case inventory.Startup:
		mark(StartsByItself, true)
	case inventory.Certificate:
		mark(Certificate, true)
	case inventory.Environment:
		windowsPath := strings.EqualFold(now.Name, "path") || strings.HasSuffix(strings.ToLower(now.Name), " path")
		mark(Path, windowsPath || strings.Contains(now.Value, "PATH="))
	case inventory.Firewall:
		if strings.Contains(now.Value, "|") {
			mark(FirewallPort, ruleField(now.Value, "Action") == "Allow" && ruleField(now.Value, "Dir") == "In" && ruleField(now.Value, "Active") == "TRUE")
		} else {
			mark(FirewallPort, !strings.HasPrefix(now.Value, "deny") && !strings.HasPrefix(now.Value, "reject"))
		}
	case inventory.File:
		const setuid = 0o6000
		mark(Setuid, now.Mode&setuid != 0 && (e.was == nil || e.was.Mode&setuid != now.Mode&setuid))
		mark(SoftwareSource, strings.HasPrefix(now.Name, "/etc/apt/sources.list") || strings.HasPrefix(now.Name, "/etc/yum.repos.d/"))
	}
	return all
}

func isSystem(account string) bool {
	switch strings.ToLower(account) {
	case "", "root", "localsystem", "system", `nt authority\system`, `.\localsystem`, "s-1-5-18":
		return true
	}
	return false
}

// Lists says if a family of systems has a clean list to compare with.
func Lists(family string) bool { return family == protocol.Windows || family == protocol.Linux }
