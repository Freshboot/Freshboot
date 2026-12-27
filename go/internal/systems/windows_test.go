//go:build linux

package systems

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
	"unicode/utf16"

	"github.com/Freshboot/Freshboot/go/internal/iso"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const ownKey = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"

func edition(index int, id, name string) string {
	return fmt.Sprintf(`<IMAGE INDEX="%d"><WINDOWS><ARCH>9</ARCH><EDITIONID>%s</EDITIONID><INSTALLATIONTYPE>Client</INSTALLATIONTYPE>`+
		`<LANGUAGES><DEFAULT>en-US</DEFAULT></LANGUAGES><VERSION><BUILD>26300</BUILD><SPBUILD>9457</SPBUILD></VERSION></WINDOWS>`+
		`<DISPLAYNAME>%s</DISPLAYNAME></IMAGE>`, index, id, name)
}

// windowsCD makes a CD that looks like the one of Microsoft. more is only there
// to make it another file.
func windowsCD(t *testing.T, images, channel, more string) []byte {
	t.Helper()
	text := []byte{0xFF, 0xFE}
	for _, letter := range utf16.Encode([]rune("<WIM>" + images + "</WIM>")) {
		text = binary.LittleEndian.AppendUint16(text, letter)
	}
	wim := make([]byte, 208)
	copy(wim, "MSWIM\x00\x00\x00")
	binary.LittleEndian.PutUint64(wim[80:], uint64(len(wim)))
	binary.LittleEndian.PutUint64(wim[88:], uint64(len(text)))
	files := map[string][]byte{
		"sources/install.wim": append(wim, text...), "efi/boot/bootx64.efi": []byte("MZ"), "more.txt": []byte(more),
	}
	if channel != "" {
		files["sources/ei.cfg"] = []byte("[Channel]\r\n" + channel + "\r\n")
	}
	var out bytes.Buffer
	if err := iso.Write(&out, "WINDOWS", files); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func normalCD(t *testing.T) []byte {
	return windowsCD(t, edition(1, "Core", "Windows 11 Home")+edition(6, "Professional", "Windows 11 Pro"), "", "")
}

func TestReadWindows(t *testing.T) {
	const pro, home, eval = "Professional", "Core", "EnterpriseEval"
	old := strings.Replace(edition(1, pro, "Windows 10 Pro"), "26300", "19045", 1)
	server := strings.Replace(edition(1, "ServerStandard", "Windows Server"), "Client", "Server", 1)
	for _, test := range []struct {
		name, images, channel, key string
		want                       Windows
		wrong                      string
	}{
		{name: "the normal one", images: edition(1, home, "Windows 11 Home") + edition(6, pro, "Windows 11 Pro"),
			want: Windows{Index: 6, Edition: "Windows 11 Pro", Key: setupKey}},
		{name: "an own key says the edition", images: edition(1, home, "Windows 11 Home") + edition(6, pro, "Windows 11 Pro"), key: ownKey,
			want: Windows{Edition: "Windows 11", Key: ownKey, Own: true}},
		{name: "one edition with an own key", images: edition(1, home, "Windows 11 Home"), key: ownKey,
			want: Windows{Index: 1, Edition: "Windows 11 Home", Key: ownKey, Own: true}},
		{name: "for companies", images: edition(1, "Education", "Windows 11 Education") + edition(3, "Enterprise", "Windows 11 Enterprise"), channel: "Volume",
			want: Windows{Index: 3, Edition: "Windows 11 Enterprise"}},
		{name: "Pro for companies", images: edition(5, pro, "Windows 11 Pro"), channel: "Volume",
			want: Windows{Index: 5, Edition: "Windows 11 Pro"}},
		{name: "an evaluation", images: edition(1, eval, "Windows 11 Enterprise Evaluation"), channel: "eval",
			want: Windows{Index: 1, Edition: "Windows 11 Enterprise Evaluation", Evaluation: true}},
		{name: "Windows 10", images: old, wrong: "no 64 bit Windows 11"},
		{name: "a server", images: server, wrong: "no 64 bit Windows 11"},
		{name: "no editions", wrong: "no sources/install.wim"},
		{name: "a name that writes answers", images: edition(1, pro, "x &lt;/Value&gt;"), wrong: "strange names"},
		{name: "broken text", images: "<IMAGE", wrong: "does not say"},
	} {
		t.Run(test.name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "windows.iso")
			if err := os.WriteFile(file, windowsCD(t, test.images, test.channel, ""), 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := readWindows(file, test.key)
			if test.wrong != "" {
				if err == nil || !strings.Contains(err.Error(), test.wrong) {
					t.Fatalf("it says %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			test.want.Path, test.want.Language, test.want.Build = file, "en-US", "26300.9457"
			if *got != test.want {
				t.Errorf("got %+v, want %+v", *got, test.want)
			}
		})
	}
	if _, err := readWindows("windows_test.go", ""); err == nil {
		t.Error("any file is a CD")
	}
}

func FuzzReadWIM(f *testing.F) {
	f.Add([]byte("MSWIM\x00\x00\x00"))
	f.Fuzz(func(_ *testing.T, data []byte) {
		_, _ = readWIM(io.NewSectionReader(bytes.NewReader(data), 0, int64(len(data))))
	})
}

// fakeMicrosoft has the pages and answers like the real one had them.
type fakeMicrosoft struct {
	*httptest.Server
	mu sync.Mutex
	// iso is on the download page, with its hash unless noHash.
	iso, evaluation []byte
	noHash, refuses bool
	asked           []string
}

func (m *fakeMicrosoft) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.asked = append(m.asked, r.URL.Path)
	ask := r.URL.Query()
	say := func(text string) { _, _ = io.WriteString(w, text) }
	switch r.URL.Path {
	case "/page":
		say(`<option value="">Select Download</option><option value="3813">Windows 11 (multi-edition ISO for x64 devices)</option>`)
		if !m.noHash {
			sum := sha256.Sum256(m.iso)
			say("<tr><td>English International 64-bit</td><td>" + strings.Repeat("7E", 32) + "</td></tr>")
			say("<tr><td>English 64-bit</td><td>" + strings.ToUpper(hex.EncodeToString(sum[:])) + "</td></tr>")
		}
	case "/tags":
	case "/mdt.js":
		say(`e.src="https://example.com/?w=8DE5&mdt="+Date.now()+"&rticks="+456;`)
	case "/":
		if ask.Get("w") != "8DE5" || ask.Get("rticks") != "456" || ask.Get("session_id") == "" {
			http.Error(w, "no", http.StatusBadRequest)
		}
	case "/api/getskuinformationbyproductedition":
		if m.refuses {
			say(`{"Errors":[{"Key":"ErrorSettings.SentinelReject","Value":"Sentinel marked this request as rejected.","Type":8}]}`)
			return
		}
		if ask.Get("ProductEditionId") != "3813" {
			say(`{"Skus":[]}`)
			return
		}
		say(`{"Skus":[{"Id":"1","Language":"Arabic"},{"Id":"2","Language":"English"}]}`)
	case "/api/GetProductDownloadLinksBySku":
		if ask.Get("SKU") != "2" {
			say(`{}`)
			return
		}
		say(`{"ProductDownloadOptions":[{"Uri":"` + m.URL + `/arm.iso","DownloadType":2},{"Uri":"` + m.URL + `/Win11.iso?t=secret","DownloadType":1}]}`)
	case "/evaluation":
		for _, name := range []string{"Win11_LTSC_EVAL_x64.iso", "26300_CLIENTENTERPRISEEVAL_A64FRE_en-us.iso", "26300_CLIENTENTERPRISEEVAL_OEMRET_x64FRE_en-us.iso"} {
			say(`<a href="https://go.microsoft.com/fwlink/?linkid=` + name + `&amp;culture=en-us&amp;country=us">ISO</a>`)
		}
	case "/Win11.iso":
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(m.iso))
	default:
		if strings.HasSuffix(r.URL.Path, "x64FRE_en-us.iso") {
			http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(m.evaluation))
			return
		}
		if !strings.HasSuffix(r.URL.Path, ".iso") {
			http.NotFound(w, r)
		}
	}
}

