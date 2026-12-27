package netwall

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"

	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/link/ethernet"
	"gvisor.dev/gvisor/pkg/tcpip/network/arp"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/icmp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const guestMAC = tcpip.LinkAddress("\x52\x54\x00\x12\x34\x56")

var internet = protocol.NetworkPolicy{Mode: protocol.NetworkInternet}

// world is a wall with made up servers outside. Every dial is written down, so
// a test can prove that nothing was tried.
type world struct {
	*wall
	t       testing.TB
	mu      sync.Mutex
	servers map[netip.AddrPort]string // the address machines use, and the real one
	dials   []netip.AddrPort
}

func newWorld(t testing.TB) *world {
	w := &world{wall: newWall(), t: t, servers: map[netip.AddrPort]string{}}
	real := w.dial
	w.dial = func(ctx context.Context, network string, address netip.AddrPort) (net.Conn, error) {
		w.mu.Lock()
		w.dials = append(w.dials, address)
		to, ok := w.servers[address]
		w.mu.Unlock()
		if !ok {
			return nil, errors.New("no such server")
		}
		return real(ctx, network, netip.MustParseAddrPort(to))
	}
	w.resolvers = &resolvers{file: filepath.Join(t.TempDir(), "none"), at: time.Now().Add(time.Hour)}
	return w
}

func (w *world) dialed() []netip.AddrPort {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]netip.AddrPort(nil), w.dials...)
}

func (w *world) put(address, real string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.servers[netip.MustParseAddrPort(address)] = real
}

// tcp serves TCP connections behind an address.
func (w *world) tcp(address string, serve func(net.Conn)) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		w.t.Fatal(err)
	}
	w.t.Cleanup(func() { _ = listener.Close() })
	w.put(address, listener.Addr().String())
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close() //nolint:errcheck // test
				serve(conn)
			}()
		}
	}()
}

// udp answers packets behind an address.
func (w *world) udp(address string, answer func([]byte) []byte) {
	w.put(address, serveUDP(w.t, answer))
}

func serveUDP(t testing.TB, answer func([]byte) []byte) string {
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		b := make([]byte, 65535)
		for {
			n, from, err := conn.ReadFrom(b)
			if err != nil {
				return
			}
			if reply := answer(b[:n]); reply != nil {
				_, _ = conn.WriteTo(reply, from)
			}
		}
	}()
	return conn.LocalAddr().String()
}

// dns is the resolver of the host. lookup gives the addresses of a name.
func (w *world) dns(lookup func(name string) []string) {
	answer := func(b []byte) []byte { return dnsAnswer(w.t, b, lookup) }
	// Both need the same port, and a free one for UDP can be taken for TCP.
	var listener net.Listener
	for try := 0; listener == nil; try++ {
		address := serveUDP(w.t, answer)
		w.resolvers.list = []netip.AddrPort{netip.MustParseAddrPort(address)}
		var err error
		if listener, err = net.Listen("tcp", address); err != nil && try == 20 {
			w.t.Fatal(err)
		}
	}
	w.t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			if b, err := readDNSMessage(conn); err == nil {
				_ = writeDNSMessage(conn, answer(b))
			}
			_ = conn.Close()
		}
	}()
}

func dnsAnswer(t testing.TB, b []byte, lookup func(string) []string) []byte {
	var m dnsmessage.Message
	if err := m.Unpack(b); err != nil {
		t.Error(err)
		return nil
	}
	m.Response = true
	name := m.Questions[0].Name
	addrs := lookup(strings.TrimSuffix(name.String(), "."))
	if addrs == nil {
		m.RCode = dnsmessage.RCodeNameError
	}
	for _, text := range addrs {
		addr := netip.MustParseAddr(text)
		head := dnsmessage.ResourceHeader{Name: name, Class: dnsmessage.ClassINET, TTL: 1}
		var body dnsmessage.ResourceBody
		if addr.Is4() {
			body = &dnsmessage.AResource{A: addr.As4()}
		} else {
			body = &dnsmessage.AAAAResource{AAAA: addr.As16()}
		}
		m.Answers = append(m.Answers, dnsmessage.Resource{Header: head, Body: body})
	}
	out, err := m.Pack()
	if err != nil {
		t.Error(err)
	}
	return out
}

