package apps

import (
	"regexp"
	"strings"
	"unicode/utf16"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// telling are lines of a log that say why something went wrong. The first ones
// say the most.
var telling = []*regexp.Regexp{
	regexp.MustCompile(`(?i)return value 3|actual error code|error status \d+|installation failed|unhandled exception|traceback|panicked at|segmentation fault`),
	regexp.MustCompile(`(?i)\berror\b|\bfatal\b|\bfailed\b|\bE: |exception|cannot |could not|can't |unable to|not found|no such|missing|depends:|nothing provides|denied`),
}

// maxNear is how many lines before a telling one are shown with it.
const maxNear = 2

// useful picks the lines of a log that say the most, in their order, and the
// last lines when none stands out.
func useful(text string) []string {
	var lines []string
	for line := range strings.Lines(text) {
		// A progress bar writes over the same line.
		line = strings.TrimRight(line, "\r\n ")
		line = strings.TrimSpace(line[strings.LastIndexByte(line, '\r')+1:])
		if line = helper.Clean(line, protocol.MaxDetail); line != "" && !talk.MatchString(line) {
			lines = append(lines, line)
		}
	}
	keep := map[int]bool{}
	for _, pattern := range telling {
		// The end of a log is closer to the reason than its beginning.
		for i := len(lines) - 1; i >= 0 && len(keep) < protocol.MaxDetails; i-- {
			if !pattern.MatchString(lines[i]) || harmless.MatchString(lines[i]) {
				continue
			}
			for near := i; near >= max(0, i-maxNear) && len(keep) < protocol.MaxDetails; near-- {
				keep[near] = true
			}
		}
		if len(keep) > 0 {
			break
		}
	}
	if len(keep) == 0 {
		for i := max(0, len(lines)-protocol.MaxDetails/2); i < len(lines); i++ {
			keep[i] = true
		}
	}
	var picked []string
	last := ""
	for i, line := range lines {
		if keep[i] && line != last {
			picked = append(picked, line)
			last = line
		}
	}
	return picked
}

// talk is what apt says each time, whatever the reason is.
var talk = regexp.MustCompile(`^(Reading (package lists|state information)|Building dependency tree|Solving dependencies)|^(Some packages could not be installed|requested an impossible situation|distribution that some required|or been moved out of Incoming|The following information (may help|from --solver))`)

// harmless are lines that only look like a problem.
var harmless = regexp.MustCompile(`(?i)error status: 0\b|ignoring error|0 errors|MainEngineThread is returning 0|unsandboxed as root`)

// decoded is text from a log file. Those of Windows Installer are UTF-16.
func decoded(data []byte) string {
	if len(data) >= 2 && data[0] == 0xFF && data[1] == 0xFE {
		units := make([]uint16, 0, len(data)/2)
		for at := 2; at+1 < len(data); at += 2 {
			units = append(units, uint16(data[at])|uint16(data[at+1])<<8)
		}
		return string(utf16.Decode(units))
	}
	return strings.TrimPrefix(string(data), "\uFEFF")
}
