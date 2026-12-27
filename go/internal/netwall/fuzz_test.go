package netwall

import (
	"bufio"
	"bytes"
	"net/netip"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/time/rate"
	"gvisor.dev/gvisor/pkg/tcpip/header"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func FuzzReadFrame(f *testing.F) {
	f.Add([]byte{0, 0, 0, 14, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14})
	f.Add([]byte{0, 0, 0, 1, 0, 0xff, 0xff, 0xff, 0xff})
	f.Add([]byte{0, 1, 0, 0})
	f.Fuzz(func(t *testing.T, b []byte) {
		r := bufio.NewReader(bytes.NewReader(b))
		for {
			frame, err := readFrame(r)
			if err != nil {
				return
			}
			if n := len(frame.ethernet()); n < header.EthernetMinimumSize || n > maxFrameSize {
				t.Fatalf("a frame of %d bytes", n)
			}
			frame.free()
		}
	})
}

func FuzzDHCP(f *testing.F) {
	f.Add(dhcpQuery(dhcpDiscover))
	f.Add(dhcpQuery(dhcpRequest, dhcpOptRequestedIP, 4, 10, 213, 77, 2))
	f.Add(dhcpQuery(dhcpInform, 55, 3, 1, 3, 6))
	f.Fuzz(func(t *testing.T, b []byte) {
		m, ok := parseDHCP(b)
		if !ok {
			return
		}
		answer := answerDHCP(m)
		if answer == nil {
			return
		}
		frame := dhcpFrame(m, answer)
		defer frame.free()
		if !header.IPv4(frame.ethernet()[header.EthernetMinimumSize:]).IsValid(len(frame.ethernet()) - header.EthernetMinimumSize) {
			t.Fatal("not a valid answer")
		}
	})
}

func FuzzDNS(f *testing.F) {
	question := dnsQuestion(f, "www.example.com", dnsmessage.TypeA)
	f.Add(question, dnsAnswer(f, question, func(string) []string { return []string{public, "::1"} }))
	reverse := dnsQuestion(f, "1.77.168.192.in-addr.arpa", dnsmessage.TypePTR)
	f.Add(reverse, reverse)
	r, _ := newRules(internet)
	f.Fuzz(func(t *testing.T, ask, answer []byte) {
		q, err := parseQuestion(ask)
		if err != nil {
			return
		}
		q.isLocal(r, nothingOwn)
		if reply := q.reply(dnsmessage.RCodeNameError); reply != nil {
			if _, err := parseAnswer(reply, q); err != nil {
				t.Fatalf("our own answer does not fit: %v", err)
			}
		}
		_, _ = parseAnswer(answer, q)
	})
}

func FuzzHello(f *testing.F) {
	f.Add(clientHello(f, "www.example.com"))
	f.Fuzz(func(t *testing.T, b []byte) {
		name, _, more := parseHello(b)
		if more && name != "" {
			t.Fatal("has a name but wants more")
		}
		if cleanName(name) != "" && len(name) > 254 {
			t.Fatal("a long name")
		}
	})
}

// FuzzReceive gives any frame to a machine's link, stack included.
func FuzzReceive(f *testing.F) {
	w := newWorld(f)
	a, b := socketPair(f)
	other, err := w.Attach(a, internet, func(protocol.Connection) {})
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { _ = other.Close(); _ = b.Close() })
	go func() {
		for buffer := make([]byte, 64<<10); ; {
			if _, err := b.Read(buffer); err != nil {
				return
			}
		}
	}()
	l := other.(*link)
	l.newFlows.SetLimit(rate.Inf)
	packet := func(protocol byte, dst netip.Addr, payload []byte) []byte {
		frame := make([]byte, header.EthernetMinimumSize+header.IPv4MinimumSize+len(payload))
		header.Ethernet(frame).Encode(&header.EthernetFields{SrcAddr: guestMAC, DstAddr: gatewayMAC, Type: header.IPv4ProtocolNumber})
		copy(frame[header.EthernetMinimumSize+header.IPv4MinimumSize:], payload)
		putIPv4(frame[header.EthernetMinimumSize:], header.TCPProtocolNumber, guestIP, dst)
		frame[header.EthernetMinimumSize+9] = protocol
		return frame
	}
	f.Add(packet(6, netip.MustParseAddr(public), synTo(80)))
	f.Add(packet(17, header.IPv4Broadcast, append([]byte{0, 68, 0, 67, 1, 0, 0, 0}, dhcpQuery(dhcpDiscover)...)))
	f.Add(packet(1, gatewayIP, []byte{8, 0, 0, 0, 0, 0, 0, 0}))
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) < header.EthernetMinimumSize || len(b) > maxFrameSize {
			return
		}
		l.receiveOne(b)
		for _, address := range w.dialed() {
			if reason := l.currentRules().check(address.Addr(), address.Port(), nothingOwn); reason != "" {
				t.Fatalf("dialed %s: %s", address, reason)
			}
		}
		w.mu.Lock()
		w.dials = nil
		w.mu.Unlock()
	})
}
