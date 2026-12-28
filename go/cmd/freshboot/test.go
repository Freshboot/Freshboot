package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

type machine struct {
	ID     string `json:"id"`
	Test   string `json:"test"`
	System struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Family string `json:"family"`
	} `json:"system"`
	State struct {
		State   string `json:"state"`
		At      string `json:"at"`
		Step    string `json:"step"`
		Place   int    `json:"place"`
		Message string `json:"message"`
	} `json:"state"`
	CreatedAt string `json:"createdAt"`
}

type test struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	State     string    `json:"state"`
	CreatedAt string    `json:"createdAt"`
	Machines  []machine `json:"machines"`
}

type machineOutcome struct {
	ID      string  `json:"id"`
	Outcome string  `json:"outcome"`
	Message *string `json:"message"`
}

type waited struct {
	Done     bool             `json:"done"`
	Outcome  string           `json:"outcome"`
	Machines []machineOutcome `json:"machines"`
	Test     json.RawMessage  `json:"test"`
}

type testFlags struct {
	adding
	on                     []string
	name, network, install string
	host, junit            string
	keep, timeout          time.Duration
	record, wait, close    bool
}

func (a *app) testCommand() *cobra.Command {
	var f testFlags
	command := &cobra.Command{
		Use:   "test [file, link, app or address] --on <systems>",
		Short: "Open your app on brand new machines",
		Long: `Open your app on brand new machines. What to test can be a file, a link to
one, the name or id of an app you added before, a build id, or with --web the
address of a website. Without it the machines open empty.

With --wait it follows every machine and ends with 0 only if all of them opened
the app (or are ready, when nothing was to install). See freshboot help for the
other exit codes. Ctrl+C asks whether to close the machines, in CI it closes
them.`,
		Example: `  freshboot test hello_1.4.0_amd64.deb --on debian-13,ubuntu-26.04 --wait
  freshboot test Hello --on windows-11 --record --keep 30m
  freshboot test https://hello.example.com --web --on android-17-phone
  freshboot test ./dist/setup.exe --on windows-11 --junit results.xml --close`,
		Args: argsBetween(0, 1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 1 {
				return a.test(cmd.Context(), args[0], f)
			}
			return a.test(cmd.Context(), "", f)
		},
	}
	flags := command.Flags()
	flags.StringSliceVar(&f.on, "on", nil, "the systems, like windows-11,debian-13 (see freshboot systems)")
	flags.StringVar(&f.name, "name", "", "what to call the test")
	flags.StringVar(&f.app, "app", "", "when a file or link is new: add it to your app of this name")
	flags.StringVar(&f.version, "version", "", "which version of the app, or the version of a new file")
	flags.BoolVar(&f.private, "private", false, "only you and admins can see it")
	flags.BoolVar(&f.web, "web", false, "the link is a website to open, not a download")
	f.ci.flags(flags)
	flags.BoolVar(&f.record, "record", false, "record the screens")
	flags.StringVar(&f.network, "network", "", "internet (usual) or off")
	flags.StringVar(&f.install, "install", "", "auto, manual (you click through it) or none (only copy the file)")
	flags.DurationVar(&f.keep, "keep", 0, "close the machines after this long, like 30m or 2h")
	flags.StringVar(&f.host, "host", "", "id of the host to use (see freshboot hosts)")
	flags.BoolVar(&f.wait, "wait", false, "wait and say how every machine did")
	flags.DurationVar(&f.timeout, "timeout", 30*time.Minute, "how long --wait waits")
	flags.StringVar(&f.junit, "junit", "", "write the results to this file as JUnit XML, waits too")
	flags.BoolVar(&f.close, "close", false, "close the machines when done, waits too")
	return command
}

