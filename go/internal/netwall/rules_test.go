package netwall

import (
	"net/netip"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func nothingOwn() ([]netip.Addr, error) { return nil, nil }

func TestRulesForAddresses(t *testing.T) {
	r, err := newRules(protocol.NetworkPolicy{Mode: protocol.NetworkInternet})
	if err != nil {
		t.Fatal(err)
	}
	blocked := append([]string{
		"::", "::1", "::7f00:1", "fe80::1", "fec0::1", "fc00::1", "fd7a:115c:a1e0::1", "ff02::1",
		"::ffff:127.0.0.1", "::ffff:192.168.50.1", "::ffff:8.8.8.8", "::ffff:0:192.168.50.1",
		"64:ff9b::c0a8:3201", "64:ff9b::808:808", "64:ff9b:1::a00:1", "2002:c0a8:3201::1", "2001::1",
		"2001:db8::1", "3fff::1", "100::1", "5f00::1", "fe80::1%eth0", "2606:4700::1111%eth0",
	}, blockedTargets...)
	for _, text := range blocked {
		if reason := r.check(netip.MustParseAddr(text), 443, nothingOwn); reason == "" {
			t.Errorf("%s is allowed", text)
		}
	}
	for _, text := range []string{
		"1.1.1.1", "8.8.8.8", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0",
		"169.253.255.255", "169.255.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0", "198.17.255.255",
		"198.20.0.0", "223.255.255.255", "2606:4700:4700::1111", "2a00:1450::1",
	} {
		if reason := r.check(netip.MustParseAddr(text), 443, nothingOwn); reason != "" {
			t.Errorf("%s: %s", text, reason)
		}
	}
	if r.check(netip.Addr{}, 443, nothingOwn) == "" {
		t.Error("no address at all is allowed")
	}
}

// A wide range can't open what leads back to the host.
func TestWideAllowEntry(t *testing.T) {
	r, err := newRules(protocol.NetworkPolicy{Mode: protocol.NetworkInternet, Allow: []protocol.NetworkAllow{{Address: "0.0.0.0/0"}, {Address: "::/0"}, {Address: "10.0.0.9"}}, Block: []string{"10.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	own := func() ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("10.0.0.8"), netip.MustParseAddr("10.0.0.9")}, nil
	}
	for text, open := range map[string]bool{
		"127.0.0.1": false, "169.254.169.254": false, "::1": false, "::ffff:10.0.0.2": false, "255.255.255.255": false,
		"10.0.0.1": false, "10.0.0.8": false, "10.0.0.9": true, "10.0.0.2": true, "fd00::1": true,
	} {
		if reason := r.check(netip.MustParseAddr(text), 80, own); (reason == "") != open {
			t.Errorf("%s: %q", text, reason)
		}
	}
}
