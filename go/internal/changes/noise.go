package changes

import (
	"bufio"
	"errors"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

// Noise is what changes in a machine where nobody does anything. It is learned
// once for each build of a system. The names have a # where the numbers are and
// a @ for the name of the computer, so they fit every copy.
type Noise struct{ names map[string]bool }

const (
	maxNoise     = 50_000
	maxNoiseLine = 16 << 10
)

var (
	numbers = regexp.MustCompile(`[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}|\b[0-9a-fA-F]{12,}\b|_[0-9a-fA-F]{5,8}\b|[0-9]+`)
	blanks  = strings.NewReplacer("\n", " ", "\r", " ", "\t", " ")
)

// general is the name of an item in every copy.
func general(item inventory.Item, computer string) string {
	name := item.Name
	if !strings.HasPrefix(name, "/") {
		name = strings.ToLower(name)
		computer = strings.ToLower(computer)
	}
	if computer != "" {
		name = strings.ReplaceAll(name, computer, "@")
		name = strings.ReplaceAll(name, strings.ToLower(computer), "@")
	}
	name = numbers.ReplaceAllString(name, "#")
	kind := item.Kind
	if kind == inventory.Folder || kind == inventory.Link {
		kind = inventory.File
	}
	return string(rune(kind)) + " " + blanks.Replace(name)
}

// Learn adds what is different in an idle copy with this computer name.
func (n *Noise) Learn(entries []Entry, computer string) {
	if n.names == nil {
		n.names = map[string]bool{}
	}
	for _, e := range entries {
		if e.Hidden != "" || len(n.names) >= maxNoise {
			continue
		}
		item, end := e.now, ""
		if item == nil {
			item = e.was
		}
		if e.Change == Added && item.Kind == inventory.Folder {
			// Whatever comes into this folder later is noise too.
			end = separator(item.Name)
		}
		n.names[general(*item, computer)+end] = true
	}
}

func separator(path string) string {
	if strings.HasPrefix(path, "/") {
		return "/"
	}
	return `\`
}

// Len is how many names there are.
func (n *Noise) Len() int { return len(n.names) }

// Write writes one name on a line.
func (n *Noise) Write(to io.Writer) error {
	out := bufio.NewWriter(to)
	for _, name := range slices.Sorted(maps.Keys(n.names)) {
		_, _ = out.WriteString(name + "\n")
	}
	return out.Flush()
}

// ReadNoise reads what Write wrote.
func ReadNoise(from io.Reader) (*Noise, error) {
	n := &Noise{names: map[string]bool{}}
	lines := bufio.NewScanner(from)
	lines.Buffer(nil, maxNoiseLine)
	for lines.Scan() {
		n.names[lines.Text()] = true
	}
	if len(n.names) > maxNoise {
		return nil, errors.New("the list of noise is too long")
	}
	return n, lines.Err()
}

func (n *Noise) has(item inventory.Item, computer string) bool {
	name := general(item, computer)
	if n.names[name] {
		return true
	}
	if name[0] != inventory.File {
		return false
	}
	mark := separator(item.Name)[0]
	if n.names[name+string(rune(mark))] {
		return true
	}
	for i := 3; i < len(name); i++ {
		if name[i] == mark && n.names[name[:i+1]] {
			return true
		}
	}
	return false
}

// These are the notes that a system makes about itself: the lists of its
// package manager, logs, caches it can make again, and the files behind what is
// in another section. A name ends with a separator when all of a folder is meant.
var (
	systemLinux = regexp.MustCompile(`^(?:` + strings.Join([]string{
		`/var/log/(?:apt/|journal/|installer/|unattended-upgrades/|audit/|cups/|gdm3?/|lightdm/|sssd/|anaconda/|samba/|private/|hp/|(?:dpkg|alternatives|fontconfig|auth|kern|cron|boot|syslog|user|daemon|ubuntu-advantage[^/]*|apport|bootstrap|dnf[^/]*|hawkey|gpu-manager[^/]*|Xorg[^/]*|cloud-init[^/]*)(?:\.log)?(?:[.-][^/]*)?$|(?:lastlog|wtmp|btmp|faillog|tallylog|README|messages|secure|maillog|spooler|dmesg)(?:[.-][^/]*)?$)`, `/var/cache/`, `/var/lib/dpkg/`, `/var/lib/apt/`, `/var/lib/rpm/`, `/var/lib/dnf/`, `/usr/lib/sysimage/`,
		`/var/lib/PackageKit/`, `/var/lib/systemd/`, `/var/lib/command-not-found/`, `/var/lib/AccountsService/`, `/var/lib/swcatalog/`, `/var/lib/app-info/`,
		`/var/lib/update-notifier/`, `/var/lib/ubuntu-`, `/var/lib/upower/`, `/var/lib/fwupd/`, `/var/lib/NetworkManager/`,
		`/etc/(?:ld\.so\.cache|mailcap)$`, `/etc/(?:passwd|group|shadow|gshadow|subuid|subgid)-$`,
		`/usr/share/icons/[^/]+/(?:icon-theme|\.icon-theme)\.cache$`, `/usr/share/applications/(?:mimeinfo|bamf-2)\.(?:cache|index)$`,
		`/usr/share/glib-2\.0/schemas/gschemas\.compiled$`, `/usr/share/info/dir(?:\.old)?$`,
		`/usr/share/mime/(?:mime\.cache|[^/]+|(?:application|audio|image|text|video|font|model|multipart|message|inode|chemical|x-[a-z-]+)/[^/]+)$`,
		`/usr/lib/(?:x86_64-linux-gnu/)?(?:gio/modules/giomodule\.cache|gdk-pixbuf-2\.0/.*/loaders\.cache|gtk-[34]\.0/.*/immodules\.cache)$`,
		`/.*/__pycache__(?:/|$)`, `/(?:home/[^/]+|root)/\.cache/(?:tracker3|gnome-software|fontconfig|mesa_shader_cache(?:_db)?|gstreamer-1\.0|thumbnails)(?:/|$)`,
		`/home/[^/]+/\.(?:cache/ksycoca[^/]*|local/state/kickerstaterc)$`, `/home/[^/]+/\.local/share/(?:recently-used\.xbel|akonadi(?:/|$)|gvfs-metadata/|gnome-shell/|nautilus/|flatpak/db(?:/|$))`,
	}, "|") + `)`)
	systemWindows = regexp.MustCompile(`^c:\\(?:` + strings.Join([]string{
		`windows\\(?:prefetch|softwaredistribution|logs|appcompat|serviceprofiles|servicestate|servicing|temp\\freshboot-)(?:\\|$|[^\\]*$)`,
		`windows\\system32\\(?:config|sru|catroot2|logfiles|wbem|winevt|tasks|spp|sleepstudy|driverstore\\(?:infstrings|infpub)[^\\]*)(?:\\|$)`,
		`windows\\(?:system32\\wdi|inf\\wmiaprpl|debug)(?:\\|$)`, `windows\\system32\\perf(?:[ch][0-9]+\.dat|stringbackup\.ini)$`,
		// Only the apps that are a part of Windows have this publisher.
		`users\\[^\\]+\\appdata\\local\\packages\\(?:[^\\]+_cw5n1h2txyewy|microsoft\.windowsstore_8wekyb3d8bbwe)(?:\\|$)`,
		// The registry of an app from the store and the folders it gets for its own
		// settings. Windows makes them when the app starts for the first time.
		`(?:users\\[^\\]+\\appdata\\local\\packages\\[^\\]+|programdata\\packages\\[^\\]+\\[^\\]+)\\systemappdata(?:\\|$)`,
		`users\\[^\\]+\\appdata\\local\\packages\\[^\\]+\\localcache\\(?:local|roaming)(?:\\microsoft(?:\\windows(?:\\start menu(?:\\programs)?)?)?)?$`,
		`users\\[^\\]+\\appdata\\locallow\\microsoft\\cryptneturlcache(?:\\|$)`,
		`users\\[^\\]+\\appdata\\local\\microsoft\\windows\\powershell\\startupprofiledata[^\\]*$`,
		`windows\\syswow64\\config(?:\\|$)`, `windows\\systemtemp(?:\\|$)`, `windows\\inf\\[^\\]*(?:\.log|\.pnf)$`,
		`windows\\assembly\\nativeimages`, `windows\\microsoft\.net\\framework(?:64)?\\[^\\]+\\ngen`, `windows\\bootstat\.dat$`,
		`programdata\\microsoft\\(?:windows\\(?:wer|apprepository|caches|clipsvc)|windows defender|windows security health|search|network|diagnosis|edgeupdate|usoprivate)(?:\\|$)`,
		`programdata\\(?:usoprivate|usoshared|package cache\\\.unverified)(?:\\|$)`,
		`users\\[^\\]+\\ntuser\.dat[^\\]*$`,
		`users\\[^\\]+\\appdata\\local\\microsoft\\(?:windows\\(?:explorer|webcache|notifications|usrclass\.dat[^\\]*|caches|inetcache|inetcookies|history|appcache|safety)|edge|clr_v[^\\]*|onedrive|tokenbroker|internet explorer|vault|credentials)(?:\\|$)`,
		`users\\[^\\]+\\appdata\\local\\(?:connecteddevicesplatform|peerdistrepub|d3dscache|iconcache\.db|comms)(?:\\|$)`,
		`users\\[^\\]+\\appdata\\roaming\\microsoft\\(?:windows\\(?:recent|themes)|crypto|protect|systemcertificates)(?:\\|$)`,
	}, "|") + `)`)
	// Windows keeps the first ones for the menus of files it saw. It makes the
	// others when netsh.exe runs, with nothing in them.
	systemKeys = regexp.MustCompile(`(?i)^(?:[^\\]* )?(?:classes\\(?:local settings|applications\\[^\\]*\\supportedtypes)|software\\policies\\microsoft\\(?:peerdist|windows\\ipsec\\policy\\local)\\$)`)
	// Windows turns this on after any setup ran, to see if programs still work.
	systemTasks = regexp.MustCompile(`(?i)^\\microsoft\\windows\\application experience\\pcapatchdbtask$`)
	// The same goes for the service that looks. Anything else about it is shown.
	systemService = inventory.Parts("automatic", "service", "LocalSystem", `%systemroot%\system32\svchost.exe -k LocalSystemNetworkRestricted -p`)
	oursLinux     = regexp.MustCompile(`^(?:/etc/(?:hostname|machine-id|localtime|timezone|locale\.conf|default/locale|ssh/ssh_host_[^/]*)$|/(?:var/lib|run|opt|usr/libexec)/freshboot(?:-(?:helper|host))?(?:/|$))`)
	oursWindows   = regexp.MustCompile(`^c:\\(?:program files|programdata)\\freshboot(?:\\|$)|^c:\\windows\\temp\\freshboot-`)
)

// Hide says why an entry is not worth looking at, for those that are not. Ours
// are paths where Freshboot put something in this machine.
func Hide(entries []Entry, noise *Noise, computer string, ours []string) {
	if noise == nil {
		noise = &Noise{}
	}
	for i := range entries {
		e := &entries[i]
		item := e.now
		if item == nil {
			item = e.was
		}
		if item == nil {
			continue
		}
		e.Hidden = why(*item, noise, computer, ours)
	}
}

func why(item inventory.Item, noise *Noise, computer string, ours []string) string {
	switch item.Kind {
	case inventory.File, inventory.Folder, inventory.Link:
		if slices.Contains(ours, item.Name) {
			return Ours
		}
		mine, system, name := oursLinux, systemLinux, item.Name
		if windowsName(item) {
			mine, system, name = oursWindows, systemWindows, strings.ToLower(name)
		}
		if item.Kind == inventory.Folder && !windowsName(item) {
			name += "/"
		}
		switch {
		case mine.MatchString(strings.TrimSuffix(name, "/")):
			return Ours
		case system.MatchString(name):
			return System
		}
	case inventory.Task:
		if systemTasks.MatchString(item.Name) {
			return System
		}
	case inventory.Service:
		if item.Name == "PcaSvc" && item.Value == systemService {
			return System
		}
	case inventory.Setting:
		if systemKeys.MatchString(item.Name) {
			return System
		}
	}
	if noise.has(item, computer) {
		return Idle
	}
	return ""
}
