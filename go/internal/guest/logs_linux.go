package guest

import (
	"bufio"
	"cmp"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// logs reads the journal. Crashes are in it too: the kernel writes a line and
// systemd-coredump, where a system has it, the whole stack.
func logs(c *call) (any, error) {
	var params helper.LogsParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	c.listen()
	// All machine ids: the first lines of a copy still have the old one.
	journal := exec.CommandContext(c.ctx, "journalctl", "--no-pager", "--quiet", "--merge", "--all", "--output=json",
		"--output-fields=MESSAGE,PRIORITY,SYSLOG_IDENTIFIER,_COMM,_TRANSPORT",
		fmt.Sprintf("--since=@%d.%03d", params.Since/1000, params.Since%1000))
	output, err := journal.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := journal.Start(); err != nil {
		return nil, protocol.Errorf(protocol.CodeNotSupported, "This system has no journal")
	}
	defer func() {
		_ = journal.Process.Kill()
		_ = journal.Wait()
	}()
	lines := bufio.NewReaderSize(output, 64<<10)
	found := false
	for {
		line, err := lines.ReadBytes('\n')
		if err != nil {
			// An empty log and one that could not be read are not the same.
			if !found && c.ctx.Err() == nil {
				if err := journal.Wait(); err != nil {
					return nil, fmt.Errorf("journalctl: %w", err)
				}
			}
			return nil, c.ctx.Err()
		}
		if entry, ok := journalEntry(line); ok {
			found = true
			if err := c.item(entry); err != nil {
				return nil, err
			}
		}
	}
}

func journalEntry(line []byte) (protocol.LogEntry, bool) {
	var fields struct {
		Time       string         `json:"__REALTIME_TIMESTAMP"`
		Message    jsontext.Value `json:"MESSAGE"`
		Priority   jsontext.Value `json:"PRIORITY"`
		Identifier jsontext.Value `json:"SYSLOG_IDENTIFIER"`
		Command    jsontext.Value `json:"_COMM"`
		Transport  jsontext.Value `json:"_TRANSPORT"`
	}
	if err := json.Unmarshal(line, &fields, jsontext.AllowInvalidUTF8(true), jsontext.AllowDuplicateNames(true)); err != nil {
		return protocol.LogEntry{}, false
	}
	micros, _ := strconv.ParseInt(fields.Time, 10, 64)
	entry := protocol.LogEntry{
		At:     time.UnixMicro(micros).UTC(),
		Level:  "info",
		Source: helper.Clean(journalText(fields.Identifier), 256),
		Text:   helper.Clean(journalText(fields.Message), helper.MaxLogText),
	}
	switch journalText(fields.Priority) {
	case "0", "1", "2", "3":
		entry.Level = "error"
	case "4":
		entry.Level = "warning"
	case "7":
		entry.Level = "debug"
	}
	// What an app prints comes through our own service or that of the desktop.
	// The name of the program says more.
	// A program that ended at once has none, the journal was too late to ask.
	if entry.Source == "" || journalText(fields.Transport) == "stdout" && strings.HasPrefix(entry.Source, "freshboot-helper") {
		entry.Source = cmp.Or(helper.Clean(journalText(fields.Command), 256), helper.SourceApp)
	}
	return entry, entry.Text != ""
}

// journalText reads a field. It is text, a list of bytes when it is not valid
// text, or a list when the field was there more than once.
func journalText(value jsontext.Value) string {
	var text string
	if json.Unmarshal(value, &text, jsontext.AllowInvalidUTF8(true)) == nil {
		return text
	}
	var numbers []uint8Number
	if json.Unmarshal(value, &numbers) == nil {
		raw := make([]byte, len(numbers))
		for i, number := range numbers {
			raw[i] = byte(number)
		}
		return string(raw)
	}
	var several []jsontext.Value
	if json.Unmarshal(value, &several) == nil && len(several) > 0 && several[0].Kind() == '"' {
		return journalText(several[0])
	}
	return ""
}

// uint8Number is a byte that is written as a number. A []byte would be read as
// Base64.
type uint8Number uint8
