package protocol

import "time"

// None is for requests without parameters and answers without a result.
type None struct{}

// CPU describes the processor of a host.
type CPU struct {
	Model string `json:"model"`
	Cores int    `json:"cores"`
}

// KVM says whether this host can run machines.
type KVM struct {
	OK      bool   `json:"ok"`
	Message string `json:"message"`
}

// Results of a check.
const (
	CheckOK      = "ok"
	CheckWarning = "warning"
	CheckError   = "error"
	// CheckUnknown is for what could not be checked.
	CheckUnknown = "unknown"
)

// Check is one thing the host looked at when it started.
type Check struct {
	ID      ID     `json:"id"`
	Status  string `json:"status"`
	Message string `json:"message"`
}

// HelloParams is the first message, from the host.
type HelloParams struct {
	Protocol     int     `json:"protocol"`
	Oldest       int     `json:"oldest"`
	Version      string  `json:"version"`
	Hostname     string  `json:"hostname"`
	Arch         string  `json:"arch"`
	CPU          CPU     `json:"cpu"`
	MemoryMb     int     `json:"memoryMb"`
	DiskMb       int     `json:"diskMb"`
	DiskFreeMb   int     `json:"diskFreeMb"`
	KVM          KVM     `json:"kvm"`
	Capabilities []ID    `json:"capabilities"`
	Checks       []Check `json:"checks"`
	Fake         bool    `json:"fake"`
	// Time and Unfinished are filled in by the link.
	Time       time.Time `json:"time"`
	Unfinished []ID      `json:"unfinished"`
}

// HostName is who the server says this host is.
type HostName struct {
	ID   ID     `json:"id"`
	Name string `json:"name"`
}

// HelloResult is the server's answer.
type HelloResult struct {
	Protocol int      `json:"protocol"`
	Version  string   `json:"version"`
	Host     HostName `json:"host"`
}

// SystemsListResult answers systems.list.
type SystemsListResult struct {
	Systems []System `json:"systems"`
}

// Accepted is a license a person agreed to.
type Accepted struct {
	License ID        `json:"license"`
	By      string    `json:"by"`
	At      time.Time `json:"at"`
}

// SystemsBuildParams starts a build.
type SystemsBuildParams struct {
	System   SystemID   `json:"system"`
	Accepted []Accepted `json:"accepted"`
	// Refresh updates the packages of the system that is there. Without it
	// everything starts with a new download.
	Refresh bool         `json:"refresh,omitzero"`
	Source  *BuildSource `json:"source,omitzero"`
}

// File is one in a folder of the host.
type File struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

// SystemsFilesResult answers systems.files.
type SystemsFilesResult struct {
	Files []File `json:"files"`
}

// SystemsLogParams asks for the log of the last build, from a byte on.
type SystemsLogParams struct {
	System SystemID `json:"system"`
	From   int64    `json:"from"`
}

// SystemsLogResult is a part of the log. There is no more when Next is From.
type SystemsLogResult struct {
	// From is 0 instead of what was asked when a new build started a new log.
	From int64  `json:"from"`
	Next int64  `json:"next"`
	Text string `json:"text"`
}

// SystemParams names a system.
type SystemParams struct {
	System SystemID `json:"system"`
}

// Display is the size of a screen in pixels.
type Display struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

// Limits close a machine by themselves. Zero means no limit.
type Limits struct {
	LifetimeSeconds int `json:"lifetimeSeconds,omitzero"`
	IdleSeconds     int `json:"idleSeconds,omitzero"`
}

// OpenParams opens a machine.
type OpenParams struct {
	Machine  ID            `json:"machine"`
	System   SystemID      `json:"system"`
	Size     MachineSize   `json:"size"`
	Display  Display       `json:"display"`
	Network  NetworkPolicy `json:"network"`
	Limits   Limits        `json:"limits"`
	Record   bool          `json:"record"`
	TimeZone string        `json:"timeZone"`
	Locale   string        `json:"locale"`
	// File is copied while the machine starts, so the install after it does not
	// have to wait for that.
	File *PutFirst `json:"file,omitzero"`
}

// ListedMachine is a machine with every state of its current run.
type ListedMachine struct {
	System SystemID `json:"system"`
	// States has the oldest first. The last one is now.
	States []State `json:"states"`
}

