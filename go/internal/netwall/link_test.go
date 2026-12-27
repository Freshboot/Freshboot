package netwall

import (
	"bytes"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"runtime"
	"strings"
	"testing"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip/checksum"
	"gvisor.dev/gvisor/pkg/tcpip/header"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func dhcpQuery(kind byte, options ...byte) []byte {
	b := make([]byte, dhcpFixedSize)
	b[0], b[1], b[2] = 1, 1, 6
	copy(b[4:], "\x01\x02\x03\x04")
	copy(b[28:], guestMAC)
	binary.BigEndian.PutUint32(b[236:], dhcpCookie)
	b = append(b, dhcpOptPad, dhcpOptMessageType, 1, kind)
	b = append(b, options...)
	return append(b, dhcpOptEnd)
}

// dhcp asks on the wire, the way a system does while it starts.
func (g *guest) dhcp(query []byte) (header.IPv4, []byte) {
	g.t.Helper()
	datagram := make(header.UDP, header.UDPMinimumSize+len(query))
	datagram.Encode(&header.UDPFields{SrcPort: dhcpClientPort, DstPort: dhcpServerPort, Length: uint16(len(datagram))})
	copy(datagram.Payload(), query)
	g.sendIP(header.UDPProtocolNumber, header.IPv4Any, header.IPv4Broadcast, datagram)
	b := g.receive("an answer to DHCP", func(b []byte) bool {
		ip := header.IPv4(b[header.EthernetMinimumSize:])
		return header.Ethernet(b).Type() == header.IPv4ProtocolNumber && ip.TransportProtocol() == header.UDPProtocolNumber &&
			header.UDP(ip.Payload()).DestinationPort() == dhcpClientPort
	})
	ip := header.IPv4(b[header.EthernetMinimumSize:])
	udp := header.UDP(ip.Payload())
	if !ip.IsChecksumValid() || !udp.IsChecksumValid(ip.SourceAddress(), ip.DestinationAddress(), checksum.Checksum(udp.Payload(), 0)) {
		g.t.Error("wrong checksum")
	}
	return ip, udp.Payload()
}

func dhcpOption(b []byte, code byte) []byte {
	for b = b[dhcpFixedSize:]; len(b) > 1 && b[0] != dhcpOptEnd; b = b[2+b[1]:] {
		if b[0] == code {
			return b[2 : 2+b[1]]
		}
	}
	return nil
}

func TestDHCP(t *testing.T) {
	g := newWorld(t).guest(internet)
	ip, offer := g.dhcp(dhcpQuery(dhcpDiscover))
	if ip.DestinationAddress() != guestIP || !bytes.Equal(offer[16:20], guestIP.AsSlice()) || dhcpOption(offer, dhcpOptMessageType)[0] != dhcpOffer {
		t.Fatalf("offer: %x", offer)
	}
	request := append([]byte{dhcpOptRequestedIP, 4}, guestIP.AsSlice()...)
	request = append(append(request, dhcpOptServerID, 4), gatewayIP.AsSlice()...)
	_, ack := g.dhcp(dhcpQuery(dhcpRequest, request...))
	if dhcpOption(ack, dhcpOptMessageType)[0] != dhcpAck {
		t.Fatalf("ack: %x", ack)
	}
	for code, want := range map[byte][]byte{
		dhcpOptSubnetMask: {255, 255, 255, 0},
		dhcpOptRouter:     gatewayIP.AsSlice(),
		dhcpOptDNS:        gatewayIP.AsSlice(),
		dhcpOptLease:      {255, 255, 255, 255},
	} {
		if got := dhcpOption(ack, code); !bytes.Equal(got, want) {
			t.Errorf("option %d is %v", code, got)
		}
	}
	// A machine that remembers an address from another network gets a no.
	ip, nak := g.dhcp(dhcpQuery(dhcpRequest, dhcpOptRequestedIP, 4, 192, 168, 1, 5))
	if dhcpOption(nak, dhcpOptMessageType)[0] != dhcpNak || ip.DestinationAddress() != header.IPv4Broadcast {
		t.Errorf("nak: %x", nak)
	}
	if answerDHCP(dhcpMessage{kind: dhcpRequest, server: netip.MustParseAddr("192.168.1.1")}) != nil {
		t.Error("answered for another server")
	}
}

// A copy wakes up in the middle of connections nobody else knows about.
func TestOldConnectionsAreReset(t *testing.T) {
	g := newWorld(t).guest(internet)
	old := make(header.TCP, header.TCPMinimumSize+4)
	old.Encode(&header.TCPFields{SrcPort: 5555, DstPort: 443, SeqNum: 1000, AckNum: 2000, DataOffset: header.TCPMinimumSize, Flags: header.TCPFlagAck | header.TCPFlagPsh, WindowSize: 1000})
	started := time.Now()
	g.sendIP(header.TCPProtocolNumber, guestIP, netip.MustParseAddr(public), old)
	b := g.receive("a reset", func(b []byte) bool {
		ip := header.IPv4(b[header.EthernetMinimumSize:])
		return header.Ethernet(b).Type() == header.IPv4ProtocolNumber && ip.TransportProtocol() == header.TCPProtocolNumber
	})
	reply := header.TCP(header.IPv4(b[header.EthernetMinimumSize:]).Payload())
	if !reply.Flags().Contains(header.TCPFlagRst) || reply.SequenceNumber() != 2000 {
		t.Errorf("got %v with number %d", reply.Flags(), reply.SequenceNumber())
	}
	if took := time.Since(started); took > 200*time.Millisecond {
		t.Errorf("took %s", took)
	}
}

func TestPing(t *testing.T) {
	g := newWorld(t).guest(internet)
	for _, target := range []string{"8.8.8.8", "192.168.50.1", gatewayIP.String()} {
		echo := make(header.ICMPv4, header.ICMPv4MinimumSize)
		echo.SetType(header.ICMPv4Echo)
		g.sendIP(header.ICMPv4ProtocolNumber, guestIP, netip.MustParseAddr(target), echo)
		b := g.receive("an answer to a ping", func(b []byte) bool {
			return header.Ethernet(b).Type() == header.IPv4ProtocolNumber && header.IPv4(b[header.EthernetMinimumSize:]).TransportProtocol() == header.ICMPv4ProtocolNumber
		})
		if !isUnreachable(header.ICMPv4AdminProhibited)(b) {
			t.Errorf("%s answered a ping", target)
		}
		g.journal.find(t, "the ping", func(c protocol.Connection) bool { return c.Protocol == "icmp" && c.Address == target && !c.Allowed })
	}
}

// Only the machine's own address may send, and nothing but IPv4 gets through.
func TestOddFrames(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", hello200)
	g := w.guest(internet)
	g.sendIP(header.TCPProtocolNumber, netip.MustParseAddr("10.213.77.9"), netip.MustParseAddr(public), synTo(80))
	g.sendIP(header.TCPProtocolNumber, gatewayIP, netip.MustParseAddr(public), synTo(80))
	six := make([]byte, header.EthernetMinimumSize+header.IPv6MinimumSize)
	header.Ethernet(six).Encode(&header.EthernetFields{SrcAddr: guestMAC, DstAddr: gatewayMAC, Type: header.IPv6ProtocolNumber})
	six[header.EthernetMinimumSize] = 0x60
	g.send(six)
	g.send(make([]byte, header.EthernetMinimumSize))
	// Too long for the network, and too short to be a frame.
	_, _ = g.wire.Write(append([]byte{0, 0, 0x10, 0}, make([]byte, 0x1000)...))
	_, _ = g.wire.Write([]byte{0, 0, 0, 3, 1, 2, 3})
	g.mustGet(public+":80", "hello")
	if n := len(w.dialed()); n != 1 {
		t.Errorf("%d connections were made", n)
	}
}

func TestOfflineAndSlowTakeEffect(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", func(conn net.Conn) {
		b := make([]byte, 64<<10)
		for {
			if _, err := conn.Write(b); err != nil {
				return
			}
		}
	})
	g := w.guest(internet)
	open := func() net.Conn {
		conn, err := g.dialTCP(public + ":80")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}
	conn := open()
	read := func(d time.Duration) int {
		end := time.Now().Add(d)
		_ = conn.SetReadDeadline(end)
		n, _ := io.Copy(io.Discard, conn)
		return int(n)
	}
	if n := read(300 * time.Millisecond); n < 1<<20 {
		t.Fatalf("only %d bytes before", n)
	}
	set := func(c protocol.NetworkConditions) {
		if err := g.link.SetConditions(c); err != nil {
			t.Fatal(err)
		}
	}
	set(protocol.NetworkConditions{Offline: true})
	read(200 * time.Millisecond)
	if n := read(500 * time.Millisecond); n != 0 {
		t.Errorf("%d bytes while offline", n)
	}
	slow3G := protocol.NetworkConditions{DelayMs: 400, DownKbps: 400, UpKbps: 400}
	set(slow3G)
	if n := read(2 * time.Second); n > 130_000 {
		t.Errorf("%d bytes in 2 seconds of 400 kbit/s, which fits 100000", n)
	}
	// How fast an old connection comes back is up to TCP, so take a new one.
	_ = conn.Close()
	conn = open()
	read(3 * time.Second)
	if n := read(2 * time.Second); n < 30_000 || n > 130_000 {
		t.Errorf("%d bytes in 2 seconds of 400 kbit/s, which fits 100000", n)
	}
	set(protocol.NetworkConditions{})
	for end := time.Now().Add(20 * time.Second); read(300*time.Millisecond) < 1<<20; {
		if time.Now().After(end) {
			t.Fatal("it stays slow")
		}
	}
	// From fast to slow, the second after it is already slow.
	set(slow3G)
	read(time.Second)
	if n := read(time.Second); n > 80_000 {
		t.Errorf("%d bytes in a second of 400 kbit/s", n)
	}
}

