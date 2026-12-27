package fake

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	openTime    = 200 * time.Millisecond
	androidTime = 3 * time.Second
	slowTimes   = 10
	// warnBefore is how long before a limit people are told.
	warnBefore = 2 * time.Minute
)

// machine goes through the states of a real one without being one.
type machine struct {
	host   *Host
	params protocol.OpenParams
	system protocol.System
	screen *display

	mu     sync.Mutex
	run    int
	states []protocol.State
	// stop ends everything that belongs to the current run.
	ctx       context.Context
	stop      context.CancelFunc
	clipboard string
	files     []protocol.FileInfo
	log       []protocol.LogEntry
	limits    protocol.Limits
	limitsAt  time.Time
	usedAt    time.Time
	warned    string
}

func (h *Host) machine(id protocol.ID) (*machine, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if m := h.machines[id]; m != nil {
		return m, nil
	}
	return nil, protocol.Errorf(protocol.CodeNotFound, "There is no such machine")
}

// OpenMachine opens one in 200 ms, or in 3 seconds for Android.
func (h *Host) OpenMachine(_ context.Context, params protocol.OpenParams) (protocol.None, error) {
	h.mu.Lock()
	system := h.system(params.System)
	var err error
	switch {
	case system == nil:
		err = noSystem(params.System)
	case system.State != protocol.SystemReady:
		err = protocol.Errorf(protocol.CodeNotReady, "%s is not built on this host", system.Name)
	case h.machines[params.Machine] != nil:
		err = protocol.Errorf(protocol.CodeConflict, "This machine is open already")
	}
	if err != nil {
		h.mu.Unlock()
		return protocol.None{}, err
	}
	m := &machine{host: h, params: params, system: *system, limits: params.Limits}
	m.screen = newDisplay(m.system, params.Display, h.screens, m.used, m.setClipboard)
	h.machines[params.Machine] = m
	h.mu.Unlock()
	m.start()
	go m.watchLimits()
	return protocol.None{}, nil
}

func (m *machine) start() int {
	m.mu.Lock()
	m.run++
	m.states = nil
	m.ctx, m.stop = context.WithCancel(m.host.ctx)
	m.clipboard, m.files, m.log = "", nil, nil
	ctx, run := m.ctx, m.run
	m.mu.Unlock()
	m.screen.reset()
	_ = m.to(run, protocol.State{State: protocol.Starting})
	go func() {
		wait := openTime
		if m.system.Family == protocol.Android {
			wait = androidTime
		}
		if !sleep(ctx, wait) {
			return
		}
		m.mu.Lock()
		m.limitsAt, m.usedAt = time.Now(), time.Now()
		m.mu.Unlock()
		_ = m.to(run, protocol.State{State: protocol.Ready, Timing: &protocol.Timing{
			TotalMs: wait.Milliseconds(),
			Parts:   map[string]int64{"copy": wait.Milliseconds() / 4, "resume": wait.Milliseconds() * 3 / 4},
		}})
	}()
	return run
}

// to reports a new state of a run. It refuses one that may not follow the
// current one, and one of a run that is over.
func (m *machine) to(run int, state protocol.State) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if run != m.run {
		return errClosed
	}
	state.Machine, state.Run, state.At = m.params.Machine, m.run, protocol.Now()
	if err := state.Check(); err != nil {
		return err
	}
	if len(m.states) > 0 {
		now := m.states[len(m.states)-1].State
		if !protocol.MayFollow(now, state.State) {
			return protocol.Errorf(protocol.CodeNotReady, "The machine is %s, it can't go to %s", now, state.State)
		}
	}
	m.states = append(m.states, state)
	level := "info"
	if state.State == protocol.Failed {
		level = "error"
	}
	m.note(level, "freshboot", strings.TrimSpace(string(state.State)+" "+state.Message))
	m.host.send(state)
	return nil
}

// note writes to the log of the machine. The caller holds the lock.
func (m *machine) note(level, source, text string) {
	m.log = append(m.log, protocol.LogEntry{At: protocol.Now(), Level: level, Source: source, Text: text})
}

// live says whether the machine can do things, and gives its run.
func (m *machine) live() (context.Context, int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	switch now := m.states[len(m.states)-1].State; now {
	case protocol.Queued, protocol.Starting, protocol.Closing, protocol.Closed:
		return nil, 0, protocol.Errorf(protocol.CodeNotReady, "The machine is %s", now)
	}
	return m.ctx, m.run, nil
}

func (m *machine) used() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.usedAt = time.Now()
	if m.warned == protocol.CloseIdle {
		m.warned = ""
	}
}

