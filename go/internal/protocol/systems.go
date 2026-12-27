package protocol

import "time"

// Families of systems.
const (
	Windows = "windows"
	Linux   = "linux"
	Android = "android"
)

// Forms of systems.
const (
	Desktop = "desktop"
	Phone   = "phone"
	Tablet  = "tablet"
)

// States of a system.
const (
	SystemNotBuilt = "not_built"
	SystemBuilding = "building"
	// SystemReady means a test copy was opened and checked.
	SystemReady  = "ready"
	SystemFailed = "failed"
)

// MachineSize is what a machine gets.
type MachineSize struct {
	CPUs     int `json:"cpus"`
	MemoryMb int `json:"memoryMb"`
}

// BuildProgress says how far a build is.
type BuildProgress struct {
	Step string `json:"step"`
	// Number counts from 1.
	Number int `json:"number"`
	Steps  int `json:"steps"`
	// Percent is nil when nobody knows.
	Percent   *float64  `json:"percent,omitzero"`
	Message   string    `json:"message"`
	StartedAt time.Time `json:"startedAt"`
}

// Account is who is signed in on a machine. Everyone may know the password: it
// is the same everywhere and only opens machines that are thrown away.
type Account struct {
	User     string `json:"user"`
	Password string `json:"password"`
}

// System is one system as this host has it.
type System struct {
	ID      SystemID `json:"id"`
	Name    string   `json:"name"`
	Family  string   `json:"family"`
	Version string   `json:"version"`
	Form    string   `json:"form"`
	State   string   `json:"state"`
	// Sizes has the default first.
	Sizes    []MachineSize `json:"sizes"`
	Licenses []ID          `json:"licenses"`
	// Note is about its license, for people.
	Note          string         `json:"note,omitzero"`
	Account       *Account       `json:"account,omitzero"`
	Build         *BuildProgress `json:"build,omitzero"`
	Error         *Error         `json:"error,omitzero"`
	BuiltAt       time.Time      `json:"builtAt,omitzero"`
	SupportEndsAt time.Time      `json:"supportEndsAt,omitzero"`
	DiskMb        int            `json:"diskMb,omitzero"`
}
