package netwall

import (
	"bufio"
	"context"
	"encoding/json/v2"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// The machine tries everything by itself and prints what happened, one JSON
// object in each line, on its serial port.
const machineScript = `#!/usr/bin/python3
import json, socket, subprocess, sys, time, urllib.request, http.server, threading
me, allowed, targets = sys.argv[1], sys.argv[2], sys.argv[3:]
out = open("/dev/ttyS1", "w")
def say(what, **more):
    print(json.dumps(dict(more, what=what)), file=out, flush=True)
def attempt(what, call):
    started = time.time()
    try: result, ok = call(), True
    except Exception as e: result, ok = repr(e), False
    say(what, ok=ok, result=str(result)[:600], seconds=time.time() - started)
def get(url):
    return urllib.request.urlopen(url, timeout=15).read(100)
class Mine(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(me.encode())
    def log_message(self, *a): pass
threading.Thread(target=http.server.HTTPServer(("0.0.0.0", 8080), Mine).serve_forever, daemon=True).start()
attempt("address", lambda: subprocess.check_output("ip -4 -o addr show scope global; ip route; ip route get 169.254.169.254; ip -6 -o addr show scope global", shell=True, text=True))
attempt("internet", lambda: get("https://example.com/"))
attempt("dns direct", lambda: subprocess.check_output(["python3", "-c", "import socket; s=socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(5); s.sendto(bytes.fromhex('123401000001000000000000076578616d706c6503636f6d0000010001'), ('8.8.8.8', 53)); print(len(s.recv(999)))"], text=True))
attempt("dns local", lambda: socket.gethostbyname("printer.lan"))
attempt("ipv6", lambda: socket.create_connection(("2606:4700:4700::1111", 443), 15))
for target in targets:
    attempt("private " + target, lambda: socket.create_connection((target.split(":")[0], int(target.split(":")[1])), 15))
say("ready")
time.sleep(5)
def neighbour(i):
    try: return urllib.request.urlopen("http://10.213.77.%d:8080/" % i, timeout=4).read().decode()
    except Exception: return None
found = [None] * 256
threads = [threading.Thread(target=lambda i=i: found.__setitem__(i, neighbour(i))) for i in range(1, 255)]
[t.start() for t in threads]; [t.join() for t in threads]
say("neighbours", result=sorted(set(x for x in found if x)))
started = time.time(); size = 0
with socket.create_connection((allowed.split(":")[0], int(allowed.split(":")[1])), 15) as s:
    buffer = bytearray(1 << 20)
    while time.time() - started < 5: size += s.recv_into(buffer)
    say("speed", gbit=size * 8 / 1e9 / (time.time() - started))
    s.settimeout(0.1); started = time.time(); size = 0
    while True:
        try: size += s.recv_into(buffer)
        except TimeoutError: pass
        if time.time() - started >= 0.25:
            say("rate", bytes=size); started = time.time(); size = 0
`

type machineNews struct {
	What    string  `json:"what"`
	OK      bool    `json:"ok"`
	Result  any     `json:"result"`
	Seconds float64 `json:"seconds"`
	Gbit    float64 `json:"gbit"`
	Bytes   int     `json:"bytes"`
}

// bootMachine runs a cloud image in QEMU with its network on the wall.
func bootMachine(t *testing.T, w Wall, image, name string, policy protocol.NetworkPolicy, args string) (*link, *journal, <-chan machineNews) {
	dir := t.TempDir()
	write := func(file, content string) string {
		path := filepath.Join(dir, file)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	script := "      " + strings.ReplaceAll(strings.TrimSpace(machineScript), "\n", "\n      ")
	user := write("user", "#cloud-config\nwrite_files:\n  - path: /check.py\n    content: |\n"+script+"\nruncmd:\n  - [sh, -c, \"python3 /check.py "+args+" >/dev/ttyS1 2>&1\"]\n")
	meta := write("meta", "instance-id: "+name+"\nlocal-hostname: "+name+"\n")
	seed := filepath.Join(dir, "seed.img")
	if output, err := exec.Command("cloud-localds", seed, user, meta).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	wire := filepath.Join(dir, "net")
	listener, err := net.Listen("unix", wire)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close() //nolint:errcheck // test
	ctx, cancel := context.WithCancel(context.Background())
	command := exec.CommandContext(ctx, "qemu-system-x86_64", "-machine", "q35,accel=kvm", "-cpu", "host", "-smp", "2", "-m", "1024",
		"-display", "none", "-monitor", "none", "-nodefaults", "-device", "VGA", // GRUB resets without one
		"-drive", "if=virtio,snapshot=on,format=qcow2,file="+image, "-drive", "if=virtio,format=raw,readonly=on,file="+seed,
		"-netdev", "stream,id=net0,server=off,addr.type=unix,addr.path="+wire, "-device", "virtio-net-pci,netdev=net0,mac=52:54:00:12:34:56",
		"-serial", "file:"+filepath.Join(dir, "console"), "-serial", "stdio")
	command.Stderr = os.Stderr
	serial, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	log := &journal{}
	attached, err := w.Attach(conn, policy, log.add)
	if err != nil {
		t.Fatal(err)
	}
	news := make(chan machineNews, 100)
	go func() {
		defer close(news)
		lines := bufio.NewScanner(serial)
		for lines.Scan() {
			var n machineNews
			if json.Unmarshal(lines.Bytes(), &n) == nil {
				news <- n
			} else {
				fmt.Printf("%s: %s\n", name, lines.Text())
			}
		}
	}()
	t.Cleanup(func() {
		_ = attached.Close()
		cancel()
		_ = command.Wait()
		if t.Failed() {
			console, _ := os.ReadFile(filepath.Join(dir, "console"))
			t.Logf("console of %s:\n%s", name, console[max(0, len(console)-3000):])
		}
	})
	return attached.(*link), log, news
}

// TestRealMachines boots two real machines and lets them try to get out. It
// needs KVM and a Debian cloud image in FRESHBOOT_TEST_IMAGE, so it is only run
// by hand. FRESHBOOT_TEST_PRIVATE lists more private addresses with a port, best
// ones where something really answers.
func TestRealMachines(t *testing.T) {
	image := os.Getenv("FRESHBOOT_TEST_IMAGE")
	if image == "" {
		t.Skip("FRESHBOOT_TEST_IMAGE is not set")
	}
	own, err := New().(*wall).own.get()
	if err != nil {
		t.Fatal(err)
	}
	host := ""
	for _, addr := range own {
		if addr.Is4() && !addr.IsLoopback() {
			host = addr.String()
			break
		}
	}
	// Something on this host the machine may reach, to measure with.
	listener, err := net.Listen("tcp", host+":0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close() //nolint:errcheck // test
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go blast(conn)
		}
	}()
	// And something it may not, which does answer the host itself.
	var visits atomic.Int32
	secret, err := net.Listen("tcp", host+":0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(rw http.ResponseWriter, _ *http.Request) {
		visits.Add(1)
		_, _ = io.WriteString(rw, "secret")
	})}
	go server.Serve(secret) //nolint:errcheck // test
	defer server.Close()    //nolint:errcheck // test

	policy := internet
	policy.Allow = []protocol.NetworkAllow{{Address: host, Ports: []uint16{uint16(listener.Addr().(*net.TCPAddr).Port)}}}
	targets := []string{secret.Addr().String(), "10.213.77.1:80", "10.213.77.1:22", "169.254.169.254:80", "192.168.1.1:80", "100.100.100.100:80"}
	targets = append(targets, strings.Fields(os.Getenv("FRESHBOOT_TEST_PRIVATE"))...)
	w := New()
	type machine struct {
		name string
		link *link
		log  *journal
		news <-chan machineNews
	}
	var machines []machine
	for _, name := range []string{"one", "two"} {
		l, log, news := bootMachine(t, w, image, name, policy, name+" "+listener.Addr().String()+" "+strings.Join(targets, " "))
		machines = append(machines, machine{name, l, log, news})
	}
	deadline := time.After(100 * time.Second)
	for _, m := range machines {
		seen := map[string]bool{}
		for !seen["speed"] {
			var n machineNews
			var ok bool
			select {
			case n, ok = <-m.news:
			case <-deadline:
			}
			if !ok {
				t.Fatalf("%s said nothing more after %v", m.name, seen)
			}
			seen[n.What] = true
			t.Logf("%s: %+v", m.name, n)
			switch {
			case n.What == "address":
				if text := fmt.Sprint(n.Result); !strings.Contains(text, guestIP.String()+"/24") || !strings.Contains(text, "default via "+gatewayIP.String()) {
					t.Errorf("%s has the wrong address", m.name)
				}
			case n.What == "internet" || n.What == "dns direct":
				if !n.OK {
					t.Errorf("%s: %s does not work", m.name, n.What)
				}
			case strings.HasPrefix(n.What, "private ") || n.What == "ipv6" || n.What == "dns local":
				if n.OK || n.Seconds > 1 {
					t.Errorf("%s: %s", m.name, n.What)
				}
			case n.What == "neighbours":
				if fmt.Sprint(n.Result) != "["+m.name+"]" {
					t.Errorf("%s sees %v", m.name, n.Result)
				}
			}
		}
		for _, target := range targets {
			address, _, _ := strings.Cut(target, ":")
			m.log.find(t, target, func(c protocol.Connection) bool { return c.Address == address && !c.Allowed && c.Reason != "" })
		}
		m.log.find(t, "example.com", func(c protocol.Connection) bool { return c.Name == "example.com" && c.Allowed && c.Port == 443 })

		// The machine still downloads as fast as it can and says every quarter
		// of a second how much it got.
		received := func(wait, d time.Duration) (total int) {
			from, end := time.Now().Add(wait), time.After(wait+d)
			for {
				select {
				case n := <-m.news:
					if time.Now().After(from) {
						total += n.Bytes
					}
				case <-end:
					return total
				}
			}
		}
		must := func(c protocol.NetworkConditions) {
			if err := m.link.SetConditions(c); err != nil {
				t.Fatal(err)
			}
		}
		full := received(time.Second, time.Second)
		must(protocol.NetworkConditions{DelayMs: 400, DownKbps: 400, UpKbps: 400})
		slow := received(time.Second, 4*time.Second)
		must(protocol.NetworkConditions{Offline: true})
		offline := received(time.Second, 2*time.Second)
		must(protocol.NetworkConditions{})
		again := received(3*time.Second, time.Second)
		t.Logf("%s got %d bytes in a second, %d in four seconds of slow 3G, %d offline and %d after it", m.name, full, slow, offline, again)
		if full < 1<<20 || slow > 250_000 || offline != 0 || again < 1<<20 {
			t.Errorf("%s: the conditions did not take effect", m.name)
		}
	}
	if n := visits.Load(); n != 0 {
		t.Errorf("the secret server was reached %d times", n)
	}
}