// input turns the flags into what POST /api/v1/tests takes.
func (f testFlags) input() (map[string]any, error) {
	if len(f.on) == 0 {
		return nil, usage("say where with --on, like --on debian-13. See freshboot systems")
	}
	systems := make([]map[string]string, len(f.on))
	for i, id := range f.on {
		systems[i] = map[string]string{"system": strings.TrimSpace(id)}
	}
	input := map[string]any{"systems": systems}
	if f.install != "" {
		mode, known := map[string]string{"auto": "quiet", "manual": "manual", "none": "copy"}[f.install]
		if !known {
			return nil, usage("--install is auto, manual or none")
		}
		input["install"] = mode
	}
	switch f.network {
	case "":
	case "off", "internet":
		input["network"] = map[string]string{"mode": f.network}
	default:
		return nil, usage("--network is internet or off")
	}
	if f.keep != 0 {
		if f.keep < time.Minute {
			return nil, usage("--keep is at least 1m")
		}
		input["lifetimeSeconds"] = int(f.keep.Seconds())
	}
	if f.record {
		input["record"] = true
	}
	if f.private {
		input["private"] = true
	}
	if f.host != "" {
		input["host"] = f.host
	}
	return input, nil
}

func (a *app) test(ctx context.Context, target string, f testFlags) error {
	input, err := f.input()
	if err != nil {
		return err
	}
	wait := f.wait || f.close || f.junit != ""
	if wait && f.junit != "" {
		// Better now than after the whole test.
		if info, err := os.Stat(filepath.Dir(f.junit)); err != nil || !info.IsDir() {
			return usage("there is no folder for %s", f.junit)
		}
	}
	c, err := a.client()
	if err != nil {
		return err
	}
	name, subject := "Machines", ""
	if target != "" {
		found, err := a.findBuild(ctx, c, target, f.adding)
		if err != nil {
			return err
		}
		subject = found.App.Name
		name = found.App.Name + " " + versionOf(found.Number, found.Version)
		input["build"] = found.ID
	}
	if f.name != "" {
		name = f.name
	}
	input["name"] = firstRunes(name, 100)

	// From here there may be machines, so Ctrl+C is ours.
	caught, release := a.catchSignals()
	defer release()
	raw, err := c.createTest(ctx, input)
	if err != nil {
		return err
	}
	var made test
	if err := json.Unmarshal(raw, &made); err != nil {
		return err
	}
	page := c.testPage(made.ID)
	if !wait {
		if a.json {
			return a.printJSON(raw)
		}
		a.printf("Test %s: %s\n%s\n", made.ID, clean(made.Name), page)
		for _, m := range made.Machines {
			a.printf("%s  %s\n", m.ID, m.System.ID)
		}
		return nil
	}
	a.progress("Test %s: %s\n%s\n", made.ID, clean(made.Name), page)

	waiting, stop := context.WithCancel(ctx)
	defer stop()
	var signal os.Signal
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		select {
		case signal = <-caught:
			stop()
		case <-waiting.Done():
		}
	}()
	end, err := a.follow(waiting, c, made.ID, f.timeout)
	stop()
	<-watched
	if signal != nil {
		return a.interrupted(c, made.ID, signal, caught)
	}
	if f.close {
		if failed := c.closeTest(context.WithoutCancel(ctx), made.ID); failed != nil {
			a.errorf("The machines could not be closed: %s\n", clean(failed.Error()))
		}
	}
	if err != nil {
		return err
	}
	return a.report(f, subject, page, end)
}

// progress is for whoever watches. With --json it stays out of the answer.
func (a *app) progress(format string, args ...any) {
	if a.json {
		a.errorf(format, args...)
		return
	}
	a.printf(format, args...)
}

func firstRunes(text string, n int) string {
	runes := []rune(text)
	return string(runes[:min(len(runes), n)])
}

