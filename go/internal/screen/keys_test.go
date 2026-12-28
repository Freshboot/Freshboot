//go:build linux

package screen

import (
	"slices"
	"testing"
)

func TestKeyParts(t *testing.T) {
	for text, want := range map[string][]string{
		"":            nil,
		"abcde":       {"abcd", "e"},
		"Hi you all!": {"Hi ", "you ", "all", "!"},
		"ABC":         {"AB", "C"},
	} {
		parts, ok := KeyParts(text, 8)
		if !ok || !slices.Equal(parts, want) {
			t.Errorf("%q gives %q, %v", text, parts, ok)
		}
	}
	if _, ok := KeyParts("é", 8); ok {
		t.Error("é has no key")
	}
}
