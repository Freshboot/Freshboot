//go:build linux

package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/Freshboot/Freshboot/go/internal/android"
	"github.com/Freshboot/Freshboot/go/internal/computer"
	"github.com/Freshboot/Freshboot/go/internal/desktop"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/version"
)

// started makes this process QEMU or an emulator when it was started for that.
func started() {
	process.EnterShut()
	android.Fenced()
}

// real makes the host that runs real machines. When this server can't run any,
// it still connects and says why.
func (s settings) real(ctx context.Context, server *host.Server, memoryMb int, spares map[protocol.SystemID]int) (_ *host.Host, end func(), err error) {
	end = func() {}
	meter := &computer.Meter{Data: s.data}
	facts := computer.Look(version.Version, meter, s.screens.FFmpeg)
	runners := map[string]host.Runner{}
	store := systems.NewStore(s.data)
	makers := map[string]systems.Maker{}
	desktops, err := desktop.New(ctx, desktop.Config{Qemu: s.qemu, Data: s.data, Systems: store, Helpers: s.helpers, Log: s.log})
	if err == nil {
		runners[protocol.Windows], runners[protocol.Linux] = desktops, desktops
		makers[protocol.Windows], makers[protocol.Linux] = desktops, desktops
		end = desktops.Close
	}
	facts.Checks = append(facts.Checks, qemuCheck(desktops, err))
	phones, err := android.New(android.Config{Data: s.data, Systems: store, Log: s.log})
	if err == nil {
		runners[protocol.Android], makers[protocol.Android] = phones, phones
		closeDesktops := end
		end = func() {
			phones.Close()
			closeDesktops()
		}
	}
	facts.Checks = append(facts.Checks, phoneCheck(err))
	for _, check := range facts.Checks {
		if check.Status != protocol.CheckOK {
			s.log.Warn(check.Message, "check", check.ID, "status", check.Status)
		}
	}
	files, err := host.NewCache(filepath.Join(s.data, "cache"), host.CacheSize, server)
	if err != nil {
		return nil, end, err
	}
	factory := systems.NewFactory(s.data, store, makers, s.log)
	factory.Uploads = files.Get
	backend, err := host.New(host.Config{
		Facts: facts, Data: s.data, Runners: runners, Builder: factory, Files: files, Usage: meter.Usage,
		Reserve:  host.Room{MemoryMb: max(512, min(facts.MemoryMb/16, 2048)), DiskMb: reserveDisk},
		MemoryMb: memoryMb,
		Spares: func(system protocol.System) int {
			if n, found := spares[system.ID]; found {
				return n
			}
			if system.Family == protocol.Android {
				return 1 // Phones take long to start.
			}
			return 0
		},
		Screens: s.screens, Log: s.log,
	})
	return backend, end, err
}

func qemuCheck(desktops *desktop.Runner, err error) protocol.Check {
	if err != nil {
		return protocol.Check{ID: "qemu", Status: protocol.CheckError, Message: fmt.Sprintf("Windows and Linux machines can't run: %v", err)}
	}
	return protocol.Check{ID: "qemu", Status: protocol.CheckOK, Message: "QEMU " + desktops.Engine().Version() + " works"}
}

// phoneCheck is no error: a server can run everything else without phones.
func phoneCheck(err error) protocol.Check {
	if err != nil {
		return protocol.Check{ID: "android", Status: protocol.CheckWarning, Message: fmt.Sprintf("Android phones and tablets are off: %v", err)}
	}
	return protocol.Check{ID: "android", Status: protocol.CheckOK, Message: "Android phones and tablets can be walled off"}
}

// check prints what the server thinks of this computer. It is safe while a host
// runs.
func check() error {
	var s settings
	commonFlags(&s)
	flag.Parse()
	if err := s.dataFolder(); err != nil {
		return err
	}
	facts := computer.Look(version.Version, &computer.Meter{Data: s.data}, s.screens.FFmpeg)
	facts.Checks = append(facts.Checks, s.tryQEMU(), phoneCheck(android.Works()))
	failed := false
	for _, check := range facts.Checks {
		failed = failed || check.Status == protocol.CheckError
		fmt.Printf("%-8s %-12s %s\n", check.Status, check.ID, check.Message)
	}
	if failed {
		return fmt.Errorf("this server can't run machines yet")
	}
	fmt.Println("This server can run machines")
	return nil
}

// tryQEMU starts it once, in a folder and with users of its own.
func (s settings) tryQEMU() protocol.Check {
	folder, err := os.MkdirTemp(s.data, "check-")
	if err != nil {
		return qemuCheck(nil, err)
	}
	defer func() { _ = os.RemoveAll(folder) }()
	//nolint:gosec // See dataFolder.
	if err := os.Chmod(folder, 0o711); err != nil {
		return qemuCheck(nil, err)
	}
	desktops, err := desktop.New(context.Background(), desktop.Config{
		Qemu: s.qemu, Data: folder, FirstUser: 60514, Log: slog.New(slog.DiscardHandler),
	})
	if err == nil {
		defer desktops.Close()
	}
	return qemuCheck(desktops, err)
}