// open gives a machine that can do things, and counts as using it.
func (h *Host) open(id protocol.ID) (*machine, context.Context, int, error) {
	m, err := h.machine(id)
	if err != nil {
		return nil, nil, 0, err
	}
	ctx, run, err := m.live()
	if err == nil {
		m.used()
	}
	return m, ctx, run, err
}

// ListMachines gives every machine with the states of its run.
func (h *Host) ListMachines(context.Context, protocol.None) (protocol.MachineListResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var result protocol.MachineListResult
	for _, m := range h.machines {
		m.mu.Lock()
		result.Machines = append(result.Machines, protocol.ListedMachine{
			System: m.params.System,
			States: append([]protocol.State(nil), m.states...),
		})
		m.mu.Unlock()
	}
	return result, nil
}

// WipeMachine starts over with the same settings.
func (h *Host) WipeMachine(_ context.Context, params protocol.MachineParams) (protocol.WipeResult, error) {
	m, err := h.machine(params.Machine)
	if err != nil {
		return protocol.WipeResult{}, err
	}
	if err := m.close(protocol.CloseAsked); err != nil {
		return protocol.WipeResult{}, err
	}
	return protocol.WipeResult{Run: m.start()}, nil
}

// CloseMachine closes one and forgets it.
func (h *Host) CloseMachine(_ context.Context, params protocol.MachineParams) (protocol.None, error) {
	m, err := h.machine(params.Machine)
	if err != nil {
		return protocol.None{}, err
	}
	return protocol.None{}, m.end(protocol.CloseAsked)
}

// close stops the current run.
func (m *machine) close(reason string) error {
	m.mu.Lock()
	run, stop := m.run, m.stop
	m.mu.Unlock()
	if err := m.to(run, protocol.State{State: protocol.Closing, Reason: reason}); err != nil {
		return err
	}
	stop()
	return m.to(run, protocol.State{State: protocol.Closed})
}

func (m *machine) end(reason string) error {
	if err := m.close(reason); err != nil {
		return err
	}
	m.screen.close()
	m.host.mu.Lock()
	delete(m.host.machines, m.params.Machine)
	m.host.mu.Unlock()
	return nil
}

// SetLimits sets new limits, counted from now.
func (h *Host) SetLimits(_ context.Context, params protocol.LimitsParams) (protocol.None, error) {
	m, _, _, err := h.open(params.Machine)
	if err != nil {
		return protocol.None{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.limits, m.limitsAt, m.usedAt, m.warned = params.Limits, time.Now(), time.Now(), ""
	return protocol.None{}, nil
}

// watchLimits warns before a limit and closes the machine at it.
func (m *machine) watchLimits() {
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-m.host.ctx.Done():
			return
		case <-m.screen.closed:
			return
		case <-tick.C:
		}
		if _, _, err := m.live(); err != nil {
			continue
		}
		for _, limit := range m.deadlines() {
			left := time.Until(limit.at)
			if left <= 0 {
				_ = m.end(limit.reason)
				return
			}
			m.mu.Lock()
			warn := left < min(warnBefore, limit.length/2) && m.warned != limit.reason
			if warn {
				m.warned = limit.reason
			}
			run := m.run
			m.mu.Unlock()
			if warn {
				m.host.send(protocol.ClosingSoon{
					Machine: m.params.Machine, Run: run, Reason: limit.reason,
					ClosesAt: limit.at.UTC().Truncate(time.Millisecond),
				})
			}
		}
	}
}

type deadline struct {
	reason string
	length time.Duration
	at     time.Time
}

func (m *machine) deadlines() []deadline {
	m.mu.Lock()
	defer m.mu.Unlock()
	var all []deadline
	add := func(reason string, seconds int, from time.Time) {
		if length := time.Duration(seconds) * time.Second; seconds > 0 {
			all = append(all, deadline{reason, length, from.Add(length)})
		}
	}
	add(protocol.CloseLifetime, m.limits.LifetimeSeconds, m.limitsAt)
	add(protocol.CloseIdle, m.limits.IdleSeconds, m.usedAt)
	return all
}

// pace makes slow files slow.
func pace(name string, normal time.Duration) time.Duration {
	if strings.Contains(name, "slow") {
		return normal * slowTimes
	}
	return normal
}

