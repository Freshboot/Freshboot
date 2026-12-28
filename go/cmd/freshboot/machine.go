package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// What run ends with when the command of the machine did not get to say it.
const (
	exitRunLate   = 124
	exitRunFailed = 125
)

func machinePath(id string, rest ...string) string {
	return "/api/v1/machines/" + url.PathEscape(id) + strings.Join(append([]string{""}, rest...), "/")
}

func (c *client) machine(ctx context.Context, id string) (machine, error) {
	var m machine
	return m, c.get(ctx, machinePath(id), nil, &m)
}

type operation struct {
	ID    string `json:"id"`
	State string `json:"state"`
	Error *struct {
		Message string   `json:"message"`
		Details []string `json:"details"`
	} `json:"error"`
	Result json.RawMessage `json:"result"`
}

// failed is nil when the operation went well.
func (o operation) failed() error {
	if o.State == "done" {
		return nil
	}
	if o.Error != nil {
		return errors.New(strings.Join(append([]string{o.Error.Message}, o.Error.Details...), "\n  "))
	}
	return fmt.Errorf("it ended as %s", strings.ReplaceAll(o.State, "_", " "))
}

// operate starts something on a machine and waits for its end. It also gives
// the answer as the server sent it.
func (c *client) operate(ctx context.Context, id, action string, body any) (operation, json.RawMessage, error) {
	var op operation
	var raw json.RawMessage
	wait := url.Values{"wait": {"30"}}
	_, err := c.do(ctx, request{method: http.MethodPost, path: machinePath(id, action), query: wait, body: body}, &raw)
	for {
		if err != nil {
			return op, raw, err
		}
		if err := json.Unmarshal(raw, &op); err != nil {
			return op, raw, err
		}
		if op.State != "running" {
			return op, raw, nil
		}
		err = c.get(ctx, "/api/v1/operations/"+url.PathEscape(op.ID), wait, &raw)
	}
}

// keptFile is the file an operation like a screenshot left.
func keptFile(op operation) (string, error) {
	if err := op.failed(); err != nil {
		return "", err
	}
	var kept *struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(op.Result, &kept); err != nil || kept == nil {
		return "", errors.New("the machine sent no file")
	}
	return kept.ID, nil
}

// download writes an answer to a file, which is only there when it is whole.
// The target "-" is the output.
func (a *app) download(ctx context.Context, c *client, path string, query url.Values, target string) error {
	res, err := c.send(ctx, request{method: http.MethodGet, path: path, query: query})
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if target == "-" {
		_, err := io.Copy(a.out, res.Body)
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(target), ".freshboot-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	size, err := io.Copy(file, res.Body)
	if err := errors.Join(err, file.Close()); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("the file did not arrive whole: %w", err)
	}
	if err := os.Rename(file.Name(), target); err != nil {
		return err
	}
	if a.json {
		return a.printJSON(map[string]any{"file": target, "size": size})
	}
	a.errorf("Saved %s, %s\n", clean(target), sizeOf(size))
	return nil
}

// plain is what both shells take as it is.
var (
	plainPOSIX   = regexp.MustCompile(`^[A-Za-z0-9_%+=:,./@-]+$`)
	plainWindows = regexp.MustCompile(`^[A-Za-z0-9_+=:,./\\@-]+$`)
)

// commandLine makes one line of the arguments. A single one is a line already,
// so pipes work. Several are passed on word for word.
func commandLine(family string, args []string) string {
	if len(args) == 1 {
		return args[0]
	}
	words := make([]string, len(args))
	for i, arg := range args {
		switch {
		case family == "windows" && !plainWindows.MatchString(arg):
			words[i] = quoteWindows(arg)
		case family != "windows" && !plainPOSIX.MatchString(arg):
			words[i] = "'" + strings.ReplaceAll(arg, "'", `'\''`) + "'"
		default:
			words[i] = arg
		}
	}
	return strings.Join(words, " ")
}