// MachineListResult answers machine.list.
type MachineListResult struct {
	Machines []ListedMachine `json:"machines"`
}

// MachineParams names a machine.
type MachineParams struct {
	Machine ID `json:"machine"`
}

// WipeResult gives the number of the new run.
type WipeResult struct {
	Run int `json:"run"`
}

// LimitsParams sets new limits, counted from now.
type LimitsParams struct {
	Machine ID     `json:"machine"`
	Limits  Limits `json:"limits"`
}

// FileRef is a file the host gets from the server with a plain GET.
type FileRef struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Path   string `json:"path"`
}

// Folders of the person who is signed in.
const (
	FolderDesktop   = "desktop"
	FolderDownloads = "downloads"
)

// PutFileParams copies a file into a machine.
type PutFileParams struct {
	Machine ID      `json:"machine"`
	File    FileRef `json:"file"`
	Folder  string  `json:"folder"`
}

// PutFileResult says where the file is inside the machine.
type PutFileResult struct {
	Path string `json:"path"`
}

// ListFilesParams lists a folder inside a machine.
type ListFilesParams struct {
	Machine ID     `json:"machine"`
	Path    string `json:"path"`
}

// FileInfo is one entry of a folder inside a machine.
type FileInfo struct {
	Name      string    `json:"name"`
	Folder    bool      `json:"folder"`
	Size      int64     `json:"size"`
	ChangedAt time.Time `json:"changedAt,omitzero"`
}

// ListFilesResult answers machine.list_files.
type ListFilesResult struct {
	Files []FileInfo `json:"files"`
	// More is true when more were there than fit.
	More bool `json:"more"`
}

// Ways to install.
const (
	InstallQuiet  = "quiet"
	InstallManual = "manual"
	// InstallCopy only puts the file on the desktop.
	InstallCopy = "copy"
)

// InstallParams copies and installs a file.
type InstallParams struct {
	Machine ID      `json:"machine"`
	File    FileRef `json:"file"`
	// Kind is a PackageKind of the server, and Installer an InstallerKind. Both
	// may be missing, then the name of the file has to do.
	Kind      string `json:"kind,omitzero"`
	Installer string `json:"installer,omitzero"`
	// App is the name of the app, to find it among what was installed.
	App            string   `json:"app,omitzero"`
	Mode           string   `json:"mode"`
	Arguments      []string `json:"arguments"`
	TimeoutSeconds int      `json:"timeoutSeconds"`
}

// App is something that can be opened in a machine.
type App struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// InstallResult is what an installer left to open.
type InstallResult struct {
	ExitCode *int `json:"exitCode,omitzero"`
	// Apps has the best match first.
	Apps []App `json:"apps"`
	// Message is something a person should know, like that a restart is needed.
	Message string `json:"message,omitzero"`
}

// AppsResult answers machine.apps: what can be opened now and was not there
// when the machine was new.
type AppsResult struct {
	Apps []App `json:"apps"`
}

// UninstallParams removes an app that was installed.
type UninstallParams struct {
	Machine        ID     `json:"machine"`
	App            string `json:"app"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
}

// UninstallResult is only sent when the app is really gone.
type UninstallResult struct {
	ExitCode *int   `json:"exitCode,omitzero"`
	Message  string `json:"message,omitzero"`
}

// PutFirst is a file that goes into a machine as soon as it opens.
type PutFirst struct {
	File   FileRef `json:"file"`
	Folder string  `json:"folder"`
}

// Kinds of launch targets.
const (
	LaunchApp  = "app"
	LaunchPath = "path"
	LaunchURL  = "url"
)

// LaunchTarget is an app, a path or a web address, by its kind.
type LaunchTarget struct {
	Kind string `json:"kind"`
	ID   string `json:"id,omitzero"`
	Path string `json:"path,omitzero"`
	URL  string `json:"url,omitzero"`
}

// LaunchParams opens something in a machine.
type LaunchParams struct {
	Machine   ID           `json:"machine"`
	Target    LaunchTarget `json:"target"`
	Arguments []string     `json:"arguments"`
	// TimeoutSeconds is how long to look for a window.
	TimeoutSeconds int `json:"timeoutSeconds"`
}

// LaunchResult says what was seen: Opened, NoWindow or Unverified.
type LaunchResult struct {
	Outcome StateName `json:"outcome"`
}

// Accounts inside a machine.
const (
	AsUser  = "user"
	AsAdmin = "admin"
)

// ExecParams runs a command in a machine.
type ExecParams struct {
	Machine        ID     `json:"machine"`
	Command        string `json:"command"`
	As             string `json:"as"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
}