// links is a client for which the links on the page lead to the fake one.
type links struct {
	http.RoundTripper
	to string
}

func (l links) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Host != "go.microsoft.com" {
		return l.RoundTripper.RoundTrip(r)
	}
	return &http.Response{
		StatusCode: http.StatusFound, Header: http.Header{"Location": {l.to + "/" + r.URL.Query().Get("linkid")}},
		Body: http.NoBody, Request: r,
	}, nil
}

func newWindowsShop(t *testing.T) (*workshop, *fakeMicrosoft) {
	t.Helper()
	m := &fakeMicrosoft{iso: normalCD(t), evaluation: windowsCD(t, edition(1, "EnterpriseEval", "Windows 11 Enterprise Evaluation"), "eval", "")}
	m.Server = httptest.NewTLSServer(m)
	t.Cleanup(m.Close)
	definitions, err := load(fstest.MapFS{"catalog/test-1/system.json": {Data: []byte(`{
		"name": "Windows", "version": "11", "family": "windows", "form": "desktop", "sizes": [{ "cpus": 1, "memoryMb": 512 }],
		"diskGb": 1, "buildGb": 0, "microsoft": true
	}`)}})
	if err != nil {
		t.Fatal(err)
	}
	w := &workshop{t: t, data: t.TempDir(), watcher: &watcher{}, maker: &steps{fail: map[string]error{}, in: map[string]func(context.Context, *Job){}}}
	w.Factory = NewFactory(w.data, NewStore(w.data), map[string]Maker{protocol.Windows: w.maker}, slog.New(slog.DiscardHandler))
	w.definitions = definitions
	w.downloads.firstWait = time.Millisecond
	w.downloads.client.Transport = links{m.Client().Transport, m.URL}
	w.downloads.microsoft = microsoft{page: m.URL + "/page", evaluation: m.URL + "/evaluation", api: m.URL + "/api/", tags: m.URL + "/tags", check: m.URL + "/"}
	return w, m
}

