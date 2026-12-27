package guest

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

const (
	// DefaultPort is where the service finds the serial port. It needs the
	// vioserial driver of virtio-win.
	DefaultPort = `\\.\Global\` + helper.PortName

	serviceName = "freshboot-helper"

	// linkAccess is reading and writing on a pipe, without the right to make
	// another end of it.
	linkAccess = 0x0012019B
)

// OpenPort opens the serial port.
func OpenPort(path string) (io.ReadWriteCloser, error) {
	handle, err := windows.CreateFile(wide(path), windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, err
	}
	file, err := winio.NewOpenFile(handle)
	if err != nil {
		_ = windows.CloseHandle(handle)
	}
	return file, err
}

// RunService is the Windows service. It also runs in a normal window, for
// tests.
func RunService(ctx context.Context, port string) error {
	isService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if !isService {
		return runService(ctx, port)
	}
	handler := &windowsService{ctx: ctx, port: port}
	if err := svc.Run(serviceName, handler); err != nil {
		return err
	}
	return handler.err
}

func runService(ctx context.Context, port string) error {
	service := NewService(func() (io.ReadWriteCloser, error) { return OpenPort(port) })
	go service.keepSession(ctx, false)
	go service.keepSession(ctx, true)
	return service.Run(ctx)
}

type windowsService struct {
	ctx  context.Context
	port string
	err  error
}

// Execute is called by Windows.
func (w *windowsService) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	ctx, cancel := context.WithCancel(w.ctx)
	defer cancel()
	ended := make(chan error, 1)
	go func() { ended <- runService(ctx, w.port) }()
	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	status <- running
	for {
		select {
		case w.err = <-ended:
			// An end with an error makes Windows start it again. That is how an
			// update takes over.
			status <- svc.Status{State: svc.StopPending}
			return true, 1
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				status <- running
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				return false, 0
			}
		}
	}
}

// keepSession runs the session part whenever somebody is signed in. The one
// with elevated rights is for commands as administrator: they get the profile
// and the desktop of the person, which SYSTEM does not have.
func (s *Service) keepSession(ctx context.Context, elevated bool) {
	for ; ctx.Err() == nil; pause(ctx, 500*time.Millisecond) {
		token, err := personToken(elevated)
		if err != nil {
			continue // Nobody is signed in, or it is not an administrator.
		}
		_ = s.runSession(ctx, token, elevated)
		_ = token.Close()
	}
}

// personToken gives the rights of the person at the screen.
func personToken(elevated bool) (windows.Token, error) {
	var list *windows.WTS_SESSION_INFO
	count := uint32(0)
	if err := windows.WTSEnumerateSessions(0, 0, 1, &list, &count); err != nil {
		return 0, err
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(list)))
	for _, session := range unsafe.Slice(list, count) {
		if session.State != windows.WTSActive {
			continue
		}
		var token windows.Token
		if err := windows.WTSQueryUserToken(session.SessionID, &token); err != nil {
			continue
		}
		// With UAC a person has two tokens and this is the one without rights.
		// Without UAC there is only one, and it has all of them.
		if elevated && !token.IsElevated() {
			linked, err := token.GetLinkedToken()
			_ = token.Close()
			if err != nil || !linked.IsElevated() {
				return 0, errors.New("not an administrator")
			}
			return linked, nil
		}
		return token, nil
	}
	return 0, errors.New("nobody is signed in")
}

// runSession starts the session part and stays until it ends. The pipe has a
// name nobody can guess, lets in only this person and SYSTEM, and the process
// on the other end has to be the one we started.
func (s *Service) runSession(ctx context.Context, token windows.Token, elevated bool) error {
	person, err := token.GetTokenUser()
	if err != nil {
		return err
	}
	name := `\\.\pipe\freshboot-helper-` + rand.Text()
	listener, err := winio.ListenPipe(name, &winio.PipeConfig{
		SecurityDescriptor: fmt.Sprintf("D:P(A;;GA;;;SY)(A;;0x%x;;;%s)", linkAccess, person.User.Sid),
		InputBufferSize:    64 << 10, OutputBufferSize: 64 << 10,
	})
	if err != nil {
		return err
	}
	defer func() { _ = listener.Close() }()

	process, err := startAs(token, "session --link "+name)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(process.Process) }()
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		_, _ = windows.WaitForSingleObject(process.Process, windows.INFINITE)
		_ = listener.Close()
	}()
	defer func() {
		_ = windows.TerminateProcess(process.Process, 1)
		<-ended
	}()
	timeout := time.AfterFunc(30*time.Second, func() { _ = listener.Close() })
	defer timeout.Stop()
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		if clientOf(conn) != process.ProcessId {
			_ = conn.Close()
			continue
		}
		timeout.Stop()
		return s.Attach(ctx, conn, elevated)
	}
}

func clientOf(conn net.Conn) uint32 {
	id := uint32(0)
	if pipe, ok := conn.(interface{ Fd() uintptr }); ok {
		_ = windows.GetNamedPipeClientProcessId(windows.Handle(pipe.Fd()), &id)
	}
	return id
}

func startAs(token windows.Token, arguments string) (windows.ProcessInformation, error) {
	var started windows.ProcessInformation
	own, err := os.Executable()
	if err != nil {
		return started, err
	}
	var block *uint16
	if err := windows.CreateEnvironmentBlock(&block, token, false); err != nil {
		return started, err
	}
	defer func() { _ = windows.DestroyEnvironmentBlock(block) }()
	startup := windows.StartupInfo{Desktop: wide(`winsta0\default`)}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	err = windows.CreateProcessAsUser(token, wide(own), wide(windows.EscapeArg(own)+" "+arguments), nil, nil, false,
		windows.CREATE_NO_WINDOW|windows.CREATE_UNICODE_ENVIRONMENT, block, nil, &startup, &started)
	if err == nil {
		_ = windows.CloseHandle(started.Thread)
	}
	return started, err
}

// RunSession is the part in the desktop. The service starts it.
func RunSession(ctx context.Context, link string) error {
	if link == "" {
		return errors.New("the service starts this part itself")
	}
	conn, err := winio.DialPipeAccess(ctx, link, linkAccess)
	if err != nil {
		return err
	}
	return ServeSession(ctx, conn)
}

// SignedIn is only needed on Linux.
func SignedIn(context.Context) error { return errors.New("this is only for Linux") }

// Install copies this program to its place and registers the service, which
// starts the session part. Run it as administrator while a system is built.
// Running it again is fine.
func Install(ctx context.Context, port string) error {
	own, err := os.Executable()
	if err != nil {
		return err
	}
	folder, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return err
	}
	// Only administrators can write below Program Files.
	path := filepath.Join(folder, "Freshboot", "freshboot-helper.exe")
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer func() { _ = manager.Disconnect() }()
	service, err := manager.OpenService(serviceName)
	if err == nil {
		if err := stopService(ctx, service); err != nil {
			return err
		}
	}
	if own != path {
		program, err := os.ReadFile(own)
		if err != nil {
			return err
		}
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o755), os.WriteFile(path, program, 0o755)); err != nil {
			return err
		}
	}
	arguments := []string{"service"}
	if port != DefaultPort {
		arguments = append(arguments, "--port", port)
	}
	config := mgr.Config{
		DisplayName: "Freshboot helper", StartType: mgr.StartAutomatic,
		Description: "Lets Freshboot install and open apps in this machine.",
	}
	if service == nil {
		if service, err = manager.CreateService(serviceName, path, config, arguments...); err != nil {
			return err
		}
	} else {
		current, err := service.Config()
		if err != nil {
			return err
		}
		current.BinaryPathName = windows.ComposeCommandLine(append([]string{path}, arguments...))
		if err := service.UpdateConfig(current); err != nil {
			return err
		}
	}
	defer func() { _ = service.Close() }()
	again := mgr.RecoveryAction{Type: mgr.ServiceRestart, Delay: 100 * time.Millisecond}
	if err := errors.Join(
		service.SetRecoveryActions([]mgr.RecoveryAction{again, again, again}, 1),
		service.SetRecoveryActionsOnNonCrashFailures(true),
	); err != nil {
		return err
	}
	return service.Start()
}

func stopService(ctx context.Context, service *mgr.Service) error {
	_, _ = service.Control(svc.Stop) // An error means it does not run.
	for range 100 {
		status, err := service.Query()
		if err != nil {
			return err
		}
		if status.State == svc.Stopped {
			return nil
		}
		pause(ctx, 100*time.Millisecond)
	}
	return errors.New("the old service does not stop")
}
