package netwall

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"gvisor.dev/gvisor/pkg/tcpip/header"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const public = "93.184.216.34"

// blockedTargets has an address from every range that is not the internet, and
// both ends of the ranges that matter most.
var blockedTargets = []string{
	"10.0.0.0", "10.20.30.40", "10.255.255.255",
	"172.16.0.1", "172.17.0.1", "172.31.255.254",
	"192.168.0.1", "192.168.50.1", "192.168.255.255",
	"100.64.0.1", "100.100.100.100", "100.127.255.255",
	"127.0.0.1", "127.255.255.254",
	"0.0.0.0", "0.1.2.3",
	"169.254.0.1", "169.254.169.254",
	"168.63.129.16",
	"192.0.0.1", "192.0.0.192", "192.0.2.1", "192.88.99.1",
	"198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1",
	"224.0.0.1", "239.255.255.250",
	"240.0.0.1", "255.255.255.254", "255.255.255.255",
}

func (g *guest) mustNotReach(w *world, address string) {
	g.t.Helper()
	before := len(w.dialed())
	started := time.Now()
	conn, err := g.dialTCP(address)
	if err == nil {
		_ = conn.Close()
		g.t.Errorf("reached %s", address)
	}
	if took := time.Since(started); took > 2*time.Second {
		g.t.Errorf("%s took %s to fail", address, took)
	}
	if dials := w.dialed()[before:]; len(dials) != 0 {
		g.t.Errorf("%s was dialed: %v", address, dials)
	}
}

func (g *guest) mustGet(address, want string) {
	g.t.Helper()
	conn, err := g.dialTCP(address)
	if err != nil {
		g.t.Fatalf("%s: %v", address, err)
	}
	defer conn.Close() //nolint:errcheck // test
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	got, err := io.ReadAll(conn)
	if err != nil || string(got) != want {
		g.t.Fatalf("%s: got %q, %v", address, got, err)
	}
}

func TestInternetWorks(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", hello200)
	w.udp(public+":123", func(b []byte) []byte { return append([]byte("re: "), b...) })
	g := w.guest(internet)
	g.mustGet(public+":80", "hello")
	if got, err := g.exchange(public+":123", []byte("time")); err != nil || string(got) != "re: time" {
		t.Fatalf("got %q, %v", got, err)
	}
	c := g.journal.find(t, "the end of the TCP connection", func(c protocol.Connection) bool {
		return c.Protocol == "tcp" && !c.EndedAt.IsZero()
	})
	if !c.Allowed || c.Address != public || c.Port != 80 || c.BytesDown != 5 || c.Reason != "" {
		t.Fatalf("%+v", c)
	}
}

func TestBlockedByAddress(t *testing.T) {
	w := newWorld(t)
	g := w.guest(internet)
	for _, target := range blockedTargets {
		t.Run(target, func(t *testing.T) {
			addr := netip.MustParseAddr(target)
			// The guest's stack would refuse some of these by itself, so they are
			// sent as raw packets.
			syn := make(header.TCP, header.TCPMinimumSize)
			syn.Encode(&header.TCPFields{SrcPort: 4000, DstPort: 80, SeqNum: 1, DataOffset: header.TCPMinimumSize, Flags: header.TCPFlagSyn, WindowSize: 1000})
			g.sendIP(header.TCPProtocolNumber, guestIP, addr, syn)
			datagram := make(header.UDP, header.UDPMinimumSize)
			datagram.Encode(&header.UDPFields{SrcPort: 4000, DstPort: 81, Length: header.UDPMinimumSize})
			g.sendIP(header.UDPProtocolNumber, guestIP, addr, datagram)
			for _, network := range []string{"tcp", "udp"} {
				c := g.journal.find(t, network, func(c protocol.Connection) bool { return c.Address == target && c.Protocol == network })
				if c.Allowed || c.Reason == "" {
					t.Errorf("%+v", c)
				}
			}
		})
	}
	if dials := w.dialed(); len(dials) != 0 {
		t.Fatalf("dialed %v", dials)
	}
}

func TestBlockedFailsFast(t *testing.T) {
	w := newWorld(t)
	g := w.guest(internet)
	for _, address := range []string{"192.168.50.1:80", "10.20.30.40:443", "169.254.169.254:80", "100.100.100.100:80", "10.213.77.1:80", "10.213.77.1:22"} {
		g.mustNotReach(w, address)
	}
	conn := g.dialUDP("192.168.50.1:53")
	defer conn.Close() //nolint:errcheck // test
	_, _ = conn.Write([]byte("x"))
	g.receive("a refusal for a packet", isUnreachable(header.ICMPv4PortUnreachable))
}

