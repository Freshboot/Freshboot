package host

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// artifacts keeps what machines left behind until the server has it. Each one
// is a file named by its id, with a JSON file about it next to it. While it is
// being written the JSON has no hash yet.
type artifacts struct {
	dir  string
	mu   sync.Mutex
	done map[protocol.ID]protocol.Artifact
}

// openArtifacts also finishes recordings that a crash cut off. They play up to
// that moment.
func openArtifacts(dir string, log *slog.Logger) (*artifacts, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	a := &artifacts{dir: dir, done: map[protocol.ID]protocol.Artifact{}}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, file := range files {
		name, isInfo := strings.CutSuffix(file.Name(), ".json")
		if !isInfo {
			continue
		}
		var one protocol.Artifact
		data, err := os.ReadFile(filepath.Join(dir, file.Name()))
		if err == nil {
			err = protocol.Decode(data, &one)
		}
		if err == nil && string(one.ID) != name {
			err = errors.New("the name is wrong")
		}
		if err == nil && one.SHA256 == "" {
			if one.Kind == protocol.ArtifactRecording {
				_, err = a.finish(context.Background(), one)
			} else {
				err = errors.New("it was not finished")
			}
		}
		if err != nil {
			log.Warn("dropping an artifact", "file", name, "error", err)
			continue
		}
		if one.SHA256 != "" {
			a.done[one.ID] = one
		}
	}
	// What has no JSON file, or a broken one, is of no use.
	for _, file := range files {
		id, _, _ := strings.Cut(file.Name(), ".")
		if _, known := a.done[protocol.ID(id)]; !known {
			_ = os.RemoveAll(filepath.Join(dir, file.Name()))
		}
	}
	return a, nil
}

func (a *artifacts) path(id protocol.ID) string { return filepath.Join(a.dir, string(id)) }

// begin gives an artifact its id. Its content goes to path, then finish it.
func (a *artifacts) begin(one protocol.Artifact) (protocol.Artifact, error) {
	one.ID = protocol.ID("a_" + rand.Text()[:16])
	one.At = protocol.Now()
	one.Size, one.SHA256 = 0, ""
	return one, a.write(one)
}

func (a *artifacts) write(one protocol.Artifact) error {
	data, err := protocol.Encode(one)
	if err != nil {
		return err
	}
	path := a.path(one.ID) + ".json"
	if err := os.WriteFile(path+".new", data, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

// finish measures the content. From here on the artifact is kept until it is
// deleted. One that can't be read or is empty is dropped.
func (a *artifacts) finish(ctx context.Context, one protocol.Artifact) (protocol.Artifact, error) {
	var err error
	one.Size, one.SHA256, err = measure(ctx, a.path(one.ID))
	if err == nil && one.Size == 0 && one.Kind != protocol.ArtifactLog {
		err = errors.New("it is empty")
	}
	if err == nil {
		err = a.write(one)
	}
	if err != nil {
		a.drop(one.ID)
		return one, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.done[one.ID] = one
	return one, nil
}

func measure(ctx context.Context, path string) (size int64, hash string, err error) {
	file, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = file.Close() }()
	sum := sha256.New()
	size, err = io.Copy(sum, contextReader{ctx, file})
	return size, hex.EncodeToString(sum.Sum(nil)), err
}

type contextReader struct {
	ctx  context.Context
	from io.Reader
}

func (r contextReader) Read(into []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.from.Read(into)
}

func (a *artifacts) drop(id protocol.ID) {
	_ = os.Remove(a.path(id))
	_ = os.Remove(a.path(id) + ".json")
}

// list has the oldest first.
func (a *artifacts) list() []protocol.Artifact {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.SortedFunc(maps.Values(a.done), func(x, y protocol.Artifact) int {
		return cmp.Or(x.At.Compare(y.At), cmp.Compare(x.ID, y.ID))
	})
}

// open gives the content from an offset on.
func (a *artifacts) open(id protocol.ID, offset int64) (*os.File, error) {
	a.mu.Lock()
	one, known := a.done[id]
	a.mu.Unlock()
	if !known {
		return nil, errNoArtifact
	}
	if offset < 0 || offset > one.Size {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "The offset is past the end")
	}
	file, err := os.Open(a.path(id))
	if err != nil {
		return nil, err
	}
	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return nil, errors.Join(err, file.Close())
	}
	return file, nil
}

var errNoArtifact = protocol.Errorf(protocol.CodeNotFound, "There is no such artifact")

func (a *artifacts) delete(id protocol.ID) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, known := a.done[id]; !known {
		return errNoArtifact
	}
	delete(a.done, id)
	a.drop(id)
	return nil
}