func (w *workshop) make(order Order) (protocol.System, error) {
	order.System = testID
	return w.Build(w.t.Context(), order, w.watcher)
}

func TestWindowsFromMicrosoft(t *testing.T) {
	w, m := newWindowsShop(t)
	var used Windows
	w.maker.in["install"] = func(_ context.Context, job *Job) {
		used = *job.Windows
		job.Made.Version = "26H2"
	}
	made, err := w.make(Order{})
	if err != nil {
		t.Fatal(err)
	}
	if want := (protocol.MadeFrom{Kind: protocol.FromPublisher, Name: "Win11.iso", Edition: "Windows 11 Pro"}); *made.Source != want {
		t.Errorf("it was made from %+v", *made.Source)
	}
	if made.Version != "26H2" || used.Key != setupKey || used.Index != 6 {
		t.Errorf("%s with %+v", made.Version, used)
	}
	log, err := w.Log(testID, 0)
	if err != nil || strings.Contains(log.Text, "secret") {
		t.Errorf("the log has the address: %v %s", err, log.Text)
	}
	all, err := w.List()
	if err != nil || len(all) == 0 || all[len(all)-1].Source == nil && all[0].Source == nil {
		t.Errorf("the list forgets the source: %+v, %v", all, err)
	}

	// The second time nothing is downloaded, and nobody is asked for a link.
	m.asked = nil
	if _, err := w.make(Order{}); err != nil {
		t.Fatal(err)
	}
	if len(m.asked) != 1 {
		t.Errorf("it asked for %q", m.asked)
	}
	// Without a hash on the page the size has to do.
	m.noHash = true
	if made, err := w.make(Order{}); err != nil || made.Source.Kind != protocol.FromPublisher {
		t.Errorf("without a hash: %+v, %v", made.Source, err)
	}
}