// createTest sends the same key again after a broken line, so one command never
// opens two tests.
func (c *client) createTest(ctx context.Context, input map[string]any) (json.RawMessage, error) {
	header := http.Header{"Idempotency-Key": {rand.Text()}}
	for attempt := 1; ; attempt++ {
		var raw json.RawMessage
		_, err := c.do(ctx, request{method: http.MethodPost, path: "/api/v1/tests", header: header, body: input}, &raw)
		if err == nil || attempt == 3 || !passing(err) {
			return raw, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Duration(attempt) * time.Second):
		}
	}
}

// passing says if an error may be gone in a moment.
func passing(err error) bool {
	var reach *reachError
	var api *apiError
	return errors.As(err, &reach) ||
		errors.As(err, &api) && slices.Contains([]int{502, 503, 504}, api.Status)
}

func (c *client) closeTest(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return c.post(ctx, "/api/v1/tests/"+url.PathEscape(id)+"/close", nil, nil)
}

type outcome struct {
	waited
	test test
}

// follow says what each machine does until all are done, or the time is up.
func (a *app) follow(ctx context.Context, c *client, id string, timeout time.Duration) (outcome, error) {
	var end outcome
	said := map[string]string{}
	deadline, failures := time.Now().Add(timeout), 0
	for {
		left := max(time.Until(deadline), 0)
		seconds := int((min(left, 2*time.Second) + time.Second - 1) / time.Second)
		var now waited
		err := c.get(ctx, "/api/v1/tests/"+url.PathEscape(id)+"/wait", url.Values{"timeout": {strconv.Itoa(seconds)}}, &now)
		if err != nil {
			// A server that restarts is back in a moment.
			if failures++; !passing(err) || failures > 15 {
				return end, err
			}
			select {
			case <-ctx.Done():
				return end, ctx.Err()
			case <-time.After(2 * time.Second):
			}
			continue
		}
		failures = 0
		end.waited = now
		if err := json.Unmarshal(now.Test, &end.test); err != nil {
			return end, err
		}
		for _, m := range end.test.Machines {
			if text := describe(m); said[m.ID] != text && !now.Done {
				said[m.ID] = text
				a.progress("  %-18s %s\n", m.System.ID, text)
			}
		}
		if now.Done || left == 0 {
			return end, nil
		}
	}
}

func describe(m machine) string {
	text := strings.ReplaceAll(m.State.State, "_", " ")
	if m.State.State == "queued" && m.State.Place > 0 {
		text = fmt.Sprintf("queued, place %d", m.State.Place)
	}
	return text
}

// codeOf is the exit code for how the worst machine did.
func codeOf(result string) int {
	switch result {
	case "opened", "ready":
		return exitOK
	case "install_failed":
		return exitInstallFailed
	case "crashed":
		return exitCrashed
	case "timed_out", "working":
		return exitTimedOut
	case "problem":
		return exitServer
	case "not_opened":
		return exitNotOpened
	}
	return exitError1
}

func (a *app) report(f testFlags, subject, page string, end outcome) error {
	// What still works when the waiting ends was too slow.
	if !end.Done {
		if end.Outcome == "working" {
			end.Outcome = "timed_out"
		}
		late := "It was not done after " + f.timeout.String()
		for i := range end.Machines {
			if end.Machines[i].Outcome == "working" {
				end.Machines[i].Outcome, end.Machines[i].Message = "timed_out", &late
			}
		}
	}
	if a.json {
		if err := a.printJSON(map[string]any{
			"url": page, "done": end.Done, "outcome": end.Outcome, "machines": end.Machines, "test": end.Test,
		}); err != nil {
			return err
		}
	} else {
		for _, one := range end.Machines {
			system := one.ID
			for _, m := range end.test.Machines {
				if m.ID == one.ID {
					system = m.System.ID
				}
			}
			word := strings.ReplaceAll(one.Outcome, "_", " ")
			line := a.paint(word, codeOf(one.Outcome) == exitOK)
			if one.Message != nil && *one.Message != "" {
				line += ": " + clean(*one.Message)
			}
			a.printf("%-18s %s  %s\n", system, one.ID, line)
		}
	}
	if f.junit != "" {
		if err := writeJUnit(f.junit, subject, end); err != nil {
			return err
		}
	}
	if code := codeOf(end.Outcome); code != exitOK {
		return &exitError{code: code}
	}
	return nil
}

