//go:build linux

package systems

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ProtonMail/go-crypto/openpgp"
	"github.com/ProtonMail/go-crypto/openpgp/armor"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

const testID protocol.SystemID = "test-1"

// publisher is a server with one disk and its signed checksums.
type publisher struct {
	*httptest.Server
	mu     sync.Mutex
	disk   []byte
	sums   []byte
	signed []byte
	// cut ends each answer after this many bytes of the disk.
	cut    int
	ranges []string
}

func (p *publisher) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	switch r.URL.Path {
	case "/SHA256SUMS":
		_, _ = w.Write(p.sums)
	case "/SHA256SUMS.gpg":
		_, _ = w.Write(p.signed)
	case "/disk.img":
		p.ranges = append(p.ranges, r.Header.Get("Range"))
		if p.cut > 0 {
			w = &cutWriter{w, p.cut}
		}
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(p.disk))
	default:
		http.NotFound(w, r)
	}
}

// cutWriter is a connection that breaks.
type cutWriter struct {
	http.ResponseWriter
	left int
}

func (c *cutWriter) Write(data []byte) (int, error) {
	n := min(len(data), c.left)
	_, _ = c.ResponseWriter.Write(data[:n])
	if c.left -= n; c.left == 0 {
		panic(http.ErrAbortHandler)
	}
	return n, nil
}

// publish sets the disk and signs its checksum.
func (p *publisher) publish(t *testing.T, key *openpgp.Entity, disk string) {
	t.Helper()
	sum := sha256.Sum256([]byte(disk))
	sums := fmt.Appendf(nil, "%064d *other.img\n%s *disk.img\n", 0, hex.EncodeToString(sum[:]))
	var signature bytes.Buffer
	if err := openpgp.DetachSign(&signature, key, bytes.NewReader(sums), nil); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.disk, p.sums, p.signed = []byte(disk), sums, signature.Bytes()
}

// steps is a Maker that writes down what it did.
type steps struct {
	did  []string
	fail map[string]error
	// in runs inside a step.
	in map[string]func(context.Context, *Job)
}

func (s *steps) Make(job *Job) ([]Step, func()) {
	step := func(id string, lasts bool) Step {
		return Step{ID: id, Message: "Doing " + id, Lasts: lasts, Do: func(ctx context.Context) error {
			s.did = append(s.did, id)
			if do := s.in[id]; do != nil {
				do(ctx, job)
			}
			if err := errors.Join(s.fail[id], ctx.Err()); err != nil {
				return err
			}
			return os.WriteFile(filepath.Join(job.Dir, id), []byte(job.Downloads["disk"]+job.Old), 0o600)
		}}
	}
	return []Step{step("install", false), step("compact", true), step("save", false)}, func() { s.did = append(s.did, "end") }
}

type watcher struct {
	mu   sync.Mutex
	seen []protocol.BuildProgress
}

func (w *watcher) Progress(now protocol.BuildProgress) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seen = append(w.seen, now)
}
func (*watcher) Screen(screen.Source) {}

type workshop struct {
	*Factory
	t       *testing.T
	data    string
	server  *publisher
	key     *openpgp.Entity
	maker   *steps
	watcher *watcher
}

