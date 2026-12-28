package netwall

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

const (
	dnsPort = 53
	// The most questions of one machine that are being answered at once.
	maxDNSQuestions = 64
	dnsTryTimeout   = 2 * time.Second
	dnsTotalTimeout = 5 * time.Second
	maxDNSMessage   = 65535
	dnsHeaderSize   = 12
)

// Names that only mean something in one network. They are not asked outside, so
// what the host calls its neighbors stays with the host.
var localDomains = []string{
	"alt", "corp", "home", "home.arpa", "internal", "intranet", "invalid", "lan",
	"local", "localdomain", "localhost", "onion", "private", "service.arpa", "test", "workgroup",
}

// question is what a machine asked.
type question struct {
	header dnsmessage.Header
	dnsmessage.Question
	name string // small letters, without the last dot
}

func parseQuestion(message []byte) (question, error) {
	var p dnsmessage.Parser
	header, err := p.Start(message)
	if err != nil {
		return question{}, err
	}
	if header.Response || header.OpCode != 0 {
		return question{}, errors.New("not a question")
	}
	first, err := p.Question()
	if err != nil {
		return question{}, err
	}
	if _, err := p.Question(); !errors.Is(err, dnsmessage.ErrSectionDone) {
		return question{}, errors.New("not one question")
	}
	return question{header, first, strings.ToLower(strings.TrimSuffix(first.Name.String(), "."))}, nil
}

// parseAnswer checks that a message answers the question and gives the
// addresses in it.
func parseAnswer(message []byte, q question) ([]netip.Addr, error) {
	var p dnsmessage.Parser
	header, err := p.Start(message)
	if err != nil {
		return nil, err
	}
	if !header.Response {
		return nil, errors.New("not an answer")
	}
	asked, err := p.Question()
	if err != nil {
		return nil, err
	}
	if asked.Type != q.Type || asked.Class != q.Class || !strings.EqualFold(asked.Name.String(), q.Name.String()) {
		return nil, errors.New("an answer to another question")
	}
	if err := p.SkipAllQuestions(); err != nil {
		return nil, err
	}
	var addrs []netip.Addr
	for {
		head, err := p.AnswerHeader()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			return addrs, nil
		}
		if err != nil {
			// A cut answer has no address the machine could use. It asks again
			// over TCP.
			if header.Truncated {
				return addrs, nil
			}
			return nil, err
		}
		switch head.Type {
		case dnsmessage.TypeA:
			body, err := p.AResource()
			if err != nil {
				return nil, err
			}
			addrs = append(addrs, netip.AddrFrom4(body.A))
		case dnsmessage.TypeAAAA:
			body, err := p.AAAAResource()
			if err != nil {
				return nil, err
			}
			addrs = append(addrs, netip.AddrFrom16(body.AAAA))
		default:
			if err := p.SkipAnswer(); err != nil {
				return nil, err
			}
		}
	}
}

// reply makes an answer without records.
func (q question) reply(code dnsmessage.RCode) []byte {
	b := dnsmessage.NewBuilder(nil, dnsmessage.Header{
		ID:                 q.header.ID,
		Response:           true,
		RecursionDesired:   q.header.RecursionDesired,
		RecursionAvailable: true,
		RCode:              code,
	})
	if b.StartQuestions() != nil || b.Question(q.Question) != nil {
		return nil
	}
	message, err := b.Finish()
	if err != nil {
		return nil
	}
	return message
}

// isLocal says if a question is about the network of the host.
func (q question) isLocal(r *rules, own func() ([]netip.Addr, error)) bool {
	if before, ok := strings.CutSuffix(q.name, ".in-addr.arpa"); ok {
		// 4.3.2.1.in-addr.arpa asks for the name of 1.2.3.4.
		parts := strings.Split(before, ".")
		var b [4]byte
		if len(parts) != len(b) {
			return true
		}
		for i, part := range parts {
			n, err := strconv.ParseUint(part, 10, 8)
			if err != nil {
				return true
			}
			b[len(b)-1-i] = byte(n)
		}
		return r.check(netip.AddrFrom4(b), 0, own) != ""
	}
	if q.name == "ip6.arpa" || strings.HasSuffix(q.name, ".ip6.arpa") {
		return true
	}
	if !strings.Contains(q.name, ".") {
		// A resolver inside the machine that checks signatures asks for these
		// about "com" and the root.
		const typeDS, typeDNSKEY = 43, 48
		return q.Type != typeDS && q.Type != typeDNSKEY && q.Type != dnsmessage.TypeNS && q.Type != dnsmessage.TypeSOA
	}
	for _, domain := range localDomains {
		if strings.HasSuffix(q.name, "."+domain) {
			return true
		}
	}
	return false
}

// isPlain says if this is a question every resolver gets. The rest asks a
// resolver about itself, like its version, or for whole zones.
func (q question) isPlain() bool {
	return q.Class == dnsmessage.ClassINET && (q.Type < 128 || q.Type > 255)
}

