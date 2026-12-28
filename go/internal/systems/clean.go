//go:build linux

package systems

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/inventory"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// NoiseFile is in the folder of a build. It has what changes by itself in an
// idle copy, see changes.Noise.
const NoiseFile = "noise.txt"

// Clean is what a machine is compared with. It has its files open, since the
// folder can be gone before the machine is.
type Clean struct {
	list  *os.File
	noise *changes.Noise
}

// OpenClean opens the lists of a build. A build of an older version has none,
// then every comparison says so.
func OpenClean(dir string) (*Clean, error) {
	list, err := os.Open(filepath.Join(dir, CleanFile))
	if errors.Is(err, fs.ErrNotExist) {
		return &Clean{}, nil
	}
	if err != nil {
		return nil, err
	}
	c := &Clean{list: list, noise: &changes.Noise{}}
	file, err := os.Open(filepath.Join(dir, NoiseFile))
	if err == nil {
		c.noise, err = changes.ReadNoise(file)
		_ = file.Close()
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, errors.Join(err, list.Close())
	}
	return c, nil
}

// Close closes the files.
func (c *Clean) Close() error {
	if c == nil || c.list == nil {
		return nil
	}
	return c.list.Close()
}

// Compare finds what is different in a machine. List calls add for everything
// that is there, in order.
func (c *Clean) Compare(
	ctx context.Context, computer string, list func(ctx context.Context, add func(inventory.Item) error) error,
) (*changes.Report, error) {
	if c == nil || c.list == nil {
		return nil, protocol.Errorf(protocol.CodeNotSupported,
			"This system was built by an older version of Freshboot. Build it again to see what an app changes")
	}
	// Two comparisons can go on at once, so none moves the file.
	info, err := c.list.Stat()
	if err != nil {
		return nil, err
	}
	unpacked, err := gzip.NewReader(io.NewSectionReader(c.list, 0, info.Size()))
	if err != nil {
		return nil, err
	}
	comparison := changes.Compare(unpacked)
	began := time.Now()
	if err := list(ctx, comparison.Add); err != nil {
		return nil, err
	}
	took := time.Since(began).Milliseconds()
	entries, err := comparison.End()
	if err != nil {
		return nil, err
	}
	changes.Hide(entries, c.noise, computer, nil)
	return &changes.Report{Entries: entries, TookMs: took, Cut: comparison.Cut()}, nil
}

// Learn adds what is different in an idle copy to the noise, and says how much
// was new.
func (c *Clean) Learn(report *changes.Report, computer string) int {
	before := c.noise.Len()
	c.noise.Learn(report.Entries, computer)
	return c.noise.Len() - before
}

// SaveNoise writes the noise into the folder of a build.
func (c *Clean) SaveNoise(dir string) error {
	path := filepath.Join(dir, NoiseFile)
	file, err := os.OpenFile(path+".new", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err := errors.Join(c.noise.Write(file), file.Close()); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}
