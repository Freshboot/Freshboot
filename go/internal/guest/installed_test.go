package guest

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Read before a test gives this program a fresh environment.
var helperToInstall = os.Getenv("FRESHBOOT_TEST_INSTALL")

// TestInstalled installs the real program with everything around it, the way
// the builder of a system does. It changes the name, the time and the id of the
// computer, so it only runs where that was asked for. With FRESHBOOT_TEST_SOCKET
// it checks a virtual machine with this helper instead, over its serial port.
func TestInstalled(t *testing.T) {
	program := helperToInstall
	if program == "" {
		t.Skip("set FRESHBOOT_TEST_INSTALL to a helper, on a throwaway computer")
	}
	content, err := os.ReadFile(program)
	if err != nil {
		t.Fatal(err)
	}
	if len(content) > 10<<20 {
		t.Errorf("the program has %d bytes", len(content))
	}
	var conn net.Conn
	if socket := os.Getenv("FRESHBOOT_TEST_SOCKET"); socket != "" {
		var dialer net.Dialer
		if conn, err = dialer.DialContext(t.Context(), "unix", socket); err != nil {
			t.Fatal(err)
		}
	} else {
		var path string
		path, conn = installedPort(t)
		if output, err := exec.Command(program, "install", "--port", path).CombinedOutput(); err != nil {
			t.Fatalf("install: %v: %s", err, output)
		}
		signIn(t)
	}
	line := &cable{port: conn}
	go line.receive()

	m := &machine{Link: helper.New(line.plug()), cable: line}
	defer func() { _ = m.Close() }()
	if _, err := m.Connect(within(t, 30*time.Second)); err != nil {
		t.Fatal(err)
	}
	facts := m.waitForSession(t)
	sum := sha256.Sum256(content)
	if facts.Program != hex.EncodeToString(sum[:]) || facts.User == "" {
		t.Errorf("facts: %+v", facts)
	}

	t.Run("accounts", func(t *testing.T) { m.testAccounts(t, facts) })
	t.Run("window", func(t *testing.T) {
		path, arguments := programWithWindow(t)
		window := openAndSee(t, m, "", path, arguments...)
		_, _, _ = m.run(t, onSystem("kill ", "taskkill /F /PID ")+strconv.Itoa(window.Process))
	})
	t.Run("clipboard", func(t *testing.T) {
		if err := m.SetClipboard(t.Context(), "über the link"); err != nil {
			t.Fatal(err)
		}
		if text, err := m.Clipboard(t.Context()); err != nil || text != "über the link" {
			t.Errorf("%q, %v", text, err)
		}
	})
	t.Run("identity", func(t *testing.T) { m.testIdentity(t) })
	t.Run("clipboard after the new name", func(t *testing.T) {
		if err := m.SetClipboard(t.Context(), "again"); err != nil {
			t.Error(err)
		}
	})
	t.Run("update", func(t *testing.T) {
		// Bytes at the end change the hash and nothing else.
		next := append(slices.Clone(content), "next"...)
		sum := sha256.Sum256(next)
		hash := hex.EncodeToString(sum[:])
		if _, err := m.Update(within(t, time.Minute), strings.NewReader("no program"), 10, hash); err == nil {
			t.Error("took a program with a wrong hash")
		}
		started := time.Now()
		facts, err := m.Update(within(t, time.Minute), bytes.NewReader(next), int64(len(next)), hash)
		if err != nil || facts.Program != hash {
			t.Fatalf("%+v, %v", facts, err)
		}
		t.Logf("updated in %v", time.Since(started))
		m.waitForSession(t)
	})
	t.Run("no network port", func(t *testing.T) { m.testNoPort(t) })
}