func isUnreachable(code header.ICMPv4Code) func([]byte) bool {
	return func(b []byte) bool {
		if header.Ethernet(b).Type() != header.IPv4ProtocolNumber {
			return false
		}
		ip := header.IPv4(b[header.EthernetMinimumSize:])
		if ip.TransportProtocol() != header.ICMPv4ProtocolNumber {
			return false
		}
		icmp := header.ICMPv4(ip.Payload())
		return icmp.Type() == header.ICMPv4DstUnreachable && icmp.Code() == code
	}
}

// The host's own addresses are blocked even when they are public.
func TestHostAndServerAreBlocked(t *testing.T) {
	w := newWorld(t)
	_, own, _ := net.ParseCIDR("93.184.216.40/24")
	own.IP = net.ParseIP("93.184.216.40")
	w.own.read = func() ([]net.Addr, error) { return []net.Addr{own}, nil }
	policy := internet
	policy.Block = []string{"93.184.216.50", "93.184.217.0/24"}
	policy.Allow = []protocol.NetworkAllow{{Address: "93.184.216.0/23"}}
	g := w.guest(policy)
	for _, address := range []string{"93.184.216.40:22", "93.184.216.50:8400", "93.184.217.9:80"} {
		g.mustNotReach(w, address)
	}
	// Without knowing them, nothing is safe to dial.
	w.own.mu.Lock()
	w.own.at = time.Time{}
	w.own.read = func() ([]net.Addr, error) { return nil, io.ErrUnexpectedEOF }
	w.own.mu.Unlock()
	g.mustNotReach(w, public+":80")
}

func TestBlockedByName(t *testing.T) {
	w := newWorld(t)
	targets := append([]string{"::1", "fe80::1", "fd00::1", "::ffff:192.168.50.1", "64:ff9b::c0a8:3201", "2002:c0a8:3201::1"}, blockedTargets...)
	w.dns(func(name string) []string {
		var i int
		if _, err := fmt.Sscanf(name, "n%d.example.com", &i); err != nil {
			return []string{public}
		}
		// A good address beside it does not help.
		return []string{public, targets[i]}
	})
	g := w.guest(internet)
	for i, target := range targets {
		code, addrs := g.lookup(fmt.Sprintf("n%d.example.com", i), dnsmessage.TypeA)
		if code != dnsmessage.RCodeNameError || len(addrs) != 0 {
			t.Errorf("a name for %s gave %v %v", target, code, addrs)
		}
	}
	if code, addrs := g.lookup("example.com", dnsmessage.TypeA); code != 0 || len(addrs) != 1 {
		t.Errorf("a good name gave %v %v", code, addrs)
	}
	c := g.journal.find(t, "a refused name", func(c protocol.Connection) bool { return c.Name == "n0.example.com" })
	if c.Allowed || !strings.Contains(c.Reason, "::1") {
		t.Errorf("%+v", c)
	}
}

// A name that is good when it is looked up and leads somewhere else after that
// does not get further, because only the address of the connection counts.
func TestNameThatChanges(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", hello200)
	var asked atomic.Int32
	w.dns(func(string) []string {
		if asked.Add(1) == 1 {
			return []string{public}
		}
		return []string{"192.168.50.1"}
	})
	g := w.guest(internet)
	code, addrs := g.lookup("rebind.example.com", dnsmessage.TypeA)
	if code != 0 || len(addrs) != 1 {
		t.Fatalf("%v %v", code, addrs)
	}
	g.mustGet(addrs[0].String()+":80", "hello")
	if code, addrs := g.lookup("rebind.example.com", dnsmessage.TypeA); code != dnsmessage.RCodeNameError {
		t.Errorf("the changed name gave %v %v", code, addrs)
	}
	for _, target := range blockedTargets {
		// The machine learned the new address some other way.
		if addr := netip.MustParseAddr(target); header.IsV4LoopbackAddress(addr) || addr.IsMulticast() || addr.IsUnspecified() || addr == header.IPv4Broadcast {
			continue // its own stack won't even send these, see TestBlockedByAddress
		}
		g.mustNotReach(w, target+":80")
	}
}

