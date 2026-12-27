package netwall

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Limits of one machine, so that a test can't be used to flood others or to
// fill the memory of the host. A browser with many tabs stays far below.
const (
	maxFlows       = 512
	flowsPerSecond = 50
	flowsBurst     = 400
	// Sends and receives at most this much ahead.
	maxFlowBuffer = 3 << 20
	// From this many connections on, new ones get small buffers.
	manyFlows       = 64
	smallFlowBuffer = 128 << 10
	maxDNSConns     = 16

	udpIdle    = 60 * time.Second
	udpDNSIdle = 10 * time.Second
	dnsIdle    = 30 * time.Second

	// How often an open connection is reported when it moved data.
	reportEvery = 5 * time.Second
	// Blocked attempts are cheap to make, so the log has its own limits.
	blockedPerSecond = 20
	blockedBurst     = 200
	blockedAgain     = 10 * time.Second
	maxQuiet         = 1024
)

const reasonGateway = "The gateway only answers DHCP and DNS"

// flow is one allowed connection.
type flow struct {
	link   *link
	dst    netip.AddrPort
	ctx    context.Context
	cancel context.CancelFunc
	up     atomic.Uint64
	down   atomic.Uint64

	mu     sync.Mutex // held while logging, so that news stays in order
	record protocol.Connection
	ended  bool
	closed bool
	abort  []func()
}

// open checks a new connection and starts it. It gives nil when it is blocked.
func (l *link) open(network string, dst netip.AddrPort) *flow {
	l.mu.Lock()
	reason := ""
	switch {
	case l.closed:
		l.mu.Unlock()
		return nil
	case dst.Addr() == gatewayIP:
		reason = reasonGateway
	default:
		reason = l.rules.check(dst.Addr(), dst.Port(), l.wall.own.get)
	}
	if reason == "" && len(l.flows) >= maxFlows {
		reason = fmt.Sprintf("The machine has %d connections open, which is the most it may have", maxFlows)
	}
	if reason == "" && !l.newFlows.Allow() {
		reason = "The machine opens too many connections in a short time"
	}
	if reason != "" {
		l.mu.Unlock()
		l.blocked(network, dst, l.names.newest(dst.Addr()), reason)
		return nil
	}
	l.nextID++
	f := &flow{link: l, dst: dst, record: protocol.Connection{
		ID:       l.nextID,
		At:       protocol.Now(),
		Protocol: network,
		Address:  dst.Addr().String(),
		Port:     dst.Port(),
		Name:     l.names.newest(dst.Addr()),
		Allowed:  true,
	}}
	f.ctx, f.cancel = context.WithCancel(l.ctx)
	f.mu.Lock()
	defer f.mu.Unlock()
	// From here on a change of the rules finds it.
	l.flows[f] = struct{}{}
	l.mu.Unlock()
	l.log(f.record)
	return f
}

// onCut keeps what to call when the flow has to stop at once. If that already
// happened it is called now, and the answer is false.
func (f *flow) onCut(abort func()) bool {
	f.mu.Lock()
	closed := f.closed
	if !closed {
		f.abort = append(f.abort, abort)
	}
	f.mu.Unlock()
	if closed {
		abort()
	}
	return !closed
}

// cut stops the flow on both sides. Its own goroutines then end it.
func (f *flow) cut(reason string) {
	f.mu.Lock()
	if f.closed {
		f.mu.Unlock()
		return
	}
	f.closed = true
	if f.record.Reason == "" {
		f.record.Reason = reason
	}
	abort := f.abort
	f.mu.Unlock()
	f.cancel()
	for _, call := range abort {
		call()
	}
}

// end logs the flow for the last time.
func (f *flow) end() {
	f.cancel()
	f.link.mu.Lock()
	delete(f.link.flows, f)
	f.link.mu.Unlock()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ended, f.closed = true, true
	f.record.EndedAt = protocol.Now()
	f.record.BytesUp, f.record.BytesDown = f.up.Load(), f.down.Load()
	f.link.log(f.record)
}

