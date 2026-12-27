package guest

import (
	"encoding/binary"
	"encoding/xml"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"

	"golang.org/x/sys/windows"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// channels has what matters for an app: crashes and installers are in
// Application, services and drivers in System.
var channels = []string{
	"Application", "System",
	"Microsoft-Windows-AppXDeploymentServer/Operational",
	"Microsoft-Windows-Windows Defender/Operational",
	"Microsoft-Windows-CodeIntegrity/Operational",
}

func logs(c *call) (any, error) {
	var params helper.LogsParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	c.listen()
	since := time.UnixMilli(params.Since).UTC()
	publishers := map[string]uintptr{}
	defer func() {
		for _, handle := range publishers {
			closeEvent(handle)
		}
	}()
	for _, channel := range channels {
		if err := readChannel(c, channel, since, publishers); err != nil {
			return nil, err
		}
	}
	return nil, errorReports(c, since)
}

func closeEvent(handle uintptr) {
	if handle != 0 {
		_, _, _ = procEvtClose.Call(handle)
	}
}

func readChannel(c *call, channel string, since time.Time, publishers map[string]uintptr) error {
	query := "*[System[TimeCreated[@SystemTime>='" + since.Format("2006-01-02T15:04:05.000Z") + "']]]"
	const byChannel, oldestFirst = 0x1, 0x100
	results, err := ask(procEvtQuery, 0, pointer(wide(channel)), pointer(wide(query)), byChannel|oldestFirst)
	if err != nil {
		if channel == "Application" {
			return err
		}
		return nil // Not every Windows has all of them.
	}
	defer closeEvent(results)
	for c.ctx.Err() == nil {
		var events [64]uintptr
		count := uint32(0)
		if _, err := ask(procEvtNext, results, uintptr(len(events)), pointer(&events[0]), 5000, 0, pointer(&count)); err != nil {
			if errors.Is(err, windows.ERROR_NO_MORE_ITEMS) {
				return nil
			}
			return err
		}
		for _, event := range events[:count] {
			if err == nil {
				if entry, ok := readEvent(event, publishers); ok {
					err = c.item(entry)
				}
			}
			closeEvent(event)
		}
		if err != nil {
			return err
		}
	}
	return c.ctx.Err()
}

// eventXML is the part of an event we use.
type eventXML struct {
	System struct {
		Provider struct {
			Name string `xml:"Name,attr"`
		}
		Level       int
		TimeCreated struct {
			SystemTime time.Time `xml:"SystemTime,attr"`
		}
	}
	EventData struct {
		Data []string
	}
}

func readEvent(event uintptr, publishers map[string]uintptr) (protocol.LogEntry, bool) {
	const asXML = 1
	text := twice(func(size uint32, buffer uintptr, used *uint32) error {
		count := uint32(0)
		// This one counts bytes.
		_, err := ask(procEvtRender, 0, event, asXML, uintptr(size*2), buffer, pointer(used), pointer(&count))
		*used /= 2
		return err
	})
	var parsed eventXML
	if xml.Unmarshal([]byte(text), &parsed) != nil {
		return protocol.LogEntry{}, false
	}
	provider := parsed.System.Provider.Name
	publisher, known := publishers[provider]
	if !known {
		publisher, _ = ask(procEvtOpenPublisherMetadata, 0, pointer(wide(provider)), 0, 0, 0)
		publishers[provider] = publisher
	}
	message := ""
	if publisher != 0 {
		const asMessage = 1
		message = twice(func(size uint32, buffer uintptr, used *uint32) error {
			_, err := ask(procEvtFormatMessage, publisher, event, 0, 0, 0, asMessage, uintptr(size), buffer, pointer(used))
			return err
		})
	}
	if message == "" {
		message = strings.Join(parsed.EventData.Data, "\n")
	}
	entry := protocol.LogEntry{
		At: parsed.System.TimeCreated.SystemTime.UTC(), Level: "info",
		Source: helper.Clean(provider, 256), Text: helper.Clean(strings.TrimSpace(message), helper.MaxLogText),
	}
	switch parsed.System.Level {
	case 1, 2:
		entry.Level = "error"
	case 3:
		entry.Level = "warning"
	case 5:
		entry.Level = "debug"
	}
	return entry, entry.Text != ""
}

// twice asks for the size of a text first and then for the text.
func twice(read func(size uint32, buffer uintptr, used *uint32) error) string {
	used := uint32(0)
	err := read(0, 0, &used)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || used == 0 || used > 1<<20 {
		return ""
	}
	text := make([]uint16, used)
	if read(used, pointer(&text[0]), &used) != nil {
		return ""
	}
	return windows.UTF16ToString(text)
}

// errorReports reads what Windows Error Reporting wrote about crashes.
func errorReports(c *call, since time.Time) error {
	pattern := filepath.Join(os.Getenv("ProgramData"), `Microsoft\Windows\WER`, "Report*", "*", "Report.wer")
	reports, _ := filepath.Glob(pattern)
	for _, path := range reports {
		info, err := os.Stat(path)
		if err != nil || info.ModTime().Before(since) || info.Size() > 4<<20 {
			continue
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if err := c.item(protocol.LogEntry{
			At: info.ModTime().UTC(), Level: "error", Source: "Windows Error Reporting",
			Text: helper.Clean(fromUTF16(raw), helper.MaxLogText),
		}); err != nil {
			return err
		}
	}
	return nil
}

func fromUTF16(raw []byte) string {
	if len(raw) < 2 || raw[0] != 0xFF || raw[1] != 0xFE {
		return string(raw)
	}
	units := make([]uint16, len(raw)/2-1)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(raw[2+2*i:])
	}
	return string(utf16.Decode(units))
}
