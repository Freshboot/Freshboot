package main

import (
	"bufio"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/spf13/cobra"
)

func (a *app) shareCommand() *cobra.Command {
	var control, result, password, anyone bool
	var shows, on []string
	var hours int
	command := &cobra.Command{
		Use:   "share <test, machine or build>",
		Short: "Make a link to share",
		Long: `Make a link to share. A test or a machine gives a link to watch it live, with
--result a link to what it left. A build with --on gives a link that opens brand
new machines with it. That one is only for people with an account, unless you
give --anyone and the server allows it.`,
		Example: `  freshboot share t_abc123
  freshboot share m_abc123 --control --hours 2
  freshboot share t_abc123 --result --show screenshots,video
  freshboot share b_abc123 --on windows-11,debian-13
  freshboot share t_abc123 --password-stdin < password.txt`,
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if anyone && !strings.HasPrefix(args[0], "b_") {
				return usage("--anyone is for a link to a build")
			}
			c, err := a.client()
			if err != nil {
				return err
			}
			id, terms := args[0], map[string]any{}
			switch {
			case strings.HasPrefix(id, "b_"):
				if len(on) == 0 {
					return usage("say which systems somebody can open with --on")
				}
				terms["kind"], terms["build"], terms["systems"] = "fresh", id, on
				if anyone {
					terms["anyone"] = true
				}
			default:
				if len(on) > 0 {
					return usage("--on is for a link to a build")
				}
				terms["kind"] = "live"
				if strings.HasPrefix(id, "m_") {
					m, err := c.machine(cmd.Context(), id)
					if err != nil {
						return err
					}
					id, terms["machine"] = m.Test, m.ID
				}
				terms["test"] = id
				if result {
					terms["kind"], terms["shows"] = "result", shows
				} else if control {
					terms["control"] = true
				}
			}
			if hours > 0 {
				terms["hours"] = hours
			}
			if password {
				line, err := bufio.NewReader(a.in).ReadString('\n')
				if line = strings.TrimRight(line, "\r\n"); line == "" {
					return usage("there was no password in the input: %v", err)
				}
				terms["password"] = line
			}
			var raw json.RawMessage
			if err := c.post(cmd.Context(), "/api/v1/shares", terms, &raw); err != nil {
				return err
			}
			if a.json {
				return a.printJSON(raw)
			}
			var made struct {
				Link string `json:"link"`
			}
			if err := json.Unmarshal(raw, &made); err != nil {
				return err
			}
			// Without a public address the server only knows the path.
			if strings.HasPrefix(made.Link, "/") {
				made.Link = c.server + made.Link
			}
			a.printf("%s\n", clean(made.Link))
			return nil
		},
	}
	flags := command.Flags()
	flags.BoolVar(&anyone, "anyone", false, "for a build: also people without an account may open it")
	flags.BoolVar(&control, "control", false, "whoever has the link may use mouse and keyboard")
	flags.BoolVar(&result, "result", false, "a link to the results, not to the live screens")
	flags.StringSliceVar(&shows, "show", []string{"screenshots", "video", "logs", "changes", "sites"}, "what a link with --result shows")
	flags.StringSliceVar(&on, "on", nil, "for a build: the systems somebody can open")
	flags.IntVar(&hours, "hours", 0, "how long the link works (the server has a usual time)")
	flags.BoolVar(&password, "password-stdin", false, "ask for a password, read from the input")
	return command
}

func (a *app) resultsCommand() *cobra.Command {
	var only string
	download := &cobra.Command{
		Use:   "download <test> [file]",
		Short: "Get screenshots, videos, logs and reports of a test as a zip",
		Example: `  freshboot results download t_abc123
  freshboot results download t_abc123 results.zip
  freshboot results download t_abc123 --only screenshots`,
		Args: argsBetween(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := a.client()
			if err != nil {
				return err
			}
			// The id goes into a file name, so it may only be one.
			target := lastName(args[0]) + ".zip"
			if len(args) == 2 {
				target = args[1]
			}
			query := url.Values{}
			if only != "" {
				query.Set("only", only)
			}
			return a.download(cmd.Context(), c, "/api/v1/tests/"+url.PathEscape(args[0])+"/download", query, target)
		},
	}
	download.Flags().StringVar(&only, "only", "", "screenshots: nothing else")
	command := &cobra.Command{
		Use:     "results",
		Short:   "What tests left behind",
		Example: "  freshboot results download t_abc123",
		Args:    exactArgs(0),
		RunE:    func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	command.AddCommand(download)
	return command
}