func TestDelayIsForThereAndBack(t *testing.T) {
	w := newWorld(t)
	w.udp(public+":7", func(b []byte) []byte { return b })
	policy := internet
	policy.Conditions = protocol.NetworkConditions{DelayMs: 200}
	g := w.guest(policy)
	if _, err := g.exchange(public+":7", []byte("x")); err != nil { // with ARP
		t.Fatal(err)
	}
	started := time.Now()
	if _, err := g.exchange(public+":7", []byte("x")); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(started); took < 200*time.Millisecond || took > 300*time.Millisecond {
		t.Errorf("took %s", took)
	}
}

func TestResetGetsThrough(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", func(conn net.Conn) {
		_, _ = io.ReadFull(conn, make([]byte, 1))
		reset(conn)
	})
	g := w.guest(internet)
	conn, err := g.dialTCP(public + ":80")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close() //nolint:errcheck // test
	_, _ = conn.Write([]byte("x"))
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); err == nil || errors.Is(err, io.EOF) || strings.Contains(err.Error(), "timeout") {
		t.Errorf("a broken connection gave %v", err)
	}
}

func TestHalfClose(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", func(conn net.Conn) {
		b, _ := io.ReadAll(conn)
		_, _ = conn.Write(b)
	})
	g := w.guest(internet)
	conn, err := g.dialTCP(public + ":80")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close() //nolint:errcheck // test
	_, _ = conn.Write([]byte("question"))
	_ = conn.(halfCloser).CloseWrite()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if b, err := io.ReadAll(conn); err != nil || string(b) != "question" {
		t.Errorf("%q %v", b, err)
	}
}

