package netwall

import (
	"encoding/binary"
	"net/netip"
	"slices"
	"strings"
	"sync"
)

const (
	maxNamedAddresses = 4096
	maxNamesEach      = 8
)

// names remembers which names led to an address, only to show them.
type names struct {
	mu     sync.Mutex
	byAddr map[netip.Addr][]string // the newest last
}

func (n *names) learn(name string, addrs []netip.Addr) {
	name = cleanName(name)
	if name == "" {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, addr := range addrs {
		known := n.byAddr[addr]
		if known == nil && len(n.byAddr) >= maxNamedAddresses {
			for old := range n.byAddr { // any one of them
				delete(n.byAddr, old)
				break
			}
		}
		known = slices.DeleteFunc(known, func(old string) bool { return old == name })
		if len(known) >= maxNamesEach {
			known = known[1:]
		}
		if n.byAddr == nil {
			n.byAddr = map[netip.Addr][]string{}
		}
		n.byAddr[addr] = append(known, name)
	}
}

// newest is the last name that led to this address, or "".
func (n *names) newest(addr netip.Addr) string {
	n.mu.Lock()
	defer n.mu.Unlock()
	if known := n.byAddr[addr]; len(known) > 0 {
		return known[len(known)-1]
	}
	return ""
}

func (n *names) has(addr netip.Addr, name string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Contains(n.byAddr[addr], name)
}

// cleanName makes a name from a machine safe to show, or "" if it is not a name.
func cleanName(name string) string {
	name = strings.ToLower(strings.TrimSuffix(name, "."))
	if name == "" || len(name) > 253 {
		return ""
	}
	for i := range len(name) {
		c := name[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' && c != '_' && c != '.' {
			return ""
		}
	}
	return name
}

// maxHello is how much of a connection is looked at to find the TLS name.
const maxHello = 16 << 10

// hello finds the server name at the start of a TLS connection. It keeps only
// what it needs until it knows, and never the content.
type hello struct {
	done bool
	seen []byte
}

// feed takes the next bytes. found is true once there is a name. encrypted says
// that the real name may be hidden and this one may only be a cover.
func (h *hello) feed(b []byte) (name string, encrypted, found bool) {
	if h.done {
		return "", false, false
	}
	h.seen = append(h.seen, b[:min(len(b), maxHello-len(h.seen))]...)
	name, encrypted, more := parseHello(h.seen)
	if more && len(h.seen) < maxHello {
		return "", false, false
	}
	h.done, h.seen = true, nil
	name = cleanName(name)
	return name, encrypted, name != ""
}

// cut takes size bytes from the front of b.
func cut(b *[]byte, size int) ([]byte, bool) {
	if len(*b) < size {
		return nil, false
	}
	front := (*b)[:size]
	*b = (*b)[size:]
	return front, true
}

// cutVector takes bytes with their length in front, written in lengthSize bytes.
func cutVector(b *[]byte, lengthSize int) ([]byte, bool) {
	length, ok := cut(b, lengthSize)
	if !ok {
		return nil, false
	}
	size := 0
	for _, c := range length {
		size = size<<8 | int(c)
	}
	return cut(b, size)
}

// parseHello reads the server name of a ClientHello. more means it is not
// complete yet.
func parseHello(b []byte) (name string, encrypted, more bool) {
	const (
		recordHandshake = 22
		clientHello     = 1
		extServerName   = 0
		extECH          = 0xfe0d
	)
	// The hello can be spread over several records.
	var message []byte
	for {
		if len(b) > 0 && b[0] != recordHandshake {
			return "", false, false
		}
		head, ok := cut(&b, 3)
		if !ok {
			return "", false, true
		}
		if head[1] != 3 {
			return "", false, false
		}
		record, ok := cutVector(&b, 2)
		if !ok {
			return "", false, true
		}
		if len(record) == 0 {
			return "", false, false
		}
		message = append(message, record...)
		if message[0] != clientHello {
			return "", false, false
		}
		if len(message) >= 4 && len(message) >= 4+(int(message[1])<<16|int(message[2])<<8|int(message[3])) {
			break
		}
	}
	message = message[1:]
	body, _ := cutVector(&message, 3)
	if _, ok := cut(&body, 2+32); !ok { // version and random
		return "", false, false
	}
	for _, lengthSize := range []int{1, 2, 1} { // session, ciphers, compression
		if _, ok := cutVector(&body, lengthSize); !ok {
			return "", false, false
		}
	}
	extensions, ok := cutVector(&body, 2)
	if !ok {
		return "", false, false
	}
	for len(extensions) > 0 {
		kind, ok := cut(&extensions, 2)
		if !ok {
			return "", false, false
		}
		value, ok := cutVector(&extensions, 2)
		if !ok {
			return "", false, false
		}
		switch binary.BigEndian.Uint16(kind) {
		case extECH:
			encrypted = true
		case extServerName:
			list, _ := cutVector(&value, 2)
			for len(list) > 0 {
				nameType, _ := cut(&list, 1)
				host, ok := cutVector(&list, 2)
				if !ok {
					break
				}
				if nameType[0] == 0 {
					name = string(host)
				}
			}
		}
	}
	return name, encrypted, false
}