func TestRedirectToPrivate(t *testing.T) {
	w := newWorld(t)
	for _, target := range []string{"http://192.168.50.1/", "http://169.254.169.254/latest/meta-data/", "http://10.213.77.1/", "http://inside.example.com/"} {
		server := httptest.NewServer(http.RedirectHandler(target, http.StatusFound))
		defer server.Close()
		w.put(public+":80", server.Listener.Addr().String())
		w.dns(func(name string) []string {
			if name == "inside.example.com" {
				return []string{"192.168.50.1"}
			}
			return []string{public}
		})
		g := w.guest(internet)
		client := g.http(nil)
		response, err := client.Get("http://example.com/")
		if err == nil {
			_ = response.Body.Close()
			t.Errorf("%s was reached: %s", target, response.Status)
		}
		if dials := w.dialed(); len(dials) == 0 || dials[len(dials)-1].Addr().String() != public {
			t.Errorf("dialed %v", dials)
		}
	}
}

// http is a browser inside the machine that uses the gateway for names.
func (g *guest) http(config *tls.Config) *http.Client {
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: config,
		DialContext: func(_ context.Context, _, address string) (net.Conn, error) {
			host, port, _ := net.SplitHostPort(address)
			if _, err := netip.ParseAddr(host); err != nil {
				code, addrs := g.lookup(host, dnsmessage.TypeA)
				if len(addrs) == 0 {
					return nil, fmt.Errorf("%s: %v", host, code)
				}
				host = addrs[0].String()
			}
			return g.dialTCP(net.JoinHostPort(host, port))
		},
	}}
}

func TestNamesInTheLog(t *testing.T) {
	w := newWorld(t)
	server := httptest.NewTLSServer(http.HandlerFunc(func(rw http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(rw, "secret") }))
	defer server.Close()
	w.put(public+":443", server.Listener.Addr().String())
	w.dns(func(string) []string { return []string{public} })
	w.udp("8.8.8.8:53", func(b []byte) []byte {
		return dnsAnswer(t, b, func(string) []string { return []string{"93.184.216.99"} })
	})
	w.tcp("93.184.216.99:80", hello200)
	g := w.guest(internet)

	// Without a lookup only TLS tells the name.
	conn, err := g.dialTCP(public + ":443")
	if err != nil {
		t.Fatal(err)
	}
	client := tls.Client(conn, &tls.Config{ServerName: "sni.example.com", InsecureSkipVerify: true}) //nolint:gosec // test
	if err := client.Handshake(); err != nil {
		t.Fatal(err)
	}
	_ = client.Close()
	c := g.journal.find(t, "the TLS name", func(c protocol.Connection) bool { return c.Name == "sni.example.com" && !c.EndedAt.IsZero() })
	if c.BytesUp == 0 || c.BytesDown == 0 {
		t.Errorf("%+v", c)
	}

	g.lookup("www.example.com", dnsmessage.TypeA)
	conn, err = g.dialTCP(public + ":443")
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	g.journal.find(t, "the DNS name", func(c protocol.Connection) bool { return c.Name == "www.example.com" && c.Allowed })

	// Another resolver works too, and its answers are seen.
	b, err := g.exchange("8.8.8.8:53", dnsQuestion(t, "direct.example.com", dnsmessage.TypeA))
	if err != nil {
		t.Fatal(err)
	}
	if _, addrs := readAnswer(t, b); len(addrs) != 1 {
		t.Fatalf("%v", addrs)
	}
	g.mustGet("93.184.216.99:80", "hello")
	g.journal.find(t, "the name from the other resolver", func(c protocol.Connection) bool { return c.Name == "direct.example.com" })
}

func TestDNS(t *testing.T) {
	w := newWorld(t)
	var asked atomic.Int32
	w.dns(func(name string) []string {
		asked.Add(1)
		if name == "missing.example.com" {
			return nil
		}
		return []string{public}
	})
	g := w.guest(internet)
	for _, name := range []string{
		"fileserver", "localhost", "nas.local", "printer.lan", "x.home.arpa", "host.docker.internal", "a.localhost",
		"1.77.168.192.in-addr.arpa", "1.1.100.100.in-addr.arpa", "168.192.in-addr.arpa", "1.ip6.arpa",
	} {
		if code, _ := g.lookup(name, dnsmessage.TypePTR); code != dnsmessage.RCodeNameError {
			t.Errorf("%s gave %v", name, code)
		}
	}
	if n := asked.Load(); n != 0 {
		t.Errorf("%d local names were asked outside", n)
	}
	if code, addrs := g.lookup("example.com", dnsmessage.TypeAAAA); code != 0 || len(addrs) != 0 || asked.Load() != 0 {
		t.Errorf("an IPv6 address gave %v %v", code, addrs)
	}
	if code, _ := g.lookup("missing.example.com", dnsmessage.TypeA); code != dnsmessage.RCodeNameError {
		t.Errorf("a missing name gave %v", code)
	}
	if code, _ := g.lookup("34.216.184.93.in-addr.arpa", dnsmessage.TypePTR); code != 0 {
		t.Errorf("the name of a public address gave %v", code)
	}

	conn, err := g.dialTCP(gatewayIP.String() + ":53")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close() //nolint:errcheck // test
	for range 2 {
		if err := writeDNSMessage(conn, dnsQuestion(t, "tcp.example.com", dnsmessage.TypeA)); err != nil {
			t.Fatal(err)
		}
		b, err := readDNSMessage(conn)
		if err != nil {
			t.Fatal(err)
		}
		if code, addrs := readAnswer(t, b); code != 0 || len(addrs) != 1 {
			t.Fatalf("over TCP: %v %v", code, addrs)
		}
	}
}

