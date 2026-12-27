package guest

import (
	"bufio"
	"cmp"
	"os"
	"path/filepath"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// sessionStart runs once when somebody signed in.
func sessionStart() {
	if (currentDesktop() == x11{}) {
		if x, err := connectX(); err == nil {
			x.letUserIn()
		}
	}
}

// newIdentity has nothing to do: programs ask the kernel for the name.
func newIdentity() {}

// personFolder reads the file that the desktop and browsers use for this.
func personFolder(folder string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	name, usual := "XDG_DESKTOP_DIR", "Desktop"
	if folder == protocol.FolderDownloads {
		name, usual = "XDG_DOWNLOAD_DIR", "Downloads"
	}
	config := cmp.Or(os.Getenv("XDG_CONFIG_HOME"), filepath.Join(home, ".config"))
	file, err := os.Open(filepath.Join(config, "user-dirs.dirs")) //nolint:gosec // The folder of the person.
	if err != nil {
		return filepath.Join(home, usual), nil
	}
	defer func() { _ = file.Close() }()
	path := filepath.Join(home, usual)
	for lines := bufio.NewScanner(file); lines.Scan(); {
		value, ok := strings.CutPrefix(strings.TrimSpace(lines.Text()), name+"=")
		if !ok {
			continue
		}
		value = strings.Trim(value, `"`)
		if rest, ok := strings.CutPrefix(value, "$HOME"); ok {
			path = filepath.Join(home, rest)
		} else if filepath.IsAbs(value) {
			path = filepath.Clean(value)
		}
	}
	return path, nil
}