// journal keeps what the wall logged.
type journal struct {
	mu   sync.Mutex
	list []protocol.Connection
}

func (j *journal) add(c protocol.Connection) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.list = append(j.list, c)
}

func (j *journal) all() []protocol.Connection {
	j.mu.Lock()
	defer j.mu.Unlock()
	return append([]protocol.Connection(nil), j.list...)
}

// find waits for an entry.
func (j *journal) find(t testing.TB, what string, match func(protocol.Connection) bool) protocol.Connection {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		for _, c := range j.all() {
			if match(c) {
				return c
			}
		}
	}
	t.Fatalf("not in the log: %s\n%+v", what, j.all())
	return protocol.Connection{}
}

// guest is a machine made from a second network stack.
type guest struct {
	t       testing.TB
	link    Link
	journal *journal
	stack   *stack.Stack
	wire    net.Conn
	writeMu sync.Mutex
	// raw gets every frame, before the stack does.
	raw chan []byte
}

func socketPair(t testing.TB) (net.Conn, net.Conn) {
	path := filepath.Join(t.TempDir(), "s")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close() //nolint:errcheck // test
	a, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	b, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	return a, b
}

func (w *world) guest(policy protocol.NetworkPolicy) *guest {
	t := w.t
	wire, other := socketPair(t)
	g := &guest{t: t, journal: &journal{}, wire: wire, raw: make(chan []byte, 64)}
	link, err := w.Attach(other, policy, g.journal.add)
	if err != nil {
		t.Fatal(err)
	}
	g.link = link
	lower := channel.New(4096, maxFrameSize, guestMAC)
	lower.LinkEPCapabilities = stack.CapabilityResolutionRequired | stack.CapabilityRXChecksumOffload
	g.stack = stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, arp.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocolCUBIC, udp.NewProtocol, icmp.NewProtocol4},
	})
	if err := g.stack.CreateNIC(1, ethernet.New(lower)); err != nil {
		t.Fatal(err)
	}
	address := tcpip.ProtocolAddress{Protocol: ipv4.ProtocolNumber, AddressWithPrefix: netip.PrefixFrom(guestIP, innerNet.Bits())}
	if err := g.stack.AddProtocolAddress(1, address, stack.AddressProperties{}); err != nil {
		t.Fatal(err)
	}
	g.stack.SetRouteTable([]tcpip.Route{
		{Destination: innerNet, NIC: 1},
		{Destination: netip.MustParsePrefix("0.0.0.0/0"), Gateway: gatewayIP, NIC: 1},
	})
	receiveBuffer := tcpip.TCPReceiveBufferSizeRangeOption{Min: 4096, Default: 4 << 20, Max: 8 << 20}
	recovery := tcpip.TCPRecovery(0)
	g.stack.SetTransportProtocolOption(tcp.ProtocolNumber, &receiveBuffer)
	g.stack.SetTransportProtocolOption(tcp.ProtocolNumber, &recovery)

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for {
			packet := lower.ReadContext(ctx)
			if packet == nil {
				return
			}
			g.send(packet.ToView().AsSlice())
			packet.DecRef()
		}
	}()
	go func() {
		r := bufio.NewReaderSize(wire, 256<<10)
		for {
			f, err := readFrame(r)
			if err != nil {
				return
			}
			select {
			case g.raw <- append([]byte(nil), f.ethernet()...):
			default:
			}
			packet := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(f.ethernet())})
			lower.InjectInbound(0, packet)
			packet.DecRef()
			f.free()
		}
	}()
	t.Cleanup(func() {
		_ = link.Close()
		cancel()
		_ = wire.Close()
		g.stack.Destroy()
	})
	return g
}

// send puts a raw frame on the wire.
func (g *guest) send(b []byte) {
	f := newFrame(len(b))
	defer f.free()
	copy(f.ethernet(), b)
	g.writeMu.Lock()
	defer g.writeMu.Unlock()
	_, _ = g.wire.Write(f.stream())
}

