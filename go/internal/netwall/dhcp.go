package netwall

import (
	"encoding/binary"
	"net/netip"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/checksum"
	"gvisor.dev/gvisor/pkg/tcpip/header"
)

// DHCP by RFC 2131. There is one address and it is always the same, so there is
// nothing to remember.

const (
	dhcpServerPort = 67
	dhcpClientPort = 68

	dhcpFixedSize = 240 // up to and with the magic cookie
	dhcpMinSize   = 300 // some old clients ignore shorter answers
	dhcpCookie    = 0x63825363

	dhcpDiscover = 1
	dhcpOffer    = 2
	dhcpRequest  = 3
	dhcpAck      = 5
	dhcpNak      = 6
	dhcpInform   = 8

	dhcpOptPad         = 0
	dhcpOptSubnetMask  = 1
	dhcpOptRouter      = 3
	dhcpOptDNS         = 6
	dhcpOptRequestedIP = 50
	dhcpOptLease       = 51
	dhcpOptMessageType = 53
	dhcpOptServerID    = 54
	dhcpOptEnd         = 255

	// Forever. A copy can wake up months after its system was saved, and a
	// lease with an end would be over the moment its clock is set.
	dhcpLease = 0xffffffff
)

type dhcpMessage struct {
	kind      byte
	xid       [4]byte
	broadcast bool
	client    netip.Addr // the address the machine already uses
	mac       [6]byte
	requested netip.Addr
	server    netip.Addr
}

// parseDHCP reads a message from a machine.
func parseDHCP(b []byte) (dhcpMessage, bool) {
	var m dhcpMessage
	// A request, on Ethernet, with an address of 6 bytes.
	if len(b) < dhcpFixedSize || b[0] != 1 || b[1] != 1 || b[2] != 6 || binary.BigEndian.Uint32(b[236:]) != dhcpCookie {
		return m, false
	}
	copy(m.xid[:], b[4:8])
	m.broadcast = b[10]&0x80 != 0
	m.client = netip.AddrFrom4([4]byte(b[12:16]))
	copy(m.mac[:], b[28:34])
	for options := b[dhcpFixedSize:]; len(options) > 0; {
		code := options[0]
		if code == dhcpOptEnd {
			break
		}
		if code == dhcpOptPad {
			options = options[1:]
			continue
		}
		if len(options) < 2 || len(options) < 2+int(options[1]) {
			return m, false
		}
		value := options[2 : 2+int(options[1])]
		options = options[2+len(value):]
		switch {
		case code == dhcpOptMessageType && len(value) == 1:
			m.kind = value[0]
		case code == dhcpOptRequestedIP && len(value) == 4:
			m.requested = netip.AddrFrom4([4]byte(value))
		case code == dhcpOptServerID && len(value) == 4:
			m.server = netip.AddrFrom4([4]byte(value))
		}
	}
	return m, m.kind != 0
}

// answerDHCP says what to send back, or nil for nothing.
func answerDHCP(m dhcpMessage) []byte {
	var kind byte
	yours := guestIP
	switch m.kind {
	case dhcpDiscover:
		kind = dhcpOffer
	case dhcpInform:
		kind = dhcpAck
		yours = netip.IPv4Unspecified()
	case dhcpRequest:
		if m.server.IsValid() && m.server != gatewayIP {
			return nil // meant for another server
		}
		wanted := m.requested
		if !wanted.IsValid() {
			wanted = m.client
		}
		kind = dhcpAck
		if wanted != guestIP {
			kind = dhcpNak
			yours = netip.IPv4Unspecified()
		}
	default:
		return nil
	}

	b := make([]byte, dhcpFixedSize, dhcpMinSize)
	b[0], b[1], b[2] = 2, 1, 6
	copy(b[4:], m.xid[:])
	if m.broadcast {
		b[10] = 0x80
	}
	if kind == dhcpAck {
		copy(b[12:], m.client.AsSlice())
	}
	copy(b[16:], yours.AsSlice())
	copy(b[28:], m.mac[:])
	binary.BigEndian.PutUint32(b[236:], dhcpCookie)
	option := func(code byte, value ...byte) {
		b = append(append(b, code, byte(len(value))), value...)
	}
	option(dhcpOptMessageType, kind)
	option(dhcpOptServerID, gatewayIP.AsSlice()...)
	if kind != dhcpNak {
		if m.kind != dhcpInform {
			option(dhcpOptLease, binary.BigEndian.AppendUint32(nil, dhcpLease)...)
		}
		mask := binary.BigEndian.AppendUint32(nil, ^uint32(0)<<(32-innerNet.Bits()))
		option(dhcpOptSubnetMask, mask...)
		option(dhcpOptRouter, gatewayIP.AsSlice()...)
		option(dhcpOptDNS, gatewayIP.AsSlice()...)
	}
	b = append(b, dhcpOptEnd)
	for len(b) < dhcpMinSize {
		b = append(b, dhcpOptPad)
	}
	return b
}

// dhcpFrame packs an answer for the machine that asked.
func dhcpFrame(m dhcpMessage, answer []byte) *frame {
	dst, mac := guestIP, tcpip.LinkAddress(m.mac[:])
	// A refused machine has no address yet that it would listen on.
	if m.broadcast || answer[16] == 0 {
		dst, mac = header.IPv4Broadcast, header.EthernetBroadcastAddress
	}
	if m.kind == dhcpInform {
		dst, mac = m.client, tcpip.LinkAddress(m.mac[:])
	}
	const headers = header.EthernetMinimumSize + header.IPv4MinimumSize + header.UDPMinimumSize
	f := newFrame(headers + len(answer))
	b := f.ethernet()
	copy(b[headers:], answer)
	header.Ethernet(b).Encode(&header.EthernetFields{SrcAddr: gatewayMAC, DstAddr: mac, Type: header.IPv4ProtocolNumber})
	putIPv4(b[header.EthernetMinimumSize:], header.UDPProtocolNumber, gatewayIP, dst)
	udp := header.UDP(b[header.EthernetMinimumSize+header.IPv4MinimumSize:])
	udp.Encode(&header.UDPFields{SrcPort: dhcpServerPort, DstPort: dhcpClientPort, Length: uint16(len(udp))})
	sum := header.PseudoHeaderChecksum(header.UDPProtocolNumber, gatewayIP, dst, uint16(len(udp)))
	udp.SetChecksum(^udp.CalculateChecksum(checksum.Checksum(answer, sum)))
	return f
}

// putIPv4 writes the header of a packet that fills b.
func putIPv4(b []byte, protocol tcpip.TransportProtocolNumber, src, dst netip.Addr) {
	ip := header.IPv4(b)
	ip.Encode(&header.IPv4Fields{
		TotalLength: uint16(len(b)),
		TTL:         64,
		Protocol:    uint8(protocol),
		SrcAddr:     src,
		DstAddr:     dst,
	})
	ip.SetChecksum(^ip.CalculateChecksum())
}
