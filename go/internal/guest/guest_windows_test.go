package guest

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/Microsoft/go-winio"
)

// testPort is a named pipe instead of the serial port.
func testPort(t *testing.T) (net.Conn, func() (io.ReadWriteCloser, error)) {
	t.Helper()
	path := `\\.\pipe\freshboot-test-` + rand.Text()
	listener, err := winio.ListenPipe(path, &winio.PipeConfig{InputBufferSize: 64 << 10, OutputBufferSize: 64 << 10})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	opened := make(chan io.ReadWriteCloser, 1)
	go func() {
		// The pipe is busy until somebody waits in Accept.
		for range 500 {
			if port, err := OpenPort(path); err == nil {
				opened <- port
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		_ = listener.Close()
	}()
	conn, err := listener.Accept()
	if err != nil {
		t.Fatalf("nobody could open %s: %v", path, err)
	}
	port := <-opened
	return conn, func() (io.ReadWriteCloser, error) { return port, nil }
}

// crash ends like a program with a bug, with everything Windows does then.
func crash() {
	_, _, _ = kernel32.NewProc("RaiseFailFastException").Call(0, 0, 0)
}

func startProgram(t *testing.T, path, name string) (int, func()) {
	t.Helper()
	command := exec.Command(path)
	command.Env = append(os.Environ(), "FRESHBOOT_TEST_PROGRAM="+name)
	return startCommand(t, command)
}

// startCommand keeps the process open like openTarget does.
func startCommand(t *testing.T, command *exec.Cmd) (int, func()) {
	t.Helper()
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command.Wait() })
	return command.Process.Pid, func() { _ = command.Process.Kill() }
}

func startShell(t *testing.T, line string) int {
	t.Helper()
	id, _ := startCommand(t, shell(line))
	return id
}

func becomeShell()            {}
func needsWatch(*testing.T)   {}
func needsLogs(*testing.T)    {}
func needsDesktop(*testing.T) {}

func writeLog(t *testing.T, text string) {
	t.Helper()
	// Windows on the CI runner answers "Access is denied" now and then, we do not know why.
	for try := 1; ; try++ {
		output, err := exec.Command("eventcreate", "/L", "APPLICATION", "/T", "ERROR", "/SO", "Freshboot test", "/ID", "100", "/D", text).CombinedOutput()
		if err == nil {
			return
		}
		if try == 5 {
			t.Fatalf("%v: %s", err, output)
		}
		t.Logf("%v: %s", err, output)
		time.Sleep(time.Second)
	}
}

// typingProgram writes what is typed into a file, line by line.
func typingProgram(file string) (string, []string) {
	const script = `Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form -Property @{ Text = 'Typing'; TopMost = $true }
$box = New-Object System.Windows.Forms.TextBox -Property @{ Multiline = $true; AcceptsTab = $true; Dock = 'Fill' }
$box.Add_TextChanged({
	$text = $box.Text.Replace([string][char]13, '')
	$end = $text.LastIndexOf([char]10) + 1
	if ($end) { [IO.File]::WriteAllText('FILE', $text.Substring(0, $end)) }
})
$form.Controls.Add($box)
$form.Add_Shown({ $form.Activate(); [void]$box.Focus() })
[void]$form.ShowDialog()`
	return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, []string{
		"-NoProfile", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encoded(strings.ReplaceAll(script, "FILE", file)),
	}
}

// encoded is how PowerShell takes a script without any quoting.
func encoded(script string) string {
	var raw []byte
	for _, unit := range utf16.Encode([]rune(script)) {
		raw = binary.LittleEndian.AppendUint16(raw, unit)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func windowProgram(*testing.T) (string, []string) { return `C:\Windows\System32\notepad.exe`, nil }

// installedPort is a named pipe that the service opens by its path.
func installedPort(t *testing.T) (string, net.Conn) {
	t.Helper()
	path := `\\.\pipe\freshboot-test-` + rand.Text()
	listener, err := winio.ListenPipe(path, &winio.PipeConfig{InputBufferSize: 64 << 10, OutputBufferSize: 64 << 10})
	if err != nil {
		t.Fatal(err)
	}
	line := &pipePort{listener: listener}
	t.Cleanup(func() { _ = line.Close() })
	return path, line
}

// pipePort takes the next connection when the service restarts. A serial port
// stays the same there.
type pipePort struct {
	net.Conn // Only for the methods nobody calls here.

	listener net.Listener
	mu       sync.Mutex
	current  net.Conn
}

func (p *pipePort) Read(into []byte) (int, error) {
	for {
		p.mu.Lock()
		conn := p.current
		p.mu.Unlock()
		if conn != nil {
			if n, err := conn.Read(into); err == nil {
				return n, nil
			}
			_ = conn.Close()
		}
		next, err := p.listener.Accept()
		if err != nil {
			return 0, err
		}
		p.mu.Lock()
		p.current = next
		p.mu.Unlock()
	}
}

// Write loses what nobody is there to read, like the port does.
func (p *pipePort) Write(data []byte) (int, error) {
	p.mu.Lock()
	conn := p.current
	p.mu.Unlock()
	if conn != nil {
		_, _ = conn.Write(data)
	}
	return len(data), nil
}

func (p *pipePort) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.current != nil {
		_ = p.current.Close()
	}
	return p.listener.Close()
}

// signIn has nothing to do: the service finds the person by itself.
func signIn(*testing.T) {}
