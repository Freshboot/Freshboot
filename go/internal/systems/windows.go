//go:build linux

package systems

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json/v2"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/Freshboot/Freshboot/go/internal/iso"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// OwnFolder in the data folder is where people put their own images.
	OwnFolder = "iso"
	// setupKey is the key that Microsoft publishes for installing Windows Pro. It
	// only says which edition to install and activates nothing.
	setupKey = "VK7JG-NPHTM-C97JM-9MPGT-3V66T"
	// firstWindows11 is the first build that is Windows 11.
	firstWindows11 = 22000
	maxWIMText     = 16 << 20
)

// Windows is what a Windows system is installed from.
type Windows struct {
	// Path is the image of the CD.
	Path string
	// Index is the edition to install. It is 0 when the key says that.
	Index   int
	Edition string
	// Language is the one of the image, like en-US.
	Language string
	// Build is like 26300.9457.
	Build string
	// Key goes into the setup. An evaluation has none.
	Key string
	// Own says that somebody gave their own key.
	Own bool
	// Evaluation ends after 90 days.
	Evaluation bool
}

// windows finds an image to install and adds it to the job.
func (f *Factory) windows(ctx context.Context, job *Job, source *protocol.BuildSource) error {
	if source == nil {
		source = &protocol.BuildSource{}
	}
	made := &protocol.MadeFrom{Kind: source.Kind}
	var file string
	var err error
	switch source.Kind {
	case protocol.FromFile:
		file, made.Name, err = f.ownImage(ctx, job, source)
	case protocol.FromEvaluation:
		file, made.Name, err = f.downloads.evaluation(ctx, job)
	case protocol.FromPublisher, "":
		made.Kind = protocol.FromPublisher
		file, made.Name, err = f.downloads.multiEdition(ctx, job)
		if err != nil && ctx.Err() == nil && source.Kind == "" {
			made.Kind, made.Why = protocol.FromEvaluation, protocol.AsError(err).Message
			job.Logf("%s. Taking the 90 day evaluation instead", made.Why)
			if file, made.Name, err = f.downloads.evaluation(ctx, job); err != nil && ctx.Err() == nil {
				return protocol.Errorf("download_failed", "%s. The evaluation did not work either: %s. You can use your own ISO file", made.Why, protocol.AsError(err).Message)
			}
		}
	default:
		return protocol.Errorf(protocol.CodeBadRequest, "Windows can't be built from %q", source.Kind)
	}
	if err != nil {
		return err
	}
	if job.Windows, err = readWindows(file, source.Key); err != nil {
		return err
	}
	made.Edition = job.Windows.Edition
	job.Made.Source = made
	job.Logf("Installing %s, build %s, in %s from %s", made.Edition, job.Windows.Build, job.Windows.Language, made.Name)
	return nil
}

// ownImage takes the file that somebody gave us.
func (f *Factory) ownImage(ctx context.Context, job *Job, source *protocol.BuildSource) (file, name string, err error) {
	if source.File != nil {
		return f.uploaded(ctx, job, *source.File)
	}
	if source.Name == "" || filepath.Base(source.Name) != source.Name || source.Name == ".." || source.Name == "." {
		return "", "", protocol.Errorf(protocol.CodeBadRequest, "Give the name of a file in the folder %s", OwnFolder)
	}
	file = filepath.Join(f.data, OwnFolder, source.Name)
	if info, err := os.Stat(file); err != nil || !info.Mode().IsRegular() {
		return "", "", protocol.Errorf(protocol.CodeNotFound, "There is no file %s in the folder %s of this host", source.Name, OwnFolder)
	}
	return file, source.Name, nil
}