// sendIP puts a packet from this machine on the wire.
func (g *guest) sendIP(protocol tcpip.TransportProtocolNumber, src, dst netip.Addr, payload []byte) {
	b := make([]byte, header.EthernetMinimumSize+header.IPv4MinimumSize+len(payload))
	header.Ethernet(b).Encode(&header.EthernetFields{SrcAddr: guestMAC, DstAddr: gatewayMAC, Type: header.IPv4ProtocolNumber})
	copy(b[header.EthernetMinimumSize+header.IPv4MinimumSize:], payload)
	putIPv4(b[header.EthernetMinimumSize:], protocol, src, dst)
	g.send(b)
}

// receive waits for a raw frame.
func (g *guest) receive(what string, match func([]byte) bool) []byte {
	g.t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case b := <-g.raw:
			if match(b) {
				return b
			}
		case <-timeout:
			g.t.Fatalf("did not get %s", what)
		}
	}
}

func full(address string) tcpip.FullAddress {
	a := netip.MustParseAddrPort(address)
	return tcpip.FullAddress{Addr: a.Addr(), Port: a.Port()}
}

func (g *guest) dialTCP(address string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := gonet.DialContextTCP(ctx, g.stack, full(address), ipv4.ProtocolNumber)
	if err != nil {
		return nil, err // not conn, it is a nil pointer
	}
	return conn, nil
}

func (g *guest) dialUDP(address string) net.Conn {
	g.t.Helper()
	remote := full(address)
	conn, err := gonet.DialUDP(g.stack, nil, &remote, ipv4.ProtocolNumber)
	if err != nil {
		g.t.Fatal(err)
	}
	return conn
}

// exchange sends a packet and waits for the answer.
func (g *guest) exchange(address string, message []byte) ([]byte, error) {
	g.t.Helper()
	conn := g.dialUDP(address)
	defer conn.Close() //nolint:errcheck // test
	if _, err := conn.Write(message); err != nil {
		return nil, err
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	b := make([]byte, 65535)
	n, err := conn.Read(b)
	return b[:n], err
}

func dnsQuestion(t testing.TB, name string, kind dnsmessage.Type) []byte {
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 77, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name + "."), Type: kind, Class: dnsmessage.ClassINET}},
	}
	b, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// lookup asks the gateway for a name.
func (g *guest) lookup(name string, kind dnsmessage.Type) (dnsmessage.RCode, []netip.Addr) {
	g.t.Helper()
	b, err := g.exchange(gatewayIP.String()+":53", dnsQuestion(g.t, name, kind))
	if err != nil {
		g.t.Fatalf("%s: %v", name, err)
	}
	return readAnswer(g.t, b)
}

func readAnswer(t testing.TB, b []byte) (dnsmessage.RCode, []netip.Addr) {
	t.Helper()
	var m dnsmessage.Message
	if err := m.Unpack(b); err != nil {
		t.Fatal(err)
	}
	if m.ID != 77 || !m.Response {
		t.Fatalf("not our answer: %+v", m.Header)
	}
	var addrs []netip.Addr
	for _, answer := range m.Answers {
		if a, ok := answer.Body.(*dnsmessage.AResource); ok {
			addrs = append(addrs, netip.AddrFrom4(a.A))
		}
	}
	return m.RCode, addrs
}

func hello200(conn net.Conn) { _, _ = io.WriteString(conn, "hello") }

func synFrom(from, to uint16) []byte {
	syn := make(header.TCP, header.TCPMinimumSize)
	syn.Encode(&header.TCPFields{SrcPort: from, DstPort: to, SeqNum: 1, DataOffset: header.TCPMinimumSize, Flags: header.TCPFlagSyn, WindowSize: 60000})
	return syn
}

func synTo(port uint16) []byte { return synFrom(4000, port) }

type countingListener struct {
	*gonet.TCPListener
	accepted atomic.Int32
}

func (g *guest) listen(port uint16) *countingListener {
	g.t.Helper()
	listener, err := gonet.ListenTCP(g.stack, tcpip.FullAddress{Port: port}, ipv4.ProtocolNumber)
	if err != nil {
		g.t.Fatal(err)
	}
	c := &countingListener{TCPListener: listener}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			c.accepted.Add(1)
			_ = conn.Close()
		}
	}()
	return c
}
