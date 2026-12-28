package changes

import (
	"bytes"
	"io"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Format and Version are in the first line of a report. Something new does not
// change the version, only what breaks a reader does.
const (
	Format  = "freshboot.changes"
	Version = 1
)

const (
	// maxShown and maxHidden are how many entries a report has at most, and
	// maxBytes how large it can be.
	maxShown  = 100_000
	maxHidden = 20_000
	maxBytes  = 32 << 20
)

// Count says how many things were added, changed and removed.
type Count struct {
	Added   int `json:"added"`
	Changed int `json:"changed"`
	Removed int `json:"removed"`
}

func (c *Count) add(change string) {
	switch change {
	case Added:
		c.Added++
	case Changed:
		c.Changed++
	case Removed:
		c.Removed++
	}
}

// Summary is the first line of a report. It counts everything that is not
// hidden, also what did not fit into the report.
type Summary struct {
	Format  string            `json:"format"`
	Version int               `json:"version"`
	System  protocol.SystemID `json:"system"`
	Family  string            `json:"family"`
	At      time.Time         `json:"at"`
	// TookMs is how long the machine needed to list everything.
	TookMs       int64            `json:"tookMs"`
	Total        Count            `json:"total"`
	Sections     map[string]Count `json:"sections"`
	AddedBytes   int64            `json:"addedBytes"`
	RemovedBytes int64            `json:"removedBytes"`
	Marks        map[string]int   `json:"marks"`
	Personal     Count            `json:"personal"`
	Hidden       map[string]int   `json:"hidden"`
	Truncated    bool             `json:"truncated"`
}

// Report is everything that is different in a machine.
type Report struct {
	Entries []Entry
	TookMs  int64
	// Cut says that there was more.
	Cut bool
}

// Hide hides what Freshboot put into the machine, by its path.
func (r *Report) Hide(ours []string) {
	for i := range r.Entries {
		for _, path := range ours {
			if r.Entries[i].Section == Files && r.Entries[i].Name == path {
				r.Entries[i].Hidden = Ours
			}
		}
	}
}

// Write writes the report, with the summary in the first line and then an entry
// on each.
func (r *Report) Write(to io.Writer, system protocol.System) (Summary, error) {
	s := Summary{
		Format: Format, Version: Version, System: system.ID, Family: system.Family, At: protocol.Now(), TookMs: r.TookMs,
		Sections: map[string]Count{}, Marks: map[string]int{}, Hidden: map[string]int{}, Truncated: r.Cut,
	}
	var lines bytes.Buffer
	shown, hidden := 0, 0
	for _, e := range r.Entries {
		if e.Hidden != "" {
			s.Hidden[e.Hidden]++
			hidden++
		} else {
			shown++
			section := s.Sections[e.Section]
			section.add(e.Change)
			s.Sections[e.Section] = section
			s.Total.add(e.Change)
			if e.Personal {
				s.Personal.add(e.Change)
			}
			for _, mark := range e.Marks {
				s.Marks[mark]++
			}
			switch grown := e.Size - e.WasSize; {
			case e.Change == Removed:
				s.RemovedBytes += e.Size
			case grown > 0:
				s.AddedBytes += grown
			default:
				s.RemovedBytes -= grown
			}
		}
		if e.Hidden != "" && hidden > maxHidden || e.Hidden == "" && shown > maxShown || lines.Len() > maxBytes {
			s.Truncated = true
			continue
		}
		line, err := protocol.Encode(e)
		if err != nil {
			return s, err
		}
		lines.Write(line)
		lines.WriteByte('\n')
	}
	first, err := protocol.Encode(s)
	if err != nil {
		return s, err
	}
	if _, err := to.Write(append(first, '\n')); err != nil {
		return s, err
	}
	_, err = lines.WriteTo(to)
	return s, err
}
