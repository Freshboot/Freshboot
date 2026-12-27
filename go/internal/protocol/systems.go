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
	// Plan says what each step does, when it is known before.
	Plan []string `json:"plan,omitzero"`
	// Screen means there is something to watch right now.
	Screen bool `json:"screen,omitzero"`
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
	// ExpiresAt is when an evaluation ends. It is built again before that.
	ExpiresAt time.Time `json:"expiresAt,omitzero"`
	Source    *MadeFrom `json:"source,omitzero"`
	DiskMb    int       `json:"diskMb,omitzero"`
	// BuildMb has to be free on the disk to build it.
	BuildMb int `json:"buildMb,omitzero"`
	// ResultMb is about what it takes on the disk once built.
	ResultMb int `json:"resultMb,omitzero"`
}

// Kinds of sources.
const (
	// FromPublisher is the normal way.
	FromPublisher = "publisher"
	// FromEvaluation is a version of the publisher that ends after a while.
	FromEvaluation = "evaluation"
	// FromFile is a file that somebody has.
	FromFile = "file"
)

// BuildSource says what to build a system from. Without a kind it is the first
// one that works.
type BuildSource struct {
	Kind string `json:"kind,omitzero"`
	// Name is a file in the folder iso of the host, and File one from the server.
	Name string   `json:"name,omitzero"`
	File *FileRef `json:"file,omitzero"`
	// Key is a license key. It is a secret.
	Key string `json:"key,omitzero"`
}

// MadeFrom is what a system was built from.
type MadeFrom struct {
	Kind string `json:"kind"`
	// Name is the file.
	Name    string `json:"name"`
	Edition string `json:"edition,omitzero"`
	// Why says what was wrong with the better source.
	Why string `json:"why,omitzero"`
}