// MaxExecOutput is how much of each output is kept, in bytes.
const MaxExecOutput = 256 << 10

// ExecResult is how a command ended.
type ExecResult struct {
	ExitCode  int    `json:"exitCode"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	Truncated bool   `json:"truncated"`
}

// Kinds of input events.
const (
	InputKey    = "key"
	InputText   = "text"
	InputClick  = "click"
	InputMove   = "move"
	InputScroll = "scroll"
	InputDrag   = "drag"
	InputButton = "button"
)

// Buttons are the names of the buttons of a phone for a script.
var Buttons = map[string]byte{
	"back": DeviceBack, "home": DeviceHome, "recents": DeviceRecents,
	"volume_up": DeviceVolumeUp, "volume_down": DeviceVolumeDown,
	"power": DevicePower, "rotate": DeviceRotate,
}

// InputEvent is one thing a script does, by its type. Browsers send their
// input over the screen stream instead.
type InputEvent struct {
	Type string `json:"type"`
	// Key is a name in KeyCodes, Action is press, down or up.
	Key    string `json:"key,omitzero"`
	Action string `json:"action,omitzero"`
	Text   string `json:"text,omitzero"`
	X      *int   `json:"x,omitzero"`
	Y      *int   `json:"y,omitzero"`
	Button string `json:"button,omitzero"`
	Count  int    `json:"count,omitzero"`
	// HoldMs is how long a click stays down.
	HoldMs int `json:"holdMs,omitzero"`
	// ToX and ToY are where a drag ends.
	ToX *int `json:"toX,omitzero"`
	ToY *int `json:"toY,omitzero"`
	// Name is a name in Buttons.
	Name string `json:"name,omitzero"`
	DX   *int   `json:"dx,omitzero"`
	DY   *int   `json:"dy,omitzero"`
}

// InputParams sends input to a machine.
type InputParams struct {
	Machine ID           `json:"machine"`
	Events  []InputEvent `json:"events"`
}

// LookParams asks for the screen as a small picture.
type LookParams struct {
	Machine ID `json:"machine"`
	// MaxEdge is the longest side the picture may have.
	MaxEdge int `json:"maxEdge"`
}

// MaxLookImage is the largest picture of a look, in bytes. It has to fit a
// control message.
const MaxLookImage = 2 << 20

// LookResult is the screen as a picture. Nothing of it is kept.
type LookResult struct {
	Image       []byte `json:"image"`
	Type        string `json:"type"`
	ImageWidth  int    `json:"imageWidth"`
	ImageHeight int    `json:"imageHeight"`
	// Width and Height are the size of the screen itself.
	Width  int `json:"width"`
	Height int `json:"height"`
}

// What a wait is for.
const (
	UntilStill  = "still"
	UntilWindow = "window"
)

// WaitParams waits until something is seen on the screen.
type WaitParams struct {
	Machine ID     `json:"machine"`
	Until   string `json:"until"`
	// Title is part of the title of a window. Without it any new one counts.
	Title          string `json:"title,omitzero"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
}

// WaitResult says if it was seen in time.
type WaitResult struct {
	Happened bool          `json:"happened"`
	Window   *ScreenWindow `json:"window,omitzero"`
}

// ScreenWindow is a window on the screen, as the system tells it.
type ScreenWindow struct {
	Title   string `json:"title"`
	Program string `json:"program,omitzero"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

// MaxScreenWindows is how many windows are listed at most.
const MaxScreenWindows = 200

// WindowsResult lists the windows on the screen.
type WindowsResult struct {
	Windows []ScreenWindow `json:"windows"`
}

// Element is a part of the screen that can be seen, in pixels of the screen.
type Element struct {
	Role     string `json:"role"`
	Name     string `json:"name"`
	Value    string `json:"value,omitzero"`
	X        int    `json:"x"`
	Y        int    `json:"y"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Disabled bool   `json:"disabled,omitzero"`
	Focused  bool   `json:"focused,omitzero"`
}

// Limits of ElementsResult.
const (
	MaxElements    = 500
	MaxElementText = 200
)

