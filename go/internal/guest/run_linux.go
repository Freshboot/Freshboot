package guest

import (
	"cmp"
	"context"
	"io"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
)

func shell(line string) *exec.Cmd {
	command := exec.Command("/bin/sh", "-c", line) //nolint:noctx // Its tree ends it.
	command.Env = environment()
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return command
}

// direct is the same here, sh has quotes that nothing gets out of.
func direct(line string) *exec.Cmd { return shell(line) }

// environment is what a command gets. A system service starts with almost
// nothing, programs expect a bit more.
func environment() []string {
	own := os.Environ()
	person, err := user.Current()
	if err != nil {
		return own
	}
	// Later ones win only when they are missing before.
	for name, value := range map[string]string{
		"HOME": person.HomeDir, "USER": person.Username, "LOGNAME": person.Username,
	} {
		if os.Getenv(name) == "" {
			own = append(own, name+"="+value)
		}
	}
	return own
}

func exitCode(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal()) // The way a shell says it.
	}
	return state.ExitCode()
}

func killProcess(id int) {
	_ = syscall.Kill(-id, syscall.SIGKILL)
	_ = syscall.Kill(id, syscall.SIGKILL)
}

// tree is a command with everything it started.
type tree int

func startTree(command *exec.Cmd) (tree, error) {
	if err := command.Start(); err != nil {
		return 0, err
	}
	return tree(command.Process.Pid), nil
}

func (tree) close() {}

// kill ends the command with everything below it. It looks again because a
// new child can appear in between.
func (t tree) kill() {
	root := int(t)
	family := map[int]process{root: {Process: helper.Process{ID: root}}}
	for range 3 {
		all, err := snapshot()
		if err == nil {
			addFamily(all, family)
		}
		for id := range family {
			killProcess(id)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func runInTerminal(c *call, line string, size helper.TerminalSize) (any, error) {
	terminal, err := os.OpenFile("/dev/ptmx", os.O_RDWR|unix.O_NOCTTY, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = terminal.Close() }()
	number := 0
	if err := onFile(terminal, func(fd int) (err error) {
		if err = unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); err == nil {
			number, err = unix.IoctlGetInt(fd, unix.TIOCGPTN)
		}
		return err
	}); err != nil {
		return nil, err
	}
	resize := func(size helper.TerminalSize) error {
		return onFile(terminal, func(fd int) error {
			return unix.IoctlSetWinsize(fd, unix.TIOCSWINSZ, &unix.Winsize{Col: uint16(size.Cols), Row: uint16(size.Rows)})
		})
	}
	if err := resize(size); err != nil {
		return nil, err
	}
	inside, err := os.OpenFile("/dev/pts/"+strconv.Itoa(number), os.O_RDWR|unix.O_NOCTTY, 0)
	if err != nil {
		return nil, err
	}

	program := cmp.Or(os.Getenv("SHELL"), "/bin/bash")
	command := exec.Command(program) //nolint:noctx,gosec // The shell of the person. Its tree ends it.
	if line != "" {
		command = shell(line)
	}
	command.Env = append(environment(), "TERM=xterm-256color")
	command.Dir, _ = os.UserHomeDir()
	command.Stdin, command.Stdout, command.Stderr = inside, inside, inside
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	err = command.Start()
	_ = inside.Close()
	if err != nil {
		return nil, err
	}
	input := c.listen()
	stop := context.AfterFunc(c.ctx, tree(command.Process.Pid).kill)
	defer stop()
	go func() { _, _ = io.Copy(terminal, input) }()
	go followSize(c, resize)
	out := make(chan struct{})
	go func() {
		defer close(out)
		_, _ = io.Copy(c.output(helper.KindData), terminal)
	}()
	_ = command.Wait()
	waitShortly(out)
	if c.ctx.Err() != nil {
		return nil, c.ctx.Err()
	}
	return helper.ExitResult{ExitCode: exitCode(command.ProcessState)}, nil
}

func onFile(file *os.File, do func(fd int) error) error {
	raw, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var inner error
	if err := raw.Control(func(fd uintptr) { inner = do(int(fd)) }); err != nil {
		return err
	}
	return inner
}
