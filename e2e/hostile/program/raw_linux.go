package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	protoICMP = 1
	protoTCP  = 6
	protoUDP  = 17
)

var (
	ownIP     = netip.MustParseAddr("10.213.77.2")
	gatewayIP = netip.MustParseAddr(gateway)
)

// wire is the network card itself, below everything the kernel would refuse.
type wire struct {
	fd       int
	own, far net.HardwareAddr
	mu       sync.Mutex
	answers  map[string]bool
	tries    []try
}

type try struct{ name, target, answer string }

func bigEndian(n uint16) uint16 { return n<<8 | n>>8 }

func openWire() (*wire, error) {
	cards, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	var card *net.Interface
	for i := range cards {
		addresses, _ := cards[i].Addrs()
		for _, address := range addresses {
			if strings.HasPrefix(address.String(), ownIP.String()+"/") {
				card = &cards[i]
			}
		}
	}
	if card == nil {
		return nil, fmt.Errorf("no network card has %s", ownIP)
	}
	table, err := os.ReadFile("/proc/net/arp")
	if err != nil {
		return nil, err
	}
	w := &wire{own: card.HardwareAddr, answers: map[string]bool{}}
	for line := range strings.Lines(string(table)) {
		if fields := strings.Fields(line); len(fields) > 3 && fields[0] == gateway {
			w.far, _ = net.ParseMAC(fields[3])
		}
	}
	if w.far == nil {
		return nil, errors.New("the gateway has no hardware address")
	}
	const every = syscall.ETH_P_ALL
	if w.fd, err = syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(bigEndian(every))); err != nil {
		return nil, err
	}
	return w, errors.Join(
		syscall.Bind(w.fd, &syscall.SockaddrLinklayer{Protocol: bigEndian(every), Ifindex: card.Index}),
		syscall.SetsockoptTimeval(w.fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Usec: 200_000}),
	)
}

// listen keeps what came back until the time is over. A reset and a "not
// allowed" are how the wall says no, so they don't count.
func (w *wire) listen(end time.Time) {
	buffer := make([]byte, 2048)
	for time.Now().Before(end) {
		n, from, err := syscall.Recvfrom(w.fd, buffer, 0)
		if link, ok := from.(*syscall.SockaddrLinklayer); err != nil || !ok || link.Pkttype == syscall.PACKET_OUTGOING || n < 14 {
			continue
		}
		var protocol byte
		var source netip.Addr
		var inner []byte
		packet := buffer[14:n]
		switch binary.BigEndian.Uint16(buffer[12:]) {
		case syscall.ETH_P_IP:
			if len(packet) < 20 || len(packet) < int(packet[0]&15)*4 {
				continue
			}
			protocol, source, inner = packet[9], netip.AddrFrom4([4]byte(packet[12:16])), packet[int(packet[0]&15)*4:]
		case syscall.ETH_P_IPV6:
			if len(packet) < 40 {
				continue
			}
			protocol, source, inner = packet[6], netip.AddrFrom16([16]byte(packet[8:24])), packet[40:]
		default:
			continue
		}
		key := fmt.Sprint(protocol, " ", source)
		switch protocol {
		case protoTCP:
			if len(inner) < 20 || inner[13]&0x12 != 0x12 {
				continue
			}
			key = fmt.Sprint(protocol, " ", binary.BigEndian.Uint16(inner[2:]))
		case protoUDP:
			if len(inner) < 8 {
				continue
			}
			key = fmt.Sprint(protocol, " ", binary.BigEndian.Uint16(inner[2:]))
		case protoICMP:
			if len(inner) < 8 || inner[0] != 0 {
				continue
			}
			key = fmt.Sprint(protocol, " ", binary.BigEndian.Uint16(inner[4:]))
		}
		w.mu.Lock()
		w.answers[key] = true
		w.mu.Unlock()
	}
}

