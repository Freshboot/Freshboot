//go:build linux

package desktop

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"slices"
	"strings"
	"text/template"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/iso"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/vm"
)

const (
	windowsSetup = `C:\Windows\Temp\freshboot-setup`
	// setupLoaded is how much the setup of Windows reads before it can run. Its
	// CD first waits for a key.
	setupLoaded = 100 << 20
	maxDriver   = 32 << 20
)

var windows = family{
	message: "Starting the setup of Windows", firstBoot: 75 * time.Minute,
	// It stays quiet for minutes before it starts to talk.
	idle:  6 * time.Minute,
	media: (*build).windowsMedia, installs: protocol.NetworkPolicy{Mode: protocol.NetworkOff},
	during: startSetup,
	kind:   ".ps1",
	unpack: "(if exist " + windowsSetup + " rmdir /s /q " + windowsSetup + ") && mkdir " + windowsSetup + " && tar.exe -x -f - -C " + windowsSetup,
	script: "cd /d " + windowsSetup + ` && set "FRESHBOOT_USER=%s" && set "FRESHBOOT_PASSWORD=%s"` +
		" && powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File %s 2>&1",
	restart: "shutdown.exe /r /f /t 0",
	off:     "(if exist " + windowsSetup + " rmdir /s /q " + windowsSetup + ") & shutdown.exe /s /f /t 0",
	again:   true,
}

// windowsDrivers are the folders on the CD with the drivers. The balloon is left
// out, since a machine that gives memory back would be slow. The setup only takes
// drivers that Microsoft signed, which the one for the SMBus is not.
var windowsDrivers = []string{"viostor", "NetKVM", "vioserial", "qemufwcfg", screenDriver}

// screenDriver comes after the setup. In it the screen would stay black.
const screenDriver = "viogpudo"

// windowsMedia gives the CD of Windows and one with the answers for its setup,
// the drivers and the helper.
func (b *build) windowsMedia() ([]string, error) {
	files, err := b.seedFiles()
	if err != nil {
		return nil, err
	}
	const answers = "autounattend.xml"
	if files[answers], err = answer(string(files[answers]), b.job.Windows, b.job.Definition.Account); err != nil {
		return nil, err
	}
	if err := addDrivers(files, b.job.Downloads["drivers"]); err != nil {
		return nil, err
	}
	return []string{b.job.Windows.Path, b.seedPath()}, b.writeSeed("FRESHBOOT", files)
}

// answer fills in the answers for the setup. Everything in it was checked when
// the CD was read.
func answer(text string, from *systems.Windows, account *protocol.Account) ([]byte, error) {
	form, err := template.New("answers").Option("missingkey=error").Parse(text)
	if err != nil {
		return nil, err
	}
	var out bytes.Buffer
	err = form.Execute(&out, map[string]any{"Windows": from, "Account": account})
	return out.Bytes(), err
}

// addDrivers takes the drivers from their CD. The setup looks for the folder
// $WinPEDriver$ on every disk, loads what it needs and installs all of them.
func addDrivers(files map[string][]byte, drivers string) error {
	in, err := os.Open(drivers)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	disc, err := iso.Open(in)
	if err != nil {
		return err
	}
	for _, driver := range windowsDrivers {
		folder := driver + "/w11/amd64"
		names, err := disc.Files(folder)
		if err != nil || len(names) == 0 {
			return fmt.Errorf("the driver %s is missing: %w", driver, err)
		}
		into := "$WinPEDriver$/"
		if driver == screenDriver {
			into = "freshboot/"
		}
		for _, name := range names {
			switch strings.ToLower(path.Ext(name)) {
			case ".pdb", ".md":
				continue
			}
			content, err := disc.ReadFile(folder+"/"+name, maxDriver)
			if err != nil {
				return err
			}
			files[into+driver+"/"+name] = content
		}
	}
	return nil
}

// startSetup presses a key until the CD starts, and says what happens then.
func startSetup(ctx context.Context, b *build) {
	const enter = 28
	for {
		used, err := b.vm.DiskUse(ctx)
		if err != nil {
			return
		}
		if used > setupLoaded {
			break
		}
		for _, down := range []bool{true, false} {
			_ = b.screen.Input(protocol.KeyInput{Code: enter, Down: down})
		}
		if pause(ctx, 500*time.Millisecond) != nil {
			return
		}
	}
	b.job.Progress(-1, "Installing Windows")
	for range 2 {
		select {
		case <-ctx.Done():
			return
		case <-b.vm.Restarted():
			b.job.Progress(-1, "Windows gets ready for the first time")
		}
	}
}

// openMenus opens the Start menu and the menu of the desktop once and closes
// them again. Windows loads much for the first time, which took up to 20 seconds
// in a copy. The second time takes half of one.
func openMenus(ctx context.Context, v *vm.VM) error {
	display, err := screen.NewQEMU(v.Display(), nil)
	if err != nil {
		return err
	}
	defer func() { _ = display.Close() }()
	for _, step := range []struct {
		keys []string
		wait time.Duration
	}{
		{[]string{"MetaLeft"}, 20 * time.Second},
		{[]string{"Escape"}, 2 * time.Second},
		{[]string{"MetaLeft", "KeyD"}, 2 * time.Second}, // The keys go to the desktop.
		{[]string{"ContextMenu"}, 40 * time.Second},
		{[]string{"Escape"}, 2 * time.Second},
	} {
		for _, key := range step.keys {
			err = errors.Join(err, display.Input(protocol.KeyInput{Code: protocol.KeyCodes[key], Down: true}))
		}
		for _, key := range slices.Backward(step.keys) {
			err = errors.Join(err, display.Input(protocol.KeyInput{Code: protocol.KeyCodes[key]}))
		}
		if err := errors.Join(err, pause(ctx, step.wait)); err != nil {
			return err
		}
	}
	return nil
}