func newWorkshop(t *testing.T) *workshop {
	t.Helper()
	key, err := openpgp.NewEntity("Publisher", "", "publisher@example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	w := &workshop{t: t, data: t.TempDir(), server: &publisher{}, key: key, watcher: &watcher{}}
	w.server.Server = httptest.NewServer(w.server)
	t.Cleanup(w.server.Close)
	w.server.publish(t, key, "first disk")
	w.restart()
	return w
}

// restart is a new host program with the same data folder.
func (w *workshop) restart() {
	w.t.Helper()
	var public bytes.Buffer
	armored, err := armor.Encode(&public, openpgp.PublicKeyType, nil)
	if err == nil {
		err = errors.Join(w.key.Serialize(armored), armored.Close())
	}
	if err != nil {
		w.t.Fatal(err)
	}
	definition := strings.ReplaceAll(`{
		"name": "Test", "version": "1", "family": "linux", "form": "desktop", "sizes": [{ "cpus": 1, "memoryMb": 512 }],
		"diskGb": 1, "buildGb": 0,
		"downloads": [{ "id": "disk", "url": "URL/disk.img", "checksums": "URL/SHA256SUMS", "key": "key.asc", "signature": "URL/SHA256SUMS.gpg" }]
	}`, "URL", w.server.URL)
	definitions, err := load(fstest.MapFS{
		"catalog/test-1/system.json": {Data: []byte(definition)},
		"catalog/test-1/key.asc":     {Data: public.Bytes()},
	})
	if err != nil {
		w.t.Fatal(err)
	}
	w.maker = &steps{fail: map[string]error{}, in: map[string]func(context.Context, *Job){}}
	w.Factory = NewFactory(w.data, NewStore(w.data), map[string]Maker{protocol.Linux: w.maker}, slog.New(slog.DiscardHandler))
	w.definitions = definitions
	w.downloads.firstWait = time.Millisecond
	w.clean()
}

func (w *workshop) build(ctx context.Context, refresh bool) error {
	made, err := w.Build(ctx, Order{System: testID, Refresh: refresh}, w.watcher)
	if err == nil && (made.State != protocol.SystemReady || made.BuiltAt.IsZero()) {
		w.t.Errorf("a finished build is not ready: %+v", made)
	}
	return err
}

// works checks that a system can be opened and gives its folder.
func (w *workshop) works() string {
	w.t.Helper()
	dir, done, err := w.Use(testID)
	if err != nil {
		w.t.Fatal(err)
	}
	defer done()
	for _, name := range []string{"install", "compact", "save"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			w.t.Error(err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, unfinishedFile)); err == nil {
		w.t.Error("the build is not finished")
	}
	return dir
}

func (w *workshop) folders() int { return len(w.builds(testID)) }

func code(err error) string {
	if known, ok := errors.AsType[*protocol.Error](err); ok {
		return known.Code
	}
	return fmt.Sprint(err)
}

func TestBuildAgainReplacesTheSystem(t *testing.T) {
	w := newWorkshop(t)
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	first := w.works()
	if last := w.watcher.seen[len(w.watcher.seen)-1]; last.Number != 5 || last.Steps != 5 || last.Step != "save" {
		t.Errorf("the last step was %+v", last)
	}
	// A machine still uses the old one.
	_, done, err := w.Use(testID)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if second := w.works(); second == first || w.folders() != 2 {
		t.Errorf("%s was replaced by %s, there are %d", first, second, w.folders())
	}
	done()
	if w.folders() != 1 {
		t.Error("the old one is still there")
	}
	if len(w.server.ranges) != 1 {
		t.Error("the same disk was downloaded again")
	}
	log, err := w.Log(testID, 0)
	if err != nil || !strings.Contains(log.Text, "Doing compact") || log.Next == 0 {
		t.Errorf("the log is %+v, %v", log, err)
	}
	if more, err := w.Log(testID, log.Next); err != nil || more.Text != "" || more.Next != log.Next {
		t.Errorf("the rest of the log is %+v, %v", more, err)
	}
}

func TestRefreshStartsFromTheSystem(t *testing.T) {
	w := newWorkshop(t)
	if err := w.build(t.Context(), true); code(err) != protocol.CodeNotReady {
		t.Errorf("updating nothing gives %v", err)
	}
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	first := w.works()
	if err := w.build(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	if from, _ := os.ReadFile(filepath.Join(w.works(), "install")); string(from) != first {
		t.Errorf("it started from %q", from)
	}
	if len(w.server.ranges) != 1 {
		t.Error("an update downloaded the disk")
	}
}

func TestWhatGoesWrongLeavesTheOldSystem(t *testing.T) {
	stranger, err := openpgp.NewEntity("Somebody", "", "somebody@example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		code   string
		spoils func(w *workshop, cancel context.CancelCauseFunc)
	}{
		"a step fails": {"build_failed", func(w *workshop, _ context.CancelCauseFunc) {
			w.maker.fail["save"] = errors.New("no")
		}},
		"somebody cancels": {context.Canceled.Error(), func(w *workshop, cancel context.CancelCauseFunc) {
			w.maker.in["save"] = func(context.Context, *Job) { cancel(ErrCancelled) }
		}},
		"the disk is damaged": {"download_damaged", func(w *workshop, _ context.CancelCauseFunc) {
			w.server.publish(w.t, w.key, "second disk")
			w.server.disk = []byte("secomd disk")
		}},
		"the checksums are changed": {"download_damaged", func(w *workshop, _ context.CancelCauseFunc) {
			w.server.sums = append(w.server.sums, "more"...)
		}},
		"somebody else signed": {"download_damaged", func(w *workshop, _ context.CancelCauseFunc) {
			w.server.publish(w.t, stranger, "second disk")
		}},
		"there is no signature": {"download_damaged", func(w *workshop, _ context.CancelCauseFunc) {
			w.server.signed = nil
		}},
		"the publisher is gone": {"download_failed", func(w *workshop, _ context.CancelCauseFunc) {
			w.server.Close()
		}},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorkshop(t)
			if err := w.build(t.Context(), false); err != nil {
				t.Fatal(err)
			}
			before := w.works()
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			test.spoils(w, cancel)
			if err := w.build(ctx, false); code(err) != test.code {
				t.Errorf("it gives %v", err)
			}
			if w.works() != before || w.folders() != 1 {
				t.Error("the old system is not as it was")
			}
			if len(w.Unfinished()) != 0 {
				t.Error("it would start again by itself")
			}
			log, err := os.ReadFile(filepath.Join(w.folder(testID), logFile))
			if err != nil || strings.Contains(string(log), "The build was cancelled") != (name == "somebody cancels") {
				t.Errorf("the log says %s, %v", log, err)
			}
		})
	}
}