// copyIn pretends to copy a file. The content is not fetched.
func (m *machine) copyIn(ctx context.Context, run int, file protocol.FileRef, folder string) (string, error) {
	for _, percent := range []float64{0, 25, 50, 75, 100} {
		m.host.send(protocol.Progress{Machine: m.params.Machine, Run: run, Step: protocol.Copying, Percent: &percent})
		if !sleep(ctx, pace(file.Name, 40*time.Millisecond)) {
			return "", errClosed
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.files = append(m.files, protocol.FileInfo{Name: file.Name, Size: file.Size, ChangedAt: protocol.Now()})
	return m.home(folder) + file.Name, nil
}

var errClosed = protocol.Errorf(protocol.CodeCancelled, "The machine was closed")

func (m *machine) home(folder string) string {
	name := map[string]string{protocol.FolderDesktop: "Desktop", protocol.FolderDownloads: "Downloads"}[folder]
	switch m.system.Family {
	case protocol.Windows:
		return `C:\Users\User\` + name + `\`
	case protocol.Android:
		return "/sdcard/Download/"
	}
	return "/home/user/" + name + "/"
}

// PutFile notes the name of a file.
func (h *Host) PutFile(_ context.Context, params protocol.PutFileParams) (protocol.PutFileResult, error) {
	m, ctx, run, err := h.open(params.Machine)
	if err != nil {
		return protocol.PutFileResult{}, err
	}
	path, err := m.copyIn(ctx, run, params.File, params.Folder)
	return protocol.PutFileResult{Path: path}, err
}

// ListFiles gives the files that were put in, whatever the folder.
func (h *Host) ListFiles(_ context.Context, params protocol.ListFilesParams) (protocol.ListFilesResult, error) {
	m, _, _, err := h.open(params.Machine)
	if err != nil {
		return protocol.ListFilesResult{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return protocol.ListFilesResult{Files: append([]protocol.FileInfo(nil), m.files...)}, nil
}

// fail reports a failure the machine survives and gives it as an error.
func (m *machine) fail(run int, step protocol.StateName, code, message string) error {
	usable := true
	if err := m.to(run, protocol.State{State: protocol.Failed, Step: step, Code: code, Message: message, Usable: &usable}); err != nil {
		return errClosed
	}
	return protocol.Errorf(code, "%s", message)
}

// Install copies and installs, unless the name says it should fail.
func (h *Host) Install(_ context.Context, params protocol.InstallParams) (protocol.InstallResult, error) {
	var result protocol.InstallResult
	m, ctx, run, err := h.open(params.Machine)
	if err != nil {
		return result, err
	}
	if err := m.to(run, protocol.State{State: protocol.Copying}); err != nil {
		return result, err
	}
	if _, err := m.copyIn(ctx, run, params.File, protocol.FolderDownloads); err != nil {
		return result, err
	}
	name := params.File.Name
	if err := m.to(run, protocol.State{State: protocol.Installing}); err != nil {
		return result, err
	}
	h.send(protocol.Progress{Machine: params.Machine, Run: run, Step: protocol.Installing, Message: "Unpacking " + name})
	if !sleep(ctx, pace(name, 400*time.Millisecond)) {
		return result, errClosed
	}
	if strings.Contains(name, "fail-install") {
		return result, m.fail(run, protocol.Installing, "installer_failed", "The installer ended with code 1603")
	}
	if err := m.to(run, protocol.State{State: protocol.Ready}); err != nil {
		return result, err
	}
	code := 0
	result.ExitCode = &code
	result.Apps = []protocol.App{{ID: name, Name: appName(name)}}
	return result, nil
}

func appName(file string) string {
	name, _, _ := strings.Cut(file, ".")
	return name
}

// Launch opens an app, unless the name says it should not work.
func (h *Host) Launch(_ context.Context, params protocol.LaunchParams) (protocol.LaunchResult, error) {
	var result protocol.LaunchResult
	m, ctx, run, err := h.open(params.Machine)
	if err != nil {
		return result, err
	}
	name := params.Target.ID + params.Target.Path + params.Target.URL
	if err := m.to(run, protocol.State{State: protocol.Opening}); err != nil {
		return result, err
	}
	if !sleep(ctx, pace(name, 200*time.Millisecond)) {
		return result, errClosed
	}
	if strings.Contains(name, "fail-launch") {
		return result, m.fail(run, protocol.Opening, "app_ended", "The app ended after 0.2 seconds with code 1")
	}
	state := protocol.State{State: protocol.Opened, Window: &protocol.Window{Title: appName(name), Program: name}}
	if strings.Contains(name, "no-window") {
		state = protocol.State{State: protocol.NoWindow, Message: fmt.Sprintf("The app runs but showed no window for %d seconds", params.TimeoutSeconds)}
	} else {
		m.screen.open(appName(name))
	}
	if err := m.to(run, state); err != nil {
		return result, errClosed
	}
	at := protocol.Now()
	h.send(protocol.Connections{Machine: params.Machine, Run: run, Connections: []protocol.Connection{
		{ID: 1, At: at, EndedAt: at, Protocol: "tcp", Address: "203.0.113.80", Port: 443, Name: "example.com", BytesUp: 512, BytesDown: 20480, Allowed: true},
		{ID: 2, At: at, EndedAt: at, Protocol: "tcp", Address: "192.168.1.1", Port: 80, Reason: "Private addresses are blocked"},
	}})
	result.Outcome = state.State
	return result, nil
}

// Exec pretends to run a command.
func (h *Host) Exec(_ context.Context, params protocol.ExecParams) (protocol.ExecResult, error) {
	m, _, _, err := h.open(params.Machine)
	if err != nil {
		return protocol.ExecResult{}, err
	}
	code, output := pretend(params.Command)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.note("info", "command", params.Command)
	return protocol.ExecResult{ExitCode: code, Stdout: output}, nil
}

// Input shows what was typed and clicked on the screen.
func (h *Host) Input(_ context.Context, params protocol.InputParams) (protocol.None, error) {
	m, _, _, err := h.open(params.Machine)
	if err != nil {
		return protocol.None{}, err
	}
	for _, event := range params.Events {
		if event.X != nil && event.Y != nil {
			m.screen.input(protocol.PointerInput{X: clamp16(*event.X), Y: clamp16(*event.Y)})
		}
		switch event.Type {
		case protocol.InputKey:
			code, known := protocol.KeyCodes[event.Key]
			if !known {
				return protocol.None{}, protocol.Errorf(protocol.CodeBadRequest, "There is no key called %s", event.Key)
			}
			if event.Action != "up" {
				m.screen.input(protocol.KeyInput{Code: code, Down: true})
			}
		case protocol.InputText:
			m.screen.input(protocol.TextInput{Text: event.Text})
		}
	}
	return protocol.None{}, nil
}

func clamp16(value int) uint16 { return uint16(max(0, min(value, 0xffff))) }

func (m *machine) setClipboard(text string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.clipboard = text
}

// Clipboard sets and gives the clipboard.
func (h *Host) Clipboard(_ context.Context, params protocol.ClipboardParams) (protocol.ClipboardResult, error) {
	m, _, _, err := h.open(params.Machine)
	if err != nil {
		return protocol.ClipboardResult{}, err
	}
	if params.Text != nil {
		m.setClipboard(*params.Text)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return protocol.ClipboardResult{Text: m.clipboard}, nil
}

// Screenshot keeps the current picture.
func (h *Host) Screenshot(ctx context.Context, params protocol.MachineParams) (protocol.ArtifactResult, error) {
	m, _, run, err := h.open(params.Machine)
	if err != nil {
		return protocol.ArtifactResult{}, err
	}
	session, err := m.screen.show()
	if err != nil {
		return protocol.ArtifactResult{}, err
	}
	content, err := session.Screenshot(ctx)
	if err != nil {
		return protocol.ArtifactResult{}, err
	}
	return protocol.ArtifactResult{Artifact: h.keep(m, run, protocol.ArtifactScreenshot, "screen.png", "image/png", content)}, nil
}

// Logs keeps what happened so far.
func (h *Host) Logs(_ context.Context, params protocol.LogsParams) (protocol.ArtifactResult, error) {
	m, _, run, err := h.open(params.Machine)
	if err != nil {
		return protocol.ArtifactResult{}, err
	}
	var content bytes.Buffer
	m.mu.Lock()
	for _, entry := range m.log {
		if entry.At.Before(params.Since) {
			continue
		}
		line, err := protocol.Encode(entry)
		if err != nil {
			m.mu.Unlock()
			return protocol.ArtifactResult{}, err
		}
		content.Write(append(line, '\n'))
	}
	m.mu.Unlock()
	return protocol.ArtifactResult{Artifact: h.keep(m, run, protocol.ArtifactLog, "log.jsonl", "application/x-ndjson", content.Bytes())}, nil
}

// SetNetwork takes new settings and does nothing with them.
func (h *Host) SetNetwork(_ context.Context, params protocol.NetworkParams) (protocol.None, error) {
	_, _, _, err := h.open(params.Machine)
	return protocol.None{}, err
}

// Record is not there yet.
func (h *Host) Record(context.Context, protocol.RecordParams) (protocol.None, error) {
	return protocol.None{}, protocol.Errorf(protocol.CodeNotSupported, "The fake host can't record yet")
}

// Changes is not there yet.
func (h *Host) Changes(context.Context, protocol.MachineParams) (protocol.ChangesResult, error) {
	return protocol.ChangesResult{}, protocol.Errorf(protocol.CodeNotSupported, "The fake host can't list changes yet")
}
