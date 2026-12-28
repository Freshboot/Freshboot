//go:build linux

package vm

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"strconv"
	"strings"
)

// Profile is the virtual hardware of a system. An installed system keeps the
// profile it was made with, since Windows does not like it when its computer
// changes. So don't change one that was released, add another.
type Profile struct {
	// Machine is the board. It has a version so a new QEMU keeps it the same.
	Machine string
	CPU     string
	Clock   string
	// Firmware and Vars are files that come with QEMU.
	Firmware, Vars string
	// Devices are in the order they get their place on the bus. "screen" gets
	// its size when the machine starts.
	Devices []string
	Globals []string
}

const (
	board = "pc-q35-11.1,smm=off,vmport=off,hpet=off"
	// Other hypervisors in a machine would be slow, and a processor that shows
	// its real clock can't be saved.
	processor = "host,migratable=on,-vmx,-svm,-invtsc"
)

var devices = []string{
	"virtio-vga,id=screen,max_outputs=1",
	"virtio-blk-pci,id=disk,drive=disk,bootindex=1",
	"virtio-net-pci,id=network,netdev=network,mac=52:54:00:fb:00:01,romfile=",
	"virtio-serial-pci,id=serial",
	"virtserialport,bus=serial.0,nr=1,chardev=helper,name=" + HelperPort,
	"qemu-xhci,id=usb",
	// Windows lets them sleep because of these descriptors, and in a copy they
	// don't wake up again.
	"usb-tablet,bus=usb.0,msos-desc=off",
	"usb-kbd,bus=usb.0,msos-desc=off",
	// virtio-sound can't be saved.
	"ich9-intel-hda,id=sound",
	"hda-output,bus=sound.0,audiodev=sound",
	// Tells the system that it is a copy, so it makes new random numbers.
	"vmgenid,guid=auto",
}

var globals = []string{
	// A machine that sleeps would look broken.
	"ICH9-LPC.disable_s3=1",
	"ICH9-LPC.disable_s4=1",
	"kvm-pit.lost_tick_policy=delay",
}

// HelperPort is the name of the serial port of the helper in a machine.
const HelperPort = "site.freshboot.helper"

var profiles = map[string]Profile{
	"linux": {
		Machine: board, CPU: processor, Clock: "base=utc,clock=host",
		Firmware: "edk2-x86_64-code.fd", Vars: "edk2-i386-vars.fd",
		Devices: devices, Globals: globals,
	},
	"windows": {
		// No driver for its SMBus is signed by Microsoft.
		Machine: board + ",smbus=off",
		// One by one: with hv-passthrough a machine can't be saved.
		CPU: processor + ",hv-relaxed,hv-vapic,hv-spinlocks=0x1fff,hv-time,hv-vpindex,hv-runtime," +
			"hv-synic,hv-stimer,hv-frequencies,hv-tlbflush,hv-ipi",
		Clock:    "base=utc,clock=host,driftfix=slew",
		Firmware: "edk2-x86_64-code.fd", Vars: "edk2-i386-vars.fd",
		Devices: devices, Globals: globals,
	},
}

// hardware is one machine as QEMU gets to know it. Every path is one that QEMU
// can open, see files.path.
type hardware struct {
	Profile
	Name     string
	Spec     Spec
	Firmware string
	Vars     string
	// Disks are the layers of the disk, the one that is written to first.
	Disks []string
	// Memory is the file with the memory. Without one it is plain memory.
	Memory string
	// Busy is a file with the parts of the memory that are copied at the start.
	Busy string
	// Keep writes memory to the file instead of only reading it.
	Keep bool
	// Durable is for a disk that is kept: what the system flushes really gets
	// to the disk of the host.
	Durable bool
	Media   []string
	KVM     string
	// Numbers of the open sockets.
	Monitor, Network, Helper int
	// incoming waits for a saved state instead of booting.
	incoming bool
	// probe has no hardware at all, only to ask QEMU questions.
	probe bool
}