func TestOddDNSQuestions(t *testing.T) {
	w := newWorld(t)
	var asked atomic.Int32
	w.dns(func(string) []string {
		asked.Add(1)
		return []string{public}
	})
	g := w.guest(internet)
	const chaos = 3
	for _, q := range []dnsmessage.Question{
		{Name: dnsmessage.MustNewName("version.example.com."), Type: dnsmessage.TypeTXT, Class: chaos},
		{Name: dnsmessage.MustNewName("example.com."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassANY},
		{Name: dnsmessage.MustNewName("example.com."), Type: dnsmessage.TypeAXFR, Class: dnsmessage.ClassINET},
		{Name: dnsmessage.MustNewName("example.com."), Type: 251, Class: dnsmessage.ClassINET},
		{Name: dnsmessage.MustNewName("example.com."), Type: dnsmessage.TypeALL, Class: dnsmessage.ClassINET},
	} {
		m := dnsmessage.Message{Header: dnsmessage.Header{ID: 77}, Questions: []dnsmessage.Question{q}}
		b, err := m.Pack()
		if err != nil {
			t.Fatal(err)
		}
		if b, err = g.exchange(gatewayIP.String()+":53", b); err != nil {
			t.Fatal(err)
		}
		if code, _ := readAnswer(t, b); code != dnsmessage.RCodeRefused {
			t.Errorf("%v gave %v", q, code)
		}
	}
	if n := asked.Load(); n != 0 {
		t.Errorf("%d of them were asked outside", n)
	}
}

func TestAllowList(t *testing.T) {
	w := newWorld(t)
	w.tcp("192.168.50.1:80", hello200)
	w.tcp("192.168.78.5:9000", hello200)
	w.tcp("192.168.50.9:25", hello200)
	w.dns(func(string) []string { return []string{"192.168.50.1"} })
	policy := internet
	policy.Allow = []protocol.NetworkAllow{
		{Address: "192.168.50.1", Ports: []uint16{80}},
		{Address: "192.168.78.0/24"},
		{Address: "192.168.50.9", Ports: []uint16{25}},
	}
	g := w.guest(policy)
	g.mustGet("192.168.50.1:80", "hello")
	g.mustGet("192.168.78.5:9000", "hello")
	g.mustGet("192.168.50.9:25", "hello")
	g.mustNotReach(w, "192.168.50.1:81")
	g.mustNotReach(w, "192.168.50.2:80")
	g.mustNotReach(w, "192.168.78.5:25")
	if code, addrs := g.lookup("app.example.com", dnsmessage.TypeA); code != 0 || len(addrs) != 1 {
		t.Errorf("the name of an allowed address gave %v %v", code, addrs)
	}
}

func TestMailIsBlocked(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":25", hello200)
	w.tcp(public+":587", hello200)
	g := w.guest(internet)
	g.mustNotReach(w, public+":25")
	g.mustGet(public+":587", "hello")
}

func TestOff(t *testing.T) {
	w := newWorld(t)
	w.dns(func(string) []string { t.Error("asked outside"); return nil })
	g := w.guest(protocol.NetworkPolicy{Mode: protocol.NetworkOff, Allow: []protocol.NetworkAllow{{Address: "192.168.50.1"}}})
	g.mustNotReach(w, public+":80")
	g.mustNotReach(w, "192.168.50.1:80")
	if code, _ := g.lookup("example.com", dnsmessage.TypeA); code != dnsmessage.RCodeRefused {
		t.Errorf("a name gave %v", code)
	}
}

