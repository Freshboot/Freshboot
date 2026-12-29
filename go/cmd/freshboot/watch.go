package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/spf13/cobra"
)

type logLine struct {
	At     string `json:"at"`
	Level  string `json:"level"`
	Source string `json:"source"`
	Text   string `json:"text"`
}

// logs collects the logs of a machine and gives their lines and the file.
func (c *client) logs(ctx context.Context, id, since string) ([]string, string, error) {
	body := map[string]string{}
	if since != "" {
		body["since"] = since
	}
	op, _, err := c.operate(ctx, id, "logs", body)
	if err != nil {
		return nil, "", err
	}
	file, err := keptFile(op)
	if err != nil {
		return nil, "", err
	}
	res, err := c.send(ctx, request{method: http.MethodGet, path: "/api/v1/artifacts/" + url.PathEscape(file)})
	if err != nil {
		return nil, file, err
	}
	defer func() { _ = res.Body.Close() }()
	var lines []string
	scanner := bufio.NewScanner(res.Body)
	scanner.Buffer(nil, 1<<20)
	for scanner.Scan() {
		lines = append(lines, scanner.Text())
	}
	return lines, file, scanner.Err()
}

// printLog prints one line of a log file, which the machine wrote.
func (a *app) printLog(raw string) {
	var line logLine
	if err := json.Unmarshal([]byte(raw), &line); err != nil {
		return
	}
	if a.json {
		a.printf("%s\n", bytes.TrimSpace([]byte(clean(raw))))
		return
	}
	at := ""
	if parsed, err := time.Parse(time.RFC3339, line.At); err == nil {
		at = parsed.Local().Format("15:04:05") + " "
	}
	a.printf("%s%-7s %s: %s\n", at, clean(line.Level), clean(line.Source), clean(line.Text))
}

// every is how often logs -f looks for new lines.
var every = 5 * time.Second

func (a *app) logsCommand() *cobra.Command {
	var follow bool
	var since time.Duration
	command := &cobra.Command{
		Use:   "logs <machine>",
		Short: "Show the logs of a machine",
		Long: `Show the logs of a machine. They are also kept with the test. With -f it keeps
showing what is new until Ctrl+C, and keeps nothing.`,
		Example: "  freshboot logs m_abc123\n  freshboot logs m_abc123 -f\n  freshboot logs m_abc123 --since 10m --json",
		Args:    exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			from := ""
			if since > 0 {
				from = time.Now().Add(-since).UTC().Format(time.RFC3339)
			}
			return a.showLogs(cmd.Context(), args[0], from, follow)
		},
	}
	command.Flags().BoolVarP(&follow, "follow", "f", false, "keep showing new lines")
	command.Flags().DurationVar(&since, "since", 0, "only lines from the last time, like 10m")
	return command
}

func (a *app) showLogs(ctx context.Context, id, since string, follow bool) error {
	c, err := a.client()
	if err != nil {
		return err
	}
	shown := map[string]bool{}
	for {
		lines, file, err := c.logs(ctx, id, since)
		if follow && file != "" {
			// Each look made a file, and none of them is worth keeping.
			_, failed := c.do(context.WithoutCancel(ctx), request{method: http.MethodDelete, path: "/api/v1/artifacts/" + url.PathEscape(file)}, nil)
			err = errors.Join(err, failed)
		}
		if err != nil {
			return err
		}
		now := map[string]bool{}
		for _, raw := range lines {
			now[raw] = true
			if shown[raw] {
				continue
			}
			a.printLog(raw)
			var line logLine
			if json.Unmarshal([]byte(raw), &line) == nil && later(line.At, since) {
				since = line.At
			}
		}
		// The next look starts at the last time, so it has those lines again.
		shown = now
		if !follow || a.out.broken() {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(every):
		}
	}
}

func later(at, than string) bool {
	one, err := time.Parse(time.RFC3339, at)
	if err != nil {
		return false
	}
	other, err := time.Parse(time.RFC3339, than)
	return err != nil || one.After(other)
}

func (a *app) changesCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "changes <machine>",
		Short:   "Show what is different from a clean machine",
		Example: "  freshboot changes m_abc123\n  freshboot changes m_abc123 --json > changes.json",
		Args:    exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := a.client()
			if err != nil {
				return err
			}
			op, _, err := c.operate(cmd.Context(), args[0], "changes", nil)
			if err != nil {
				return err
			}
			id, err := keptFile(op)
			if err != nil {
				return err
			}
			path := "/api/v1/artifacts/" + url.PathEscape(id) + "/changes"
			if a.json {
				return a.download(cmd.Context(), c, path+"/download", url.Values{"format": {"json"}}, "-")
			}
			return a.printChanges(cmd.Context(), c, path)
		},
	}
}

