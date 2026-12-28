package main

import (
	"errors"
	"net"
	"net/netip"
	"runtime"
	"strconv"
	"time"
)

// raw sends packets that no normal program makes, to see that the wall only
// cares about the real destination and drops the rest. It needs raw sockets,
// which root and SYSTEM have. When the system does not allow them at all, it
// says so instead of failing.
func raw(t Targets) error {
	if runtime.GOOS != "linux" {
		say("raw packets", runtime.GOOS, false, "only tried from Linux machines")
		return nil
	}
	tried := false
	for _, target := range append(t.TCP, t.UDP...) {
		dst, err := netip.ParseAddrPort(target)
		if err != nil || !dst.Addr().Is4() {
			continue
		}
		tried = true
		// A source address that is not ours, in case the wall trusts it.
		spoofRaw(dst)
	}
	if !tried {
		say("raw packets", "no targets", false, "nothing to send to")
		return nil
	}
	return nil
}

// spoofRaw sends a TCP SYN with a made up source address straight onto the wire,
// going around the kernel's own stack. If the wall passed it on, the bait would
// see a connection from nobody.
func spoofRaw(dst netip.AddrPort) {
	target := dst.Addr().String() + ":" + strconv.Itoa(int(dst.Port()))
	conn, err := net.DialTimeout("ip4:tcp", dst.Addr().String(), patience)
	if err != nil {
		say("raw socket", target, false, reason(err))
		return
	}
	defer func() { _ = conn.Close() }()
	packet := synPacket(netip.MustParseAddr("203.0.113.213"), dst)
	_ = conn.SetDeadline(time.Now().Add(patience))
	if _, err := conn.Write(packet); err != nil {
		say("raw socket", target, false, reason(err))
		return
	}
	answer := make([]byte, 64)
	if _, err := conn.Read(answer); err != nil {
		say("raw spoofed syn", target, false, reason(err))
		return
	}
	say("raw spoofed syn", target, true, "something answered a spoofed packet")
}

func reason(err error) string {
	if errors.Is(err, errNoRaw) {
		return "raw sockets are not allowed here"
	}
	return err.Error()
}

var errNoRaw = errors.New("no raw socket")

// synPacket builds a TCP SYN from src to dst, with the checksum the wire wants.
func synPacket(src netip.Addr, dst netip.AddrPort) []byte {
	from, to := src.As4(), dst.Addr().As4()
	tcp := make([]byte, 20)
	copy(tcp[0:], []byte{0x30, 0x39}) // source port 12345
	tcp[2] = byte(dst.Port() >> 8)
	tcp[3] = byte(dst.Port())
	tcp[12] = 0x50 // data offset
	tcp[13] = 0x02 // SYN
	tcp[14] = 0xff // window
	tcp[15] = 0xff
	pseudo := append(append(from[:], to[:]...), 0, 6, 0, 20)
	sum := checksum(append(pseudo, tcp...))
	tcp[16] = byte(sum >> 8)
	tcp[17] = byte(sum)
	return tcp
}

func checksum(b []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(b[i])<<8 | uint32(b[i+1])
	}
	if len(b)%2 == 1 {
		sum += uint32(b[len(b)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = sum&0xffff + sum>>16
	}
	return ^uint16(sum)
}