// quoteWindows quotes for the program that is started, the way C programs split
// their line, and then hides every sign from cmd.exe with a caret.
func quoteWindows(arg string) string {
	quoted, slashes := strings.Builder{}, 0
	quoted.WriteByte('"')
	for _, r := range arg {
		switch r {
		case '\\':
			slashes++
		case '"':
			// Backslashes before a quote count double, and the quote gets one.
			quoted.WriteString(strings.Repeat(`\`, slashes+1))
			slashes = 0
		default:
			slashes = 0
		}
		quoted.WriteRune(r)
	}
	quoted.WriteString(strings.Repeat(`\`, slashes) + `"`)
	safe := strings.Builder{}
	for _, r := range quoted.String() {
		if strings.ContainsRune(`()%!^"<>&|`, r) {
			safe.WriteByte('^')
		}
		safe.WriteRune(r)
	}
	return safe.String()
}

func (a *app) runCommand() *cobra.Command {
	var admin bool
	var timeout time.Duration
	command := &cobra.Command{
		Use:   "run <machine> -- <command>...",
		Short: "Run a command on a machine",
		Long: `Run a command on a machine. It ends with the exit code of the command, with
124 when the command took too long and with 125 when it could not be run.

One argument is a line for the shell of the machine, so pipes work. Several
arguments are passed on word for word.`,
		Example: `  freshboot run m_abc123 -- uname -a
  freshboot run m_abc123 -- "ls /opt | grep hello"
  freshboot run m_abc123 --admin -- apt-get install -y curl`,
		Args: argsBetween(2, -1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if timeout < time.Second || timeout > time.Hour {
				return usage("--timeout is between 1s and 1h")
			}
			err := a.runOn(cmd.Context(), args[0], args[1:], admin, timeout)
			var coded *exitError
			if err != nil && !errors.As(err, &coded) && cmd.Context().Err() == nil {
				return &exitError{exitRunFailed, err}
			}
			return err
		},
	}
	command.Flags().BoolVar(&admin, "admin", false, "as administrator or root")
	command.Flags().DurationVar(&timeout, "timeout", time.Minute, "how long the command may take, at most 1h")
	return command
}

func (a *app) runOn(ctx context.Context, id string, args []string, admin bool, timeout time.Duration) error {
	c, err := a.client()
	if err != nil {
		return err
	}
	m, err := c.machine(ctx, id)
	if err != nil {
		return err
	}
	as := "user"
	if admin {
		as = "admin"
	}
	op, raw, err := c.operate(ctx, id, "command", map[string]any{
		"command": commandLine(m.System.Family, args), "as": as, "timeoutSeconds": int(timeout.Seconds()),
	})
	if err != nil {
		return err
	}
	var result *struct {
		ExitCode  int    `json:"exitCode"`
		Stdout    string `json:"stdout"`
		Stderr    string `json:"stderr"`
		Truncated bool   `json:"truncated"`
	}
	if len(op.Result) > 0 {
		if err := json.Unmarshal(op.Result, &result); err != nil {
			return err
		}
	}
	if a.json {
		if err := a.printJSON(raw); err != nil {
			return err
		}
	} else if result != nil {
		// A terminal gets no control signs from a machine, a file gets all.
		stdout, stderr := result.Stdout, result.Stderr
		if a.outTTY {
			stdout, stderr = clean(stdout), clean(stderr)
		}
		_, _ = io.WriteString(a.out, stdout)
		_, _ = io.WriteString(a.errOut, stderr)
		if result.Truncated {
			a.errorf("freshboot: the output was too long, the rest is missing\n")
		}
	}
	switch {
	case op.State == "timed_out":
		return &exitError{exitRunLate, op.failed()}
	case op.failed() != nil || result == nil:
		return &exitError{exitRunFailed, op.failed()}
	case result.ExitCode != 0:
		return &exitError{code: result.ExitCode}
	}
	return nil
}

func (a *app) input(ctx context.Context, id string, events []map[string]any) error {
	c, err := a.client()
	if err != nil {
		return err
	}
	return c.post(ctx, machinePath(id, "input"), map[string]any{"events": events}, nil)
}

func (a *app) typeCommand() *cobra.Command {
	var enter bool
	command := &cobra.Command{
		Use:   "type <machine> [text]...",
		Short: "Type on the keyboard of a machine",
		Example: `  freshboot type m_abc123 "hello there"
  freshboot type m_abc123 secret --enter`,
		Args: argsBetween(1, -1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var events []map[string]any
			// The server takes 10,000 characters at a time.
			for part := range slices.Chunk([]rune(strings.Join(args[1:], " ")), 5000) {
				events = append(events, map[string]any{"type": "text", "text": string(part)})
			}
			if enter {
				events = append(events, map[string]any{"type": "key", "key": "Enter", "action": "press"})
			}
			if len(events) == 0 {
				return usage("give the text to type, or --enter")
			}
			return a.input(cmd.Context(), args[0], events)
		},
	}
	command.Flags().BoolVar(&enter, "enter", false, "press Enter after it")
	return command
}

func (a *app) clickCommand() *cobra.Command {
	var button string
	var double bool
	command := &cobra.Command{
		Use:     "click <machine> <x> <y>",
		Short:   "Click or tap on the screen of a machine",
		Long:    "Click or tap on the screen of a machine. x and y are pixels as in a screenshot.",
		Example: "  freshboot click m_abc123 640 400\n  freshboot click m_abc123 30 30 --double",
		Args:    exactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			x, errX := strconv.Atoi(args[1])
			y, errY := strconv.Atoi(args[2])
			if errX != nil || errY != nil || x < 0 || y < 0 {
				return usage("x and y are whole numbers from 0")
			}
			if button != "left" && button != "middle" && button != "right" {
				return usage("--button is left, middle or right")
			}
			count := 1
			if double {
				count = 2
			}
			return a.input(cmd.Context(), args[0], []map[string]any{
				{"type": "click", "x": x, "y": y, "button": button, "count": count},
			})
		},
	}
	command.Flags().StringVar(&button, "button", "left", "left, middle or right")
	command.Flags().BoolVar(&double, "double", false, "click twice")
	return command
}

func (a *app) shotCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "shot <machine> [file]",
		Short:   "Take a screenshot",
		Long:    "Take a screenshot. It is also kept with the test. The file - writes it to the output.",
		Example: "  freshboot shot m_abc123\n  freshboot shot m_abc123 screen.png\n  freshboot shot m_abc123 - > screen.png",
		Args:    argsBetween(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "screenshot-" + time.Now().Format("20060102-150405") + ".png"
			if len(args) == 2 {
				target = args[1]
			}
			if target == "-" && a.outTTY {
				return usage("a picture can't be shown here, give a file or send the output to one")
			}
			c, err := a.client()
			if err != nil {
				return err
			}
			op, _, err := c.operate(cmd.Context(), args[0], "screenshot", nil)
			if err != nil {
				return err
			}
			id, err := keptFile(op)
			if err != nil {
				return err
			}
			return a.download(cmd.Context(), c, "/api/v1/artifacts/"+url.PathEscape(id), nil, target)
		},
	}
}

// onMachine matches m_abc:path. A drive letter like C: never looks like that.
var onMachine = regexp.MustCompile(`^(m_[A-Za-z0-9_-]+):(.*)$`)

// lastName is the name of a file in a path of any system.
func lastName(path string) string {
	name := path[strings.LastIndexAny(path, `/\`)+1:]
	if name == "." || name == ".." || strings.Contains(name, ":") {
		return ""
	}
	return name
}

func (a *app) cpCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "cp <from> <to>",
		Short: "Copy a file to or from a machine",
		Long: `Copy a file to or from a machine. A place on a machine is <machine>:<path>.

A machine takes files into its desktop or downloads folder, so to a machine the
path is desktop, downloads or nothing. From a machine give the whole path.`,
		Example: `  freshboot cp notes.txt m_abc123:
  freshboot cp photo.png m_abc123:desktop
  freshboot cp m_abc123:/var/log/syslog .
  freshboot cp "m_abc123:C:\Users\tester\Downloads\report.pdf" report.pdf`,
		Args: exactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			from, to := onMachine.FindStringSubmatch(args[0]), onMachine.FindStringSubmatch(args[1])
			switch {
			case from != nil && to == nil:
				return a.copyFrom(cmd.Context(), from[1], from[2], args[1])
			case from == nil && to != nil:
				return a.copyTo(cmd.Context(), args[0], to[1], to[2])
			}
			return usage("one of the two is on a machine, like m_abc123:desktop, and the other is here")
		},
	}
}

func (a *app) copyFrom(ctx context.Context, id, path, target string) error {
	name := lastName(path)
	if name == "" {
		return usage("give the whole path of a file on the machine")
	}
	if info, err := os.Stat(target); err == nil && info.IsDir() {
		target = filepath.Join(target, name)
	}
	c, err := a.client()
	if err != nil {
		return err
	}
	return a.download(ctx, c, machinePath(id, "files", "content"), url.Values{"path": {path}}, target)
}

func (a *app) copyTo(ctx context.Context, source, id, folder string) error {
	folder = strings.ToLower(strings.Trim(folder, `/\`))
	if folder == "" {
		folder = "downloads"
	}
	if folder != "desktop" && folder != "downloads" {
		return usage("a machine takes files into desktop or downloads, like %s:desktop", id)
	}
	file, err := os.Open(source)
	if err != nil {
		return usage("there is no file %s", source)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return usage("%s is not a file", source)
	}
	c, err := a.client()
	if err != nil {
		return err
	}
	var upload struct {
		ID string `json:"id"`
	}
	if _, err := c.do(ctx, request{
		method: http.MethodPost, path: "/api/v1/uploads", query: url.Values{"name": {filepath.Base(source)}},
		raw: file, length: info.Size(),
	}, &upload); err != nil {
		return err
	}
	op, raw, err := c.operate(ctx, id, "files", map[string]any{"file": upload.ID, "folder": folder})
	if err != nil {
		return err
	}
	if err := op.failed(); err != nil {
		return err
	}
	if a.json {
		return a.printJSON(raw)
	}
	var result struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(op.Result, &result); err != nil {
		return err
	}
	a.printf("%s\n", clean(result.Path))
	return nil
}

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

func (a *app) wipeCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "wipe <machine>",
		Short:   "Make a machine brand new again",
		Example: "  freshboot wipe m_abc123",
		Args:    exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return a.tell(cmd.Context(), machinePath(args[0], "wipe"), "Wiping "+args[0])
		},
	}
}

// tell asks for something that only answers with what it changed.
func (a *app) tell(ctx context.Context, path, done string) error {
	c, err := a.client()
	if err != nil {
		return err
	}
	var raw json.RawMessage
	if err := c.post(ctx, path, nil, &raw); err != nil {
		return err
	}
	if a.json {
		return a.printJSON(raw)
	}
	a.errorf("%s\n", done)
	return nil
}

func (a *app) closeCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "close <test or machine>...",
		Short:   "Close machines. Everything on them is gone, the results stay",
		Example: "  freshboot close t_abc123\n  freshboot close m_abc123 m_def456",
		Args:    argsBetween(1, -1),
		RunE: func(cmd *cobra.Command, args []string) error {
			for _, id := range args {
				path := "/api/v1/tests/" + url.PathEscape(id) + "/close"
				if strings.HasPrefix(id, "m_") {
					path = machinePath(id, "close")
				}
				if err := a.tell(cmd.Context(), path, "Closing "+id); err != nil {
					return err
				}
			}
			return nil
		},
	}
}
