// Package inventory is the format of the list of everything in a system: its
// files, packages, services, what starts by itself, and settings. The list of a
// clean system is kept with it, and a later one of a machine shows what changed.
//
// It is text with one item in each line. The fields have tabs between them and
// empty ones at the end are left out:
//
//	kind  name  mode  size  time  hash  value
//
// The lines are in order, see Compare, so two lists can be read side by side
// without having them in memory.
package inventory

import (
	"bufio"
	"cmp"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// Kinds of items. They come in the order of these letters. When a value has
// several parts, there is a line for each, see Parts.
const (
	// Account is a user or group. The value has its members or its folder.
	Account = 'A'
	// Certificate is one that this system trusts. The value is who it is for.
	Certificate = 'C'
	// Environment is a variable for every program, or a file that sets some.
	Environment = 'E'
	// File, Folder and Link are named by their path. The value of a link is
	// what it points to.
	File   = 'F'
	Folder = 'D'
	Link   = 'L'
	// Handler opens a kind of file or link. The parts of the name are what it
	// opens, like ".txt", "mailto:" or "image/png", and who does. The value is
	// the command.
	Handler = 'H'
	// Owner says which installed program a file belongs to, when the system
	// knows that. The value is its name.
	Owner = 'O'
	// Package is installed software. The value is its version.
	Package = 'P'
	// Startup is what starts when somebody signs in. The value is the command.
	Startup = 'R'
	// Service is something that systemd or Windows can start. The parts of the
	// value are when it starts, what it is (service, driver, timer, socket and
	// so on), the account it runs as and the command.
	Service = 'S'
	// Task runs at some time. The parts of the value are if it is enabled, when,
	// the account and the command.
	Task = 'T'
	// Setting is a value that is not in a file of its own.
	Setting = 'V'
	// Firewall is a rule of the firewall. The value is the rule.
	Firewall = 'W'
	// Extension is loaded by the desktop, like an entry in the menu of a file.
	// The value is the program.
	Extension = 'X'
)

const kinds = "ACDEFHLOPRSTVWX"

// HashSize is how many bytes of a SHA-256 are kept.
const HashSize = 16

// maxLine is the longest line. Nobody can trust the machine a list is from.
const maxLine = 64 << 10

// Item is one thing in a system.
type Item struct {
	Kind byte
	Name string
	// Mode has the permissions of Unix, Size is in bytes and Time in Unix
	// milliseconds, all only for files.
	Mode uint32
	Size int64
	Time int64
	// Hash has 32 hex digits of the SHA-256 of a small file. Most have none:
	// reading every file would take too long, and size and time say enough.
	Hash  string
	Value string
}

// place puts files, folders and links together, so a path stands in one place
// whatever it is.
func (i Item) place() byte {
	switch i.Kind {
	case Folder, Link:
		return File
	}
	return i.Kind
}

// Parts puts the parts of a name or value together. None has a line break then.
func Parts(parts ...string) string {
	for i, part := range parts {
		parts[i] = strings.Map(func(char rune) rune {
			if char == '\n' || char == '\r' {
				return ' '
			}
			return char
		}, part)
	}
	return strings.Join(parts, "\n")
}

// Compare says which of two items comes first. A folder comes right before what
// is in it.
func Compare(a, b Item) int {
	if a.place() != b.place() {
		return cmp.Compare(a.place(), b.place())
	}
	// A backslash is part of a normal name on Linux.
	separator := byte('\\')
	if strings.HasPrefix(a.Name, "/") {
		separator = '/'
	}
	short := min(len(a.Name), len(b.Name))
	for i := range short {
		x, y := a.Name[i], b.Name[i]
		if x == y {
			continue
		}
		if a.place() == File {
			// The end of a name is before everything else.
			if x == separator {
				return -1
			}
			if y == separator {
				return 1
			}
		}
		return cmp.Compare(x, y)
	}
	return cmp.Compare(len(a.Name), len(b.Name))
}

// Writer writes a list. The items have to come in order.
type Writer struct {
	to   *bufio.Writer
	last Item
	any  bool
}

// NewWriter writes to something. Call Flush at the end.
func NewWriter(to io.Writer) *Writer { return &Writer{to: bufio.NewWriterSize(to, 64<<10)} }

// Flush writes what is left.
func (w *Writer) Flush() error { return w.to.Flush() }

var escaper = strings.NewReplacer(`\`, `\\`, "\t", `\t`, "\n", `\n`, "\r", `\r`)

// Write adds an item. One that is too long is left out.
func (w *Writer) Write(item Item) error {
	if w.any && Compare(w.last, item) >= 0 {
		return fmt.Errorf("%q does not come after %q", item.Name, w.last.Name)
	}
	number := func(n int64, base int) string {
		if n == 0 {
			return ""
		}
		return strconv.FormatInt(n, base)
	}
	line := strings.Join([]string{
		string(rune(item.Kind)), escaper.Replace(item.Name), number(int64(item.Mode), 8), number(item.Size, 10),
		number(item.Time, 10), item.Hash, escaper.Replace(item.Value),
	}, "\t")
	line = strings.TrimRight(line, "\t")
	if len(line) >= maxLine {
		return nil
	}
	w.last, w.any = item, true
	_, err := w.to.WriteString(line + "\n")
	return err
}

// Reader reads a list.
type Reader struct {
	lines *bufio.Scanner
	last  Item
	any   bool
}

// NewReader reads from something.
func NewReader(from io.Reader) *Reader {
	lines := bufio.NewScanner(from)
	lines.Buffer(make([]byte, 0, 4096), maxLine)
	return &Reader{lines: lines}
}

var errList = errors.New("the list is broken")

// Next gives the next item, and io.EOF after the last one. Lines that are not
// in order are an error.
func (r *Reader) Next() (Item, error) {
	if !r.lines.Scan() {
		if err := r.lines.Err(); err != nil {
			return Item{}, err
		}
		return Item{}, io.EOF
	}
	item, err := parse(r.lines.Text())
	if err != nil {
		// When reading stopped in the middle of a line, that is what went wrong.
		return Item{}, cmp.Or(r.lines.Err(), err)
	}
	if r.any && Compare(r.last, item) >= 0 {
		return Item{}, errList
	}
	r.last, r.any = item, true
	return item, nil
}

func parse(line string) (Item, error) {
	var fields [7]string
	parts := strings.Split(line, "\t")
	if len(parts) < 2 || len(parts) > len(fields) || len(parts[0]) != 1 || !strings.Contains(kinds, parts[0]) {
		return Item{}, errList
	}
	copy(fields[:], parts)
	item := Item{Kind: fields[0][0], Hash: fields[5]}
	var problems [5]error
	item.Name, problems[0] = unescape(fields[1])
	item.Value, problems[1] = unescape(fields[6])
	number := func(text string, base int) (int64, error) {
		if text == "" {
			return 0, nil
		}
		return strconv.ParseInt(text, base, 64)
	}
	var mode int64
	mode, problems[2] = number(fields[2], 8)
	item.Size, problems[3] = number(fields[3], 10)
	item.Time, problems[4] = number(fields[4], 10)
	item.Mode = uint32(mode)
	hash, badHash := hex.DecodeString(item.Hash)
	if badHash != nil || len(hash) != 0 && len(hash) != HashSize {
		return Item{}, errList
	}
	if errors.Join(problems[:]...) != nil || mode < 0 || mode > 0o7777 || item.Size < 0 {
		return Item{}, errList
	}
	return item, nil
}

func unescape(text string) (string, error) {
	if !strings.Contains(text, `\`) {
		return text, nil
	}
	var out strings.Builder
	for i := 0; i < len(text); i++ {
		if text[i] != '\\' {
			out.WriteByte(text[i])
			continue
		}
		i++
		if i == len(text) {
			return "", errList
		}
		at := strings.IndexByte(`\tnr`, text[i])
		if at < 0 {
			return "", errList
		}
		out.WriteByte("\\\t\n\r"[at])
	}
	return out.String(), nil
}
