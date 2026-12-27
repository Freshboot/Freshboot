//go:build linux

package systems

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ProtonMail/go-crypto/openpgp"
	"github.com/ProtonMail/go-crypto/openpgp/clearsign"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// stalled is how long a download may stand still.
	stalled = 30 * time.Second
	tries   = 8
	// maxList is the largest list of checksums.
	maxList = 4 << 20
	// maxDownload is the largest file, so a wrong server can't fill the disk.
	maxDownload = 40 << 30
)

// downloads gets files of publishers and keeps them, so the next build does not
// need them again. A file in the folder is named after its hash.
type downloads struct {
	dir    string
	client *http.Client
	// firstWait is the pause after the first failure. It doubles.
	firstWait time.Duration
	microsoft microsoft
}

func newDownloads(dir string) downloads {
	return downloads{dir: dir, microsoft: realMicrosoft, firstWait: time.Second, client: &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, ResponseHeaderTimeout: stalled},
		CheckRedirect: func(request *http.Request, via []*http.Request) error {
			if via[0].URL.Scheme == "https" && request.URL.Scheme != "https" {
				return errors.New("the publisher sends us to an address without encryption")
			}
			if len(via) > 5 {
				return errors.New("too many redirects")
			}
			return nil
		},
	}}
}

func hostOf(address string) string {
	if parsed, err := url.Parse(address); err == nil {
		return parsed.Hostname()
	}
	return "the publisher"
}

func downloadFailed(address string, err error) error {
	if whole, ok := errors.AsType[*url.Error](err); ok {
		err = whole.Err
	}
	return protocol.Errorf("download_failed", "Could not download from %s: %v", hostOf(address), err)
}

// get gives the path of a file that is the one its publisher means.
func (d downloads) get(ctx context.Context, job *Job, one Download, key []byte) (string, error) {
	wanted, err := d.wanted(ctx, one, key)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		return "", err
	}
	file := d.place(job, one.ID, wanted)
	if _, err := os.Stat(file); err == nil {
		job.Progress(0, "Checking the file that is there already")
		if damaged := check(ctx, file, wanted); damaged == nil {
			return file, nil
		}
		if err := ctx.Err(); err != nil {
			return "", err
		}
		job.Logf("It is damaged")
	}
	if one.onlyHere {
		return "", os.ErrNotExist
	}
	// Another system may have the same file. It stays when one of them goes.
	same, _ := filepath.Glob(filepath.Join(d.dir, "*_"+wanted[:32]))
	for _, other := range same {
		if other != file && os.Link(other, file) == nil {
			return d.get(ctx, job, one, key)
		}
	}
	for again := false; ; again = true {
		fresh, err := d.download(ctx, job, one.URL, file+".part")
		if err != nil {
			return "", err
		}
		job.Progress(100, "Checking the download")
		err = check(ctx, file+".part", wanted)
		if err == nil {
			break
		}
		if ctx.Err() == nil {
			_ = os.Remove(file + ".part")
			// The first half may be from an older file.
			if !fresh && !again {
				job.Logf("It is damaged, starting over")
				continue
			}
		}
		return "", err
	}
	return file, d.keep(job, one.ID, file)
}

// place is where a download is kept.
func (d downloads) place(job *Job, id, hash string) string {
	return filepath.Join(d.dir, string(job.Definition.ID)+"_"+id+"_"+hash[:32])
}

// keep gives a finished download its name.
func (d downloads) keep(job *Job, id, file string) error {
	if err := os.Rename(file+".part", file); err != nil {
		return err
	}
	// Older versions of the same file are never needed again.
	others, _ := filepath.Glob(filepath.Join(d.dir, string(job.Definition.ID)+"_"+id+"_*"))
	for _, other := range others {
		if other != file {
			_ = os.Remove(other)
		}
	}
	return nil
}

// wanted is the hash that the file has to have, in hex.
func (d downloads) wanted(ctx context.Context, one Download, key []byte) (string, error) {
	if one.SHA256 != "" {
		return one.SHA256, nil
	}
	list, err := d.small(ctx, one.Checksums)
	if err != nil {
		return "", err
	}
	if key != nil {
		var signature []byte
		if one.Signature != "" {
			if signature, err = d.small(ctx, one.Signature); err != nil {
				return "", err
			}
		}
		if list, err = signed(list, signature, key); err != nil {
			return "", protocol.Errorf("download_damaged", "The checksums from %s are not signed by the publisher: %v", hostOf(one.Checksums), err)
		}
	}
	address, err := url.Parse(one.URL)
	if err != nil {
		return "", err
	}
	name := path.Base(address.Path)
	if found := find(list, name); found != "" {
		return found, nil
	}
	return "", protocol.Errorf("download_failed", "%s has no checksum for %s", hostOf(one.Checksums), name)
}

// signed gives the text that was signed with the key.
func signed(text, signature, key []byte) ([]byte, error) {
	ring, err := openpgp.ReadArmoredKeyRing(bytes.NewReader(key))
	if err != nil {
		return nil, err
	}
	if signature != nil {
		check := openpgp.CheckDetachedSignature
		if bytes.HasPrefix(bytes.TrimSpace(signature), []byte("-----BEGIN")) {
			check = openpgp.CheckArmoredDetachedSignature
		}
		_, err := check(ring, bytes.NewReader(text), bytes.NewReader(signature), nil)
		return text, err
	}
	block, _ := clearsign.Decode(text)
	if block == nil {
		return nil, errors.New("there is no signature")
	}
	_, err = block.VerifySignature(ring, nil)
	return block.Plaintext, err
}

