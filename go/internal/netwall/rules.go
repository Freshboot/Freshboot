package netwall

import (
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// special is a range that is not the public internet.
type special struct {
	prefix netip.Prefix
	reason string
	// never is for ranges no allow entry can open, because they lead back to
	// this computer or to nobody.
	never bool
}

// The IANA special purpose registries, and one address of a cloud provider.
// The first match counts.
var specials = []special{
	{netip.MustParsePrefix("127.0.0.0/8"), "Loopback addresses are blocked", true},
	{netip.MustParsePrefix("0.0.0.0/8"), "Reserved addresses are blocked", true},
	{netip.MustParsePrefix("169.254.0.0/16"), "Link local addresses are blocked", true},
	{netip.MustParsePrefix("224.0.0.0/4"), "Multicast is blocked", true},
	{netip.MustParsePrefix("255.255.255.255/32"), "Broadcast is blocked", true},
	{netip.MustParsePrefix("240.0.0.0/4"), "Reserved addresses are blocked", true},
	// Azure answers machines of its customers here.
	{netip.MustParsePrefix("168.63.129.16/32"), "Cloud metadata addresses are blocked", true},
	{netip.MustParsePrefix("10.0.0.0/8"), "Private addresses are blocked", false},
	{netip.MustParsePrefix("172.16.0.0/12"), "Private addresses are blocked", false},
	{netip.MustParsePrefix("192.168.0.0/16"), "Private addresses are blocked", false},
	{netip.MustParsePrefix("100.64.0.0/10"), "Private addresses are blocked", false},
	{netip.MustParsePrefix("192.0.0.0/24"), "Reserved addresses are blocked", false},
	{netip.MustParsePrefix("192.0.2.0/24"), "Reserved addresses are blocked", false},
	{netip.MustParsePrefix("192.88.99.0/24"), "Reserved addresses are blocked", false},
	{netip.MustParsePrefix("198.18.0.0/15"), "Reserved addresses are blocked", false},
	{netip.MustParsePrefix("198.51.100.0/24"), "Reserved addresses are blocked", false},
	{netip.MustParsePrefix("203.0.113.0/24"), "Reserved addresses are blocked", false},

	{netip.MustParsePrefix("::1/128"), "Loopback addresses are blocked", true},
	{netip.MustParsePrefix("fe80::/10"), "Link local addresses are blocked", true},
	{netip.MustParsePrefix("ff00::/8"), "Multicast is blocked", true},
	{netip.MustParsePrefix("fc00::/7"), "Private addresses are blocked", false},
	{netip.MustParsePrefix("fec0::/10"), "Private addresses are blocked", false},
	// These carry an IPv4 address inside, which could be a private one.
	{netip.MustParsePrefix("::ffff:0:0/96"), "IPv4 addresses inside IPv6 are blocked", true},
	{netip.MustParsePrefix("::ffff:0:0:0/96"), "IPv4 addresses inside IPv6 are blocked", true},
	{netip.MustParsePrefix("64:ff9b::/96"), "IPv4 addresses inside IPv6 are blocked", true},
	{netip.MustParsePrefix("64:ff9b:1::/48"), "IPv4 addresses inside IPv6 are blocked", true},
	{netip.MustParsePrefix("2002::/16"), "IPv4 addresses inside IPv6 are blocked", true},
	{netip.MustParsePrefix("2001::/32"), "IPv4 addresses inside IPv6 are blocked", true},
	{netip.MustParsePrefix("2001::/23"), "Reserved addresses are blocked", true},
	{netip.MustParsePrefix("2001:db8::/32"), "Reserved addresses are blocked", true},
	{netip.MustParsePrefix("3fff::/20"), "Reserved addresses are blocked", true},
}

// Only this part of IPv6 is handed out as public addresses.
var publicIPv6 = netip.MustParsePrefix("2000::/3")

const (
	reasonOff     = "The network of this machine is turned off"
	reasonServer  = "The address of the Freshboot server is blocked"
	reasonHost    = "The address of the host is blocked"
	reasonMail    = "Sending mail on port 25 is blocked"
	reasonUnknown = "The address could not be checked"
)

const mailPort = 25

func findSpecial(addr netip.Addr) (special, bool) {
	for _, s := range specials {
		if s.prefix.Contains(addr) {
			return s, true
		}
	}
	if addr.Is6() && !publicIPv6.Contains(addr) {
		return special{reason: "Reserved addresses are blocked", never: true}, true
	}
	return special{}, false
}

type allowRule struct {
	prefix netip.Prefix
	ports  []uint16
}

// rules is a checked policy. It never changes once it is made.
type rules struct {
	off   bool
	allow []allowRule
	block []netip.Prefix
}

// Check says why a policy can't work.
func Check(policy protocol.NetworkPolicy) error {
	if _, err := newRules(policy); err != nil {
		return err
	}
	return checkConditions(policy.Conditions)
}

func newRules(policy protocol.NetworkPolicy) (*rules, error) {
	r := &rules{}
	switch policy.Mode {
	case protocol.NetworkInternet:
	case protocol.NetworkOff:
		r.off = true
	default:
		return nil, fmt.Errorf("unknown network mode %q", policy.Mode)
	}
	for _, entry := range policy.Allow {
		prefix, err := parsePrefix(entry.Address)
		if err != nil {
			return nil, err
		}
		for _, s := range specials {
			if s.never && s.prefix.Bits() <= prefix.Bits() && s.prefix.Contains(prefix.Addr()) {
				return nil, fmt.Errorf("%s can not be allowed: %s", entry.Address, s.reason)
			}
		}
		if innerNet.Bits() <= prefix.Bits() && innerNet.Contains(prefix.Addr()) {
			return nil, fmt.Errorf("%s can not be allowed: every machine uses %s inside", entry.Address, innerNet)
		}
		r.allow = append(r.allow, allowRule{prefix, slices.Clone(entry.Ports)})
	}
	for _, address := range policy.Block {
		prefix, err := parsePrefix(address)
		if err != nil {
			return nil, err
		}
		r.block = append(r.block, prefix)
	}
	return r, nil
}

// parsePrefix reads an address or a range. An IPv4 address written as IPv6 is
// the IPv4 address.
func parsePrefix(text string) (netip.Prefix, error) {
	if addr, err := netip.ParseAddr(text); err == nil {
		addr = addr.Unmap().WithZone("")
		return netip.PrefixFrom(addr, addr.BitLen()), nil
	}
	prefix, err := netip.ParsePrefix(text)
	if err != nil || prefix.Addr().Is4In6() {
		return netip.Prefix{}, fmt.Errorf("%q is not an address or a range", text)
	}
	return prefix.Masked(), nil
}

// check says why an address can't be reached, or "" when it can. Port 0 asks if
// any port can be reached.
func (r *rules) check(addr netip.Addr, port uint16, own func() ([]netip.Addr, error)) string {
	if r.off {
		return reasonOff
	}
	if !addr.IsValid() || addr.Zone() != "" {
		return reasonUnknown
	}
	plain := addr.Unmap()
	for _, prefix := range r.block {
		if prefix.Contains(plain) {
			return reasonServer
		}
	}
	special, isSpecial := findSpecial(addr)
	if isSpecial && special.never {
		return special.reason
	}

	// What the allow list says about this address: at all, for exactly this port,
	// and for exactly this address.
	allowed, namedPort, namedAddress := false, false, false
	for _, entry := range r.allow {
		if !entry.prefix.Contains(addr) {
			continue
		}
		if port != 0 && len(entry.ports) > 0 && !slices.Contains(entry.ports, port) {
			continue
		}
		allowed = true
		namedPort = namedPort || len(entry.ports) > 0
		namedAddress = namedAddress || entry.prefix.IsSingleIP()
	}

	mine, err := own()
	if err != nil {
		return reasonUnknown
	}
	// A range that happens to have the host in it does not open the host.
	if slices.Contains(mine, addr) && !namedAddress {
		return reasonHost
	}
	if isSpecial && !allowed {
		return special.reason
	}
	if port == mailPort && !namedPort {
		return reasonMail
	}
	return ""
}

// hostAddresses knows the addresses of this computer. They change while the
// program runs, for example when Docker makes a network.
type hostAddresses struct {
	mu   sync.Mutex
	read func() ([]net.Addr, error)
	at   time.Time
	list []netip.Addr
}

func (h *hostAddresses) get() ([]netip.Addr, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.at.IsZero() && time.Since(h.at) < 2*time.Second {
		return h.list, nil
	}
	addrs, err := h.read()
	if err != nil {
		return nil, err
	}
	list := make([]netip.Addr, 0, len(addrs))
	for _, addr := range addrs {
		if network, ok := addr.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(network.IP); ok {
				list = append(list, ip.Unmap())
			}
		}
	}
	h.at, h.list = time.Now(), list
	return list, nil
}
