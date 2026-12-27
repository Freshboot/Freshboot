package guest

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

const (
	// DefaultPort is where the service finds the serial port.
	DefaultPort = "/dev/virtio-ports/" + helper.PortName

	// Programs in this folder may be started by systemd under SELinux.
	programPath = "/usr/libexec/freshboot-helper"
	sessionPath = "/run/freshboot-helper/session.sock"
	serviceUnit = "freshboot-helper.service"
	sessionUnit = "freshboot-helper-session.service"
	gnomeFolder = "/usr/share/gnome-shell/extensions/helper@freshboot.site"
)

// OpenPort opens the serial port.
func OpenPort(path string) (io.ReadWriteCloser, error) {
	return os.OpenFile(path, os.O_RDWR|unix.O_NOCTTY, 0)
}

// RunService is the system service.
func RunService(ctx context.Context, port string) error {
	records()
	keepInputAwake()
	useSmallPages()
	service := NewService(func() (io.ReadWriteCloser, error) { return OpenPort(port) })
	go service.acceptSessions(ctx)
	return service.Run(ctx)
}

// keepInputAwake stops the USB keyboard and mouse of QEMU from sleeping, which
// systemd turns on for them. In a copy they don't wake up when somebody types.
func keepInputAwake() {
	const rules = "/run/udev/rules.d"
	// For the ones that udev looks at after us.
	if err := os.MkdirAll(rules, 0o755); err == nil { //nolint:gosec // Like the other folders of udev.
		_ = os.WriteFile(rules+"/99-freshboot.rules", //nolint:gosec // Everyone reads these.
			[]byte(`ACTION=="add", SUBSYSTEM=="usb", ATTR{idVendor}=="0627", ATTR{power/control}="on"`+"\n"), 0o644)
	}
	vendors, _ := filepath.Glob("/sys/bus/usb/devices/*/idVendor")
	for _, path := range vendors {
		if vendor, _ := os.ReadFile(path); strings.TrimSpace(string(vendor)) == "0627" {
			_ = os.WriteFile(filepath.Join(filepath.Dir(path), "power/control"), []byte("on"), 0) //nolint:gosec // It exists.
		}
	}
}

// useSmallPages turns off huge pages for programs that don't ask for them. A
// new one is cleared as a whole, and in a copy each part of it that is written
// for the first time costs time and memory of the host.
func useSmallPages() {
	_ = os.WriteFile("/sys/kernel/mm/transparent_hugepage/enabled", []byte("never"), 0) //nolint:gosec // It exists.
}

// acceptSessions waits for the session part of a person. It listens on a Unix
// socket that only lets our own program in.
func (s *Service) acceptSessions(ctx context.Context) {
	for ; ctx.Err() == nil; pause(ctx, time.Second) {
		_ = os.Remove(sessionPath)
		listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: sessionPath, Net: "unix"})
		if err != nil {
			continue
		}
		stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
		_ = os.Chmod(sessionPath, 0o666) //nolint:gosec // isOurs decides who may stay.
		for {
			conn, err := listener.AcceptUnix()
			if err != nil {
				break
			}
			if !isOurs(conn) {
				_ = conn.Close()
				continue
			}
			go func() { _ = s.Attach(ctx, conn, false) }()
		}
		stop()
	}
}

// isOurs says whether a normal person runs this same program on the other end.
// The sign in screen is a session too, but not one of a person.
func isOurs(conn *net.UnixConn) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	var peer *unix.Ucred
	if raw.Control(func(fd uintptr) {
		peer, err = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}) != nil || err != nil {
		return false
	}
	if peer.Uid < 1000 || peer.Uid >= 60000 {
		return false
	}
	theirs, err := os.Stat("/proc/" + strconv.Itoa(int(peer.Pid)) + "/exe")
	if err != nil {
		return false
	}
	own, err := os.Stat("/proc/self/exe")
	return err == nil && os.SameFile(own, theirs)
}