// uploaded keeps the file with the downloads, so the build can go on after a
// restart.
func (f *Factory) uploaded(ctx context.Context, job *Job, ref protocol.FileRef) (file, name string, err error) {
	hash, err := hex.DecodeString(ref.SHA256)
	if err != nil || len(hash) != sha256.Size {
		return "", "", protocol.Errorf(protocol.CodeBadRequest, "The file has no valid hash")
	}
	file = f.downloads.place(job, "own", hex.EncodeToString(hash))
	if info, err := os.Stat(file); err == nil && info.Size() == ref.Size {
		return file, ref.Name, nil
	}
	if f.Uploads == nil {
		return "", "", protocol.Errorf(protocol.CodeNotSupported, "Uploads need a server")
	}
	job.Progress(0, "Copying "+ref.Name)
	content, err := f.Uploads(ctx, ref, func(done int64) { job.Progress(100*float64(done)/float64(max(ref.Size, 1)), "") })
	if err != nil {
		return "", "", err
	}
	defer func() { _ = content.Close() }()
	if err := os.MkdirAll(f.downloads.dir, 0o700); err != nil {
		return "", "", err
	}
	out, err := os.OpenFile(file+".part", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return "", "", err
	}
	_, err = io.Copy(out, content)
	if err = errors.Join(err, out.Close()); err != nil {
		_ = os.Remove(file + ".part")
		return "", "", err
	}
	return file, ref.Name, f.downloads.keep(job, "own", file)
}

// readWindows finds out what is on the CD and which edition to take.
func readWindows(file, key string) (*Windows, error) {
	in, err := os.Open(file) //nolint:gosec // An admin gave it, or we downloaded it.
	if err != nil {
		return nil, err
	}
	defer func() { _ = in.Close() }()
	bad := func(why string) error {
		return protocol.Errorf("bad_image", "This is not an ISO file that Windows 11 can be installed from: %s", why)
	}
	disc, err := iso.Open(in)
	if err != nil {
		return nil, bad("it can't be read")
	}
	var images []windowsImage
	for _, name := range []string{"sources/install.wim", "sources/install.esd"} {
		found, err := disc.File(name)
		if err != nil {
			continue
		}
		if images, err = readWIM(found); err != nil {
			return nil, bad(err.Error())
		}
	}
	if images == nil {
		return nil, bad("it has no sources/install.wim")
	}
	if _, err := disc.File("efi/boot/bootx64.efi"); err != nil {
		return nil, bad("it does not start on a 64 bit computer")
	}
	images = slices.DeleteFunc(images, func(i windowsImage) bool { return i.Arch != 9 || i.Type != "Client" || i.Build < firstWindows11 })
	if len(images) == 0 {
		return nil, bad("it has no 64 bit Windows 11")
	}
	// Volume says that the keys for shops don't fit.
	channel, _ := disc.ReadFile("sources/ei.cfg", 1<<16)
	volume := bytes.Contains(bytes.ToLower(channel), []byte("volume"))
	return pickWindows(images, file, key, volume), nil
}

// pickWindows takes Pro when it is there.
func pickWindows(images []windowsImage, file, key string, volume bool) *Windows {
	picked := images[0]
	for _, wanted := range []string{"Enterprise", "Professional"} {
		if at := slices.IndexFunc(images, func(i windowsImage) bool { return i.EditionID == wanted }); at >= 0 {
			picked = images[at]
		}
	}
	w := &Windows{
		Path: file, Index: picked.Index, Edition: picked.Name, Language: picked.Language,
		Build: fmt.Sprintf("%d.%d", picked.Build, picked.Patch), Evaluation: strings.HasSuffix(picked.EditionID, "Eval"),
	}
	switch {
	case key != "":
		w.Key, w.Own = key, true
		if len(images) > 1 {
			w.Index, w.Edition = 0, "Windows 11"
		}
	case picked.EditionID == "Professional" && !volume:
		w.Key = setupKey
	}
	return w
}

// windowsImage is one edition in an image file.
type windowsImage struct {
	Index     int    `xml:"INDEX,attr"`
	Name      string `xml:"DISPLAYNAME"`
	Arch      int    `xml:"WINDOWS>ARCH"`
	EditionID string `xml:"WINDOWS>EDITIONID"`
	Type      string `xml:"WINDOWS>INSTALLATIONTYPE"`
	Language  string `xml:"WINDOWS>LANGUAGES>DEFAULT"`
	Build     int    `xml:"WINDOWS>VERSION>BUILD"`
	Patch     int    `xml:"WINDOWS>VERSION>SPBUILD"`
}