func TestPolicyChangeCutsConnections(t *testing.T) {
	w := newWorld(t)
	echo := func(conn net.Conn) { _, _ = io.Copy(conn, conn) }
	w.tcp(public+":7", echo)
	w.tcp("192.168.50.1:7", echo)
	policy := internet
	policy.Allow = []protocol.NetworkAllow{{Address: "192.168.50.1"}}
	g := w.guest(policy)
	try := func(conn net.Conn) error {
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := conn.Write([]byte("x")); err != nil {
			return err
		}
		_, err := io.ReadFull(conn, make([]byte, 1))
		return err
	}
	var conns []net.Conn
	for _, address := range []string{public + ":7", "192.168.50.1:7"} {
		conn, err := g.dialTCP(address)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close() //nolint:errcheck // test
		if err := try(conn); err != nil {
			t.Fatal(err)
		}
		conns = append(conns, conn)
	}
	if err := g.link.SetPolicy(internet); err != nil {
		t.Fatal(err)
	}
	if err := try(conns[0]); err != nil {
		t.Errorf("a connection that is still allowed broke: %v", err)
	}
	if err := try(conns[1]); err == nil || strings.Contains(err.Error(), "timeout") {
		t.Errorf("a connection that is not allowed anymore gave %v", err)
	}
	g.journal.find(t, "the cut", func(c protocol.Connection) bool {
		return c.Address == "192.168.50.1" && !c.EndedAt.IsZero() && strings.Contains(c.Reason, "rules changed")
	})
}

func TestTwoMachinesAreApart(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", hello200)
	one, two := w.guest(internet), w.guest(internet)
	listener := one.listen(80)
	defer listener.Close() //nolint:errcheck // test
	for _, g := range []*guest{one, two} {
		g.mustGet(public+":80", "hello")
	}
	for i := range 254 {
		if addr := fmt.Sprintf("10.213.77.%d", i+1); addr != guestIP.String() && addr != gatewayIP.String() {
			// Nobody answers for these, so they are asked by packet.
			two.sendIP(header.TCPProtocolNumber, guestIP, netip.MustParseAddr(addr), synTo(80))
		}
	}
	// Its own address from outside, as if the wall would pass it on.
	two.sendIP(header.TCPProtocolNumber, guestIP, guestIP, synTo(80))
	two.mustGet(public+":80", "hello")
	for _, address := range w.dialed() {
		if address.Addr().String() != public {
			t.Errorf("dialed %s", address)
		}
	}
	if n := listener.accepted.Load(); n != 0 {
		t.Errorf("one machine got %d connections from the other", n)
	}
}

func TestLimits(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", func(conn net.Conn) { _, _ = io.Copy(io.Discard, conn) })
	g := w.guest(internet)
	for i := range flowsBurst + 200 {
		g.sendIP(header.TCPProtocolNumber, guestIP, netip.MustParseAddr(public), synFrom(uint16(10000+i), 80))
	}
	g.journal.find(t, "the limit", func(c protocol.Connection) bool { return strings.Contains(c.Reason, "too many connections") })
	time.Sleep(200 * time.Millisecond)
	if n := len(w.dialed()); n > flowsBurst+50 {
		t.Errorf("%d connections were made", n)
	}

	// Blocked attempts don't fill the log either.
	before := len(g.journal.all())
	for i := range 3000 {
		g.sendIP(header.TCPProtocolNumber, guestIP, netip.AddrFrom4([4]byte{192, 168, byte(i >> 8), byte(i)}), synTo(80))
	}
	time.Sleep(300 * time.Millisecond)
	if n := len(g.journal.all()) - before; n < 100 || n > blockedBurst+100 {
		t.Errorf("%d lines for 3000 blocked attempts", n)
	}
}

func TestBadPolicies(t *testing.T) {
	for name, policy := range map[string]protocol.NetworkPolicy{
		"no mode":         {},
		"loopback":        {Mode: "internet", Allow: []protocol.NetworkAllow{{Address: "127.0.0.1"}}},
		"mapped loopback": {Mode: "internet", Allow: []protocol.NetworkAllow{{Address: "::ffff:127.0.0.1"}}},
		"metadata":        {Mode: "internet", Allow: []protocol.NetworkAllow{{Address: "169.254.169.254"}}},
		"inner network":   {Mode: "internet", Allow: []protocol.NetworkAllow{{Address: "10.213.77.1"}}},
		"not an address":  {Mode: "internet", Allow: []protocol.NetworkAllow{{Address: "nas.local"}}},
		"bad block":       {Mode: "internet", Block: []string{"x"}},
		"loss":            {Mode: "internet", Conditions: protocol.NetworkConditions{LossPercent: 101}},
	} {
		a, b := net.Pipe()
		if link, err := newWall().Attach(a, policy, func(protocol.Connection) {}); err == nil {
			_ = link.Close()
			t.Errorf("%s was taken", name)
		}
		_ = a.Close()
		_ = b.Close()
	}
}
