//go:build linux

package android

import (
	"slices"
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

func TestReadFiles(t *testing.T) {
	text := strings.Join([]string{
		"drwxrwx--x", "771", "4096", "1767225600.5", "/data/a\nb", "",
		"-rw-------", "600", "12", "1767225600.25", "/data/a\nb/file", "",
		"lrwxrwxrwx", "777", "3", "1767225600", "/data/link", "../x",
		"srwxrwxrwx", "777", "0", "1", "/data/socket", "", "",
	}, "\x00")
	items, err := readFiles(strings.NewReader(text))
	if err != nil {
		t.Fatal(err)
	}
	want := []inventory.Item{
		{Kind: inventory.Folder, Name: "/data/a\nb", Mode: 0o771},
		{Kind: inventory.File, Name: "/data/a\nb/file", Mode: 0o600, Size: 12, Time: 1767225600250},
		{Kind: inventory.Link, Name: "/data/link", Mode: 0o777, Value: "../x"},
	}
	if !slices.Equal(items, want) {
		t.Errorf("got %+v", items)
	}
	for _, bad := range []string{"d\x00771", strings.Repeat("a", 2*maxField)} {
		if _, err := readFiles(strings.NewReader(bad)); err == nil {
			t.Errorf("took %.20q", bad)
		}
	}
}
