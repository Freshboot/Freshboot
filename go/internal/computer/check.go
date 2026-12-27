//go:build linux

package computer

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// Below these there is a warning.
	enoughMemory = 7 << 10 // MB, a server sold with 8 GB shows less
	enoughDisk   = 40 << 10
	fastDisk     = 200 // MB per second

	// createVM is KVM_CREATE_VM of the KVM API.
	createVM = 0xae01
)

// Look finds out what this server is and if it can run machines. Every message
// says what to do about it. Whoever starts QEMU adds how that went.
func Look(version string, meter *Meter, ffmpeg string) protocol.HelloParams {
	usage := meter.Usage()
	name, _ := os.Hostname()
	facts := protocol.HelloParams{
		Version: version, Hostname: name, Arch: runtime.GOARCH,
		MemoryMb: usage.Total.MemoryMb, DiskMb: usage.Total.DiskMb,
		Capabilities: []protocol.ID{"audio"},
	}
	add := func(id protocol.ID, status, message string, values ...any) {
		facts.Checks = append(facts.Checks, protocol.Check{ID: id, Status: status, Message: fmt.Sprintf(message, values...)})
	}
	processor := readProcessor(meter.read("/proc/cpuinfo"))
	facts.CPU = protocol.CPU{Model: processor.model, Cores: runtime.NumCPU()}

	if os.Geteuid() == 0 {
		add("root", protocol.CheckOK, "The program runs as root, so each machine gets a user of its own")
	} else {
		add("root", protocol.CheckError, "Run this program as root. It gives each machine a user without any rights")
	}

	facts.KVM = tryKVM("/dev/kvm", processor)
	status := protocol.CheckOK
	if !facts.KVM.OK {
		status = protocol.CheckError
	}
	add("kvm", status, "%s", facts.KVM.Message)

	switch {
	case runtime.GOARCH != "amd64":
		add("processor", protocol.CheckError, "Machines need a processor from Intel or AMD, and this one is %s", runtime.GOARCH)
	case facts.CPU.Cores < 4:
		add("processor", protocol.CheckWarning, "%s with %d cores. Windows and Android machines want 4", facts.CPU.Model, facts.CPU.Cores)
	default:
		add("processor", protocol.CheckOK, "%s with %d cores", facts.CPU.Model, facts.CPU.Cores)
	}
	if processor.virtual {
		add("nested", protocol.CheckWarning, "This server is a virtual machine itself. Machines work, but slower than on a real one")
	} else {
		add("nested", protocol.CheckOK, "This server is a real computer")
	}
	status, message := clock(meter)
	add("clock", status, "%s", message)

	if facts.MemoryMb < enoughMemory {
		add("memory", protocol.CheckWarning, "%s of memory, %s free. A Windows machine needs about 4 GB", size(facts.MemoryMb), size(usage.Free.MemoryMb))
	} else {
		add("memory", protocol.CheckOK, "%s of memory, %s free", size(facts.MemoryMb), size(usage.Free.MemoryMb))
	}
	if usage.Free.DiskMb < enoughDisk {
		add("disk-space", protocol.CheckWarning, "%s free in %s. One system takes 5 to 40 GB", size(usage.Free.DiskMb), meter.Data)
	} else {
		add("disk-space", protocol.CheckOK, "%s free in %s", size(usage.Free.DiskMb), meter.Data)
	}
	switch speed, err := diskSpeed(meter.Data); {
	case err != nil:
		add("disk-speed", protocol.CheckError, "Could not write to %s: %v", meter.Data, err)
	case speed < fastDisk:
		add("disk-speed", protocol.CheckWarning, "The disk writes %.0f MB per second. Machines open slowly the first time", speed)
	default:
		add("disk-speed", protocol.CheckOK, "The disk writes %.0f MB per second", speed)
	}
	status, message = fileSystem(meter.Data)
	add("file-system", status, "%s", message)

	if path, err := exec.LookPath(ffmpeg); err != nil {
		add("video", protocol.CheckWarning, "There is no ffmpeg. Screens work without video, and nothing can be recorded")
	} else {
		add("video", protocol.CheckOK, "Video is made with %s", path)
	}
	return facts
}

// clock looks at the clock of the server. KVM only gives a machine one that it can
// read by itself when that is tsc. Without it Windows stops thousands of times in
// a second.
func clock(meter *Meter) (status, message string) {
	const files = "/sys/devices/system/clocksource/clocksource0/"
	name := meter.read(files + "current_clocksource")
	switch {
	case name == "tsc" || name == "":
		return protocol.CheckOK, "Machines can read the clock of this server without a detour"
	case slices.Contains(strings.Fields(meter.read(files+"available_clocksource")), "tsc"):
		return protocol.CheckWarning, "This server uses the clock " + name + ", which makes Windows machines slow. Write tsc to " + files + "current_clocksource on the server"
	}
	return protocol.CheckWarning, "This server uses the clock " + name + " and has no tsc clock, so Windows machines are slow on it"
}

