package protocol

import "time"

// NetworkConditions says how a connection behaves. Zero means no limit. Delay
// and jitter are for the way there and back. Loss is for each direction.
type NetworkConditions struct {
	Offline     bool    `json:"offline,omitzero"`
	DelayMs     int     `json:"delayMs,omitzero"`
	JitterMs    int     `json:"jitterMs,omitzero"`
	LossPercent float64 `json:"lossPercent,omitzero"`
	DownKbps    int     `json:"downKbps,omitzero"`
	UpKbps      int     `json:"upKbps,omitzero"`
}

// NetworkAllow lets a machine reach one private address or range.
type NetworkAllow struct {
	Address string `json:"address"`
	// Ports is empty for every port.
	Ports []uint16 `json:"ports"`
}

// Network modes.
const (
	NetworkInternet = "internet"
	NetworkOff      = "off"
)

// NetworkPolicy says what a machine may reach. NetworkInternet is public
// addresses only. Private ones need an entry in Allow, and Block always wins.
type NetworkPolicy struct {
	Mode       string            `json:"mode"`
	Allow      []NetworkAllow    `json:"allow"`
	Block      []string          `json:"block"`
	Conditions NetworkConditions `json:"conditions"`
}

// Connection is one connection a machine made or tried.
type Connection struct {
	ID       uint64    `json:"id"`
	At       time.Time `json:"at"`
	EndedAt  time.Time `json:"endedAt,omitzero"`
	Protocol string    `json:"protocol"`
	Address  string    `json:"address"`
	Port     uint16    `json:"port"`
	// Name is from the DNS answer or the TLS server name, empty if not known.
	Name      string `json:"name,omitzero"`
	BytesUp   uint64 `json:"bytesUp"`
	BytesDown uint64 `json:"bytesDown"`
	Allowed   bool   `json:"allowed"`
	// Reason is why it was blocked, or why an allowed one did not work.
	Reason string `json:"reason,omitzero"`
	// System says that an idle copy of the system contacts this too. It is nil
	// when the system was built without such a list.
	System *bool `json:"system,omitzero"`
}
