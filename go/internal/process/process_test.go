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
	_, _ = out.Write([]byte("the end\n"))
	if text := out.String(); len(text) > tailSize || !strings.HasSuffix(text, "the end") {
		t.Errorf("kept %d bytes", len(text))
	}
}
