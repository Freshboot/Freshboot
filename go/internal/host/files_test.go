package host

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func fileRef(name string, content []byte) protocol.FileRef {
	hash := sha256.Sum256(content)
	return protocol.FileRef{Name: name, Size: int64(len(content)), SHA256: hex.EncodeToString(hash[:]), Path: protocol.FilesPath + name}
}

// fileServer has files by name. Gets counts requests.
type fileServer struct {
	*httptest.Server
	files map[string][]byte
	gets  atomic.Int32
	// cut ends the first answers in the middle.
	cut atomic.Int32
}

func newFileServer(t *testing.T, files map[string][]byte) (*fileServer, *Cache) {
	s := &fileServer{files: files}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.gets.Add(1)
		if r.Header.Get("Authorization") != "Bearer secret" {
			t.Error("the token is missing")
		}
		name := strings.TrimPrefix(r.URL.Path, protocol.FilesPath)
		if name == "elsewhere" {
			http.Redirect(w, r, "http://127.0.0.1:1/", http.StatusFound)
			return
		}
		content, found := s.files[name]
		if !found {
			http.NotFound(w, r)
			return
		}
		if s.cut.Add(-1) >= 0 {
			w.Header().Set("Content-Length", "1000000")
			_, _ = w.Write(content[:len(content)/3])
			return
		}
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(content))
	}))
	t.Cleanup(s.Close)
	server, err := NewServer(s.URL+"/", "secret")
	if err != nil {
		t.Fatal(err)
	}
	cache, err := NewCache(t.TempDir(), 2500, server)
	if err != nil {
		t.Fatal(err)
	}
	cache.firstWait = time.Millisecond
	return s, cache
}

func get(t *testing.T, cache *Cache, file protocol.FileRef) ([]byte, error) {
	t.Helper()
	content, err := cache.Get(t.Context(), file, func(int64) {})
	if err != nil {
		return nil, err
	}
	defer func() { _ = content.Close() }()
	return io.ReadAll(content)
}

func random(size int) []byte {
	content := make([]byte, size)
	_, _ = rand.Read(content)
	return content
}

func TestCacheDownloadsOnceAndGoesOn(t *testing.T) {
	content := random(1000)
	server, cache := newFileServer(t, map[string][]byte{"a": content})
	server.cut.Store(1)
	var all sync.WaitGroup
	for range 5 {
		all.Go(func() {
			if got, err := get(t, cache, fileRef("a", content)); err != nil || !bytes.Equal(got, content) {
				t.Errorf("got %d bytes: %v", len(got), err)
			}
		})
	}
	all.Wait()
	if gets := server.gets.Load(); gets != 2 {
		t.Errorf("%d requests for one file that was cut once", gets)
	}
}