// Closing cuts everything soon, also with connections in every stage, and leaves
// nothing behind.
func TestCloseIsFastAndClean(t *testing.T) {
	w := newWorld(t)
	w.tcp(public+":80", func(conn net.Conn) { _, _ = io.Copy(io.Discard, conn) })
	w.udp(public+":7", func(b []byte) []byte { return b })
	before := runtime.NumGoroutine()
	for range 5 {
		g := w.guest(internet)
		for range 5 {
			if _, err := g.dialTCP(public + ":80"); err != nil {
				t.Fatal(err)
			}
			if _, err := g.exchange(public+":7", []byte("x")); err != nil {
				t.Fatal(err)
			}
		}
		for i := range 20 { // never finished by the machine
			g.sendIP(header.TCPProtocolNumber, guestIP, netip.MustParseAddr(public), synFrom(uint16(20000+i), 80))
		}
		time.Sleep(20 * time.Millisecond)
		started := time.Now()
		_ = g.link.Close()
		_ = g.link.Close()
		if took := time.Since(started); took > 500*time.Millisecond {
			t.Errorf("closing took %s", took)
		}
		open := map[uint64]bool{}
		for _, c := range g.journal.all() {
			open[c.ID] = c.EndedAt.IsZero()
		}
		for id, still := range open {
			if still {
				t.Errorf("connection %d has no end in the log", id)
			}
		}
		_ = g.wire.Close()
		g.stack.Destroy()
	}
	for end := time.Now().Add(5 * time.Second); runtime.NumGoroutine() > before+15; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			b := make([]byte, 1<<20)
			t.Fatalf("%d goroutines before, %d after\n%s", before, runtime.NumGoroutine(), b[:runtime.Stack(b, true)])
		}
	}
}

// clientHello records what a real TLS client sends first.
func clientHello(t testing.TB, name string) []byte {
	a, b := net.Pipe()
	go func() {
		_ = tls.Client(a, &tls.Config{ServerName: name, InsecureSkipVerify: true}).Handshake() //nolint:gosec // test
	}()
	defer a.Close() //nolint:errcheck // test
	defer b.Close() //nolint:errcheck // test
	buffer := make([]byte, 16<<10)
	n, err := b.Read(buffer)
	if err != nil {
		t.Fatal(err)
	}
	return buffer[:n]
}

func TestHello(t *testing.T) {
	message := clientHello(t, "www.Example.com")
	for _, step := range []int{1, 7, 500, len(message)} {
		var h hello
		got := ""
		for rest := message; len(rest) > 0; {
			n := min(step, len(rest))
			if name, encrypted, ok := h.feed(rest[:n]); ok {
				got = name
				if encrypted {
					t.Error("said to be encrypted")
				}
			}
			rest = rest[n:]
		}
		if got != "www.example.com" || h.seen != nil {
			t.Errorf("in steps of %d: %q, keeps %d bytes", step, got, len(h.seen))
		}
	}
	for _, text := range []string{"GET / HTTP/1.1\r\n", "\x16\x03\x01\x00\x00", "\x16\x03\x01\x00\x04\x02\x00\x00\x00", "SSH-2.0"} {
		var h hello
		if name, _, ok := h.feed([]byte(text)); ok || !h.done {
			t.Errorf("%q gave %q", text, name)
		}
	}
	if cleanName("a<script>.com") != "" || cleanName(strings.Repeat("a", 254)) != "" {
		t.Error("took a bad name")
	}
}