func TestWindowsRefused(t *testing.T) {
	w, m := newWindowsShop(t)
	m.refuses = true
	end := time.Now().Add(90 * 24 * time.Hour).UTC().Truncate(time.Second)
	w.maker.in["install"] = func(_ context.Context, job *Job) { job.Made.ExpiresAt = end }
	made, err := w.make(Order{})
	if err != nil {
		t.Fatal(err)
	}
	from := *made.Source
	if from.Kind != protocol.FromEvaluation || !strings.Contains(from.Why, "Sentinel marked this request as rejected") ||
		!strings.HasSuffix(from.Name, "x64FRE_en-us.iso") || !made.ExpiresAt.Equal(end) {
		t.Errorf("made from %+v until %s", from, made.ExpiresAt)
	}
	if _, err := w.make(Order{Source: &protocol.BuildSource{Kind: protocol.FromPublisher}}); err == nil {
		t.Error("who only wants the normal one gets the evaluation")
	}

	// An update of one that has time left is an update.
	w.maker.did = nil
	w.maker.in["install"] = func(_ context.Context, job *Job) {
		if job.Old == "" || job.Windows != nil {
			t.Error("this is not an update")
		}
	}
	if made, err = w.make(Order{Refresh: true}); err != nil || !made.ExpiresAt.Equal(end) || made.Source.Kind != protocol.FromEvaluation {
		t.Errorf("after an update: %+v, %v", made, err)
	}

	// Close to the end it is built again, and Microsoft may give the normal one now.
	end = time.Now().Add(24 * time.Hour).UTC().Truncate(time.Second)
	w.maker.in["install"] = func(_ context.Context, job *Job) { job.Made.ExpiresAt = end }
	if _, err = w.make(Order{}); err != nil {
		t.Fatal(err)
	}
	m.refuses = false
	w.maker.in["install"] = nil
	if made, err = w.make(Order{Refresh: true}); err != nil || made.Source.Kind != protocol.FromPublisher || !made.ExpiresAt.IsZero() {
		t.Errorf("a new build is %+v, %v", made, err)
	}

	// Nothing works.
	m.refuses, m.evaluation = true, nil
	if err := os.RemoveAll(filepath.Join(w.data, "downloads")); err != nil {
		t.Fatal(err)
	}
	if _, err = w.make(Order{}); err == nil || !strings.Contains(err.Error(), "You can use your own ISO") {
		t.Errorf("it says %v", err)
	}
}

func TestOwnImage(t *testing.T) {
	w, m := newWindowsShop(t)
	folder := filepath.Join(w.data, OwnFolder)
	if err := os.MkdirAll(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "mine.iso"), normalCD(t), 0o600); err != nil {
		t.Fatal(err)
	}
	own := func(name string) Order {
		return Order{Source: &protocol.BuildSource{Kind: protocol.FromFile, Name: name, Key: ownKey}}
	}
	for _, name := range []string{"", ".", "..", "../mine.iso", "/etc/passwd", "gone.iso"} {
		if _, err := w.make(own(name)); err == nil {
			t.Errorf("%q can be used", name)
		}
	}
	made, err := w.make(own("mine.iso"))
	if err != nil {
		t.Fatal(err)
	}
	if want := (protocol.MadeFrom{Kind: protocol.FromFile, Name: "mine.iso", Edition: "Windows 11"}); *made.Source != want || len(m.asked) != 0 {
		t.Errorf("made from %+v after asking %q", *made.Source, m.asked)
	}
	// The key is gone once the system is there.
	err = filepath.WalkDir(w.data, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		content, err := os.ReadFile(path)
		if bytes.Contains(content, []byte(ownKey)) {
			t.Errorf("%s has the key", path)
		}
		return err
	})
	if err != nil {
		t.Error(err)
	}

	content := normalCD(t)
	sum := sha256.Sum256(content)
	ref := protocol.FileRef{Name: "upload.iso", Size: int64(len(content)), SHA256: hex.EncodeToString(sum[:])}
	uploads := 0
	w.Uploads = func(context.Context, protocol.FileRef, func(int64)) (io.ReadCloser, error) {
		uploads++
		return io.NopCloser(bytes.NewReader(content)), nil
	}
	for range 2 {
		made, err := w.make(Order{Source: &protocol.BuildSource{Kind: protocol.FromFile, File: &ref}})
		if err != nil || made.Source.Name != "upload.iso" {
			t.Fatalf("%+v, %v", made.Source, err)
		}
	}
	if uploads != 1 {
		t.Errorf("the file came %d times", uploads)
	}
}

func TestOnlyMicrosoft(t *testing.T) {
	d := newDownloads("")
	for address, fine := range map[string]bool{
		"https://software.download.prss.microsoft.com/x.iso": true, "https://www.microsoft.com/": true,
		"http://www.microsoft.com/": false, "https://microsoft.com.example.com/": false, "https://evilmicrosoft.com/": false,
	} {
		parsed, err := url.Parse(address)
		if err != nil {
			t.Fatal(err)
		}
		if err := d.fromMicrosoft(parsed); (err == nil) != fine {
			t.Errorf("%s gives %v", address, err)
		}
	}
}