var plainWord = regexp.MustCompile(`^[A-Za-z0-9 ._()-]{1,100}$`)

// readWIM reads the text at the end of an image file that says what is in it.
func readWIM(from *io.SectionReader) ([]windowsImage, error) {
	head := make([]byte, 208)
	if _, err := from.ReadAt(head, 0); err != nil || string(head[:8]) != "MSWIM\x00\x00\x00" {
		return nil, errors.New("install.wim is damaged")
	}
	at, size := int64(binary.LittleEndian.Uint64(head[80:])), int64(binary.LittleEndian.Uint64(head[88:]))
	if size <= 0 || size > maxWIMText || at <= 0 || at > from.Size()-size {
		return nil, errors.New("install.wim is damaged")
	}
	raw := make([]byte, size)
	if _, err := from.ReadAt(raw, at); err != nil {
		return nil, err
	}
	letters := make([]uint16, size/2)
	for i := range letters {
		letters[i] = binary.LittleEndian.Uint16(raw[2*i:])
	}
	var all struct {
		Images []windowsImage `xml:"IMAGE"`
	}
	text := strings.TrimPrefix(string(utf16.Decode(letters)), "\ufeff")
	if err := xml.Unmarshal([]byte(text), &all); err != nil {
		return nil, errors.New("install.wim does not say what is in it")
	}
	for _, image := range all.Images {
		// Both go into the answers for the setup and to people.
		if !plainWord.MatchString(image.Name) || !plainWord.MatchString(image.Language) {
			return nil, errors.New("install.wim has strange names")
		}
	}
	return all.Images, nil
}

// microsoft is where the images come from. Tests use a server of their own.
type microsoft struct{ page, evaluation, api, tags, check string }

var realMicrosoft = microsoft{
	page:       "https://www.microsoft.com/en-us/software-download/windows11",
	evaluation: "https://www.microsoft.com/en-us/evalcenter/download-windows-11-enterprise",
	api:        "https://www.microsoft.com/software-download-connector/api/",
	tags:       "https://vlscppe.microsoft.com/tags",
	check:      "https://ov-df.microsoft.com/",
}

// Numbers that the download page of Microsoft uses for itself.
const (
	pageProfile  = "606624d44113"
	pageOrg      = "y6jn8c31"
	pageInstance = "560dc9f3-1aa5-4a2f-b63c-9e18f8d0e175"
)

var (
	productOption  = regexp.MustCompile(`<option[^>]*value="([0-9]{1,10})"[^>]*>\s*Windows 11[^<]*x64`)
	englishHash    = regexp.MustCompile(`<td>\s*English 64-bit\s*</td>\s*<td>\s*([0-9A-Fa-f]{64})\s*</td>`)
	checkWord      = regexp.MustCompile(`[?&]w=([0-9A-Fa-f]+)`)
	checkTicks     = regexp.MustCompile(`rticks="\+?([0-9]+)`)
	evaluationLink = regexp.MustCompile(`https://go\.microsoft\.com/fwlink/\?[^"'<>\s]+culture=en-us[^"'<>\s]*`)
)

// onlyMicrosoft is a client that goes nowhere else.
func (d downloads) onlyMicrosoft() downloads {
	client := *d.client
	before := client.CheckRedirect
	client.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		if err := d.fromMicrosoft(request.URL); err != nil {
			return err
		}
		return before(request, via)
	}
	d.client = &client
	return d
}

func (d downloads) fromMicrosoft(address *url.URL) error {
	if d.microsoft != realMicrosoft {
		return nil // A test.
	}
	if address.Scheme != "https" || !strings.HasSuffix(address.Hostname(), ".microsoft.com") {
		return fmt.Errorf("%s does not belong to Microsoft", address.Hostname())
	}
	return nil
}

