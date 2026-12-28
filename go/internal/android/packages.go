//go:build linux

package android

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/shogo82148/androidbinary"
	"github.com/shogo82148/androidbinary/apk"
	"google.golang.org/protobuf/encoding/protowire"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Everything about apps happens inside the phone, with its own unzip and
// package manager. So no program outside of it reads the files of an app, but
// for the two that have its name.

const (
	// maxAppFiles is how many files of a bundle we look at.
	maxAppFiles = 20000
	// maxNames is the largest file with the names of an app, and labelTime how
	// long finding one may take.
	maxNames  = 64 << 20
	labelTime = 10 * time.Second
	lookEvery = 200 * time.Millisecond
)

// installFailed is an app that the phone does not want.
func installFailed(format string, args ...any) error {
	return protocol.Errorf("installer_failed", format, args...)
}

// Accepts implements host.Machine.
func (m *machine) Accepts(options protocol.InstallParams) error {
	kind := strings.ToLower(path.Ext(options.File.Name))
	if options.Mode == protocol.InstallCopy {
		return nil
	}
	switch kind {
	case ".apk":
	case ".apks", ".xapk", ".apkm":
		if options.Mode == protocol.InstallManual {
			return protocol.Errorf(protocol.CodeNotSupported, "Android can't open %s files by itself. Install it the quiet way", kind)
		}
	case ".aab":
		return protocol.Errorf(protocol.CodeNotSupported,
			"An .aab file is only for app stores, no phone can install it. Build an .apk, or make an .apks file from it with \"bundletool build-apks\"")
	default:
		return protocol.Errorf(protocol.CodeNotSupported, "Android installs .apk, .apks, .xapk and .apkm files, not %s", cmp.Or(kind, "files without an ending"))
	}
	return nil
}

// Install implements host.Machine.
func (m *machine) Install(ctx context.Context, name string, options protocol.InstallParams, progress func(string)) (none protocol.InstallResult, err error) {
	if options.Mode == protocol.InstallCopy {
		return protocol.InstallResult{Apps: []protocol.App{}, Message: "The file is in the downloads"}, nil
	}
	if err := m.Accepts(options); err != nil {
		return none, err
	}
	kind := strings.ToLower(path.Ext(name))
	manual := options.Mode == protocol.InstallManual
	before, err := m.apps(ctx)
	if err != nil {
		return none, err
	}
	switch {
	case manual:
		progress("Waiting for you to install it on the screen")
		err = m.installByHand(ctx, name, before)
	case kind == ".apk":
		progress("Installing " + path.Base(name))
		// The package manager may not read the downloads by itself.
		_, err = m.packages(ctx, fmt.Sprintf("cat %[1]s | pm install -t%[2]s -S $(stat -L -c %%s %[1]s)", quote(name), words(options.Arguments)))
	default:
		err = m.installBundle(ctx, name, options.Arguments, progress)
	}
	if err != nil {
		return none, err
	}
	after, err := m.apps(ctx)
	if err != nil {
		return none, err
	}
	code := 0
	result := protocol.InstallResult{ExitCode: &code, Apps: []protocol.App{}}
	for _, id := range slices.Sorted(maps.Keys(after)) {
		// The path changes with every install.
		if after[id] != before[id] {
			result.Apps = append(result.Apps, protocol.App{ID: id, Name: m.label(ctx, id, after[id])})
		}
	}
	if len(result.Apps) == 0 {
		return none, installFailed("The phone said that it worked, but there is no new app")
	}
	return result, nil
}

// Apps implements host.Machine. A new phone has none that somebody installed.
func (m *machine) Apps(ctx context.Context) ([]protocol.App, error) {
	all, err := m.apps(ctx)
	if err != nil {
		return nil, err
	}
	list := []protocol.App{}
	for _, id := range slices.Sorted(maps.Keys(all)) {
		m.mu.Lock()
		name := m.labels[id]
		m.mu.Unlock()
		if name == "" {
			name = m.label(ctx, id, all[id])
		}
		list = append(list, protocol.App{ID: id, Name: name})
	}
	return list, nil
}

