//go:build linux

package process

import (
	"bytes"
	"strings"
	"testing"
)

func TestTail(t *testing.T) {
	var out Tail
	for range 10 {
		_, _ = out.Write(bytes.Repeat([]byte("x"), tailSize))
	}
	_, _ = out.Write([]byte(strings.Repeat("\na line", 50) + "\nthe end\n"))
	if text := out.String(); strings.Count(text, "\n") != tailLines-1 || !strings.HasSuffix(text, "a line\nthe end") {
		t.Errorf("kept %q", text)
	}
}