// answerDNS answers one question of the machine, or gives nil for nonsense.
func (l *link) answerDNS(ctx context.Context, network string, message []byte) []byte {
	q, err := parseQuestion(message)
	if err != nil {
		return nil
	}
	rules, own := l.currentRules(), l.wall.own.get
	refuse := func(code dnsmessage.RCode, reason string) []byte {
		l.blockedName(network, q.name, reason)
		return q.reply(code)
	}
	if rules.off {
		return refuse(dnsmessage.RCodeRefused, reasonOff)
	}
	if !q.isPlain() {
		return refuse(dnsmessage.RCodeRefused, "Only plain questions about names are passed on")
	}
	if q.isLocal(rules, own) {
		return refuse(dnsmessage.RCodeNameError, "Names of local networks are not looked up")
	}
	if q.Type == dnsmessage.TypeAAAA {
		// There is no IPv6. Saying so at once keeps apps from trying it.
		return q.reply(dnsmessage.RCodeSuccess)
	}
	answer, addrs, err := l.wall.ask(ctx, network, message, q)
	if err != nil {
		return q.reply(dnsmessage.RCodeServerFailure)
	}
	for _, addr := range addrs {
		if reason := rules.check(addr, 0, own); reason != "" {
			return refuse(dnsmessage.RCodeNameError, fmt.Sprintf("The name leads to %s. %s", addr, reason))
		}
	}
	l.names.learn(q.name, addrs)
	return answer
}

// ask passes a question on to the resolvers of the host.
func (w *wall) ask(ctx context.Context, network string, message []byte, q question) ([]byte, []netip.Addr, error) {
	ctx, cancel := context.WithTimeout(ctx, dnsTotalTimeout)
	defer cancel()
	err := errors.New("the host has no resolver")
	for _, server := range w.resolvers.get() {
		var answer []byte
		var addrs []netip.Addr
		if answer, addrs, err = askOne(ctx, network, server, message, q); err == nil {
			return answer, addrs, nil
		}
	}
	return nil, nil, err
}

func askOne(ctx context.Context, network string, server netip.AddrPort, message []byte, q question) ([]byte, []netip.Addr, error) {
	ctx, cancel := context.WithTimeout(ctx, dnsTryTimeout)
	defer cancel()
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, network, server.String())
	if err != nil {
		return nil, nil, err
	}
	defer conn.Close() //nolint:errcheck // nothing to save
	stop := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Now()) })
	defer stop()

	// Our own number, so what the machine picked doesn't help to fake an answer.
	id := uint16(rand.Uint32())
	message = bytes.Clone(message)
	binary.BigEndian.PutUint16(message, id)
	tcp := network == "tcp"
	if tcp {
		err = writeDNSMessage(conn, message)
	} else {
		_, err = conn.Write(message)
	}
	if err != nil {
		return nil, nil, err
	}
	buffer := make([]byte, maxDNSMessage)
	for {
		var answer []byte
		if tcp {
			answer, err = readDNSMessage(conn)
		} else {
			var n int
			n, err = conn.Read(buffer)
			answer = buffer[:n]
		}
		if err != nil {
			return nil, nil, err
		}
		if len(answer) < dnsHeaderSize || binary.BigEndian.Uint16(answer) != id {
			if tcp {
				return nil, nil, errors.New("an answer to another question")
			}
			continue
		}
		addrs, err := parseAnswer(answer, q)
		if err != nil {
			return nil, nil, err
		}
		binary.BigEndian.PutUint16(answer, q.header.ID)
		return answer, addrs, nil
	}
}

// Over TCP every message has its length in front.

func readDNSMessage(r io.Reader) ([]byte, error) {
	var size [2]byte
	if _, err := io.ReadFull(r, size[:]); err != nil {
		return nil, err
	}
	message := make([]byte, binary.BigEndian.Uint16(size[:]))
	_, err := io.ReadFull(r, message)
	return message, err
}

func writeDNSMessage(w io.Writer, message []byte) error {
	if len(message) > maxDNSMessage {
		return errors.New("the message is too long")
	}
	_, err := w.Write(append(binary.BigEndian.AppendUint16(make([]byte, 0, 2+len(message)), uint16(len(message))), message...))
	return err
}

// resolvers knows the name servers of the host. Search domains and
// everything else in the file are left out on purpose.
type resolvers struct {
	file string
	mu   sync.Mutex
	at   time.Time
	list []netip.AddrPort
}

func (r *resolvers) get() []netip.AddrPort {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.at.IsZero() || time.Since(r.at) > 5*time.Second {
		content, err := os.ReadFile(r.file)
		if err == nil || r.list == nil {
			r.list = parseResolvConf(string(content))
		}
		r.at = time.Now()
	}
	return r.list
}

func parseResolvConf(content string) []netip.AddrPort {
	var list []netip.AddrPort
	for line := range strings.Lines(content) {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "nameserver" || len(list) == 3 {
			continue
		}
		if addr, err := netip.ParseAddr(fields[1]); err == nil {
			list = append(list, netip.AddrPortFrom(addr, dnsPort))
		}
	}
	if len(list) == 0 {
		// The same as every other program does without the file.
		list = append(list, netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), dnsPort))
	}
	return list
}
