package netwall

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/checksum"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const nicID = 1

// link is the network of one machine.
type link struct {
	wall    *wall
	machine net.Conn
	log     Log
	stack   *stack.Stack
	card    *card
	up      *pipe // from the machine
	down    *pipe // to the machine
	names   names

	ctx       context.Context
	cancel    context.CancelFunc
	closeOnce sync.Once
	work      sync.WaitGroup

	// mac is the address of the network card, as its own frames say.
	mac       atomic.Pointer[tcpip.LinkAddress]
	questions chan struct{}
	dnsConns  chan struct{}

	newFlows   *rate.Limiter
	blockedLog *rate.Limiter

	mu     sync.Mutex
	closed bool
	rules  *rules
	flows  map[*flow]struct{}
	nextID uint64
	// quiet has blocked targets that were just logged.
	quiet map[quietKey]time.Time
}

// Attach implements Wall.
func (w *wall) Attach(machine net.Conn, policy protocol.NetworkPolicy, log Log) (Link, error) {
	rules, err := newRules(policy)
	if err != nil {
		return nil, err
	}
	if err := checkConditions(policy.Conditions); err != nil {
		return nil, err
	}
	l := &link{
		wall:       w,
		machine:    machine,
		log:        log,
		rules:      rules,
		questions:  make(chan struct{}, maxDNSQuestions),
		dnsConns:   make(chan struct{}, maxDNSConns),
		newFlows:   rate.NewLimiter(flowsPerSecond, flowsBurst),
		blockedLog: rate.NewLimiter(blockedPerSecond, blockedBurst),
		flows:      map[*flow]struct{}{},
		quiet:      map[quietKey]time.Time{},
	}
	l.ctx, l.cancel = context.WithCancel(context.Background())
	up, down := lines(policy.Conditions)
	l.up = newPipe(up, l.receive)
	l.down = newPipe(down, l.send)
	if err := l.startStack(); err != nil {
		l.cancel()
		return nil, err
	}
	l.work.Go(func() { l.up.run(l.ctx.Done()) })
	l.work.Go(func() { l.down.run(l.ctx.Done()) })
	l.work.Go(l.read)
	l.work.Go(l.reportOpen)
	return l, nil
}

func (l *link) startStack() error {
	l.stack = stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocolCUBIC, udp.NewProtocol},
	})
	fail := func(err tcpip.Error) error {
		l.stack.Destroy()
		return fmt.Errorf("could not start the network of a machine: %s", err)
	}
	l.card = &card{link: l}
	if err := l.stack.CreateNIC(nicID, l.card); err != nil {
		return fail(err)
	}
	address := tcpip.ProtocolAddress{
		Protocol:          ipv4.ProtocolNumber,
		AddressWithPrefix: netip.PrefixFrom(gatewayIP, innerNet.Bits()),
	}
	if err := l.stack.AddProtocolAddress(nicID, address, stack.AddressProperties{}); err != nil {
		return fail(err)
	}
	// Take packets to every address, and answer in the name of that address.
	if err := l.stack.SetPromiscuousMode(nicID, true); err != nil {
		return fail(err)
	}
	if err := l.stack.SetSpoofing(nicID, true); err != nil {
		return fail(err)
	}
	l.stack.SetRouteTable([]tcpip.Route{{Destination: netip.PrefixFrom(guestIP, 32), NIC: nicID}})

	sendBuffer := tcpip.TCPSendBufferSizeRangeOption{Min: tcp.MinBufferSize, Default: tcp.DefaultSendBufferSize, Max: maxFlowBuffer}
	receiveBuffer := tcpip.TCPReceiveBufferSizeRangeOption{Min: tcp.MinBufferSize, Default: tcp.DefaultReceiveBufferSize, Max: maxFlowBuffer}
	// A new connection from a port that was just used is ignored during this
	// time. The machine tries again after a second.
	timeWait := tcpip.TCPTimeWaitTimeoutOption(500 * time.Millisecond)
	// Not RACK, gVisor's default. After many losses at once, like when a machine
	// was offline, it hardly sends anything ever again.
	recovery := tcpip.TCPRecovery(0)
	for _, option := range []tcpip.SettableTransportProtocolOption{&sendBuffer, &receiveBuffer, &timeWait, &recovery} {
		if err := l.stack.SetTransportProtocolOption(tcp.ProtocolNumber, option); err != nil {
			return fail(err)
		}
	}
	l.stack.SetTransportProtocolHandler(tcp.ProtocolNumber, tcp.NewForwarder(l.stack, 0, maxFlows, l.handleTCP).HandlePacket)
	l.stack.SetTransportProtocolHandler(udp.ProtocolNumber, udp.NewForwarder(l.stack, l.handleUDP).HandlePacket)
	if err := l.serveDNS(); err != nil {
		l.stack.Destroy()
		return err
	}
	return nil
}