func size(mb int) string {
	if mb < 10<<10 {
		return fmt.Sprintf("%.1f GB", float64(mb)/1024)
	}
	return fmt.Sprintf("%d GB", mb/1024)
}

type processor struct {
	model string
	// virtual is true when a hypervisor runs below us, and kvm when the
	// processor can run machines.
	virtual, kvm bool
}

func readProcessor(info string) processor {
	found := processor{model: "Unknown processor"}
	for line := range strings.Lines(info) {
		name, value, _ := strings.Cut(line, ":")
		switch strings.TrimSpace(name) {
		case "model name":
			found.model = strings.Join(strings.Fields(value), " ")
		case "flags":
			for _, flag := range strings.Fields(value) {
				found.virtual = found.virtual || flag == "hypervisor"
				found.kvm = found.kvm || flag == "vmx" || flag == "svm"
			}
			return found
		}
	}
	return found
}

// tryKVM makes a virtual machine without anything in it.
func tryKVM(path string, on processor) protocol.KVM {
	no := func(message string) protocol.KVM { return protocol.KVM{Message: message} }
	device, err := os.OpenFile(path, os.O_RDWR, 0)
	switch {
	case errors.Is(err, fs.ErrNotExist) && !on.kvm && on.virtual:
		return no("This server is a virtual machine and may not run machines itself. Turn on nested virtualization for it")
	case errors.Is(err, fs.ErrNotExist) && !on.kvm:
		return no("Virtualization is off. Turn on VT-x or AMD-V in the firmware settings of the server")
	case errors.Is(err, fs.ErrNotExist):
		return no("There is no /dev/kvm. Start the container with --device /dev/kvm, or load the kvm module of Linux")
	case errors.Is(err, fs.ErrPermission):
		return no("Freshboot may not use /dev/kvm. With rootless Docker or Podman, the user who runs the container needs the right to use it")
	case err != nil:
		return no(fmt.Sprintf("Could not open /dev/kvm: %v", err))
	}
	defer func() { _ = device.Close() }()
	machine, err := unix.IoctlRetInt(int(device.Fd()), createVM)
	if err != nil {
		return no(fmt.Sprintf("KVM is there but can't be used, maybe another program like VirtualBox has it: %v", err))
	}
	_ = unix.Close(machine)
	return protocol.KVM{OK: true, Message: "KVM works"}
}

// diskSpeed writes a file for real, in MB per second.
func diskSpeed(folder string) (float64, error) {
	file, err := os.CreateTemp(folder, "speed-*")
	if err != nil {
		return 0, err
	}
	defer func() {
		_ = file.Close()
		_ = os.Remove(file.Name())
	}()
	// Random, since some disks are fast with zeros only.
	block := make([]byte, mb)
	if _, err := rand.Read(block); err != nil {
		return 0, err
	}
	const blocks = 64
	started := time.Now()
	for range blocks {
		if _, err := file.Write(block); err != nil {
			return 0, err
		}
	}
	if err := file.Sync(); err != nil {
		return 0, err
	}
	return blocks / time.Since(started).Seconds(), nil
}

func fileSystem(folder string) (status, message string) {
	var info unix.Statfs_t
	if err := unix.Statfs(folder, &info); err != nil {
		return protocol.CheckUnknown, fmt.Sprintf("Could not find out what file system %s has: %v", folder, err)
	}
	switch info.Type {
	case unix.EXT4_SUPER_MAGIC:
		return protocol.CheckOK, folder + " is on ext4"
	case unix.XFS_SUPER_MAGIC:
		return protocol.CheckOK, folder + " is on XFS"
	case unix.OVERLAYFS_SUPER_MAGIC:
		return protocol.CheckWarning, folder + " is inside the container. Everything in it is lost with the container, so put it on a volume"
	case unix.TMPFS_MAGIC:
		return protocol.CheckWarning, folder + " is in memory. Everything in it is lost at a restart"
	case unix.BTRFS_SUPER_MAGIC:
		return protocol.CheckWarning, folder + " is on Btrfs, which is slow for machines. ext4 is better"
	case unix.NFS_SUPER_MAGIC, unix.SMB2_SUPER_MAGIC, unix.CIFS_SUPER_MAGIC, unix.FUSE_SUPER_MAGIC:
		return protocol.CheckWarning, folder + " is on a network or in user space, which is slow for machines. Use a disk of this server"
	}
	return protocol.CheckWarning, folder + " is on a file system that Freshboot is not tested with. ext4 is better"
}