// Uninstall implements host.Machine.
func (m *machine) Uninstall(ctx context.Context, options protocol.UninstallParams) (none protocol.UninstallResult, err error) {
	all, err := m.apps(ctx)
	if err != nil {
		return none, err
	}
	if all[options.App] == "" {
		return none, protocol.Errorf(protocol.CodeNotFound, "This app is not installed")
	}
	out, err := m.ask(ctx, "pm uninstall "+quote(options.App))
	if err != nil {
		return none, err
	}
	if all, err = m.apps(ctx); err != nil {
		return none, err
	}
	if all[options.App] != "" {
		return none, protocol.Errorf("uninstall_failed", "The phone did not uninstall it: %s", cmp.Or(helper.Clean(strings.TrimSpace(out), 300), "it gave no reason"))
	}
	code := 0
	return protocol.UninstallResult{ExitCode: &code}, nil
}

// words are arguments for a command.
func words(all []string) string {
	var out strings.Builder
	for _, one := range all {
		out.WriteString(" " + quote(one))
	}
	return out.String()
}

// apps gives the path of every app that somebody installed, by its id.
func (m *machine) apps(ctx context.Context) (map[string]string, error) {
	out, err := m.sure(ctx, "pm list packages -f -3")
	if err != nil {
		return nil, err
	}
	all := map[string]string{}
	for line := range strings.Lines(out) {
		line = strings.TrimPrefix(strings.TrimSpace(line), "package:")
		// The path can have this character too.
		if at := strings.LastIndexByte(line, '='); at > 0 && packageID.MatchString(line[at+1:]) {
			all[line[at+1:]] = line[:at]
		}
	}
	return all, nil
}