func checkConditions(c protocol.NetworkConditions) error {
	if c.DelayMs < 0 || c.JitterMs < 0 || c.DownKbps < 0 || c.UpKbps < 0 || math.IsNaN(c.LossPercent) || c.LossPercent < 0 || c.LossPercent > 100 {
		return errors.New("the network conditions are out of range")
	}
	return nil
}

// SetPolicy implements Link.
func (l *link) SetPolicy(policy protocol.NetworkPolicy) error {
	rules, err := newRules(policy)
	if err != nil {
		return err
	}
	if err := l.SetConditions(policy.Conditions); err != nil {
		return err
	}
	var gone []*flow
	l.mu.Lock()
	l.rules = rules
	clear(l.quiet)
	for f := range l.flows {
		if rules.check(f.dst.Addr(), f.dst.Port(), l.wall.own.get) != "" {
			gone = append(gone, f)
		}
	}
	l.mu.Unlock()
	for _, f := range gone {
		f.cut("Cut because the network rules changed")
	}
	return nil
}

func (l *link) currentRules() *rules {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.rules
}

// SetConditions implements Link.
func (l *link) SetConditions(c protocol.NetworkConditions) error {
	if err := checkConditions(c); err != nil {
		return err
	}
	up, down := lines(c)
	l.up.set(up)
	l.down.set(down)
	return nil
}

// Close implements Link.
func (l *link) Close() error {
	l.closeOnce.Do(func() {
		l.mu.Lock()
		l.closed = true
		open := make([]*flow, 0, len(l.flows))
		for f := range l.flows {
			open = append(open, f)
		}
		l.mu.Unlock()
		l.cancel()
		_ = l.machine.Close()
		for _, f := range open {
			f.cut("")
		}
		done := make(chan struct{})
		go func() {
			l.work.Wait()
			close(done)
		}()
		// A connection that was just being made can still show up in the stack.
		for waiting := true; waiting; {
			for _, ep := range l.stack.RegisteredEndpoints() {
				ep.Abort()
			}
			select {
			case <-done:
				waiting = false
			case <-time.After(10 * time.Millisecond):
			}
		}
		l.stack.Destroy()
	})
	return nil
}

// begin counts work that Close waits for. It is false when the link is closed.
func (l *link) begin() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return false
	}
	l.work.Add(1)
	return true
}

// read takes frames from the machine until the connection ends.
func (l *link) read() {
	r := bufio.NewReaderSize(l.machine, 256<<10)
	for {
		f, err := readFrame(r)
		if err != nil {
			// The machine is gone or its stream is broken. Either way nothing
			// more can come.
			go l.Close() //nolint:errcheck // it waits for this function
			return
		}
		l.up.push(f)
	}
}

// send writes frames to the machine.
func (l *link) send(frames []*frame) {
	buffers := make(net.Buffers, len(frames))
	for i, f := range frames {
		buffers[i] = f.stream()
	}
	_, _ = buffers.WriteTo(l.machine) // read notices a broken connection too
	for _, f := range frames {
		f.free()
	}
}

// receive sorts the frames of the machine. Only normal connections from its own
// address go on to the stack.
func (l *link) receive(frames []*frame) {
	for _, f := range frames {
		l.receiveOne(f.ethernet())
		f.free()
	}
}

func (l *link) receiveOne(b []byte) {
	ethernet := header.Ethernet(b)
	if to := ethernet.DestinationAddress(); to != gatewayMAC && to != header.EthernetBroadcastAddress && !header.IsMulticastEthernetAddress(to) {
		return
	}
	if from := ethernet.SourceAddress(); header.IsValidUnicastEthernetAddress(from) {
		if known := l.mac.Load(); known == nil || *known != from {
			l.mac.Store(&from)
		}
	}
	packet := b[header.EthernetMinimumSize:]
	switch ethernet.Type() {
	case header.ARPProtocolNumber:
		l.answerARP(header.ARP(packet))
	case header.IPv4ProtocolNumber:
		l.receiveIPv4(header.IPv4(packet))
	}
	// Everything else is dropped, and with it IPv6.
}