// multiEdition gets the normal image with all editions, the way the download
// page does it.
func (d downloads) multiEdition(ctx context.Context, job *Job) (file, name string, err error) {
	d = d.onlyMicrosoft()
	job.Progress(-1, "Asking Microsoft for Windows 11")
	page, err := d.small(ctx, d.microsoft.page)
	if err != nil {
		return "", "", err
	}
	product, hash := productOption.FindSubmatch(page), englishHash.FindSubmatch(page)
	if product == nil {
		return "", "", protocol.Errorf("download_failed", "The download page of Microsoft has changed")
	}
	wanted := ""
	if hash != nil {
		wanted = strings.ToLower(string(hash[1]))
		// With the file here already there is nothing to ask for.
		place := d.place(job, "microsoft", wanted)
		if _, err := os.Stat(place); err == nil {
			file, err := d.get(ctx, job, Download{ID: "microsoft", URL: d.microsoft.page, SHA256: wanted, onlyHere: true}, nil)
			if err == nil {
				return file, "the download page of Microsoft", nil
			}
			if ctx.Err() != nil {
				return "", "", ctx.Err()
			}
		}
	}
	link, err := d.link(ctx, string(product[1]))
	if err != nil {
		return "", "", err
	}
	if wanted == "" {
		file, err = d.bySize(ctx, job, "microsoft", link)
	} else {
		file, err = d.get(ctx, job, Download{ID: "microsoft", URL: link, SHA256: wanted}, nil)
	}
	return file, nameIn(link), err
}

func nameIn(address string) string {
	if parsed, err := url.Parse(address); err == nil {
		return path.Base(parsed.Path)
	}
	return ""
}

func refused(why string) error {
	return protocol.Errorf("download_refused", "Microsoft does not give Windows 11 to the address of this server: %s", why)
}

// link asks for the address of the image. It only works for a day.
func (d downloads) link(ctx context.Context, product string) (string, error) {
	session := newSession()
	get := func(address string, query url.Values) ([]byte, error) {
		return d.small(ctx, address+"?"+query.Encode())
	}
	if _, err := get(d.microsoft.tags, url.Values{"org_id": {pageOrg}, "session_id": {session}}); err != nil {
		return "", err
	}
	script, err := get(d.microsoft.check+"mdt.js", url.Values{"instanceId": {pageInstance}, "PageId": {"si"}, "session_id": {session}})
	if err != nil {
		return "", err
	}
	word, ticks := checkWord.FindSubmatch(script), checkTicks.FindSubmatch(script)
	if word == nil || ticks == nil {
		return "", protocol.Errorf("download_failed", "The download page of Microsoft has changed")
	}
	if _, err := get(d.microsoft.check, url.Values{
		"session_id": {session}, "CustomerId": {pageInstance}, "PageId": {"si"}, "w": {string(word[1])},
		"mdt": {strconv.FormatInt(time.Now().UnixMilli(), 10)}, "rticks": {string(ticks[1])},
	}); err != nil {
		return "", err
	}

	type problems struct {
		Errors []struct{ Value string }
	}
	var languages struct {
		problems
		Skus []struct{ ID, Language string }
	}
	var links struct {
		problems
		ProductDownloadOptions []struct {
			URI          string `json:"Uri"`
			DownloadType int
		}
	}
	ask := func(method, product, sku string, into any, wrong *problems) error {
		text, err := get(d.microsoft.api+method, url.Values{
			"profile": {pageProfile}, "ProductEditionId": {product}, "SKU": {sku},
			"friendlyFileName": {"undefined"}, "Locale": {"en-US"}, "sessionID": {session},
		})
		if err != nil {
			return err
		}
		if err := json.Unmarshal(text, into, json.MatchCaseInsensitiveNames(true)); err != nil {
			return refused("the answer makes no sense")
		}
		if len(wrong.Errors) > 0 {
			return refused(strings.TrimSuffix(clean(wrong.Errors[0].Value), "."))
		}
		return nil
	}
	if err := ask("getskuinformationbyproductedition", product, "undefined", &languages, &languages.problems); err != nil {
		return "", err
	}
	for _, sku := range languages.Skus {
		if sku.Language != "English" {
			continue
		}
		if err := ask("GetProductDownloadLinksBySku", "undefined", sku.ID, &links, &links.problems); err != nil {
			return "", err
		}
		for _, one := range links.ProductDownloadOptions {
			address, err := url.Parse(one.URI)
			if one.DownloadType != 1 || err != nil {
				continue
			}
			return one.URI, d.fromMicrosoft(address)
		}
	}
	return "", refused("it offers no file")
}

