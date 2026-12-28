package systems

import (
	"cmp"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"slices"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

//go:embed catalog
var embedded embed.FS

// Definition is what system.json in the folder of a system has. The name of the
// folder is the id.
type Definition struct {
	ID      protocol.SystemID `json:"-"`
	Name    string            `json:"name"`
	Version string            `json:"version"`
	Family  string            `json:"family"`
	Form    string            `json:"form"`
	// Place is where it stands in lists, the smallest first.
	Place int `json:"place"`
	// Sizes has the default first. A system is built in that one.
	Sizes []protocol.MachineSize `json:"sizes"`
	// DiskGb is how large machines think their disk is, and BuildGb what has to
	// be free on the host for a build.
	DiskGb  int `json:"diskGb"`
	BuildGb int `json:"buildGb"`
	// ResultGb is about what the built system takes on the disk.
	ResultGb int `json:"resultGb,omitzero"`
	// Account is who is signed in.
	Account  *protocol.Account `json:"account,omitzero"`
	Licenses []protocol.ID     `json:"licenses"`
	// Note is about the license, for people.
	Note          string     `json:"note"`
	SupportEndsAt time.Time  `json:"supportEndsAt,omitzero"`
	Downloads     []Download `json:"downloads"`
	// Microsoft says that Windows itself comes from there, or from a file that
	// somebody has. See windows.
	Microsoft bool `json:"microsoft"`
	// Shared are folders in catalog that the maker also gets, for what several
	// systems have in common.
	Shared []string `json:"shared"`
	Checks []Check  `json:"checks"`

	// catalog is where the files are.
	catalog fs.FS
}

// Download is one file of a publisher. Either SHA256 is known, or it comes from
// a list of checksums next to the file.
type Download struct {
	ID        string `json:"id"`
	URL       string `json:"url"`
	SHA256    string `json:"sha256"`
	Checksums string `json:"checksums"`
	// Key is a file in the folder of the system with the public key of the
	// publisher. The list is signed with it: in the file Signature, or in the
	// list itself when that is empty. Without a key, only the encrypted
	// connection says that the list is right.
	Key       string `json:"key"`
	Signature string `json:"signature"`
	// onlyHere does not download anything.
	onlyHere bool
}

// Check is a command that has to work in a finished system.
type Check struct {
	Name string `json:"name"`
	// As is protocol.AsUser or protocol.AsAdmin.
	As  string `json:"as"`
	Run string `json:"run"`
}

// System is the system before it was built.
func (d Definition) System() protocol.System {
	return protocol.System{
		ID: d.ID, Name: d.Name, Family: d.Family, Version: d.Version, Form: d.Form, State: protocol.SystemNotBuilt,
		Sizes: d.Sizes, Licenses: d.Licenses, Note: d.Note, Account: d.Account, SupportEndsAt: d.SupportEndsAt,
		BuildMb: d.BuildGb << 10, ResultMb: d.ResultGb << 10,
	}
}

// Files gives every file of the system and of its shared folders, by name.
func (d Definition) Files() (map[string][]byte, error) {
	files := map[string][]byte{}
	// Its own folder last, so a file there wins.
	for _, folder := range append(slices.Clone(d.Shared), string(d.ID)) {
		root := path.Join("catalog", folder)
		err := fs.WalkDir(d.catalog, root, func(name string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			files[name[len(root)+1:]], err = fs.ReadFile(d.catalog, name)
			return err
		})
		if err != nil {
			return nil, err
		}
	}
	return files, nil
}

// hash changes when anything about the system does.
func (d Definition) hash() (string, error) {
	files, err := d.Files()
	if err != nil {
		return "", err
	}
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	slices.Sort(names)
	hash := sha256.New()
	for _, name := range names {
		_, _ = fmt.Fprintf(hash, "%s %d\n", name, len(files[name]))
		hash.Write(files[name])
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// Definitions are all systems of this version, in the order for lists.
func Definitions() []Definition {
	all, err := load(embedded)
	if err != nil {
		panic(err) // They are part of the program, and a test reads them.
	}
	return all
}

func load(catalog fs.FS) ([]Definition, error) {
	folders, err := fs.ReadDir(catalog, "catalog")
	if err != nil {
		return nil, err
	}
	var all []Definition
	for _, folder := range folders {
		text, err := fs.ReadFile(catalog, path.Join("catalog", folder.Name(), "system.json"))
		if errors.Is(err, fs.ErrNotExist) {
			continue // Shared files.
		}
		if err != nil {
			return nil, err
		}
		var d Definition
		if err := protocol.Decode(text, &d); err != nil {
			return nil, fmt.Errorf("%s: %w", folder.Name(), err)
		}
		if err := d.ID.UnmarshalText([]byte(folder.Name())); err != nil {
			return nil, err
		}
		d.catalog = catalog
		if len(d.Sizes) == 0 {
			return nil, fmt.Errorf("%s has no sizes", folder.Name())
		}
		all = append(all, d)
	}
	slices.SortFunc(all, func(a, b Definition) int {
		return cmp.Or(cmp.Compare(a.Place, b.Place), cmp.Compare(a.ID, b.ID))
	})
	return all, nil
}

// DiskToBuild is how much of the disk of the host a build may need, in MB.
func DiskToBuild(id protocol.SystemID) int {
	for _, d := range Definitions() {
		if d.ID == id && d.BuildGb > 0 {
			return d.BuildGb << 10
		}
	}
	return 20 << 10
}

// Catalog lists every system of this version, none of them built.
func Catalog() []protocol.System {
	var all []protocol.System
	for _, d := range Definitions() {
		all = append(all, d.System())
	}
	return all
}

// limitedWriter stops writing after a while, so a log can't fill the disk.
type limitedWriter struct {
	to   io.Writer
	left int64
}

func (l *limitedWriter) Write(data []byte) (int, error) {
	if part := data[:min(int64(len(data)), max(0, l.left))]; len(part) > 0 {
		n, err := l.to.Write(part)
		l.left -= int64(n)
		if err != nil {
			return n, err
		}
	}
	return len(data), nil
}
