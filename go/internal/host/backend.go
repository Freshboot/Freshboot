// Package host is the program that runs machines on a server and speaks the
// host protocol.
//
// A Link keeps the connection to the server and hands every request to a
// Backend. That is the Host, which decides what happens to machines and says so.
// A Runner makes the machines: package desktop, or package fake.
package host

import (
	"context"
	"encoding/json/jsontext"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Backend answers what the server asks. Each method is one request of the
// protocol. An error that is a *protocol.Error goes to the server as it is.
//
// The context of a request lives as long as the program, not the connection:
// an install goes on while the server restarts, and its answer is sent later.
type Backend interface {
	// Start is called once, before anything else. Events go to send, which
	// never blocks. It says false when there is no connection. The event is
	// dropped then, since the server asks for the lists after each hello.
	Start(send func(protocol.Event) bool)
	// Stop closes every machine. The connection stays until it returns, so the
	// server hears about it.
	Stop()
	// Lost is called when there was no server for too long.
	Lost()
	// Hello gives the facts for the first message of each connection.
	Hello() protocol.HelloParams

	ListSystems(context.Context, protocol.None) (protocol.SystemsListResult, error)
	BuildSystem(context.Context, protocol.SystemsBuildParams) (protocol.None, error)
	CancelBuild(context.Context, protocol.SystemParams) (protocol.None, error)
	DeleteSystem(context.Context, protocol.SystemParams) (protocol.None, error)
	SystemLog(context.Context, protocol.SystemsLogParams) (protocol.SystemsLogResult, error)
	SystemFiles(context.Context, protocol.None) (protocol.SystemsFilesResult, error)

	OpenMachine(context.Context, protocol.OpenParams) (protocol.None, error)
	ListMachines(context.Context, protocol.None) (protocol.MachineListResult, error)
	WipeMachine(context.Context, protocol.MachineParams) (protocol.WipeResult, error)
	CloseMachine(context.Context, protocol.MachineParams) (protocol.None, error)
	SetLimits(context.Context, protocol.LimitsParams) (protocol.None, error)

	PutFile(context.Context, protocol.PutFileParams) (protocol.PutFileResult, error)
	ListFiles(context.Context, protocol.ListFilesParams) (protocol.ListFilesResult, error)
	Install(context.Context, protocol.InstallParams) (protocol.InstallResult, error)
	Launch(context.Context, protocol.LaunchParams) (protocol.LaunchResult, error)
	Apps(context.Context, protocol.MachineParams) (protocol.AppsResult, error)
	Uninstall(context.Context, protocol.UninstallParams) (protocol.UninstallResult, error)
	Exec(context.Context, protocol.ExecParams) (protocol.ExecResult, error)
	Input(context.Context, protocol.InputParams) (protocol.None, error)
	Clipboard(context.Context, protocol.ClipboardParams) (protocol.ClipboardResult, error)
	Phone(context.Context, protocol.PhoneParams) (protocol.PhoneSettings, error)
	Screenshot(context.Context, protocol.MachineParams) (protocol.ArtifactResult, error)
	// Look, Wait, Windows and Elements are for those who see the screen in
	// pictures and text, like AI agents. Nothing of them is kept.
	Look(context.Context, protocol.LookParams) (protocol.LookResult, error)
	Wait(context.Context, protocol.WaitParams) (protocol.WaitResult, error)
	Windows(context.Context, protocol.MachineParams) (protocol.WindowsResult, error)
	Elements(context.Context, protocol.MachineParams) (protocol.ElementsResult, error)
	Logs(context.Context, protocol.LogsParams) (protocol.ArtifactResult, error)
	Record(context.Context, protocol.RecordParams) (protocol.None, error)
	SetNetwork(context.Context, protocol.NetworkParams) (protocol.None, error)
	Changes(context.Context, protocol.MachineParams) (protocol.ChangesResult, error)

	// OpenStream checks a target and gives the function that fills the stream
	// once it is connected.
	OpenStream(context.Context, protocol.StreamTarget) (ServeStream, error)
	ListArtifacts(context.Context, protocol.None) (protocol.ArtifactListResult, error)
	DeleteArtifact(context.Context, protocol.ArtifactParams) (protocol.None, error)
}

type handler func(ctx context.Context, params jsontext.Value) (any, error)

// handle turns a method of a Backend into a handler.
func handle[P, R any](method func(context.Context, P) (R, error)) handler {
	return func(ctx context.Context, raw jsontext.Value) (any, error) {
		var params P
		if err := protocol.Decode(raw, &params); err != nil {
			return nil, protocol.Errorf(protocol.CodeBadRequest, "The request does not fit: %v", err)
		}
		return method(ctx, params)
	}
}

// handlers has every request but stream.open, which the Link does itself.
func handlers(b Backend) map[string]handler {
	return map[string]handler{
		"systems.list":       handle(b.ListSystems),
		"systems.build":      handle(b.BuildSystem),
		"systems.cancel":     handle(b.CancelBuild),
		"systems.delete":     handle(b.DeleteSystem),
		"systems.log":        handle(b.SystemLog),
		"systems.files":      handle(b.SystemFiles),
		"machine.open":       handle(b.OpenMachine),
		"machine.list":       handle(b.ListMachines),
		"machine.wipe":       handle(b.WipeMachine),
		"machine.close":      handle(b.CloseMachine),
		"machine.limits":     handle(b.SetLimits),
		"machine.put_file":   handle(b.PutFile),
		"machine.list_files": handle(b.ListFiles),
		"machine.install":    handle(b.Install),
		"machine.launch":     handle(b.Launch),
		"machine.apps":       handle(b.Apps),
		"machine.uninstall":  handle(b.Uninstall),
		"machine.exec":       handle(b.Exec),
		"machine.input":      handle(b.Input),
		"machine.clipboard":  handle(b.Clipboard),
		"machine.phone":      handle(b.Phone),
		"machine.screenshot": handle(b.Screenshot),
		"machine.look":       handle(b.Look),
		"machine.wait":       handle(b.Wait),
		"machine.windows":    handle(b.Windows),
		"machine.elements":   handle(b.Elements),
		"machine.logs":       handle(b.Logs),
		"machine.record":     handle(b.Record),
		"machine.network":    handle(b.SetNetwork),
		"machine.changes":    handle(b.Changes),
		"artifact.list":      handle(b.ListArtifacts),
		"artifact.delete":    handle(b.DeleteArtifact),
	}
}