// report logs an open flow if it moved data since the last time.
func (f *flow) report() {
	f.mu.Lock()
	defer f.mu.Unlock()
	up, down := f.up.Load(), f.down.Load()
	if f.ended || up == f.record.BytesUp && down == f.record.BytesDown {
		return
	}
	f.record.BytesUp, f.record.BytesDown = up, down
	f.link.log(f.record)
}

// named takes the server name from the start of a TLS connection.
func (f *flow) named(name string, encrypted bool) {
	// With an encrypted hello the readable name can be a cover. A name from DNS
	// is better then. Browsers also pretend to have one, so a name that DNS
	// knows is the real one.
	if encrypted && f.link.names.newest(f.dst.Addr()) != "" && !f.link.names.has(f.dst.Addr(), name) {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ended || f.record.Name == name {
		return
	}
	f.record.Name = name
	f.record.BytesUp, f.record.BytesDown = f.up.Load(), f.down.Load()
	f.link.log(f.record)
}

// failed keeps why an allowed connection was not made.
func (f *flow) failed(err error) {
	reason := "The other side could not be reached"
	var timeout net.Error
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		reason = "The other side refused the connection"
	case errors.As(err, &timeout) && timeout.Timeout():
		reason = "The other side did not answer"
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.record.Reason == "" {
		f.record.Reason = reason
	}
}

// reportOpen logs open flows now and then.
func (l *link) reportOpen() {
	ticker := time.NewTicker(reportEvery)
	defer ticker.Stop()
	for {
		select {
		case <-l.ctx.Done():
			return
		case <-ticker.C:
		}
		l.mu.Lock()
		open := make([]*flow, 0, len(l.flows))
		for f := range l.flows {
			open = append(open, f)
		}
		l.mu.Unlock()
		for _, f := range open {
			f.report()
		}
	}
}

type quietKey struct {
	network string
	dst     netip.AddrPort
	name    string
}

// blocked logs something that was not let through. The same target is logged
// once in a while, not for every packet.
func (l *link) blocked(network string, dst netip.AddrPort, name, reason string) {
	now := time.Now()
	key := quietKey{network, dst, name}
	l.mu.Lock()
	if at, ok := l.quiet[key]; l.closed || ok && now.Sub(at) < blockedAgain {
		l.mu.Unlock()
		return
	}
	if !l.blockedLog.Allow() {
		// Say it once instead of leaving a silent hole.
		key = quietKey{}
		if at, ok := l.quiet[key]; ok && now.Sub(at) < blockedAgain {
			l.mu.Unlock()
			return
		}
		reason += ". There are too many blocked attempts to list them all"
	}
	if len(l.quiet) >= maxQuiet {
		clear(l.quiet)
	}
	l.quiet[key] = now
	l.nextID++
	id := l.nextID
	l.mu.Unlock()
	at := protocol.Now()
	l.log(protocol.Connection{
		ID: id, At: at, EndedAt: at, Protocol: network, Address: dst.Addr().String(), Port: dst.Port(),
		Name: name, Reason: reason,
	})
}

// blockedName logs a name that was not looked up. The question went to the
// gateway, so that is its address.
func (l *link) blockedName(network, name, reason string) {
	l.blocked(network, netip.AddrPortFrom(gatewayIP, dnsPort), cleanName(name), reason)
}

func (l *link) handleTCP(r *tcp.ForwarderRequest) {
	if !l.begin() {
		r.Complete(false)
		return
	}
	defer l.work.Done()
	dst := r.ID().Local
	if dst == netip.AddrPortFrom(gatewayIP, dnsPort) {
		l.handleDNSConn(r)
		return
	}
	f := l.open("tcp", dst)
	if f == nil {
		r.Complete(true)
		return
	}
	defer f.end()
	outside, err := l.wall.dial(f.ctx, "tcp", dst)
	if err != nil {
		f.failed(err)
		r.Complete(true)
		return
	}
	defer outside.Close() //nolint:errcheck // both sides are done or broken
	if !f.onCut(func() { reset(outside) }) {
		r.Complete(true)
		return
	}
	var queue waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&queue)
	r.Complete(false)
	if tcpErr != nil {
		return // the machine gave up in the meantime
	}
	l.mu.Lock()
	many := len(l.flows) > manyFlows
	l.mu.Unlock()
	if many {
		ep.SocketOptions().SetSendBufferSize(smallFlowBuffer, true)
		ep.SocketOptions().SetReceiveBufferSize(smallFlowBuffer, true)
	}
	inside := gonet.NewTCPConn(&queue, ep)
	defer inside.Close() //nolint:errcheck // same
	if !f.onCut(ep.Abort) {
		return
	}
	f.relayTCP(inside, outside)
}

