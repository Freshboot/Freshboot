package guest

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// putFile writes a file as the signed in person.
func putFile(c *call) (any, error) {
	var params helper.FileParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	if !goodFileName(params.Name) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not a good name for a file")
	}
	if params.Folder != protocol.FolderDesktop && params.Folder != protocol.FolderDownloads {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "Files go to desktop or downloads")
	}
	folder, err := personFolder(params.Folder)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(folder, 0o755); err != nil { //nolint:gosec // Like the desktop makes it.
		return nil, err
	}
	file, err := os.CreateTemp(folder, ".freshboot-*.part")
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = file.Close()
		_ = os.Remove(file.Name()) // Gone already when it worked.
	}()
	if err := receive(c, file, params); err != nil {
		return nil, err
	}
	if err := file.Chmod(0o644); err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	path, err := moveToFree(file.Name(), filepath.Join(folder, params.Name))
	return helper.PathParams{Path: path}, err
}

// receive writes the data of a request and checks its size and hash.
func receive(c *call, into io.Writer, params helper.FileParams) error {
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(into, hash), io.LimitReader(c.listen(), params.Size+1))
	if err != nil {
		return fmt.Errorf("the file was not written: %w", err)
	}
	if size != params.Size || !strings.EqualFold(hex.EncodeToString(hash.Sum(nil)), params.SHA256) {
		return protocol.Errorf(protocol.CodeBadRequest, "The file is not the one that was announced")
	}
	return nil
}

// goodFileName refuses everything that is more than a name on any system.
func goodFileName(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 240 &&
		!strings.ContainsAny(name, "/\\:\x00") && filepath.IsLocal(name) && helper.Clean(name, 240) == name
}

// moveToFree renames a file. When the name is taken it adds a number, like
// browsers do.
func moveToFree(from, to string) (string, error) {
	end := filepath.Ext(to)
	start := strings.TrimSuffix(to, end)
	for number := 0; number < 1000; number++ {
		path := to
		if number > 0 {
			path = fmt.Sprintf("%s (%d)%s", start, number, end)
		}
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			return path, os.Rename(from, path)
		}
	}
	return "", protocol.Errorf(protocol.CodeConflict, "There are too many files with this name")
}

func getFile(c *call) (any, error) {
	var params helper.PathParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(params.Path) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "The path has to be complete")
	}
	// Checked before opening: opening a pipe or device can block or do things.
	info, err := os.Stat(params.Path)
	if err != nil {
		return nil, fileError(err)
	}
	if !info.Mode().IsRegular() {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not a file")
	}
	file, err := os.Open(params.Path)
	if err != nil {
		return nil, fileError(err)
	}
	defer func() { _ = file.Close() }()
	c.listen()
	hash := sha256.New()
	size, err := io.CopyBuffer(struct{ io.Writer }{io.MultiWriter(hash, c.output(helper.KindData))},
		struct{ io.Reader }{file}, make([]byte, helper.MaxData))
	if err != nil {
		return nil, err
	}
	return helper.FileParams{Size: size, SHA256: hex.EncodeToString(hash.Sum(nil))}, nil
}

func listFiles(c *call, home string) (any, error) {
	var params helper.PathParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	path := params.Path
	if rest, ok := strings.CutPrefix(path, "~"); ok && (rest == "" || os.IsPathSeparator(rest[0])) {
		if home == "" {
			return nil, protocol.Errorf(protocol.CodeNotReady, "Nobody is signed in on this machine yet")
		}
		path = filepath.Join(home, rest)
	}
	if !filepath.IsAbs(path) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "The path has to be complete")
	}
	folder, err := os.Open(path)
	if err != nil {
		return nil, fileError(err)
	}
	defer func() { _ = folder.Close() }()
	entries, err := folder.ReadDir(helper.MaxFiles + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, fileError(err)
	}
	result := protocol.ListFilesResult{Files: []protocol.FileInfo{}}
	if len(entries) > helper.MaxFiles {
		entries, result.More = entries[:helper.MaxFiles], true
	}
	for _, entry := range entries {
		// Follows links, so a link to a folder can be opened like one.
		info, err := os.Stat(filepath.Join(path, entry.Name()))
		if err != nil {
			if info, err = entry.Info(); err != nil {
				continue // It is gone by now.
			}
		}
		result.Files = append(result.Files, protocol.FileInfo{
			Name: helper.Clean(entry.Name(), 1024), Folder: info.IsDir(),
			Size: info.Size(), ChangedAt: info.ModTime().UTC(),
		})
	}
	return result, nil
}

func fileError(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return protocol.Errorf(protocol.CodeNotFound, "There is no such file or folder")
	}
	return err
}
