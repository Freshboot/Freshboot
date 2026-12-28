package protocol

import (
	"fmt"
	"slices"
	"time"
)

// StateName is the state of a machine. ARCHITECTURE.md has the rule for each.
type StateName string

// The states of a machine.
const (
	Queued     StateName = "queued"
	Starting   StateName = "starting"
	Ready      StateName = "ready"
	Copying    StateName = "copying"
	Installing StateName = "installing"
	Opening    StateName = "opening"
	Opened     StateName = "opened"
	NoWindow   StateName = "no_window"
	Unverified StateName = "unverified"
	Failed     StateName = "failed"
	Closing    StateName = "closing"
	Closed     StateName = "closed"
)

// Transitions says which states may follow a state within one run. The same
// table is in src/types/machines.ts, held together by protocol/states.json.
var Transitions = map[StateName][]StateName{
	Queued:     {Queued, Starting, Failed, Closing},
	Starting:   {Ready, Failed, Closing},
	Ready:      {Copying, Installing, Opening, Failed, Closing},
	Copying:    {Ready, Installing, Opening, Failed, Closing},
	Installing: {Ready, Opening, Failed, Closing},
	Opening:    {Opened, NoWindow, Unverified, Failed, Closing},
	Opened:     {Ready, Copying, Installing, Opening, NoWindow, Failed, Closing},
	NoWindow:   {Ready, Copying, Installing, Opening, Opened, Failed, Closing},
	Unverified: {Ready, Copying, Installing, Opening, Opened, Failed, Closing},
	Failed:     {Copying, Installing, Opening, Closing},
	Closing:    {Closed},
	Closed:     {},
}

// MayFollow says whether a machine may go from one state to the next.
func MayFollow(from, to StateName) bool {
	return slices.Contains(Transitions[from], to)
}

// Timing says how long something took, with the parts it was made of.
type Timing struct {
	TotalMs int64            `json:"totalMs"`
	Parts   map[string]int64 `json:"parts"`
}

// Window is a window of an app that was really seen.
type Window struct {
	Title   string `json:"title"`
	Program string `json:"program,omitzero"`
}

// Reasons for closing.
const (
	CloseAsked    = "asked"
	CloseIdle     = "idle"
	CloseLifetime = "lifetime"
	// CloseBroken is for one that crashed or never started. A Failed before it
	// says why.
	CloseBroken = "broken"
	// CloseTurnedOff means the system in the machine shut itself down.
	CloseTurnedOff   = "turned_off"
	CloseHostStopped = "host_stopped"
	// CloseServerLost means the host had no connection for too long.
	CloseServerLost = "server_lost"
)

// State is a change of state with what proves it.
type State struct {
	Machine ID `json:"machine"`
	// Run starts at 1 and goes up on every wipe.
	Run   int       `json:"run"`
	At    time.Time `json:"at"`
	State StateName `json:"state"`

	// Place in line, counts from 1. Only with Queued.
	Place int `json:"place,omitzero"`
	// Reason is a code, with Queued and Closing. A new place or reason is
	// another Queued.
	Reason string `json:"reason,omitzero"`
	// Timing is only on the first Ready of a run.
	Timing *Timing `json:"timing,omitzero"`
	// Window is only with Opened, and always.
	Window *Window `json:"window,omitzero"`
	// Step, Code and Usable are only with Failed.
	Step   StateName `json:"step,omitzero"`
	Code   string    `json:"code,omitzero"`
	Usable *bool     `json:"usable,omitzero"`
	// Message is with Queued, NoWindow, Unverified and Failed. Ready may have one
	// after an install, about something a person should know.
	Message string `json:"message,omitzero"`
	// Details are lines of a log, only with NoWindow, Unverified and Failed.
	Details []string `json:"details,omitzero"`
}

// StepRunning is the step of a failure after the app was open, like a crash.
const StepRunning StateName = "running"

// Check refuses a state that comes without its proof. The host calls it before
// it reports anything.
func (s State) Check() error {
	missing := func(what string) error {
		return fmt.Errorf("%s needs %s", s.State, what)
	}
	if _, known := Transitions[s.State]; !known {
		return fmt.Errorf("%q is not a state", s.State)
	}
	if s.Machine == "" || s.Run < 1 || s.At.IsZero() {
		return missing("a machine, a run and a time")
	}
	switch s.State {
	case Queued:
		if s.Place < 1 || s.Reason == "" || s.Message == "" {
			return missing("a place, a reason and a message")
		}
	case Opened:
		if s.Window == nil {
			return missing("the window that was seen")
		}
	case NoWindow, Unverified:
		if s.Message == "" {
			return missing("a message")
		}
	case Failed:
		if s.Step == "" || s.Code == "" || s.Message == "" || s.Usable == nil {
			return missing("a step, a code, a message and whether it is usable")
		}
	case Closing:
		if s.Reason == "" {
			return missing("a reason")
		}
	}
	return nil
}