// answerARP tells the machine where the gateway is. There is nobody else.
func (l *link) answerARP(request header.ARP) {
	if !request.IsValid() || request.Op() != header.ARPRequest || netip.AddrFrom4([4]byte(request.ProtocolAddressTarget())) != gatewayIP {
		return
	}
	f := newFrame(header.EthernetMinimumSize + header.ARPSize)
	b := f.ethernet()
	header.Ethernet(b).Encode(&header.EthernetFields{SrcAddr: gatewayMAC, DstAddr: l.machineMAC(), Type: header.ARPProtocolNumber})
	reply := header.ARP(b[header.EthernetMinimumSize:])
	reply.SetIPv4OverEthernet()
	reply.SetOp(header.ARPReply)
	copy(reply.HardwareAddressSender(), gatewayMAC)
	copy(reply.ProtocolAddressSender(), gatewayIP.AsSlice())
	copy(reply.HardwareAddressTarget(), request.HardwareAddressSender())
	copy(reply.ProtocolAddressTarget(), request.ProtocolAddressSender())
	l.down.push(f)
}

func (l *link) machineMAC() tcpip.LinkAddress {
	if mac := l.mac.Load(); mac != nil {
		return *mac
	}
	return header.EthernetBroadcastAddress
}

func (l *link) receiveIPv4(ip header.IPv4) {
	if !ip.IsValid(len(ip)) {
		return
	}
	ip = ip[:ip.TotalLength()]
	src, dst := ip.SourceAddress(), ip.DestinationAddress()
	kind := ip.TransportProtocol()
	first := ip.FragmentOffset() == 0
	payload := ip.Payload()
	var port uint16
	if first && len(payload) >= header.UDPMinimumSize && (kind == header.UDPProtocolNumber || kind == header.TCPProtocolNumber) {
		port = header.UDP(payload).DestinationPort() // at the same place in TCP
	}

	if kind == header.UDPProtocolNumber && port == dhcpServerPort && !ip.More() && (dst == header.IPv4Broadcast || dst == gatewayIP) {
		if message, ok := parseDHCP(payload[header.UDPMinimumSize:]); ok {
			if answer := answerDHCP(message); answer != nil {
				l.down.push(dhcpFrame(message, answer))
			}
		}
		return
	}
	if src != guestIP {
		return
	}
	network := ""
	switch kind {
	case header.TCPProtocolNumber:
		network = "tcp"
	case header.UDPProtocolNumber:
		network = "udp"
	case header.ICMPv4ProtocolNumber:
		if len(payload) >= header.ICMPv4MinimumSize && header.ICMPv4(payload).Type() == header.ICMPv4Echo {
			l.blocked("icmp", netip.AddrPortFrom(dst, 0), "", "Ping does not work inside machines")
			l.prohibited(ip)
		}
		return
	default:
		l.prohibited(ip)
		return
	}
	// The stack drops these silently, so say here why nothing happens.
	if dst == broadcastIP {
		l.blocked(network, netip.AddrPortFrom(dst, port), "", "Broadcast is blocked")
		return
	}
	if s, ok := findSpecial(dst); ok && s.never {
		if first {
			l.blocked(network, netip.AddrPortFrom(dst, port), "", s.reason)
		}
		l.prohibited(ip)
		return
	}

	packet := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(ip)})
	if out := l.card.dispatcher.Load(); out != nil {
		(*out).DeliverNetworkPacket(ipv4.ProtocolNumber, packet)
	}
	packet.DecRef()
}

// broadcastIP is the last address of the inner network.
var broadcastIP = header.IPv4SubnetBroadcast(innerNet)