func TestCacheKeepsItsLimit(t *testing.T) {
	files := map[string][]byte{"a": random(1000), "b": random(1000), "c": random(1000)}
	server, cache := newFileServer(t, files)
	for _, name := range []string{"a", "b", "a", "c", "a"} {
		if _, err := get(t, cache, fileRef(name, files[name])); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if gets := server.gets.Load(); gets != 3 {
		t.Errorf("%d downloads, the one that was used last has to stay", gets)
	}
	if left, _ := os.ReadDir(cache.dir); len(left) != 2 {
		t.Errorf("%d files are kept", len(left))
	}
}

func TestCacheRefusesWrongFiles(t *testing.T) {
	content := random(100)
	_, cache := newFileServer(t, map[string][]byte{"a": content, "other": random(100), "long": random(200)})
	good := fileRef("a", content)
	for name, change := range map[string]func(*protocol.FileRef){
		"other content": func(f *protocol.FileRef) { f.Path = protocol.FilesPath + "other" },
		"too long":      func(f *protocol.FileRef) { f.Path = protocol.FilesPath + "long" },
		"not there":     func(f *protocol.FileRef) { f.Path = protocol.FilesPath + "none" },
		"redirect":      func(f *protocol.FileRef) { f.Path = protocol.FilesPath + "elsewhere" },
		"other path":    func(f *protocol.FileRef) { f.Path = "/api/v1/me" },
		"up":            func(f *protocol.FileRef) { f.Path = protocol.FilesPath + "../control" },
		"bad hash":      func(f *protocol.FileRef) { f.SHA256 = "../../etc/passwd" },
		"huge":          func(f *protocol.FileRef) { f.Size = maxFileSize + 1 },
	} {
		file := good
		change(&file)
		if _, err := get(t, cache, file); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
	if left, _ := os.ReadDir(cache.dir); len(left) != 0 {
		t.Errorf("%d files are left", len(left))
	}
}

func TestCacheKeepsThePathSecret(t *testing.T) {
	server, cache := newFileServer(t, nil)
	server.Close()
	_, err := get(t, cache, fileRef("a", random(10)))
	if err == nil || strings.Contains(err.Error(), protocol.FilesPath) {
		t.Errorf("got %v", err)
	}
}

func TestCacheStopsWithTheMachine(t *testing.T) {
	_, cache := newFileServer(t, nil)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := cache.Get(ctx, fileRef("a", nil), nil); err == nil {
		t.Error("a download went on")
	}
}

func TestArtifactsSurviveACrash(t *testing.T) {
	dir := t.TempDir()
	log := slog.New(slog.DiscardHandler)
	a, err := openArtifacts(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	make := func(kind, content string, finish bool) protocol.Artifact {
		one, err := a.begin(protocol.Artifact{Machine: "m", Run: 1, Kind: kind, Name: "x"})
		if err == nil {
			err = os.WriteFile(a.path(one.ID), []byte(content), 0o600)
		}
		if err == nil && finish {
			one, err = a.finish(t.Context(), one)
		}
		if err != nil {
			t.Fatal(err)
		}
		return one
	}
	shot := make(protocol.ArtifactScreenshot, "screenshot", true)
	time.Sleep(2 * time.Millisecond) // The list is by time.
	// The start of a film that got its index, then the host died before it was
	// kept.
	film := make(protocol.ArtifactRecording, strings.Repeat("x", 28)+"mdat"+"recording", false)
	make(protocol.ArtifactRecording, "cut off before the first picture", false)
	make(protocol.ArtifactLog, "log", false)
	isFilm := func(one protocol.GrowingRecording) bool { return one.Artifact == film.ID }
	if got := a.recordings(); len(got) != 2 || !slices.ContainsFunc(got, isFilm) {
		t.Errorf("being made are %+v", got)
	}
	// What is being made can be read as far as it is.
	if early, err := a.open(film.ID, 32); err != nil {
		t.Error(err)
	} else {
		_ = early.Close()
	}
	if err := os.WriteFile(filepath.Join(dir, "a_stray"), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	if a, err = openArtifacts(dir, log); err != nil {
		t.Fatal(err)
	}
	list := a.list()
	if len(list) != 2 || list[0] != shot || list[1].ID != film.ID || list[1].Size != 41 || len(list[1].SHA256) != 64 || list[1].Incomplete {
		t.Errorf("after a crash there is %+v", list)
	}
	file, err := a.open(film.ID, 38)
	if err != nil {
		t.Fatal(err)
	}
	rest, err := io.ReadAll(file)
	if err != nil || string(rest) != "ing" {
		t.Errorf("the rest is %q, %v", rest, err)
	}
	_ = file.Close()
	if _, err := a.open(film.ID, 42); code(err) != protocol.CodeBadRequest {
		t.Errorf("an offset past the end: %v", err)
	}
	if err := a.delete(film.ID); err != nil {
		t.Error(err)
	}
	if err := a.delete(film.ID); code(err) != protocol.CodeNotFound {
		t.Errorf("deleted twice: %v", err)
	}
	if err := a.delete(shot.ID); err != nil {
		t.Error(err)
	}
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Errorf("%d files are left", len(left))
	}
}

func TestCacheIsEmptyAfterARestart(t *testing.T) {
	root := t.TempDir()
	old := filepath.Join(root, "an-older-start")
	if err := os.Mkdir(old, 0o700); err != nil {
		t.Fatal(err)
	}
	cache, err := NewCache(root, 1, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("the files of an older start are still there: %v", err)
	}
	kept := filepath.Join(cache.dir, "kept")
	if err := os.WriteFile(kept, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewCache(root, 1, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Errorf("a file of this start is gone: %v", err)
	}
}