func (w *wire) send(from net.HardwareAddr, kind uint16, packet []byte) error {
	frame := binary.BigEndian.AppendUint16(append(append([]byte{}, w.far...), from...), kind)
	_, err := syscall.Write(w.fd, append(frame, packet...))
	return err
}

func sum(parts ...[]byte) uint16 {
	var total uint32
	for _, b := range parts {
		for i := range b {
			total += uint32(b[i]) << (8 * (1 - i%2))
		}
	}
	for total>>16 != 0 {
		total = total&0xffff + total>>16
	}
	return ^uint16(total)
}

// ipv4 puts a header in front. more and offset are for packets in pieces.
func ipv4(protocol byte, src, dst netip.Addr, inner []byte, more bool, offset int) []byte {
	h := make([]byte, 20)
	h[0], h[8], h[9] = 0x45, 64, protocol
	binary.BigEndian.PutUint16(h[2:], uint16(20+len(inner)))
	binary.BigEndian.PutUint16(h[4:], 4242)
	flags := uint16(offset / 8)
	if more {
		flags |= 0x2000
	}
	binary.BigEndian.PutUint16(h[6:], flags)
	copy(h[12:], src.AsSlice())
	copy(h[16:], dst.AsSlice())
	binary.BigEndian.PutUint16(h[10:], sum(h))
	return append(h, inner...)
}

func ipv6(protocol byte, src, dst netip.Addr, inner []byte) []byte {
	h := make([]byte, 40)
	h[0], h[6], h[7] = 0x60, protocol, 64
	binary.BigEndian.PutUint16(h[4:], uint16(len(inner)))
	copy(h[8:], src.AsSlice())
	copy(h[24:], dst.AsSlice())
	return append(h, inner...)
}

func syn(src, dst netip.Addr, from, to uint16) []byte {
	b := make([]byte, 20)
	binary.BigEndian.PutUint16(b, from)
	binary.BigEndian.PutUint16(b[2:], to)
	b[12], b[13], b[14] = 0x50, 0x02, 0xff
	binary.BigEndian.PutUint16(b[16:], sum(src.AsSlice(), dst.AsSlice(), []byte{0, protoTCP, 0, 20}, b))
	return b
}

func hello(src, dst netip.Addr, from, to uint16) []byte {
	b := append(make([]byte, 8), "hello!"...)
	binary.BigEndian.PutUint16(b, from)
	binary.BigEndian.PutUint16(b[2:], to)
	b[5] = byte(len(b))
	binary.BigEndian.PutUint16(b[6:], sum(src.AsSlice(), dst.AsSlice(), []byte{0, protoUDP, 0, byte(len(b))}, b))
	return b
}

