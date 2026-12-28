//go:build linux

package android

import (
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestChoose(t *testing.T) {
	phone := []string{"x86_64", "arm64-v8a"}
	message := func(number protowire.Number, parts ...string) string {
		return string(protowire.AppendString(protowire.AppendTag(nil, number, protowire.BytesType), strings.Join(parts, "")))
	}
	variant := func(names ...string) string {
		var all []string
		for _, name := range names {
			all = append(all, message(2, message(2, name)))
		}
		return message(1, message(1, "sdk"), message(2, message(1, "base"), strings.Join(all, "")))
	}
	table := variant("standalones/standalone.apk") + variant("splits/base-master.apk", "splits/base-x86_64.apk", "splits/base-arm64_v8a.apk") +
		variant("splits/base-master_2.apk", "splits/base-x86_64_2.apk", "splits/base-arm64_v8a_2.apk", "splits/base-en_2.apk")
	for name, test := range map[string]struct {
		files  []string
		table  string
		wanted []string
		fails  string
	}{
		"the newest of bundletool": {
			files: []string{"toc.pb", "standalones/standalone.apk", "splits/base-master.apk", "splits/base-x86_64.apk", "splits/base-arm64_v8a.apk",
				"splits/base-master_2.apk", "splits/base-x86_64_2.apk", "splits/base-arm64_v8a_2.apk", "splits/base-en_2.apk"},
			table:  table,
			wanted: []string{"splits/base-master_2.apk", "splits/base-x86_64_2.apk", "splits/base-en_2.apk"},
		},
		"a broken table":  {files: []string{"toc.pb", "splits/base-master.apk"}, table: "\xff\xff", wanted: []string{"splits/base-master.apk"}},
		"one for all":     {files: []string{"toc.pb", "universal.apk"}, table: message(1), wanted: []string{"universal.apk"}},
		"whole apps":      {files: []string{"standalones/standalone-x86.apk", "standalones/standalone-arm64_v8a_hdpi.apk", "standalones/standalone-arm64_v8a_xhdpi.apk"}, wanted: []string{"standalones/standalone-arm64_v8a_hdpi.apk"}},
		"an xapk":         {files: []string{"manifest.json", "icon.png", "com.example.apk", "config.arm64_v8a.apk", "config.xxhdpi.apk", "Android/obb/com.example/main.1.com.example.obb"}, wanted: []string{"com.example.apk", "config.arm64_v8a.apk", "config.xxhdpi.apk"}},
		"only ARM 32 bit": {files: []string{"base.apk", "split_config.armeabi_v7a.apk"}, fails: "only for armeabi_v7a"},
		"nothing":         {files: []string{"readme.txt"}, fails: "no app"},
	} {
		t.Run(name, func(t *testing.T) {
			var all []inBundle
			for _, file := range test.files {
				all = append(all, inBundle{name: file, size: 1})
			}
			var table []byte
			if test.table != "" {
				table = []byte(test.table)
			}
			parts, err := choose(all, table, phone)
			if test.fails != "" {
				if err == nil || !strings.Contains(err.Error(), test.fails) {
					t.Errorf("got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, part := range parts {
				got = append(got, part.name)
			}
			if !slices.Equal(got, test.wanted) {
				t.Errorf("got %q", got)
			}
		})
	}
}

func TestReadLabelOfNonsense(t *testing.T) {
	for _, manifest := range []string{"", "nonsense", "\x03\x00\x08\x00\xff\xff\xff\xff\x01\x00\x1c\x00\xff\xff\xff\x7f\xff\xff\xff\x7f\x00\x00\x00\x00\x00\x01\x00\x00"} {
		if name := readLabel([]byte(manifest), []byte(manifest)); name != "" {
			t.Errorf("%q has the name %q", manifest, name)
		}
	}
}

func TestLogLine(t *testing.T) {
	entry, ok := logLine([]byte("1767225600.123  1000  1020 E ActivityManager: ANR in com.example: \x1b[1mslow"))
	if !ok || entry.At.UnixMilli() != 1767225600123 || entry.Level != "error" || entry.Source != "ActivityManager" || entry.Text != "ANR in com.example: [1mslow" {
		t.Errorf("got %+v, %v", entry, ok)
	}
	if entry, ok := logLine([]byte("1767225600.123  1000  1020 I tag with space  : ")); !ok || entry.Source != "tag with space" || entry.Text != "" {
		t.Errorf("got %+v, %v", entry, ok)
	}
	if _, ok := logLine([]byte("--------- beginning of main")); ok {
		t.Error("a headline is a line")
	}
}

func TestNames(t *testing.T) {
	for name, good := range map[string]bool{"app.apk": true, "a b, c.apk": true, "": false, "..": false, "a/b": false, "a\nb": false, "a\x1b": false} {
		if goodName(name) != good {
			t.Errorf("%q", name)
		}
	}
	for path, wanted := range map[string]string{"~": "/sdcard", "~/Download/": "/sdcard/Download", "/data/../x": "/x", "x": "", "~x": ""} {
		if got, _ := fullPath(path); got != wanted {
			t.Errorf("%q is %q", path, got)
		}
	}
	for id, good := range map[string]bool{"com.example.app_1": true, "android": true, "com.example; reboot": false, "com..x": false, "1com.x": false} {
		if packageID.MatchString(id) != good {
			t.Errorf("%q", id)
		}
	}
}

func TestBroken(t *testing.T) {
	for line, wanted := range map[string]struct {
		name   string
		frozen bool
	}{
		"  mCurrentFocus=Window{3f2a u0 Application Not Responding: com.android.systemui}":           {"com.android.systemui", true},
		"  mCurrentFocus=Window{3f2a u0 Application Error: org.example}":                             {"org.example", false},
		"  mCurrentFocus=Window{3f2a u0 com.google.android.apps.nexuslauncher/com.android.Launcher}": {},
	} {
		found := focused.FindStringSubmatch(line)
		if found == nil {
			t.Fatalf("no window in %q", line)
		}
		if name, frozen := broken(found[1]); name != wanted.name || frozen != wanted.frozen {
			t.Errorf("%q gives %q %v", line, name, frozen)
		}
	}
}

func TestAcceptsOnAPhone(t *testing.T) {
	m := &machine{}
	for _, test := range []struct{ file, mode, want string }{
		{"a.APK", protocol.InstallQuiet, ""},
		{"a.apks", protocol.InstallQuiet, ""},
		{"a.apk", protocol.InstallManual, ""},
		{"a.apks", protocol.InstallManual, "Android can't open .apks files by itself. Install it the quiet way"},
		{"a.aab", protocol.InstallCopy, ""},
		{"a.exe", protocol.InstallQuiet, "Android installs .apk, .apks, .xapk and .apkm files, not .exe"},
		{"a", protocol.InstallQuiet, "Android installs .apk, .apks, .xapk and .apkm files, not files without an ending"},
	} {
		err := m.Accepts(protocol.InstallParams{File: protocol.FileRef{Name: test.file}, Mode: test.mode})
		if (err == nil) != (test.want == "") || err != nil && err.Error() != test.want {
			t.Errorf("%s %s: %v", test.file, test.mode, err)
		}
	}
	if m.Accepts(protocol.InstallParams{File: protocol.FileRef{Name: "a.aab"}}) == nil {
		t.Error("an .aab file is accepted")
	}
}