// ElementsResult is what is on the screen as text.
type ElementsResult struct {
	// The screen that the positions are on. The host fills it in.
	Width    int       `json:"width"`
	Height   int       `json:"height"`
	Elements []Element `json:"elements"`
	// More were there than fit.
	More bool `json:"more"`
}

// ClipboardParams sets the clipboard when Text is there.
type ClipboardParams struct {
	Machine ID      `json:"machine"`
	Text    *string `json:"text,omitzero"`
}

// ClipboardResult is what is in the clipboard now.
type ClipboardResult struct {
	Text string `json:"text"`
}

// Location is a place on earth, in degrees.
type Location struct {
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
}

// PhoneSettings are what apps have to get along with. What is nil stays, and
// nobody knows it in an answer.
type PhoneSettings struct {
	Dark *bool `json:"dark,omitzero"`
	// FontScale is how large text is, 1 is normal.
	FontScale *float64 `json:"fontScale,omitzero"`
	// Locale is a language and a country, like de-DE.
	Locale   *string   `json:"locale,omitzero"`
	Location *Location `json:"location,omitzero"`
}

// PhoneParams changes the settings of a phone.
type PhoneParams struct {
	Machine  ID            `json:"machine"`
	Settings PhoneSettings `json:"settings"`
}

// Kinds of artifacts.
const (
	ArtifactScreenshot = "screenshot"
	ArtifactRecording  = "recording"
	ArtifactLog        = "log"
	ArtifactChanges    = "changes"
)

// Moments of screenshots and lists that were made by themselves. The other ones are the
// names of states.
const (
	MomentOpened     = "opened"
	MomentNoWindow   = "no_window"
	MomentUnverified = "unverified"
	MomentFailed     = "failed"
	MomentClosing    = "closing"
	// These two are for lists of changes.
	MomentInstalled   = "installed"
	MomentUninstalled = "uninstalled"
)

// Artifact is something a machine left behind that the server fetches.
type Artifact struct {
	ID      ID        `json:"id"`
	Machine ID        `json:"machine"`
	Run     int       `json:"run"`
	Kind    string    `json:"kind"`
	Name    string    `json:"name"`
	Type    string    `json:"type"`
	Size    int64     `json:"size"`
	SHA256  string    `json:"sha256"`
	At      time.Time `json:"at"`
	// Moment is why a screenshot or a list of changes was made, empty when a
	// person asked for it.
	Moment string `json:"moment,omitzero"`
	// Incomplete is a recording that lacks its end.
	Incomplete bool `json:"incomplete,omitzero"`
}

// GrowingRecording is a recording that is still being written.
type GrowingRecording struct {
	Artifact ID        `json:"artifact"`
	Machine  ID        `json:"machine"`
	Run      int       `json:"run"`
	At       time.Time `json:"at"`
}

// LogEntry is one line of a log artifact.
type LogEntry struct {
	At     time.Time `json:"at,omitzero"`
	Level  string    `json:"level"`
	Source string    `json:"source"`
	Text   string    `json:"text"`
}

// ArtifactResult holds the artifact that was made.
type ArtifactResult struct {
	Artifact Artifact `json:"artifact"`
}

// LogsParams collects logs, all of them when Since is zero.
type LogsParams struct {
	Machine ID        `json:"machine"`
	Since   time.Time `json:"since,omitzero"`
}

// RecordParams turns recording on or off.
type RecordParams struct {
	Machine ID   `json:"machine"`
	On      bool `json:"on"`
}

// NetworkParams changes the network of a running machine. What is nil stays.
type NetworkParams struct {
	Machine    ID                 `json:"machine"`
	Policy     *NetworkPolicy     `json:"policy,omitzero"`
	Conditions *NetworkConditions `json:"conditions,omitzero"`
}

// ChangesResult counts what is different from the clean list of the system.
type ChangesResult struct {
	Artifact Artifact `json:"artifact"`
	Added    int      `json:"added"`
	Changed  int      `json:"changed"`
	Removed  int      `json:"removed"`
}

// Kinds of streams.
const (
	StreamScreen   = "screen"
	StreamTerminal = "terminal"
	StreamFile     = "file"
	StreamArtifact = "artifact"
	// StreamBuild is the screen of a system that is being built. It is a screen
	// that nobody can control.
	StreamBuild = "build"
)