// reset closes a connection so that the other side sees it was broken off.
func reset(conn net.Conn) {
	if c, ok := conn.(*net.TCPConn); ok {
		_ = c.SetLinger(0)
	}
	_ = conn.Close()
}

type halfCloser interface{ CloseWrite() error }

var (
	upBuffers   = sync.Pool{New: func() any { return new([32 << 10]byte) }}
	downBuffers = sync.Pool{New: func() any { return new([64 << 10]byte) }}
)

func (f *flow) relayTCP(inside, outside net.Conn) {
	var both sync.WaitGroup
	both.Go(func() {
		buffer := upBuffers.Get().(*[32 << 10]byte)
		defer upBuffers.Put(buffer)
		var tls hello
		f.finish(outside, pump(outside, inside, buffer[:], &f.up, func(b []byte) {
			if name, encrypted, ok := tls.feed(b); ok {
				f.named(name, encrypted)
			}
		}))
	})
	buffer := downBuffers.Get().(*[64 << 10]byte)
	f.finish(inside, pump(inside, outside, buffer[:], &f.down, nil))
	downBuffers.Put(buffer)
	both.Wait()
}

// finish passes on how one direction ended: an end as an end, and a broken
// connection as a broken one.
func (f *flow) finish(to net.Conn, err error) {
	if err == nil {
		if half, ok := to.(halfCloser); ok {
			err = half.CloseWrite()
		}
	}
	if err != nil {
		f.cut("")
	}
}