func (h hardware) args() []string {
	control := []string{
		"-name", h.Name,
		"-nodefaults", "-no-user-config", "-S",
		"-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
		"-accel", "kvm,device=" + h.KVM,
		"-chardev", fmt.Sprintf("socket,id=monitor,fd=%d", h.Monitor),
		"-object", "monitor-qmp,id=control,chardev=monitor",
		"-display", "dbus,p2p=yes",
	}
	if h.probe {
		return append(control, "-machine", "none")
	}
	control[len(control)-1] += ",audiodev=sound"
	size := h.Spec.Size
	memory := strconv.Itoa(size.MemoryMb) + "M"
	ram := "memory-backend-ram,id=memory,size=" + memory
	if h.Memory != "" {
		ram = "memory-backend-file,dump=off,id=memory,size=" + memory + ",mem-path=" + h.Memory
		if h.Keep {
			ram += ",share=on"
		} else {
			// The file is open for reading only, and pages that are written to
			// are private.
			ram += ",share=off,readonly=on,rom=off"
			if h.Busy != "" {
				// Huge pages only work when both sides start on one.
				ram += ",align=2M,busy=" + h.Busy
			}
		}
	}
	args := append(control,
		// No merging of memory between machines: how long a write takes would
		// tell one what is in the other.
		"-machine", h.Machine+",memory-backend=memory,mem-merge=off,dump-guest-core=off,pflash0=firmware,pflash1=vars",
		"-cpu", h.CPU,
		"-smp", fmt.Sprintf("%d,sockets=1,cores=%d,threads=1", size.CPUs, size.CPUs),
		"-m", memory,
		"-object", ram,
		"-rtc", h.Clock,
		"-chardev", fmt.Sprintf("socket,id=helper,fd=%d", h.Helper),
		"-netdev", fmt.Sprintf("stream,id=network,addr.type=fd,addr.str=%d", h.Network),
		// Sound in pieces of 10 ms.
		"-audiodev", "dbus,id=sound,out.frequency=48000,nsamples=480",
		"-blockdev", node{"driver": "raw", "node-name": "firmware", "read-only": true, "file": file(h.Firmware, true)}.String(),
		"-blockdev", node{"driver": "raw", "node-name": "vars", "file": file(h.Vars, false)}.String(),
		"-blockdev", h.disk(),
	)
	if h.incoming {
		args = append(args, "-incoming", "defer")
	}
	for _, global := range h.Globals {
		args = append(args, "-global", global)
	}
	for _, device := range h.Devices {
		if strings.HasPrefix(device, "virtio-vga,") {
			device += fmt.Sprintf(",xres=%d,yres=%d", h.Spec.Display.Width, h.Spec.Display.Height)
		}
		args = append(args, "-device", device)
	}
	for i, path := range h.Media {
		name := fmt.Sprintf("media%d", i)
		args = append(args,
			"-blockdev", node{"driver": "raw", "node-name": name, "read-only": true, "file": file(path, true)}.String(),
			"-device", fmt.Sprintf("ide-cd,bus=ide.%d,drive=%s,bootindex=%d", i, name, i+2))
	}
	return args
}

// node describes a disk to QEMU.
type node map[string]any

func (n node) String() string {
	text, err := json.Marshal(n, json.Deterministic(true), jsontext.EscapeForHTML(false))
	if err != nil {
		panic(err) // It only has strings, bools and other nodes.
	}
	return string(text)
}

func file(path string, readOnly bool) node {
	return node{"driver": "file", "filename": path, "read-only": readOnly}
}

// disk is the top layer with the ones below it. The layers are named here and
// not in the files, so a file can move and can never point at another one.
func (h hardware) disk() string {
	var below any
	for i := len(h.Disks) - 1; i >= 0; i-- {
		layer := node{
			"driver":    "qcow2",
			"read-only": i > 0,
			"file":      file(h.Disks[i], i > 0),
			"backing":   below,
		}
		if i == 0 {
			layer["node-name"] = "disk"
			layer["discard"] = "unmap"
			layer["cache"] = node{"direct": false, "no-flush": !h.Durable}
			layer["file"].(node)["discard"] = "unmap"
		}
		below = layer
	}
	return below.(node).String()
}
