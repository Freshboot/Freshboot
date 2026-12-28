package guest

import (
	"cmp"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

func commandProcessor() string {
	return cmp.Or(os.Getenv("ComSpec"), `C:\Windows\System32\cmd.exe`)
}

func shellLine(line string) string { return `cmd.exe /D /S /C "` + line + `"` }

// lineVariable has the command until the inner cmd.exe in shell starts.
const lineVariable = "FRESHBOOT_LINE"

// shell makes programs write UTF-8, also cmd.exe itself. It only looks at the
// code page when it starts, so the command runs in a second one. The line gets
// there in a variable, because the first one must not read its quotes.
func shell(line string) *exec.Cmd {
	command := exec.Command(commandProcessor()) //nolint:noctx // Its tree ends it.
	command.Env = append(environment(), lineVariable+"="+line)
	command.SysProcAttr = &syscall.SysProcAttr{
		CmdLine: `cmd.exe /D /V:ON /S /C "chcp 65001 >nul & cmd.exe /D /V:OFF /S /C "set ` +
			lineVariable + `=& !` + lineVariable + `!""`,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
	return command
}

// direct starts the program at the beginning of a line.
func direct(line string) *exec.Cmd {
	program := line
	if arguments, err := windows.DecomposeCommandLine(line); err == nil && len(arguments) > 0 {
		program = arguments[0]
	}
	command := exec.Command(program) //nolint:noctx,gosec // Its tree ends it.
	command.Env = environment()
	command.SysProcAttr = &syscall.SysProcAttr{CmdLine: line, CreationFlags: windows.CREATE_NO_WINDOW}
	return command
}

// tree is a command with everything it started. A job keeps the ones together
// whose parent has already ended.
type tree struct{ job windows.Handle }

func newTree(process windows.Handle) (tree, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return tree{}, err
	}
	if err := windows.AssignProcessToJobObject(job, process); err != nil {
		return tree{}, errors.Join(err, windows.CloseHandle(job))
	}
	return tree{job}, nil
}

func startTree(command *exec.Cmd) (tree, error) {
	// It must not start anything before it is in the job.
	command.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED
	if err := command.Start(); err != nil {
		if errors.Is(err, windows.ERROR_ELEVATION_REQUIRED) {
			return tree{}, helper.ErrNeedsAdmin
		}
		return tree{}, err
	}
	var all tree
	var failed error
	err := command.Process.WithHandle(func(handle uintptr) {
		if all, failed = newTree(windows.Handle(handle)); failed != nil {
			return
		}
		if status, _, _ := procResumeProcess.Call(handle); status != 0 {
			failed = windows.NTStatus(status)
		}
	})
	if err = errors.Join(err, failed); err != nil {
		_, _ = command.Process.Kill(), command.Wait()
		return all, err
	}
	return all, nil
}

func (t tree) kill() { _ = windows.TerminateJobObject(t.job, 1) }

// close lets go of the job. What still runs in it stays.
func (t tree) close() { _ = windows.CloseHandle(t.job) }

// environment is made new each time. An installer that changed PATH changed it
// for the next command, like in a new window.
func environment() []string {
	fresh, err := windows.GetCurrentProcessToken().Environ(false)
	if err != nil {
		return os.Environ()
	}
	// Windows remembers the old name for as long as this program runs.
	if name := activeName(); name != "" {
		for i, entry := range fresh {
			if strings.HasPrefix(strings.ToUpper(entry), "COMPUTERNAME=") {
				fresh[i] = "COMPUTERNAME=" + name
			}
		}
	}
	return fresh
}

func exitCode(state *os.ProcessState) int { return state.ExitCode() }

func runInTerminal(c *call, line string, size helper.TerminalSize) (any, error) {
	// Two pipes: what is typed and what is shown.
	var typedOut, typedIn, shownOut, shownIn windows.Handle
	if err := windows.CreatePipe(&typedOut, &typedIn, nil, 0); err != nil {
		return nil, err
	}
	if err := windows.CreatePipe(&shownOut, &shownIn, nil, 0); err != nil {
		_, _ = windows.CloseHandle(typedOut), windows.CloseHandle(typedIn)
		return nil, err
	}
	typed, shown := os.NewFile(uintptr(typedIn), "typed"), os.NewFile(uintptr(shownOut), "shown")
	defer func() { _ = typed.Close() }()

	var console windows.Handle
	err := windows.CreatePseudoConsole(coord(size), typedOut, shownIn, 0, &console)
	_, _ = windows.CloseHandle(typedOut), windows.CloseHandle(shownIn)
	if err != nil {
		_ = shown.Close()
		return nil, err
	}
	var closing sync.Mutex
	closed := false
	closeConsole := func() {
		closing.Lock()
		defer closing.Unlock()
		if !closed {
			closed = true
			windows.ClosePseudoConsole(console)
		}
	}
	out := make(chan struct{})
	go func() {
		defer close(out)
		_, _ = io.Copy(c.output(helper.KindData), shown)
		// Closing the console waits until everything was read.
		_, _ = io.Copy(io.Discard, shown)
		_ = shown.Close()
	}()
	defer closeConsole()

	started, err := startInConsole(console, line)
	if err != nil {
		return nil, err
	}
	defer func() { _ = windows.CloseHandle(started.Process) }()
	all, err := newTree(started.Process)
	if err == nil {
		_, err = windows.ResumeThread(started.Thread)
	}
	_ = windows.CloseHandle(started.Thread)
	if err != nil {
		_ = windows.TerminateProcess(started.Process, 1)
		return nil, err
	}
	defer all.close()
	input := c.listen()
	stop := context.AfterFunc(c.ctx, all.kill)
	defer stop()
	go func() { _, _ = io.Copy(typed, input) }()
	go followSize(c, func(size helper.TerminalSize) error {
		closing.Lock()
		defer closing.Unlock()
		if closed {
			return nil
		}
		return windows.ResizePseudoConsole(console, coord(size))
	})
	if _, err := windows.WaitForSingleObject(started.Process, windows.INFINITE); err != nil {
		return nil, err
	}
	var status uint32
	if err := windows.GetExitCodeProcess(started.Process, &status); err != nil {
		return nil, err
	}
	closeConsole()
	waitShortly(out)
	if c.ctx.Err() != nil {
		return nil, c.ctx.Err()
	}
	return helper.ExitResult{ExitCode: int(status)}, nil
}

func coord(size helper.TerminalSize) windows.Coord {
	return windows.Coord{X: int16(size.Cols), Y: int16(size.Rows)}
}

func startInConsole(console windows.Handle, line string) (windows.ProcessInformation, error) {
	var started windows.ProcessInformation
	attributes, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return started, err
	}
	defer attributes.Delete()
	// The value itself is the handle, not a pointer to it.
	if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
		*(*unsafe.Pointer)(unsafe.Pointer(&console)), unsafe.Sizeof(console)); err != nil {
		return started, err
	}
	startup := windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	// Without this the child would write to our own outputs when we have some.
	startup.Flags = windows.STARTF_USESTDHANDLES

	commandLine := "cmd.exe /D"
	if line != "" {
		commandLine = shellLine(line)
	}
	// One text after the other, with a zero behind each and one more at the end.
	block := utf16.Encode([]rune(strings.Join(environment(), "\x00") + "\x00\x00"))
	home, _ := os.UserHomeDir()
	err = windows.CreateProcess(wide(commandProcessor()), wide(commandLine), nil, nil, false,
		windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_SUSPENDED|windows.CREATE_UNICODE_ENVIRONMENT, &block[0], wide(home),
		&startup.StartupInfo, &started)
	return started, err
}
