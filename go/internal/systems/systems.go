// Package systems knows the systems Freshboot can build and builds them.
package systems

import (
	"context"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Builder makes systems on this host. It only does the work: the host program
// decides when, keeps the state of each system and tells the server.
type Builder interface {
	// List gives every system this host knows, built or not.
	List() ([]protocol.System, error)
	// Build returns the system once a test copy of it was opened and checked. A
	// build that fails or is cancelled never touches a system that works.
	// Machines may use the old one until they close.
	Build(ctx context.Context, system protocol.System, accepted []protocol.Accepted, report func(protocol.BuildProgress)) (protocol.System, error)
	// Delete returns the system as it is without its files.
	Delete(system protocol.System) (protocol.System, error)
}

// Catalog lists every system of this version, none of them built.
func Catalog() []protocol.System {
	desktop := func(id protocol.SystemID, name, family, version string, sizes ...protocol.MachineSize) protocol.System {
		return protocol.System{ID: id, Name: name, Family: family, Version: version, Form: protocol.Desktop, Sizes: sizes}
	}
	android := func(version, form string) protocol.System {
		return protocol.System{
			ID:     protocol.SystemID("android-" + version + "-" + form),
			Name:   "Android " + version + " " + form,
			Family: protocol.Android, Version: version, Form: form,
			Sizes:    []protocol.MachineSize{{CPUs: 4, MemoryMb: 2560}},
			Licenses: []protocol.ID{"android_sdk"},
		}
	}
	windows := desktop("windows-11", "Windows 11", protocol.Windows, "11",
		protocol.MachineSize{CPUs: 4, MemoryMb: 4096}, protocol.MachineSize{CPUs: 4, MemoryMb: 8192})
	windows.Licenses = []protocol.ID{"windows"}
	all := []protocol.System{
		windows,
		desktop("debian-13", "Debian 13", protocol.Linux, "13",
			protocol.MachineSize{CPUs: 2, MemoryMb: 2048}, protocol.MachineSize{CPUs: 4, MemoryMb: 4096}),
		desktop("ubuntu-26.04", "Ubuntu 26.04", protocol.Linux, "26.04",
			protocol.MachineSize{CPUs: 4, MemoryMb: 4096}, protocol.MachineSize{CPUs: 4, MemoryMb: 8192}),
		desktop("fedora-45", "Fedora 45", protocol.Linux, "45",
			protocol.MachineSize{CPUs: 4, MemoryMb: 4096}, protocol.MachineSize{CPUs: 4, MemoryMb: 8192}),
		android("16", protocol.Phone),
		android("16", protocol.Tablet),
		android("17", protocol.Phone),
		android("17", protocol.Tablet),
	}
	for i := range all {
		all[i].State = protocol.SystemNotBuilt
	}
	return all
}