// pump copies until the end and counts. look sees what goes by first.
func pump(dst io.Writer, src io.Reader, buffer []byte, count *atomic.Uint64, look func([]byte)) error {
	for {
		n, err := src.Read(buffer)
		if n > 0 {
			if look != nil {
				look(buffer[:n])
			}
			written, writeErr := dst.Write(buffer[:n])
			count.Add(uint64(max(written, 0)))
			if writeErr != nil {
				return writeErr
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// handleUDP starts a flow for the first packet between two ports. False makes
// the stack tell the machine that nobody is there.
func (l *link) handleUDP(r *udp.ForwarderRequest) bool {
	if !l.begin() {
		return false
	}
	dst := r.ID().Local
	f := l.open("udp", dst)
	if f == nil {
		l.work.Done()
		return false
	}
	fail := func(err error) bool {
		f.failed(err)
		f.end()
		l.work.Done()
		return false
	}
	// This does not wait for anything, a UDP socket only remembers the address.
	outside, err := l.wall.dial(f.ctx, "udp", dst)
	if err != nil {
		return fail(err)
	}
	var queue waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&queue)
	if tcpErr != nil {
		_ = outside.Close()
		fail(errors.New(tcpErr.String()))
		return true // the request is used up
	}
	inside := gonet.NewUDPConn(&queue, ep)
	stop := func() {
		_ = inside.Close()
		_ = outside.Close()
	}
	go func() {
		defer l.work.Done()
		defer f.end()
		defer f.cut("")
		if f.onCut(stop) {
			f.relayUDP(inside, outside)
		}
	}()
	return true
}

var datagrams = sync.Pool{New: func() any { return new([65535]byte) }}

// relayUDP copies packets both ways until none came for a while.
func (f *flow) relayUDP(inside, outside net.Conn) {
	idle := udpIdle
	isDNS := f.dst.Port() == dnsPort
	if isDNS {
		idle = udpDNSIdle
	}
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	pass := func(to, from net.Conn, count *atomic.Uint64, look func([]byte)) {
		defer f.cut("")
		buffer := datagrams.Get().(*[65535]byte)
		defer datagrams.Put(buffer)
		for {
			_ = from.SetReadDeadline(time.Unix(0, last.Load()).Add(idle))
			n, err := from.Read(buffer[:])
			var timeout net.Error
			if errors.As(err, &timeout) && timeout.Timeout() && time.Since(time.Unix(0, last.Load())) < idle {
				continue // the other direction is still busy
			}
			if err != nil {
				return
			}
			last.Store(time.Now().UnixNano())
			if look != nil {
				look(buffer[:n])
			}
			if _, err := to.Write(buffer[:n]); err == nil {
				count.Add(uint64(n))
			}
		}
	}
	var both sync.WaitGroup
	both.Go(func() { pass(outside, inside, &f.up, nil) })
	var look func([]byte)
	if isDNS {
		// A machine with its own name server still gets names in the log.
		look = f.link.learnAnswer
	}
	pass(inside, outside, &f.down, look)
	both.Wait()
}

// learnAnswer takes the names out of a DNS answer. They are only shown, never
// used to decide anything.
func (l *link) learnAnswer(message []byte) {
	if len(message) < dnsHeaderSize {
		return
	}
	asked := append([]byte(nil), message...)
	asked[2] &^= 0x80 // read the answer as its own question
	q, err := parseQuestion(asked)
	if err != nil {
		return
	}
	if addrs, err := parseAnswer(message, q); err == nil {
		l.names.learn(q.name, addrs)
	}
}

// serveDNS answers DNS over UDP on the gateway.
func (l *link) serveDNS() error {
	conn, err := gonet.DialUDP(l.stack, &tcpip.FullAddress{NIC: nicID, Addr: gatewayIP, Port: dnsPort}, nil, ipv4.ProtocolNumber)
	if err != nil {
		return fmt.Errorf("could not start DNS for a machine: %w", err)
	}
	context.AfterFunc(l.ctx, func() { _ = conn.Close() })
	l.work.Go(func() {
		buffer := make([]byte, maxDNSMessage)
		for {
			n, from, err := conn.ReadFrom(buffer)
			if err != nil {
				if l.ctx.Err() != nil {
					return
				}
				continue
			}
			select {
			case l.questions <- struct{}{}:
			default:
				continue // too many at once, the machine asks again
			}
			message := append([]byte(nil), buffer[:n]...)
			l.work.Go(func() {
				defer func() { <-l.questions }()
				if answer := l.answerDNS(l.ctx, "udp", message); answer != nil {
					_, _ = conn.WriteTo(answer, from)
				}
			})
		}
	})
	return nil
}

// handleDNSConn answers DNS over TCP on the gateway.
func (l *link) handleDNSConn(r *tcp.ForwarderRequest) {
	select {
	case l.dnsConns <- struct{}{}:
		defer func() { <-l.dnsConns }()
	default:
		r.Complete(true)
		return
	}
	var queue waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&queue)
	r.Complete(false)
	if tcpErr != nil {
		return
	}
	conn := gonet.NewTCPConn(&queue, ep)
	defer conn.Close() //nolint:errcheck // nothing to save
	stop := context.AfterFunc(l.ctx, ep.Abort)
	defer stop()
	for {
		_ = conn.SetDeadline(time.Now().Add(dnsIdle))
		message, err := readDNSMessage(conn)
		if err != nil {
			return
		}
		answer := l.answerDNS(l.ctx, "tcp", message)
		if answer == nil || writeDNSMessage(conn, answer) != nil {
			return
		}
	}
}
