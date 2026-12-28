package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/Freshboot/Freshboot/go/internal/version"
)

// who is what GET /api/v1/auth says about a key.
type who struct {
	Me *struct {
		Role string `json:"role"`
		User struct {
			Username string `json:"username"`
		} `json:"user"`
	} `json:"me"`
}

func (c *client) who(ctx context.Context) (who, error) {
	var state who
	if err := c.get(ctx, "/api/v1/auth", nil, &state); err != nil {
		return state, err
	}
	if state.Me == nil {
		return state, &apiError{Status: http.StatusUnauthorized, server: c.server}
	}
	return state, nil
}

func (a *app) loginCommand() *cobra.Command {
	var withKey, noBrowser bool
	var role string
	command := &cobra.Command{
		Use:   "login <address>",
		Short: "Sign in to a server",
		Long: `Sign in to a server. It opens a page where you approve this computer, so no
key has to be copied. The key is kept in a file only you can read.

In CI nothing has to sign in: set FRESHBOOT_URL and FRESHBOOT_TOKEN.`,
		Example: `  freshboot login https://freshboot.example.com
  freshboot login freshboot.example.com --role viewer
  freshboot login https://freshboot.example.com --with-key < key.txt`,
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			server, err := serverAddress(args[0])
			if err != nil {
				return err
			}
			c := a.newClient(server, "")
			if withKey {
				c.token, err = a.askForKey()
			} else {
				c.token, err = a.approve(cmd.Context(), c, role, noBrowser)
			}
			if err != nil {
				return err
			}
			state, err := c.who(cmd.Context())
			if err != nil {
				return err
			}
			if err := a.saveConfig(config{Server: server, Token: c.token}); err != nil {
				return err
			}
			if a.json {
				return a.printJSON(map[string]any{"server": server, "name": state.Me.User.Username, "role": state.Me.Role})
			}
			a.printf("Signed in to %s as %s (%s)\n", server, clean(state.Me.User.Username), state.Me.Role)
			return nil
		},
	}
	command.Flags().BoolVar(&withKey, "with-key", false, "take a key from Settings instead, read from the input")
	command.Flags().BoolVar(&noBrowser, "no-browser", false, "only print the address of the page")
	command.Flags().StringVar(&role, "role", "member", "what the key may do: viewer, member or admin")
	return command
}

func (a *app) askForKey() (string, error) {
	var key string
	var err error
	if a.inTTY {
		a.errorf("Key: ")
		key, err = a.readSecret()
		a.errorf("\n")
	} else {
		key, err = bufio.NewReader(a.in).ReadString('\n')
		if key != "" {
			err = nil
		}
	}
	if key = strings.TrimSpace(key); err != nil || key == "" {
		return "", usage("there was no key in the input")
	}
	return key, nil
}

// approve asks the server for a code and waits until somebody who is signed in
// approves it on the web page.
func (a *app) approve(ctx context.Context, c *client, role string, noBrowser bool) (string, error) {
	computer, err := os.Hostname()
	if err != nil || computer == "" {
		computer = "a computer"
	}
	var login struct {
		Code            string `json:"code"`
		Secret          string `json:"secret"`
		IntervalSeconds int    `json:"intervalSeconds"`
	}
	ask := map[string]string{"computer": computer[:min(len(computer), 64)], "role": role}
	if err := c.post(ctx, "/api/v1/auth/tool-logins", ask, &login); err != nil {
		return "", err
	}
	page := c.server + "/approve?code=" + clean(login.Code)
	a.errorf("Open %s\nand check that the page shows the code %s\n", page, clean(login.Code))
	if !noBrowser && a.inTTY {
		// Printed above, so a computer without a browser works too.
		_ = a.openBrowser(page)
	}
	a.errorf("Waiting until you approve it…\n")
	every := time.Duration(max(login.IntervalSeconds, 1)) * time.Second
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(every):
		}
		var answer struct {
			State string `json:"state"`
			Key   string `json:"key"`
		}
		err := c.post(ctx, "/api/v1/auth/tool-key", map[string]string{"secret": login.Secret}, &answer)
		var api *apiError
		if errors.As(err, &api) && api.Status == http.StatusNotFound {
			return "", errors.New("the code ran out. Run freshboot login again")
		}
		if err != nil {
			return "", err
		}
		switch answer.State {
		case "approved":
			return answer.Key, nil
		case "denied":
			return "", errors.New("the login was turned down on the page")
		}
	}
}