// prohibited tells the machine at once that a packet will not get anywhere.
func (l *link) prohibited(ip header.IPv4) {
	dst := ip.DestinationAddress()
	if ip.FragmentOffset() != 0 || dst.IsMulticast() || dst == header.IPv4Broadcast || dst == broadcastIP {
		return
	}
	quote := ip[:min(len(ip), int(ip.HeaderLength())+8)]
	const headers = header.EthernetMinimumSize + header.IPv4MinimumSize + header.ICMPv4MinimumSize
	f := newFrame(headers + len(quote))
	b := f.ethernet()
	copy(b[headers:], quote)
	header.Ethernet(b).Encode(&header.EthernetFields{SrcAddr: gatewayMAC, DstAddr: l.machineMAC(), Type: header.IPv4ProtocolNumber})
	putIPv4(b[header.EthernetMinimumSize:], header.ICMPv4ProtocolNumber, gatewayIP, guestIP)
	icmp := header.ICMPv4(b[header.EthernetMinimumSize+header.IPv4MinimumSize:])
	clear(icmp[:header.ICMPv4MinimumSize])
	icmp.SetType(header.ICMPv4DstUnreachable)
	icmp.SetCode(header.ICMPv4AdminProhibited)
	icmp.SetChecksum(^checksum.Checksum(icmp, 0))
	l.down.push(f)
}

// card is the network card of the stack. Its cable is the pipes of the link.
type card struct {
	link       *link
	dispatcher atomic.Pointer[stack.NetworkDispatcher]
}

// WritePackets implements stack.LinkWriter.
func (c *card) WritePackets(packets stack.PacketBufferList) (int, tcpip.Error) {
	mac := c.link.machineMAC()
	for _, packet := range packets.AsSlice() {
		size := header.EthernetMinimumSize + packet.Size()
		if size > maxFrameSize {
			return 0, &tcpip.ErrMessageTooLong{}
		}
		f := newFrame(size)
		b := f.ethernet()
		header.Ethernet(b).Encode(&header.EthernetFields{SrcAddr: gatewayMAC, DstAddr: mac, Type: packet.NetworkProtocolNumber})
		b = b[header.EthernetMinimumSize:]
		for _, part := range packet.AsSlices() {
			b = b[copy(b, part):]
		}
		c.link.down.push(f)
	}
	return packets.Len(), nil
}

// Attach implements stack.LinkEndpoint.
func (c *card) Attach(dispatcher stack.NetworkDispatcher) {
	if dispatcher == nil {
		c.dispatcher.Store(nil)
		return
	}
	c.dispatcher.Store(&dispatcher)
}

// IsAttached implements stack.LinkEndpoint.
func (c *card) IsAttached() bool { return c.dispatcher.Load() != nil }

// Capabilities implements stack.LinkEndpoint. A socket on the same computer
// does not break data, so checksums from the machine are not checked again.
func (*card) Capabilities() stack.LinkEndpointCapabilities { return stack.CapabilityRXChecksumOffload }

// GSOMaxSize implements stack.GSOEndpoint.
func (*card) GSOMaxSize() uint32 { return tcpip.GVisorGSOMaxSize - 1 }

// SupportedGSO implements stack.GSOEndpoint. TCP works on big pieces and cuts
// them into packets at the end, which is a lot faster.
func (*card) SupportedGSO() stack.SupportedGSO { return stack.GVisorGSOSupported }

// The rest of stack.LinkEndpoint has nothing to do here.

// MTU implements stack.LinkEndpoint.
func (*card) MTU() uint32 { return mtu }

// SetMTU implements stack.LinkEndpoint.
func (*card) SetMTU(uint32) {}

// MaxHeaderLength implements stack.LinkEndpoint.
func (*card) MaxHeaderLength() uint16 { return 0 }

// LinkAddress implements stack.LinkEndpoint.
func (*card) LinkAddress() tcpip.LinkAddress { return gatewayMAC }

// SetLinkAddress implements stack.LinkEndpoint.
func (*card) SetLinkAddress(tcpip.LinkAddress) {}

// Wait implements stack.LinkEndpoint.
func (*card) Wait() {}

// ARPHardwareType implements stack.LinkEndpoint.
func (*card) ARPHardwareType() header.ARPHardwareType { return header.ARPHardwareEther }

// AddHeader implements stack.LinkEndpoint.
func (*card) AddHeader(*stack.PacketBuffer) {}

// ParseHeader implements stack.LinkEndpoint.
func (*card) ParseHeader(*stack.PacketBuffer) bool { return true }

// Close implements stack.LinkEndpoint.
func (*card) Close() {}

// SetOnCloseAction implements stack.LinkEndpoint.
func (*card) SetOnCloseAction(func()) {}