func TestABuildThatWaitsIsKept(t *testing.T) {
	w := newWorkshop(t)
	order := Order{System: testID, Accepted: []protocol.Accepted{}}
	for range 2 {
		if err := w.Wait(order); err != nil {
			t.Fatal(err)
		}
		w.restart()
		if left := w.Unfinished(); !reflect.DeepEqual(left, []Order{order}) || w.folders() != 1 {
			t.Fatalf("after a restart: %+v", left)
		}
	}
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	w.works()
	if w.folders() != 1 {
		t.Error("something is left of the wait")
	}

	if err := w.Wait(order); err != nil {
		t.Fatal(err)
	}
	w.Forget(testID)
	if len(w.Unfinished()) != 0 || w.folders() != 1 {
		t.Error("a cancelled build is still there")
	}
	w.works()
}

func TestABuildGoesOnAfterACrash(t *testing.T) {
	w := newWorkshop(t)
	crash := func() {
		t.Helper()
		ctx, cancel := context.WithCancel(t.Context())
		w.maker.in["save"] = func(context.Context, *Job) { cancel() }
		if err := w.build(ctx, false); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		w.restart()
	}
	crash()
	if err := os.WriteFile(filepath.Join(w.folder(testID), w.builds(testID)[0], "disk"), make([]byte, 3<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	if mb := w.Written(testID); mb != 3 {
		t.Errorf("the build has written %d MB", mb)
	}
	if left := w.Unfinished(); len(left) != 1 || left[0].System != testID {
		t.Fatalf("to go on with: %+v", left)
	}
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if want := []string{"save", "end"}; !slices.Equal(w.maker.did, want) {
		t.Errorf("it did %v", w.maker.did)
	}
	if mb := w.Written(testID); mb != 0 {
		t.Errorf("without a build, %d MB are written", mb)
	}
	w.works()

	// One that crashes every time is left alone, until somebody asks.
	for range maxStarts {
		crash()
	}
	if len(w.Unfinished()) != 0 {
		t.Error("it never gives up")
	}
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if w.maker.did[0] != "install" {
		t.Errorf("it did %v", w.maker.did)
	}
	w.works()
}

func TestADownloadGoesOn(t *testing.T) {
	w := newWorkshop(t)
	w.server.publish(t, w.key, strings.Repeat("0123456789", 1000))
	w.server.cut = 3000
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if want := []string{"", "bytes=3000-", "bytes=6000-", "bytes=9000-"}; !slices.Equal(w.server.ranges, want) {
		t.Errorf("it asked for %q", w.server.ranges)
	}

	// The first half of an older disk does not fit.
	w.server.publish(t, w.key, strings.Repeat("9876543210", 1000))
	w.server.cut, w.server.ranges = 0, nil
	wanted := sha256.Sum256(w.server.disk)
	part := filepath.Join(w.data, "downloads", "test-1_disk_"+hex.EncodeToString(wanted[:16])+".part")
	if err := os.WriteFile(part, []byte("012345"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if want := []string{"bytes=6-", ""}; !slices.Equal(w.server.ranges, want) {
		t.Errorf("it asked for %q", w.server.ranges)
	}
	if kept, _ := os.ReadDir(filepath.Join(w.data, "downloads")); len(kept) != 1 {
		t.Errorf("it keeps %v", kept)
	}
}

func TestSystemsShareADownload(t *testing.T) {
	w := newWorkshop(t)
	w.server.publish(t, w.key, "the disk")
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(w.data, "downloads")
	wanted := sha256.Sum256(w.server.disk)
	mine := filepath.Join(folder, "test-1_disk_"+hex.EncodeToString(wanted[:16]))
	other := filepath.Join(folder, "test-2_image_"+hex.EncodeToString(wanted[:16]))
	if err := os.Rename(mine, other); err != nil {
		t.Fatal(err)
	}
	w.server.ranges = nil
	if err := w.build(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if len(w.server.ranges) != 0 {
		t.Error("it got the file again")
	}
	for _, name := range []string{mine, other} {
		if _, err := os.Stat(name); err != nil {
			t.Error(err)
		}
	}
}

func TestFindReadsBothFormats(t *testing.T) {
	sum := strings.Repeat("ab", 32)
	for _, list := range []string{sum + "  a.iso", sum + " *a.iso", sum + "  ./a.iso", "SHA256 (a.iso) = " + strings.ToUpper(sum)} {
		if find([]byte("# text\n"+sum[2:]+"  a.iso\n"+list+"\n"), "a.iso") != sum {
			t.Errorf("nothing found in %q", list)
		}
	}
	if found := find([]byte(sum+"  b-a.iso\n"), "a.iso"); found != "" {
		t.Error("it took another file")
	}
}

func TestStoreListsAndDeletes(t *testing.T) {
	store := NewStore(t.TempDir())
	built := protocol.System{ID: "debian-13", Name: "An old name", State: protocol.SystemReady, Version: "13.1", BuiltAt: protocol.Now(), DiskMb: 7}
	gone := protocol.System{ID: "debian-9", Name: "Debian 9", State: protocol.SystemReady}
	for _, system := range []protocol.System{built, gone} {
		if err := os.MkdirAll(filepath.Join(store.folder(system.ID), "one"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := store.Put(system, "one"); err != nil {
			t.Fatal(err)
		}
	}
	find := func(id protocol.SystemID) (found protocol.System) {
		all, err := store.List()
		if err != nil {
			t.Fatal(err)
		}
		for _, system := range all {
			if system.ID == id {
				found = system
			}
		}
		return found
	}
	if debian := find("debian-13"); debian.Name != "Debian 13" || debian.Version != "13.1" || debian.DiskMb != 7 || debian.State != protocol.SystemReady {
		t.Errorf("the built one is %+v", debian)
	}
	if find("debian-9").Name != "Debian 9" {
		t.Error("a system that this version does not know is missing")
	}
	if find("ubuntu-26.04").State != protocol.SystemNotBuilt {
		t.Error("the others are not there")
	}

	if err := os.WriteFile(filepath.Join(store.folder("debian-13"), recordFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if debian := find("debian-13"); debian.State != protocol.SystemFailed || debian.Error == nil {
		t.Errorf("a broken one is %+v", debian)
	}
	deleted, err := store.Delete(built)
	if err != nil || deleted.State != protocol.SystemNotBuilt || !deleted.BuiltAt.IsZero() {
		t.Errorf("deleting gives %+v, %v", deleted, err)
	}
	if _, err := os.Stat(store.folder("debian-13")); !errors.Is(err, os.ErrNotExist) {
		t.Error("its files are still there")
	}
}
