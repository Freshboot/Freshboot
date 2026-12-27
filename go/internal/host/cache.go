package host

import (
	"cmp"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Files gives the content of files the server told us to copy.
type Files interface {
	// Get says how many bytes came so far while it has to download. A file that
	// is there already does not call it.
	Get(ctx context.Context, file protocol.FileRef, progress func(done int64)) (io.ReadCloser, error)
}

const (
	// CacheSize is how much the cache keeps, in bytes.
	CacheSize = 10 << 30
	// maxFileSize is the largest file that can be put into a machine.
	maxFileSize = 50 << 30
	// stalled is how long a download may stand still.
	stalled       = 30 * time.Second
	downloadTries = 8
)

// Cache downloads files from the server and keeps them by their hash, so a build
// is only downloaded once for many machines.
type Cache struct {
	dir    string
	limit  int64
	server string
	token  string
	client *http.Client
	// firstWait is the pause after the first failure. It doubles.
	firstWait time.Duration

	mu sync.Mutex
	// busy has a full channel for each hash somebody works on.
	busy map[string]chan struct{}
}

// NewCache keeps files in a folder. What a crash left half done is deleted.
func NewCache(dir string, limit int64, server, token string) (*Cache, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	halves, err := filepath.Glob(filepath.Join(dir, "*.part"))
	for _, half := range halves {
		err = errors.Join(err, os.Remove(half))
	}
	return &Cache{
		dir: dir, limit: limit, server: strings.TrimSuffix(server, "/"), token: token,
		client: &http.Client{
			// Our token must not go anywhere else.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport:     &http.Transport{Proxy: http.ProxyFromEnvironment, ResponseHeaderTimeout: stalled},
		},
		firstWait: time.Second,
		busy:      map[string]chan struct{}{},
	}, err
}

func checkFile(file protocol.FileRef) error {
	hash, err := hex.DecodeString(file.SHA256)
	if err != nil || len(hash) != 32 || strings.ToLower(file.SHA256) != file.SHA256 {
		return protocol.Errorf(protocol.CodeBadRequest, "The file has no valid hash")
	}
	if !strings.HasPrefix(file.Path, protocol.FilesPath) || strings.Contains(file.Path, "..") {
		return protocol.Errorf(protocol.CodeBadRequest, "The file has a wrong path")
	}
	if file.Size < 0 || file.Size > maxFileSize {
		return protocol.Errorf(protocol.CodeTooLarge, "The file is too large")
	}
	return nil
}

// Get implements Files. The content was checked against its size and hash.
func (c *Cache) Get(ctx context.Context, file protocol.FileRef, progress func(int64)) (io.ReadCloser, error) {
	if err := checkFile(file); err != nil {
		return nil, err
	}
	c.mu.Lock()
	busy := c.busy[file.SHA256]
	if busy == nil {
		busy = make(chan struct{}, 1)
		c.busy[file.SHA256] = busy
	}
	c.mu.Unlock()
	select {
	case busy <- struct{}{}:
		defer func() { <-busy }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	path := filepath.Join(c.dir, file.SHA256)
	if have, err := os.Open(path); err == nil {
		now := time.Now()
		_ = os.Chtimes(path, now, now) // Says it was used.
		return have, nil
	}
	if err := c.makeRoom(file.Size); err != nil {
		return nil, err
	}
	if err := c.download(ctx, file, path+".part", progress); err != nil {
		_ = os.Remove(path + ".part")
		return nil, err
	}
	if err := os.Rename(path+".part", path); err != nil {
		return nil, err
	}
	return os.Open(path)
}

// makeRoom deletes what was not used for the longest time. Whoever reads one of
// them can finish.
func (c *Cache) makeRoom(size int64) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return err
	}
	var files []os.FileInfo
	total := size
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && !strings.HasSuffix(info.Name(), ".part") {
			files = append(files, info)
			total += info.Size()
		}
	}
	slices.SortFunc(files, func(a, b os.FileInfo) int { return cmp.Compare(a.ModTime().UnixNano(), b.ModTime().UnixNano()) })
	for _, info := range files {
		if total <= c.limit {
			break
		}
		if err := os.Remove(filepath.Join(c.dir, info.Name())); err != nil {
			return err
		}
		total -= info.Size()
	}
	return nil
}

// download gets a file, going on where a broken connection stopped. The server
// may restart in the middle.
func (c *Cache) download(ctx context.Context, file protocol.FileRef, path string, progress func(int64)) error {
	out, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = out.Close() }()
	wait := c.firstWait
	var have int64
	for try := 1; ; try++ {
		before := have
		again, err := c.fetch(ctx, file, out, &have, progress)
		if err == nil && have == file.Size {
			break
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if have > before {
			try, wait = 1, c.firstWait
		}
		if err == nil {
			err = errors.New("the connection ended early")
		}
		if !again || try >= downloadTries {
			return protocol.Errorf("download_failed", "The file could not be downloaded from the server: %v", err)
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return ctx.Err()
		}
		wait = min(2*wait, stalled)
	}
	size, hash, err := measure(ctx, path)
	if err != nil {
		return err
	}
	if size != file.Size || hash != file.SHA256 {
		return protocol.Errorf("download_failed", "The file from the server is not the one it should be")
	}
	return nil
}

// fetch asks once for everything after what is there. again says if another try
// makes sense.
func (c *Cache) fetch(ctx context.Context, file protocol.FileRef, out *os.File, have *int64, progress func(int64)) (again bool, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.server+file.Path, nil)
	if err != nil {
		return false, err
	}
	request.Header.Set("Authorization", "Bearer "+c.token)
	if *have > 0 {
		request.Header.Set("Range", fmt.Sprintf("bytes=%d-", *have))
	}
	response, err := c.client.Do(request)
	if err != nil {
		// Its text has the address, and the path in it is a secret.
		if whole, ok := errors.AsType[*url.Error](err); ok {
			err = whole.Err
		}
		return true, err
	}
	defer func() { _ = response.Body.Close() }()
	switch {
	case response.StatusCode == http.StatusOK:
		*have = 0
	case response.StatusCode == http.StatusPartialContent &&
		strings.HasPrefix(response.Header.Get("Content-Range"), fmt.Sprintf("bytes %d-", *have)):
	default:
		return response.StatusCode >= 500, fmt.Errorf("the server answered %s", response.Status)
	}
	if _, err := out.Seek(*have, io.SeekStart); err != nil {
		return false, err
	}
	timer := time.AfterFunc(stalled, cancel)
	defer timer.Stop()
	buffer := make([]byte, 256<<10)
	for {
		n, err := response.Body.Read(buffer)
		timer.Reset(stalled)
		if *have+int64(n) > file.Size {
			return false, errors.New("it is larger than it should be")
		}
		if _, err := out.Write(buffer[:n]); err != nil {
			return false, err
		}
		*have += int64(n)
		if n > 0 {
			progress(*have)
		}
		if errors.Is(err, io.EOF) {
			return true, nil
		}
		if err != nil {
			return true, err
		}
	}
}