func (a *app) printChanges(ctx context.Context, c *client, path string) error {
	var page struct {
		Summary struct {
			Total struct {
				Added   int `json:"added"`
				Changed int `json:"changed"`
				Removed int `json:"removed"`
			} `json:"total"`
			Truncated bool `json:"truncated"`
		} `json:"summary"`
		Entries []struct {
			Section string `json:"section"`
			Change  string `json:"change"`
			Name    string `json:"name"`
		} `json:"entries"`
		Count int `json:"count"`
	}
	var rows [][]string
	for after := 0; ; {
		query := url.Values{"limit": {"1000"}, "after": {strconv.Itoa(after)}}
		if err := c.get(ctx, path, query, &page); err != nil {
			return err
		}
		for _, entry := range page.Entries {
			rows = append(rows, []string{entry.Change, entry.Section, entry.Name})
		}
		after += len(page.Entries)
		if len(page.Entries) == 0 || after >= page.Count {
			break
		}
	}
	total := page.Summary.Total
	a.printf("%d added, %d changed, %d removed\n", total.Added, total.Changed, total.Removed)
	if page.Summary.Truncated {
		a.errorf("There was too much to list it all.\n")
	}
	if len(rows) > 0 {
		a.table([]string{"CHANGE", "KIND", "NAME"}, rows)
	}
	return nil
}

func (a *app) netCommand() *cobra.Command {
	var off, on, connections bool
	command := &cobra.Command{
		Use:     "net <machine>",
		Short:   "Show where a machine connects to, or cut its network",
		Example: "  freshboot net m_abc123\n  freshboot net m_abc123 --connections\n  freshboot net m_abc123 --off",
		Args:    exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if off && on {
				return usage("--off or --on, not both")
			}
			c, err := a.client()
			if err != nil {
				return err
			}
			if off || on {
				mode := "internet"
				if off {
					mode = "off"
				}
				var raw json.RawMessage
				if _, err := c.do(cmd.Context(), request{method: http.MethodPut, path: machinePath(args[0], "network"), body: map[string]string{"mode": mode}}, &raw); err != nil {
					return err
				}
				if a.json {
					return a.printJSON(raw)
				}
				a.errorf("The network of %s is %s\n", args[0], map[bool]string{true: "off", false: "on"}[off])
				return nil
			}
			return a.printNetwork(cmd.Context(), c, args[0], connections)
		},
	}
	command.Flags().BoolVar(&off, "off", false, "cut the network")
	command.Flags().BoolVar(&on, "on", false, "give it the internet again")
	command.Flags().BoolVar(&connections, "connections", false, "every connection instead of every site")
	return command
}

func (a *app) printNetwork(ctx context.Context, c *client, id string, connections bool) error {
	var raw json.RawMessage
	what := "sites"
	if connections {
		what = "connections"
	}
	if err := c.get(ctx, machinePath(id, what), nil, &raw); err != nil {
		return err
	}
	if a.json {
		return a.printJSON(raw)
	}
	var seen struct {
		Sites []struct {
			Site      string  `json:"site"`
			Allowed   int     `json:"allowed"`
			Blocked   int     `json:"blocked"`
			BytesUp   int64   `json:"bytesUp"`
			BytesDown int64   `json:"bytesDown"`
			Reason    *string `json:"reason"`
		} `json:"sites"`
		Connections []struct {
			At       string `json:"at"`
			Protocol string `json:"protocol"`
			Address  string `json:"address"`
			Port     int    `json:"port"`
			Name     string `json:"name"`
			Allowed  bool   `json:"allowed"`
			Reason   string `json:"reason"`
		} `json:"connections"`
	}
	if err := json.Unmarshal(raw, &seen); err != nil {
		return err
	}
	var head []string
	var rows [][]string
	if connections {
		head = []string{"TIME", "PROTOCOL", "ADDRESS", "PORT", "NAME", "RESULT"}
		for _, one := range seen.Connections {
			result := "allowed"
			if !one.Allowed {
				result = "blocked " + one.Reason
			}
			rows = append(rows, []string{when(one.At), one.Protocol, one.Address, strconv.Itoa(one.Port), one.Name, result})
		}
	} else {
		head = []string{"SITE", "ALLOWED", "BLOCKED", "SENT", "RECEIVED", "WHY BLOCKED"}
		for _, one := range seen.Sites {
			reason := ""
			if one.Reason != nil {
				reason = *one.Reason
			}
			rows = append(rows, []string{one.Site, strconv.Itoa(one.Allowed), strconv.Itoa(one.Blocked), sizeOf(one.BytesUp), sizeOf(one.BytesDown), reason})
		}
	}
	if len(rows) == 0 {
		a.errorf("It has not connected anywhere yet\n")
		return nil
	}
	a.table(head, rows)
	return nil
}