// RunSession is the part in the desktop.
func RunSession(ctx context.Context, _ string) error {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", sessionPath)
	if err != nil {
		return err
	}
	return ServeSession(ctx, conn)
}

// SignedIn is started by the desktop when somebody signs in. Only the desktop
// knows its variables, so it hands them to systemd and starts the unit.
func SignedIn(ctx context.Context) error {
	line := []string{"--user", "import-environment"}
	for _, name := range []string{
		"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE", "XDG_SESSION_ID",
		"XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS",
		"XDG_MENU_PREFIX", "KDE_FULL_SESSION", "KDE_SESSION_VERSION", "PATH", "LANG", "SHELL",
	} {
		if os.Getenv(name) != "" {
			line = append(line, name)
		}
	}
	if err := command(ctx, "systemctl", line...); err != nil {
		return err
	}
	return command(ctx, "systemctl", "--user", "restart", sessionUnit)
}

func command(ctx context.Context, name string, arguments ...string) error {
	output, err := exec.CommandContext(ctx, name, arguments...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(arguments, " "), err, output)
	}
	return nil
}

//go:embed linux gnome
var setupFiles embed.FS

// Install copies this program to its place and registers both parts. Run it as
// root while a system is built. Running it again is fine.
func Install(ctx context.Context, port string) error {
	own, err := os.Executable()
	if err != nil {
		return err
	}
	if own != programPath {
		program, err := os.ReadFile(own)
		if err != nil {
			return err
		}
		// Not written over: the old one may be running.
		if err := errors.Join(os.MkdirAll(filepath.Dir(programPath), 0o755), //nolint:gosec // Everyone may run it.
			os.WriteFile(programPath+".new", program, 0o755), //nolint:gosec // It is a program.
			os.Rename(programPath+".new", programPath)); err != nil {
			return err
		}
	}
	arguments := ""
	if port != DefaultPort {
		arguments = " --port " + port
	}
	places := map[string]string{
		"linux/" + serviceUnit:           "/etc/systemd/system/" + serviceUnit,
		"linux/" + sessionUnit:           "/etc/systemd/user/" + sessionUnit,
		"linux/freshboot-helper.desktop": "/etc/xdg/autostart/freshboot-helper.desktop",
	}
	_, err = os.Stat("/usr/share/gnome-shell")
	withGnome := err == nil
	if withGnome {
		places["gnome/metadata.json"] = gnomeFolder + "/metadata.json"
		places["gnome/extension.js"] = gnomeFolder + "/extension.js"
		places["linux/90_freshboot.gschema.override"] = "/usr/share/glib-2.0/schemas/90_freshboot.gschema.override"
	}
	installed := []string{programPath}
	for from, to := range places {
		content, err := setupFiles.ReadFile(from)
		if err != nil {
			return err
		}
		text := strings.NewReplacer("@PROGRAM@", programPath, "@ARGUMENTS@", arguments).Replace(string(content))
		if err := errors.Join(os.MkdirAll(filepath.Dir(to), 0o755), //nolint:gosec // Everyone reads these.
			os.WriteFile(to, []byte(text), 0o644)); err != nil { //nolint:gosec // Everyone reads these.
			return err
		}
		installed = append(installed, to)
	}
	if _, err := exec.LookPath("restorecon"); err == nil {
		if err := command(ctx, "restorecon", installed...); err != nil {
			return err
		}
	}
	if withGnome {
		if err := command(ctx, "glib-compile-schemas", "/usr/share/glib-2.0/schemas"); err != nil {
			return err
		}
	}
	if err := command(ctx, "systemctl", "enable", serviceUnit); err != nil {
		return err
	}
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return nil //nolint:nilerr // Inside an image that is not running. It starts with it.
	}
	if err := command(ctx, "systemctl", "daemon-reload"); err != nil || own == programPath {
		return err // It runs already, and may be what started us.
	}
	return command(ctx, "systemctl", "restart", serviceUnit)
}