func newSession() string {
	id := make([]byte, 16)
	_, _ = rand.Read(id) // It never fails.
	id[6], id[8] = id[6]&0x0F|0x40, id[8]&0x3F|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func clean(text string) string {
	text = strings.Map(func(r rune) rune {
		if r < ' ' || r == 0x7F {
			return -1
		}
		return r
	}, text)
	return strings.ToValidUTF8(text[:min(len(text), 200)], "")
}

// evaluation gets Windows 11 Enterprise for 90 days. Microsoft gives no hash
// for it.
func (d downloads) evaluation(ctx context.Context, job *Job) (file, name string, err error) {
	d = d.onlyMicrosoft()
	job.Progress(-1, "Asking Microsoft for the evaluation of Windows 11")
	page, err := d.small(ctx, d.microsoft.evaluation)
	if err != nil {
		return "", "", err
	}
	for _, link := range evaluationLinks(page) {
		address, err := d.follow(ctx, link)
		if err != nil {
			return "", "", err
		}
		// The page also has the ones for other processors and the LTSC.
		name := nameIn(address)
		if lower := strings.ToLower(name); !strings.Contains(lower, "enterpriseeval") || !strings.Contains(lower, "x64") {
			continue
		}
		file, err := d.bySize(ctx, job, "evaluation", address)
		return file, name, err
	}
	return "", "", protocol.Errorf("download_failed", "The Evaluation Center of Microsoft has no file for this computer")
}

// evaluationLinks gives each link of the page once, in order.
func evaluationLinks(page []byte) (links []string) {
	for _, found := range evaluationLink.FindAllString(html.UnescapeString(string(page)), 100) {
		if !slices.Contains(links, found) && len(links) < 20 {
			links = append(links, found)
		}
	}
	return links
}

// follow gives the address that a link ends at.
func (d downloads) follow(ctx context.Context, link string) (string, error) {
	end, _, err := d.head(ctx, link)
	if err != nil {
		return "", downloadFailed(link, err)
	}
	return end, nil
}

// head asks where a file is in the end and how big it is.
func (d downloads) head(ctx context.Context, address string) (end string, size int64, _ error) {
	ctx, cancel := context.WithTimeout(ctx, stalled)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodHead, address, nil)
	if err != nil {
		return "", 0, err
	}
	response, err := d.client.Do(request)
	if err != nil {
		return "", 0, err
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", 0, fmt.Errorf("the server answered %s", response.Status)
	}
	return response.Request.URL.String(), response.ContentLength, nil
}

// bySize gets a file that has no published hash. Its name has the exact version,
// and its size is checked.
func (d downloads) bySize(ctx context.Context, job *Job, id, address string) (string, error) {
	_, size, err := d.head(ctx, address)
	if err != nil {
		return "", downloadFailed(address, err)
	}
	sum := sha256.Sum256(fmt.Appendf(nil, "%s %d", nameIn(address), size))
	file := d.place(job, id, hex.EncodeToString(sum[:]))
	right := func(file string) bool {
		info, err := os.Stat(file)
		return err == nil && size > 0 && info.Size() == size
	}
	if right(file) {
		return file, nil
	}
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		return "", err
	}
	if _, err := d.download(ctx, job, address, file+".part"); err != nil {
		return "", err
	}
	if !right(file + ".part") {
		_ = os.Remove(file + ".part")
		return "", protocol.Errorf("download_damaged", "The download from %s is not complete", hostOf(address))
	}
	return file, d.keep(job, id, file)
}
