package apps

import (
	"context"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// pageCodes are the exit codes of curl for a page a browser can't show either.
var pageCodes = map[int]string{
	6:  "the name %s was not found",
	7:  "nothing answers at %s",
	28: "%s did not answer in time",
	35: "%s and this system found no common way to encrypt",
	52: "%s answered with nothing",
	56: "%s ended the connection",
	60: "this system does not trust the certificate of %s",
}

// errPage is a page that is there, with an error on it.
type errPage int

func (e errPage) Error() string { return fmt.Sprintf("the page answers with HTTP %d", int(e)) }

// page asks for an address from inside the machine. What a browser shows can't
// be read, but this gets the same answer.
func (m *Machine) page(ctx context.Context, address string) error {
	parsed, err := url.Parse(address)
	if err != nil {
		return nil //nolint:nilerr // The browser decides about it.
	}
	line := "curl -gsSL --max-time 20 -o /dev/null -w '%{http_code}' --url " + m.single(address)
	if m.windows() {
		line = `C:\Windows\System32\curl.exe -gsSL --max-time 20 -o NUL -w "%{http_code}" --url ` + escaped(address)
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	out := &capped{most: 1 << 10}
	code, err := m.helper.Run(ctx, helper.Command{Line: line, As: protocol.AsUser, Direct: true, Stdout: out, Stderr: out})
	if err != nil {
		return nil //nolint:nilerr // Then nothing is known about it.
	}
	if words := pageCodes[code]; words != "" {
		return failed(codePage, nil, "The page did not load: "+words, parsed.Host)
	}
	if status, _ := strconv.Atoi(strings.TrimSpace(out.text())); code == 0 && status >= 400 {
		return errPage(status)
	}
	return nil
}

// withPage adds what is known about the page to a browser that opened.
func (l *launch) withPage(ctx context.Context, seen host.Seen, page <-chan error) (host.Seen, error) {
	select {
	case <-ctx.Done():
		return seen, ctx.Err()
	case err := <-page:
		if status, is := err.(errPage); is { //nolint:errorlint // Nothing wraps it.
			return host.Seen{Outcome: protocol.Unverified, Message: "The browser is open, but " + status.Error()}, nil
		}
		return seen, err
	}
}