func (m *machine) waitForSession(t *testing.T) helper.Facts {
	t.Helper()
	for range 300 {
		facts, err := m.Facts(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if facts.Session {
			return facts
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("nobody signed in")
	return helper.Facts{}
}

func (m *machine) output(t *testing.T, line, as string) string {
	t.Helper()
	var output bytes.Buffer
	code, err := m.Run(within(t, 60*time.Second), helper.Command{Line: line, As: as, Stdout: &output, Stderr: &output})
	if err != nil || code != 0 {
		t.Errorf("%s: %d, %v: %s", line, code, err, output.String())
	}
	return strings.TrimSpace(output.String())
}

func (m *machine) testAccounts(t *testing.T, facts helper.Facts) {
	who := func(as string) string { return m.output(t, "whoami", as) }
	if got := strings.ToLower(who(protocol.AsUser)); !strings.HasSuffix(got, strings.ToLower(facts.User)) {
		t.Errorf("the user is %q, not %q", got, facts.User)
	}
	admin := who(protocol.AsAdmin)
	if testSystem == "linux" && admin != "root" {
		t.Errorf("the administrator is %q", admin)
	}
	if testSystem == "windows" {
		if output := m.output(t, "whoami /groups", protocol.AsAdmin); !strings.Contains(output, "S-1-16-12288") && !strings.Contains(output, "S-1-16-16384") {
			t.Errorf("%s is not elevated: %s", admin, output)
		}
	}
	content := []byte("hello")
	path, err := m.PutFile(t.Context(), reference("freshboot-"+rand.Text()[:8]+".txt", content), protocol.FolderDownloads, bytes.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(path, facts.Home) {
		t.Errorf("%s is not in %s", path, facts.Home)
	}
	// The person can change and delete it.
	m.output(t, onSystem("rm '"+path+"'", `del "`+path+`"`), protocol.AsUser)
	if err := m.GetFile(t.Context(), path, io.Discard); problem(err) != protocol.CodeNotFound {
		t.Errorf("%s is still there: %v", path, err)
	}
}

func (m *machine) testIdentity(t *testing.T) {
	name := func() string { return m.output(t, "hostname", protocol.AsUser) }
	before := time.Now()
	ahead := 20 * time.Minute
	started := time.Now()
	facts, err := m.Hello(within(t, 10*time.Second), helper.Identity{
		Name: "FB-7K2Q", TimeZone: "Asia/Kolkata", Time: before.Add(ahead), Seed: []byte(rand.Text() + rand.Text()),
	})
	took := time.Since(started)
	if err != nil {
		t.Fatalf("%+v, %v", facts, err)
	}
	t.Logf("a new identity in %v", took)
	if took > 300*time.Millisecond {
		t.Errorf("a new identity took %v", took)
	}
	clock := m.output(t, onSystem("date +%s", `powershell -NoProfile -Command "[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()"`), protocol.AsUser)
	if seconds, _ := strconv.ParseInt(clock, 10, 64); time.Unix(seconds, 0).Sub(before.Add(ahead)).Abs() > time.Minute {
		t.Errorf("the time is %s", clock)
	}
	if got := name(); !strings.EqualFold(got, "FB-7K2Q") {
		t.Errorf("the name is %q", got)
	}
	if got := m.output(t, onSystem("date +%z", "tzutil /g"), protocol.AsUser); got != onSystem("+0530", "India Standard Time") {
		t.Errorf("the time zone is %q", got)
	}
	if testSystem == "windows" {
		seen := m.output(t, `whoami & set COMPUTERNAME & powershell -NoProfile -Command "[Environment]::MachineName"`, protocol.AsUser)
		t.Logf("account, variable and name: %s", seen)
		if !strings.Contains(seen, "COMPUTERNAME=FB-7K2Q") {
			t.Error("commands get the old name in their variables")
		}
	}
	id := onSystem("cat /etc/machine-id", `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid`)
	first := m.output(t, id, protocol.AsUser)
	if _, err := m.Hello(within(t, 10*time.Second), helper.Identity{
		Name: "FB-9XYZ", TimeZone: "UTC", Time: before.Round(0).Add(time.Since(before)), Seed: []byte(rand.Text() + rand.Text()),
	}); err != nil {
		t.Fatal(err)
	}
	if second := m.output(t, id, protocol.AsUser); first == second {
		t.Errorf("two copies have the id %s", first)
	}
	if got := name(); !strings.EqualFold(got, "FB-9XYZ") {
		t.Errorf("the second name is %q", got)
	}
}

// testNoPort asks the system for every open port and looks for our program.
func (m *machine) testNoPort(t *testing.T) {
	all, err := m.Processes(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	ours := 0
	ports := strings.Split(m.output(t, onSystem("ss -Htuwxanp", "netstat -ano"), protocol.AsAdmin), "\n")
	for _, one := range all {
		if !strings.HasPrefix(one.Name, "freshboot-helpe") {
			continue
		}
		ours++
		for _, line := range ports {
			line = strings.TrimSpace(line)
			network := testSystem == "windows" || !strings.HasPrefix(line, "u_")
			if network && (strings.Contains(line, "pid="+strconv.Itoa(one.ID)+",") || strings.HasSuffix(line, " "+strconv.Itoa(one.ID))) {
				t.Errorf("%s has a port: %s", one.Name, line)
			}
		}
	}
	if ours < 2 || len(ports) < 2 {
		t.Errorf("saw %d of our processes and %d ports", ours, len(ports))
	}
}