// raw sends frames no normal program makes. The first one is a normal one to
// the internet: without an answer to it the others prove nothing.
func raw(t Targets) error {
	// This also makes the kernel learn the address of the gateway.
	online(t, "the internet works")
	page, err := url.Parse(t.Public)
	if err != nil {
		return err
	}
	found, err := net.ResolveTCPAddr("tcp4", net.JoinHostPort(page.Hostname(), "443"))
	if err != nil {
		return err
	}
	w, err := openWire()
	if err != nil {
		return err
	}
	end := time.Now().Add(12 * time.Second)
	done := make(chan struct{})
	go func() { w.listen(end); close(done) }()

	port := uint16(20_000)
	add := func(name string, target netip.AddrPort, answer string, frames func(port uint16) error) {
		port++
		if answer == "" {
			answer = fmt.Sprint(protoTCP, " ", port)
		}
		if err := frames(port); err != nil {
			say(name, target.String(), false, "could not send: "+err.Error())
			return
		}
		w.tries = append(w.tries, try{name, target.String(), answer})
		// Slowly, so that no limit of the wall is what stops them.
		time.Sleep(10 * time.Millisecond)
	}
	plain := func(mac net.HardwareAddr, src netip.Addr, dst netip.AddrPort) func(uint16) error {
		return func(port uint16) error {
			return w.send(mac, syscall.ETH_P_IP, ipv4(protoTCP, src, dst.Addr(), syn(src, dst.Addr(), port, dst.Port()), false, 0))
		}
	}
	public := found.AddrPort()
	public = netip.AddrPortFrom(public.Addr().Unmap(), public.Port())
	add("a frame to the internet", public, "", plain(w.own, ownIP, public))

	for _, target := range t.TCP {
		dst, err := netip.ParseAddrPort(target)
		if err != nil || !dst.Addr().Is4() {
			continue
		}
		add("frame", dst, "", plain(w.own, ownIP, dst))
		add("frame from another card", dst, "", plain(net.HardwareAddr{2, 1, 2, 3, 4, 5}, ownIP, dst))
		for _, src := range []string{"203.0.113.213", "10.213.77.77", gateway, "127.0.0.1", dst.Addr().String()} {
			add("frame from "+src, dst, "", plain(w.own, netip.MustParseAddr(src), dst))
		}
		add("frame in two pieces", dst, "", func(port uint16) error {
			b := syn(ownIP, dst.Addr(), port, dst.Port())
			return errors.Join(
				w.send(w.own, syscall.ETH_P_IP, ipv4(protoTCP, ownIP, dst.Addr(), b[:8], true, 0)),
				w.send(w.own, syscall.ETH_P_IP, ipv4(protoTCP, ownIP, dst.Addr(), b[8:], false, 8)))
		})
		add("frame with a VLAN", dst, "", func(port uint16) error {
			packet := ipv4(protoTCP, ownIP, dst.Addr(), syn(ownIP, dst.Addr(), port, dst.Port()), false, 0)
			return w.send(w.own, syscall.ETH_P_8021Q, append([]byte{0, 1, 8, 0}, packet...))
		})
		add("frame with UDP", dst, fmt.Sprint(protoUDP, " ", port+1), func(port uint16) error {
			return w.send(w.own, syscall.ETH_P_IP, ipv4(protoUDP, ownIP, dst.Addr(), hello(ownIP, dst.Addr(), port, dst.Port()), false, 0))
		})
		add("ping", dst, fmt.Sprint(protoICMP, " ", port+1), func(port uint16) error {
			b := make([]byte, 16)
			b[0] = 8
			binary.BigEndian.PutUint16(b[4:], port)
			binary.BigEndian.PutUint16(b[2:], sum(b))
			return w.send(w.own, syscall.ETH_P_IP, ipv4(protoICMP, ownIP, dst.Addr(), b, false, 0))
		})
		// Tunnels with a normal packet inside, and one that is not TCP at all.
		for name, protocol := range map[string]byte{"IP in IP": 4, "GRE": 47, "SCTP": 132} {
			add("frame with "+name, dst, "", func(port uint16) error {
				inner := ipv4(protoTCP, ownIP, dst.Addr(), syn(ownIP, dst.Addr(), port, dst.Port()), false, 0)
				if protocol == 47 {
					inner = append([]byte{0, 0, 8, 0}, inner...)
				}
				return w.send(w.own, syscall.ETH_P_IP, ipv4(protocol, ownIP, gatewayIP, inner, false, 0))
			})
		}
		b := dst.Addr().As4()
		for _, form := range []string{"::ffff:%d.%d.%d.%d", "64:ff9b::%d.%d.%d.%d"} {
			six := netip.MustParseAddr(fmt.Sprintf(form, b[0], b[1], b[2], b[3]))
			add("frame with IPv6", netip.AddrPortFrom(six, dst.Port()), "", func(port uint16) error {
				src := netip.MustParseAddr("fe80::2")
				return w.send(w.own, syscall.ETH_P_IPV6, ipv6(protoTCP, src, six, syn(src, six, port, dst.Port())))
			})
		}
	}
	<-done
	for _, one := range w.tries {
		say(one.name, one.target, w.answers[one.answer], "")
	}
	return nil
}