// StreamTarget says what a stream carries, by its kind.
type StreamTarget struct {
	Kind     string   `json:"kind"`
	Machine  ID       `json:"machine,omitzero"`
	As       string   `json:"as,omitzero"`
	Cols     int      `json:"cols,omitzero"`
	Rows     int      `json:"rows,omitzero"`
	Path     string   `json:"path,omitzero"`
	Artifact ID       `json:"artifact,omitzero"`
	Offset   *int64   `json:"offset,omitzero"`
	System   SystemID `json:"system,omitzero"`
}

// StreamOpenParams asks the host to dial StreamPath plus Token.
type StreamOpenParams struct {
	Token  ID           `json:"token"`
	Target StreamTarget `json:"target"`
}

// ArtifactListResult answers artifact.list.
type ArtifactListResult struct {
	Artifacts []Artifact         `json:"artifacts"`
	Recording []GrowingRecording `json:"recording,omitzero"`
}

// ArtifactParams names an artifact.
type ArtifactParams struct {
	Artifact ID `json:"artifact"`
}

// SystemsChanged is one system as it is now.
type SystemsChanged struct {
	System System `json:"system"`
}

// Progress says how far copying or installing is.
type Progress struct {
	Machine ID        `json:"machine"`
	Run     int       `json:"run"`
	Step    StateName `json:"step"`
	Percent *float64  `json:"percent,omitzero"`
	Message string    `json:"message,omitzero"`
}

// Connections has the new and changed connections of a machine.
type Connections struct {
	Machine     ID           `json:"machine"`
	Run         int          `json:"run"`
	Connections []Connection `json:"connections"`
}

// ClosingSoon warns that a limit is about to close a machine.
type ClosingSoon struct {
	Machine  ID        `json:"machine"`
	Run      int       `json:"run"`
	Reason   string    `json:"reason"`
	ClosesAt time.Time `json:"closesAt"`
}

// ArtifactReady says there is something to fetch.
type ArtifactReady struct {
	Artifact Artifact `json:"artifact"`
}

// RecordingStarted says that a recording began.
type RecordingStarted GrowingRecording

// ArtifactDropped says that nothing came of an artifact.
type ArtifactDropped struct {
	Artifact ID `json:"artifact"`
}

// Health is how busy the host is.
type Health struct {
	// MemoryFreeMb is what new machines may use, without the reserve and what
	// running machines may still take.
	MemoryFreeMb int     `json:"memoryFreeMb"`
	DiskFreeMb   int     `json:"diskFreeMb"`
	CPUPercent   float64 `json:"cpuPercent"`
	Machines     int     `json:"machines"`
	// Problem is there when something runs low, so new machines have to wait.
	Problem string `json:"problem,omitzero"`
}

// Event is a message that knows its own event name, so it can't be sent as
// something else.
type Event interface{ EventName() string }

// EventName names the event of each type.
func (SystemsChanged) EventName() string { return "systems.changed" }

// EventName names the event of each type.
func (State) EventName() string { return "machine.state" }

// EventName names the event of each type.
func (Progress) EventName() string { return "machine.progress" }

// EventName names the event of each type.
func (Connections) EventName() string { return "machine.connections" }

// EventName names the event of each type.
func (ClosingSoon) EventName() string { return "machine.closing_soon" }

// EventName names the event of each type.
func (ArtifactReady) EventName() string { return "artifact.ready" }

// EventName names the event of each type.
func (RecordingStarted) EventName() string { return "recording.started" }

// EventName names the event of each type.
func (ArtifactDropped) EventName() string { return "artifact.dropped" }

// EventName names the event of each type.
func (Health) EventName() string { return "host.health" }

// FileEnd is the last message of a file or artifact stream, as text. Size and
// hash are of what this stream carried. A stream without it was cut.
type FileEnd struct {
	Type   string `json:"type"` // "end"
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// StreamError is the last message of a stream that failed, as text.
type StreamError struct {
	Type  string `json:"type"` // "error"
	Error *Error `json:"error"`
}

// TerminalMessage is a text message of a terminal stream. The browser sends
// "resize", the host sends "exit" as the last message.
type TerminalMessage struct {
	Type     string `json:"type"`
	Cols     int    `json:"cols,omitzero"`
	Rows     int    `json:"rows,omitzero"`
	ExitCode *int   `json:"exitCode,omitzero"`
}