var packageID = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$`)

// reasons are the answers of the package manager that people run into.
var reasons = map[string]string{
	"INSTALL_FAILED_NO_MATCHING_ABIS":         "This app has no code for the processor of this phone (x86_64)",
	"INSTALL_FAILED_OLDER_SDK":                "This app needs a newer Android",
	"INSTALL_FAILED_DEPRECATED_SDK_VERSION":   "This app was made for an Android that is too old. New versions refuse it",
	"INSTALL_FAILED_UPDATE_INCOMPATIBLE":      "Another version of this app is there, and it was signed by somebody else",
	"INSTALL_FAILED_VERSION_DOWNGRADE":        "A newer version of this app is there already",
	"INSTALL_FAILED_INSUFFICIENT_STORAGE":     "The phone has no room for this app",
	"INSTALL_FAILED_MISSING_SPLIT":            "This is only a part of an app. Use the .apks, .xapk or .apkm file with all of them",
	"INSTALL_PARSE_FAILED_NO_CERTIFICATES":    "This app is not signed",
	"INSTALL_PARSE_FAILED_NOT_APK":            "This is not an app for Android",
	"INSTALL_PARSE_FAILED_UNEXPECTED":         "This app is damaged",
	"INSTALL_FAILED_INVALID_APK":              "This app is damaged",
	"INSTALL_FAILED_MISSING_SHARED_LIBRARY":   "This app needs something that this phone does not have",
	"INSTALL_FAILED_VERIFICATION_FAILURE":     "Android refused this app",
	"INSTALL_FAILED_USER_RESTRICTED":          "Android refused this app",
	"INSTALL_FAILED_TEST_ONLY":                "This app is only for tests",
	"INSTALL_FAILED_DUPLICATE_PERMISSION":     "Another app on this phone has the same permission",
	"INSTALL_FAILED_CONFLICTING_PROVIDER":     "Another app on this phone gives the same data",
	"INSTALL_FAILED_INVALID_INSTALL_LOCATION": "This app can't be where it wants to be",
}

var failure = regexp.MustCompile(`Failure \[([A-Z_]+)`)

// packages runs the package manager and says in plain words why it refused.
func (m *machine) packages(ctx context.Context, line string) (string, error) {
	var out host.Output
	code, err := m.call(ctx, shell{line: "set -o pipefail; " + line, out: &out, errors: &out})
	text := strings.TrimSpace(helper.Clean(out.String(), 500))
	if err != nil {
		return "", err
	}
	if code == 0 && strings.Contains(text, "Success") {
		return text, nil
	}
	if found := failure.FindStringSubmatch(text); found != nil && reasons[found[1]] != "" {
		return "", installFailed("%s (%s)", reasons[found[1]], found[1])
	}
	return "", installFailed("The phone did not install it: %s", cmp.Or(text, fmt.Sprintf("it ended with code %d", code)))
}

// installByHand opens the installer of Android and waits for a person.
func (m *machine) installByHand(ctx context.Context, name string, before map[string]string) error {
	const settings = "appops set com.android.shell REQUEST_INSTALL_PACKAGES allow; "
	id, err := m.mediaID(ctx, name)
	if err != nil {
		return err
	}
	_, err = m.sure(ctx, settings+"am start -W -a android.intent.action.VIEW --grant-read-uri-permission"+
		" -t application/vnd.android.package-archive -d content://media/external/file/"+id)
	if err != nil {
		return err
	}
	for {
		if err := m.phone.pause(ctx, time.Second); err != nil {
			return installFailed("Nobody finished the installation")
		}
		now, err := m.apps(ctx)
		if err != nil {
			return err
		}
		if !maps.Equal(now, before) {
			return nil
		}
	}
}

// mediaID gives the number other apps get a file by.
func (m *machine) mediaID(ctx context.Context, name string) (string, error) {
	where := "_data='" + strings.ReplaceAll(strings.Replace(name, home, "/storage/emulated/0", 1), "'", "''") + "'"
	for range 20 {
		out, err := m.ask(ctx, "content query --uri content://media/external/file --projection _id --where "+quote(where))
		if err != nil {
			return "", err
		}
		if _, id, found := strings.Cut(out, "_id="); found {
			if number, err := strconv.Atoi(strings.TrimSpace(id)); err == nil {
				return strconv.Itoa(number), nil
			}
		}
		if err := m.phone.pause(ctx, lookEvery); err != nil {
			return "", err
		}
	}
	return "", errors.New("the phone does not see the file")
}

// inBundle is one file in a bundle of apps.
type inBundle struct {
	name string
	size int64
}

// unzipLine is a line of unzip -l.
var unzipLine = regexp.MustCompile(`^\s*(\d{1,12})\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+(.+)$`)

// contents lists the files of a zip file.
func (m *machine) contents(ctx context.Context, name string) ([]inBundle, error) {
	var out bytes.Buffer
	code, err := m.call(ctx, shell{line: "unzip -l " + quote(name), out: &limited{to: &out, left: maxAppFiles * 200}})
	if err != nil {
		return nil, err
	}
	if code != 0 {
		return nil, installFailed("%s is damaged or no bundle of apps", path.Base(name))
	}
	var all []inBundle
	for line := range strings.Lines(out.String()) {
		found := unzipLine.FindStringSubmatch(strings.TrimRight(line, "\r\n"))
		if found == nil || len(all) >= maxAppFiles {
			continue
		}
		size, _ := strconv.ParseInt(found[1], 10, 64)
		all = append(all, inBundle{name: found[2], size: size})
	}
	return all, nil
}

// limited gives an error when too much comes.
type limited struct {
	to   *bytes.Buffer
	left int
}

func (l *limited) Write(data []byte) (int, error) {
	if l.left -= len(data); l.left < 0 {
		return 0, errors.New("the phone says too much")
	}
	return l.to.Write(data)
}

// unzip is the command that gives one file of a zip file.
func unzip(archive, name string) string { return "unzip -p " + quote(archive) + " " + quote(name) }

// inside reads a small file of a zip file.
func (m *machine) inside(ctx context.Context, archive, name string) ([]byte, error) {
	var out bytes.Buffer
	code, err := m.call(ctx, shell{line: unzip(archive, name), out: &limited{to: &out, left: maxNames}})
	if err == nil && code != 0 {
		err = fmt.Errorf("there is no %s in it", name)
	}
	return out.Bytes(), err
}

// installBundle installs an app that has several parts.
func (m *machine) installBundle(ctx context.Context, name string, arguments []string, progress func(string)) error {
	progress("Reading " + path.Base(name))
	all, err := m.contents(ctx, name)
	if err != nil {
		return err
	}
	out, err := m.sure(ctx, "getprop ro.product.cpu.abilist")
	if err != nil {
		return err
	}
	var table []byte
	if slices.ContainsFunc(all, func(one inBundle) bool { return one.name == "toc.pb" }) {
		if table, err = m.inside(ctx, name, "toc.pb"); err != nil {
			return err
		}
	}
	parts, err := choose(all, table, strings.Split(strings.TrimSpace(out), ","))
	if err != nil {
		return err
	}
	var total int64
	for _, part := range parts {
		total += part.size
	}
	created, err := m.packages(ctx, fmt.Sprintf("pm install-create -t%s -S %d", words(arguments), total))
	if err != nil {
		return err
	}
	found := regexp.MustCompile(`\[(\d+)\]`).FindStringSubmatch(created)
	if found == nil {
		return installFailed("The phone did not begin to install it")
	}
	session := found[1]
	for i, part := range parts {
		progress(fmt.Sprintf("Copying part %d of %d: %s", i+1, len(parts), path.Base(part.name)))
		line := fmt.Sprintf("%s | pm install-write -S %d %s part%d.apk -", unzip(name, part.name), part.size, session, i)
		if _, err := m.packages(ctx, line); err != nil {
			_, _ = m.ask(ctx, "pm install-abandon "+session)
			return err
		}
	}
	progress("Installing " + path.Base(name))
	if _, err := m.packages(ctx, "pm install-commit "+session); err != nil {
		return err
	}
	return m.extraFiles(ctx, name, all, progress)
}

// extraFile is a file that games bring with them, in an .xapk.
var extraFile = regexp.MustCompile(`^Android/obb/([A-Za-z0-9_.]+)/[^/]+\.obb$`)

func (m *machine) extraFiles(ctx context.Context, name string, all []inBundle, progress func(string)) error {
	for _, one := range all {
		found := extraFile.FindStringSubmatch(one.name)
		if found == nil || !packageID.MatchString(found[1]) {
			continue
		}
		progress("Copying " + path.Base(one.name))
		to := path.Join(home, one.name)
		if _, err := m.sure(ctx, fmt.Sprintf("mkdir -p %s && %s > %s", quote(path.Dir(to)), unzip(name, one.name), quote(to))); err != nil {
			return installFailed("The app is installed, but %s could not be copied: %v", path.Base(one.name), err)
		}
	}
	return nil
}

// abis are the names of processors in the names of files. The longer ones come
// first, since they contain the others.
var abis = []string{"x86_64", "arm64_v8a", "armeabi_v7a", "armeabi", "x86"}

func abiOf(name string) string {
	name = strings.ReplaceAll(strings.ToLower(path.Base(name)), "-", "_")
	for _, abi := range abis {
		if strings.Contains(name, abi) {
			return abi
		}
	}
	return ""
}

// choose picks the parts of a bundle for a phone. It has parts for every screen
// and language. All of those can be there at once, but only one processor makes
// sense.
func choose(all []inBundle, table []byte, processors []string) ([]inBundle, error) {
	var parts []inBundle
	add := func(fits func(string) bool) {
		if len(parts) > 0 {
			return
		}
		for _, one := range all {
			if strings.HasSuffix(strings.ToLower(one.name), ".apk") && fits(one.name) {
				parts = append(parts, one)
			}
		}
	}
	whole := false
	if table != nil {
		wanted := newestVariant(table)
		add(func(name string) bool { return slices.Contains(wanted, name) })
	}
	add(func(name string) bool { return strings.HasPrefix(name, "splits/") })
	add(func(name string) bool { return name == "universal.apk" })
	if len(parts) == 0 {
		add(func(name string) bool { return strings.HasPrefix(name, "standalones/") })
		whole = len(parts) > 0
	}
	add(func(name string) bool { return !strings.Contains(name, "/") })
	if len(parts) == 0 {
		return nil, installFailed("There is no app in this file")
	}
	there := map[string]bool{}
	for _, part := range parts {
		there[abiOf(part.name)] = true
	}
	delete(there, "")
	best := ""
	for _, processor := range processors {
		if abi := strings.ReplaceAll(processor, "-", "_"); there[abi] {
			best = abi
			break
		}
	}
	if best == "" && len(there) > 0 {
		return nil, installFailed("This app has no code for the processor of this phone. It is only for %s",
			strings.Join(slices.Sorted(maps.Keys(there)), ", "))
	}
	parts = slices.DeleteFunc(parts, func(part inBundle) bool {
		abi := abiOf(part.name)
		return abi != "" && abi != best
	})
	if whole {
		// Each of them is the whole app, for another screen.
		parts = parts[:1]
	}
	return parts, nil
}

// newestVariant reads the table that bundletool writes, BuildApksResult in its
// commands.proto. It has the app several times, for different versions of
// Android, and the last one with parts is for the newest.
func newestVariant(table []byte) (names []string) {
	each(table, 1, func(variant []byte) {
		var found []string
		each(variant, 2, func(set []byte) {
			each(set, 2, func(one []byte) {
				each(one, 2, func(name []byte) { found = append(found, string(name)) })
			})
		})
		if slices.ContainsFunc(found, func(name string) bool { return strings.HasPrefix(name, "splits/") }) {
			names = found
		}
	})
	return names
}

// each calls do with every field of a message that has the number and is made
// of bytes.
func each(message []byte, number protowire.Number, do func([]byte)) {
	for len(message) > 0 {
		found, kind, size := protowire.ConsumeTag(message)
		if size < 0 {
			return
		}
		message = message[size:]
		if size = protowire.ConsumeFieldValue(found, kind, message); size < 0 {
			return
		}
		if found == number && kind == protowire.BytesType {
			value, _ := protowire.ConsumeBytes(message)
			do(value)
		}
		message = message[size:]
	}
}

// label finds the name of an app. It is its id when it has none.
func (m *machine) label(ctx context.Context, id, file string) string {
	ctx, cancel := context.WithTimeout(ctx, labelTime)
	defer cancel()
	manifest, err := m.inside(ctx, file, "AndroidManifest.xml")
	if err != nil {
		return id
	}
	// An app without a table has its name in the manifest.
	table, _ := m.inside(ctx, file, "resources.arsc")
	name := cmp.Or(strings.TrimSpace(helper.Clean(readLabel(manifest, table), 100)), id)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.labels == nil {
		m.labels = map[string]string{}
	}
	m.labels[id] = name
	return name
}

// readLabel gives "" for everything it can't read. The files are from
// strangers, and the package that reads them was not made for that.
func readLabel(manifest, table []byte) (name string) {
	defer func() {
		if recover() != nil {
			name = ""
		}
	}()
	file, err := androidbinary.NewXMLFile(bytes.NewReader(manifest))
	if err != nil {
		return ""
	}
	var resources *androidbinary.TableFile
	if len(table) > 0 {
		if resources, err = androidbinary.NewTableFile(bytes.NewReader(table)); err != nil {
			return ""
		}
	}
	var content apk.Manifest
	if err := file.Decode(&content, resources, &androidbinary.ResTableConfig{Language: [2]uint8{'e', 'n'}}); err != nil {
		return ""
	}
	name, err = content.App.Label.String()
	if err != nil {
		return ""
	}
	return name
}

// focusLine prints the window that is in front, and focused reads it.
const focusLine = "dumpsys window displays | grep -m1 mCurrentFocus"

var focused = regexp.MustCompile(`mCurrentFocus=Window\{[0-9a-f]+ \S+ ([^}]*)\}`)

// started is the app that am opened.
var started = regexp.MustCompile(`(?m)^Activity: ([A-Za-z0-9_.]+)/`)

// permissions asks if an app may do something, in front of the app.
const permissions = "permissioncontroller"

// Launch implements host.Machine. An app counts as opened when it drew its
// first picture and is in front.
func (m *machine) Launch(ctx context.Context, options protocol.LaunchParams) (none host.Seen, err error) {
	if len(options.Arguments) > 0 {
		return none, protocol.Errorf(protocol.CodeNotSupported, "Apps on Android don't take arguments")
	}
	var line string
	id := options.Target.ID
	switch options.Target.Kind {
	case protocol.LaunchApp:
		if !packageID.MatchString(id) {
			return none, protocol.Errorf(protocol.CodeBadRequest, "This is not the id of an app, like com.example.app")
		}
		out, err := m.ask(ctx, "cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER "+id)
		if err != nil {
			return none, err
		}
		lines := strings.Split(strings.TrimSpace(out), "\n")
		activity := strings.TrimSpace(lines[len(lines)-1])
		if !strings.HasPrefix(activity, id+"/") {
			return none, protocol.Errorf(protocol.CodeNotFound, "There is no app %s on this phone that can be opened", id)
		}
		line = "am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n " + quote(activity)
	case protocol.LaunchURL:
		id = ""
		line = "am start -W -a android.intent.action.VIEW -d " + quote(options.Target.URL)
	default:
		return none, protocol.Errorf(protocol.CodeNotSupported, "Android has no way to open a path. Open an app or a web address")
	}
	look, cancel := context.WithTimeout(ctx, time.Duration(max(1, options.TimeoutSeconds))*time.Second)
	defer cancel()
	crashes := m.crashes(ctx, id)
	out, err := m.ask(look, line)
	if err != nil && look.Err() == nil {
		return none, err
	}
	if strings.Contains(out, "unable to resolve Intent") {
		return none, protocol.Errorf(protocol.CodeNotFound, "No app on this phone opens this address")
	}
	if text := strings.TrimSpace(out); strings.Contains(text, "Error: ") {
		return none, protocol.Errorf("app_failed", "Android did not open it: %s", helper.Clean(text, 300))
	}
	if found := started.FindStringSubmatch(out); found != nil && id == "" {
		id = found[1]
	}
	for look.Err() == nil {
		if seen, done, err := m.look(look, id); err == nil && done {
			seen.After = m.after(id, crashes, true)
			return seen, nil
		} else if _, plain := errors.AsType[*protocol.Error](err); plain {
			return none, err
		}
		if m.crashes(look, id) > crashes {
			return none, protocol.Errorf("app_crashed", "The app crashed: %s", m.crash(ctx))
		}
		if m.phone.pause(look, lookEvery) != nil {
			break
		}
	}
	if err := ctx.Err(); err != nil {
		return none, err
	}
	return host.Seen{
		Outcome: protocol.NoWindow,
		Message: fmt.Sprintf("The app was started but showed nothing for %d seconds", options.TimeoutSeconds),
		After:   m.after(id, crashes, false),
	}, nil
}

// crashes counts how often an app crashed. Android keeps a list of that.
func (m *machine) crashes(ctx context.Context, id string) int {
	if id == "" {
		return 0
	}
	out, _ := m.ask(ctx, "logcat -d -b crash -v raw | grep -c -F -e "+quote("Process: "+id+",")+" -e "+quote(">>> "+id+" <<<"))
	count, _ := strconv.Atoi(strings.TrimSpace(out))
	return count
}

// watchEvery is how often an open app is looked at.
const watchEvery = 3 * time.Second

// after watches an app that was opened until it crashes or ctx ends.
func (m *machine) after(id string, crashes int, there bool) func(context.Context, func(protocol.Window)) error {
	return func(ctx context.Context, opened func(protocol.Window)) error {
		if id == "" {
			return nil
		}
		for {
			if err := m.phone.pause(ctx, watchEvery); err != nil {
				return err
			}
			seen, done, err := m.look(ctx, id)
			if _, plain := errors.AsType[*protocol.Error](err); plain {
				return err
			}
			if m.crashes(ctx, id) > crashes {
				return protocol.Errorf("app_crashed", "The app crashed: %s", m.crash(ctx))
			}
			if err == nil && done && !there {
				there = true
				opened(*seen.Window)
			}
		}
	}
}

// look says if the app is on the screen.
func (m *machine) look(ctx context.Context, id string) (seen host.Seen, done bool, err error) {
	out, err := m.ask(ctx, focusLine+"; pidof "+quote(id))
	if err != nil {
		return seen, false, err
	}
	found := focused.FindStringSubmatch(out)
	if found == nil {
		return seen, false, nil
	}
	window := found[1]
	owner, _, _ := strings.Cut(window, "/")
	opened := owner == id || id == "" ||
		// It runs and asks for something before it goes on.
		strings.Contains(owner, permissions) && strings.Count(strings.TrimSpace(out), "\n") > 0
	if name, frozen := broken(window); name != "" && frozen {
		return seen, false, protocol.Errorf("app_ended", "Android says that %s does not respond", helper.Clean(name, 256))
	} else if name != "" {
		return seen, false, protocol.Errorf("app_crashed", "The app crashed: %s", m.crash(ctx))
	}
	if !opened {
		return seen, false, nil
	}
	m.mu.Lock()
	title := cmp.Or(m.labels[id], id, owner)
	m.mu.Unlock()
	return host.Seen{Outcome: protocol.Opened, Window: &protocol.Window{Title: helper.Clean(title, 256), Program: helper.Clean(owner, 256)}}, true, nil
}

// broken gives the program that a window of Android complains about. Frozen
// means that it still runs, but does not respond.
func broken(window string) (name string, frozen bool) {
	if name, found := strings.CutPrefix(window, "Application Not Responding: "); found {
		return name, true
	}
	name, found := strings.CutPrefix(window, "Application Error: ")
	if !found {
		return "", false
	}
	return name, false
}

// crash gives the first line of the last crash that says something.
func (m *machine) crash(ctx context.Context) string {
	out, _ := m.ask(ctx, "logcat -d -b crash -v raw -t 200")
	lines := strings.Split(out, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.HasPrefix(lines[i], "FATAL EXCEPTION") && i+2 < len(lines) {
			return helper.Clean(strings.TrimSpace(lines[i+2]), 300)
		}
	}
	return "Android says that it stopped"
}