var (
	plainLine = regexp.MustCompile(`^([0-9a-fA-F]{64}|[0-9a-fA-F]{128})[ \t]+\*?(.+)$`)
	bsdLine   = regexp.MustCompile(`^SHA(?:256|512) \((.+)\) = ([0-9a-fA-F]{64}|[0-9a-fA-F]{128})$`)
)

// find reads a list from sha256sum or sha512sum, in both of their formats.
func find(list []byte, name string) string {
	for lines := bufio.NewScanner(bytes.NewReader(list)); lines.Scan(); {
		line := strings.TrimSpace(lines.Text())
		if match := plainLine.FindStringSubmatch(line); match != nil && path.Base(match[2]) == name {
			return strings.ToLower(match[1])
		}
		if match := bsdLine.FindStringSubmatch(line); match != nil && match[1] == name {
			return strings.ToLower(match[2])
		}
	}
	return ""
}

// small downloads something that fits into memory.
func (d downloads) small(ctx context.Context, address string) (content []byte, err error) {
	for try, wait := 1, d.firstWait; ; try, wait = try+1, wait*2 {
		content, err = d.once(ctx, address)
		if err == nil {
			return content, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if try >= 4 {
			return nil, downloadFailed(address, err)
		}
		if err := sleep(ctx, wait); err != nil {
			return nil, err
		}
	}
}

func (d downloads) once(ctx context.Context, address string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, stalled)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	response, err := d.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the server answered %s", response.Status)
	}
	content, err := io.ReadAll(io.LimitReader(response.Body, maxList+1))
	if err == nil && len(content) > maxList {
		err = errors.New("the list is too long")
	}
	return content, err
}

// download goes on with the part that is there. fresh says that everything came
// in one go.
func (d downloads) download(ctx context.Context, job *Job, address, into string) (fresh bool, err error) {
	job.Progress(0, "Downloading "+nameIn(address)+" from "+hostOf(address))
	out, err := os.OpenFile(into, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return false, err
	}
	defer func() { _ = out.Close() }()
	have, err := out.Seek(0, io.SeekEnd)
	if err != nil {
		return false, err
	}
	fresh = have == 0
	for try, wait := 1, d.firstWait; ; try++ {
		before := have
		again, err := d.fetch(ctx, job, address, out, &have)
		if err == nil {
			return fresh, out.Close()
		}
		if ctx.Err() != nil {
			return fresh, ctx.Err()
		}
		if have > before {
			try, wait = 1, d.firstWait
		}
		if !again || try >= tries {
			return fresh, downloadFailed(address, err)
		}
		job.Logf("Trying again: %v", err)
		if err := sleep(ctx, wait); err != nil {
			return fresh, err
		}
		wait = min(2*wait, stalled)
	}
}

// fetch asks once for everything after what is there. again says if another try
// makes sense.
func (d downloads) fetch(ctx context.Context, job *Job, address string, out *os.File, have *int64) (again bool, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return false, err
	}
	if *have > 0 {
		request.Header.Set("Range", fmt.Sprintf("bytes=%d-", *have))
	}
	response, err := d.client.Do(request)
	if err != nil {
		return true, err
	}
	defer func() { _ = response.Body.Close() }()
	switch {
	case response.StatusCode == http.StatusOK:
		*have = 0
	case response.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		// Everything is there, or it belongs to another file. The hash tells.
		return false, nil
	case response.StatusCode == http.StatusPartialContent &&
		strings.HasPrefix(response.Header.Get("Content-Range"), fmt.Sprintf("bytes %d-", *have)):
	default:
		return response.StatusCode >= 500 || response.StatusCode == http.StatusTooManyRequests,
			fmt.Errorf("the server answered %s", response.Status)
	}
	if err := errors.Join(out.Truncate(*have), seek(out, *have)); err != nil {
		return false, err
	}
	total := *have + response.ContentLength
	if response.ContentLength < 0 {
		total = 0
	}
	timer := time.AfterFunc(stalled, cancel)
	defer timer.Stop()
	buffer := make([]byte, 256<<10)
	for {
		n, err := response.Body.Read(buffer)
		timer.Reset(stalled)
		if *have+int64(n) > maxDownload {
			return false, errors.New("the file is too large")
		}
		if _, err := out.Write(buffer[:n]); err != nil {
			return false, err
		}
		*have += int64(n)
		if total > 0 {
			job.Progress(100*float64(*have)/float64(total), "")
		}
		if errors.Is(err, io.EOF) {
			return false, nil
		}
		if err != nil {
			return true, err
		}
	}
}

func seek(file *os.File, to int64) error {
	_, err := file.Seek(to, io.SeekStart)
	return err
}

// check compares a file with a SHA-256 or SHA-512 in hex.
func check(ctx context.Context, name, wanted string) error {
	file, err := os.Open(name)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	var sum hash.Hash
	switch len(wanted) {
	case 2 * sha256.Size:
		sum = sha256.New()
	case 2 * sha512.Size:
		sum = sha512.New()
	default:
		return errors.New("the checksum has a strange length")
	}
	buffer := make([]byte, 1<<20)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := file.Read(buffer)
		sum.Write(buffer[:n])
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	if hex.EncodeToString(sum.Sum(nil)) != wanted {
		return protocol.Errorf("download_damaged", "The download is damaged: it does not have the checksum of its publisher")
	}
	return nil
}

func sleep(ctx context.Context, long time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(long):
		return nil
	}
}
