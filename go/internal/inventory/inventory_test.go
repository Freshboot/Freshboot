package inventory

import (
	"bytes"
	"errors"
	"io"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
)

func TestList(t *testing.T) {
	items := []Item{
		{Kind: Account, Name: "user", Value: "/home/user"},
		{Kind: Folder, Name: "/etc", Mode: 0o755},
		{Kind: File, Name: "/etc/a\tstrange\nname\\", Mode: 0o4755, Size: 12, Time: 1766800000123, Hash: strings.Repeat("ab", 16)},
		{Kind: Link, Name: "/etc/link", Mode: 0o777, Value: "../else where"},
		{Kind: Folder, Name: "/etc.d", Mode: 0o755},
		{Kind: File, Name: "/not utf-8 \xff"},
		{Kind: Package, Name: "bash", Value: "5.2"},
		{Kind: Setting, Name: "/org/gnome/x", Value: "'\r'"},
	}
	var text bytes.Buffer
	writer := NewWriter(&text)
	for _, item := range items {
		if err := writer.Write(item); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Write(items[1]); err == nil {
		t.Error("an item in the wrong place was written")
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	var got []Item
	reader := NewReader(&text)
	for {
		item, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, item)
	}
	if !reflect.DeepEqual(got, items) {
		t.Errorf("got %+v", got)
	}
}

func TestOrder(t *testing.T) {
	names := []string{"/a", "/a/b", "/a/b/c", "/a/c", "/a b", "/a-b", "/a.b", "/ab"}
	items := make([]Item, 0, len(names))
	for _, name := range names {
		items = append(items, Item{Kind: File, Name: name})
	}
	if !slices.IsSortedFunc(items, Compare) {
		t.Error("the order of paths is not the one of a walk")
	}
	for _, names := range [][2]string{{`/a-1`, `/a\x2d`}, {`C:\a\b`, `C:\a b`}} {
		if Compare(Item{Kind: File, Name: names[0]}, Item{Kind: File, Name: names[1]}) >= 0 {
			t.Errorf("%s does not come before %s", names[0], names[1])
		}
	}
	if Compare(Item{Kind: File, Name: "/a"}, Item{Kind: Folder, Name: "/a"}) != 0 {
		t.Error("a path has two places")
	}
}

func TestBrokenLists(t *testing.T) {
	for _, text := range []string{
		"F", "Q\t/a", "F\t/a\t9", "F\t/a\t755\t-1", "F\t/a\t755\tten", "F\t/a\\x", "F\t/a\\", "F\t/b\nF\t/a", "F\t/a\nF\t/a",
		"F\t/a\t1\t1\t1\t1\t1\t1", "\t/a", "F\t/a\t1\t1\t1\tabcd", strings.Repeat("a", maxLine+1),
	} {
		reader := NewReader(strings.NewReader(text))
		var err error
		for err == nil {
			_, err = reader.Next()
		}
		if errors.Is(err, io.EOF) {
			t.Errorf("%.40q was read", text)
		}
	}
}

func TestStoppedInALine(t *testing.T) {
	stopped := errors.New("the machine is gone")
	reader := NewReader(io.MultiReader(strings.NewReader("F\t/a\nF\t/b\t9"), iotest.ErrReader(stopped)))
	if _, err := reader.Next(); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.Next(); !errors.Is(err, stopped) {
		t.Errorf("got %v", err)
	}
}

func FuzzReader(f *testing.F) {
	f.Add([]byte("F\t/a\t755\t1\t2\t\tc\nP\tbash\t\t\t\t\t5"))
	f.Fuzz(func(t *testing.T, text []byte) {
		reader := NewReader(bytes.NewReader(text))
		var out bytes.Buffer
		writer := NewWriter(&out)
		for {
			item, err := reader.Next()
			if err != nil {
				return
			}
			if err := writer.Write(item); err != nil {
				t.Fatal(err)
			}
		}
	})
}