// interrupted closes the machines, or leaves them when a person says so.
func (a *app) interrupted(c *client, id string, signal os.Signal, again <-chan os.Signal) error {
	closeThem := true
	if signal == os.Interrupt && a.inTTY && a.env("CI") == "" {
		a.errorf("\nClose the machines? [y/N] ")
		answer := make(chan string, 1)
		go func() {
			line, _ := bufio.NewReader(a.in).ReadString('\n')
			answer <- strings.ToLower(strings.TrimSpace(line))
		}()
		select {
		case line := <-answer:
			closeThem = line == "y" || line == "yes"
		case <-again:
			closeThem = false
		}
	}
	if closeThem {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go func() {
			select {
			case <-again: // Once more means now.
				cancel()
			case <-ctx.Done():
			}
		}()
		err := c.closeTest(ctx, id)
		if err == nil {
			a.errorf("Closed the machines. The results stay at %s\n", c.testPage(id))
			return &exitError{code: exitInterrupted}
		}
		a.errorf("The machines could not be closed: %s\n", clean(err.Error()))
	}
	a.errorf("The machines stay open: %s\nClose them with freshboot close %s\n", c.testPage(id), id)
	return &exitError{code: exitInterrupted}
}

type junitProblem struct {
	Type    string `xml:"type,attr"`
	Message string `xml:"message,attr"`
}

type junitCase struct {
	Class   string        `xml:"classname,attr"`
	Name    string        `xml:"name,attr"`
	Time    string        `xml:"time,attr"`
	Failure *junitProblem `xml:"failure,omitempty"`
	Error   *junitProblem `xml:"error,omitempty"`
}

type junitSuite struct {
	XMLName  xml.Name    `xml:"testsuite"`
	Name     string      `xml:"name,attr"`
	Tests    int         `xml:"tests,attr"`
	Failures int         `xml:"failures,attr"`
	Errors   int         `xml:"errors,attr"`
	Cases    []junitCase `xml:"testcase"`
}

// writeJUnit has a case for every machine, which most CI systems can show.
func writeJUnit(path, subject string, end outcome) error {
	suite := junitSuite{Name: end.test.Name, Tests: len(end.Machines)}
	for _, one := range end.Machines {
		c := junitCase{Class: cmpOr(subject, "freshboot"), Name: one.ID, Time: "0"}
		for _, m := range end.test.Machines {
			if m.ID != one.ID {
				continue
			}
			c.Name = m.System.Name + " (" + m.System.ID + ")"
			from, errFrom := time.Parse(time.RFC3339, m.CreatedAt)
			to, errTo := time.Parse(time.RFC3339, m.State.At)
			if errFrom == nil && errTo == nil && to.After(from) {
				c.Time = strconv.FormatFloat(to.Sub(from).Seconds(), 'f', 3, 64)
			}
		}
		if codeOf(one.Outcome) != exitOK {
			found := &junitProblem{Type: one.Outcome, Message: strings.ReplaceAll(one.Outcome, "_", " ")}
			if one.Message != nil && *one.Message != "" {
				found.Message = *one.Message
			}
			if one.Outcome == "problem" {
				suite.Errors, c.Error = suite.Errors+1, found
			} else {
				suite.Failures, c.Failure = suite.Failures+1, found
			}
		}
		suite.Cases = append(suite.Cases, c)
	}
	data, err := xml.MarshalIndent(suite, "", "  ")
	if err != nil {
		return err
	}
	//nolint:gosec // CI reads it, maybe as another user.
	return os.WriteFile(path, append([]byte(xml.Header), append(data, '\n')...), 0o644)
}