func (a *app) logoutCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "logout",
		Short:   "Forget the key on this computer",
		Example: "  freshboot logout",
		Args:    exactArgs(0),
		RunE: func(*cobra.Command, []string) error {
			saved, err := a.loadConfig()
			if err != nil {
				return err
			}
			if err := a.saveConfig(config{Server: saved.Server}); err != nil {
				return err
			}
			a.errorf("The key is gone from this computer. To end it for good, remove it under Settings on %s\n",
				cmpOr(saved.Server, "the server"))
			return nil
		},
	}
}

func cmpOr(value, otherwise string) string {
	if value != "" {
		return value
	}
	return otherwise
}

func (a *app) statusCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "status",
		Short:   "Say which server is used and who you are there",
		Example: "  freshboot status",
		Args:    exactArgs(0),
		RunE: func(cmd *cobra.Command, _ []string) error {
			c, err := a.client()
			if err != nil {
				return err
			}
			res, err := c.send(cmd.Context(), request{method: http.MethodGet, path: "/api/v1/auth"})
			if err != nil {
				return err
			}
			theirs := res.Header.Get("X-Freshboot-Version")
			_ = res.Body.Close()
			state, err := c.who(cmd.Context())
			if err != nil {
				return err
			}
			if a.json {
				return a.printJSON(map[string]any{
					"server": c.server, "serverVersion": theirs, "version": version.Version,
					"name": state.Me.User.Username, "role": state.Me.Role,
				})
			}
			a.printf("Server:  %s (%s)\nTool:    %s\nYou:     %s (%s)\n",
				c.server, clean(theirs), version.Version, clean(state.Me.User.Username), state.Me.Role)
			return nil
		},
	}
}

// commands builds the tree. The second value turns true once a command starts,
// so a mistake before that is one in how it was called.
func (a *app) commands() (*cobra.Command, *bool) {
	started := new(bool)
	root := &cobra.Command{
		Use:   "freshboot",
		Short: "Test your app on brand new computers and phones",
		Long: `Test your app on brand new computers and phones, from a terminal or CI.

Start with freshboot login <address>, then freshboot test.

Exit codes of test --wait: 0 every machine opened the app, 3 an install failed,
4 the app crashed, 5 timed out, 6 the server or a machine had a problem,
7 no window was seen, 1 anything else, 2 a mistake in the command, 130 stopped.`,
		Example: `  freshboot login https://freshboot.example.com
  freshboot test app_1.2.0_amd64.deb --on debian-13,ubuntu-26.04 --wait
  freshboot run m_abc123 -- uname -a`,
		Version:           version.Version,
		SilenceUsage:      true,
		SilenceErrors:     true,
		PersistentPreRunE: func(*cobra.Command, []string) error { *started = true; return nil },
	}
	root.PersistentFlags().BoolVar(&a.json, "json", false, "answer with JSON for scripts")
	root.SetFlagErrorFunc(func(_ *cobra.Command, err error) error { return &exitError{exitUsage, err} })
	root.AddGroup(
		&cobra.Group{ID: "test", Title: "Test apps:"},
		&cobra.Group{ID: "machine", Title: "Use machines:"},
		&cobra.Group{ID: "server", Title: "The server:"},
	)
	groups := map[string][]*cobra.Command{
		"test": {a.testCommand(), a.pushCommand(), a.lsCommand(), a.appsCommand(), a.openCommand(),
			a.closeCommand(), a.shareCommand(), a.resultsCommand()},
		"machine": {a.runCommand(), a.typeCommand(), a.clickCommand(), a.shotCommand(), a.cpCommand(),
			a.logsCommand(), a.changesCommand(), a.netCommand(), a.wipeCommand(), a.mcpCommand()},
		"server": {a.loginCommand(), a.logoutCommand(), a.statusCommand(), a.systemsCommand(), a.hostsCommand()},
	}
	for id, commands := range groups {
		for _, command := range commands {
			command.GroupID = id
			root.AddCommand(command)
		}
	}
	return root, started
}

func exactArgs(n int) cobra.PositionalArgs { return argsBetween(n, n) }

// argsBetween says what is missing with the line that shows how to call it.
func argsBetween(least, most int) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if len(args) < least || most >= 0 && len(args) > most {
			return &exitError{exitUsage, fmt.Errorf("use it like this: %s\nSee freshboot help %s", cmd.UseLine(), cmd.Name())}
		}
		return nil
	}
}
