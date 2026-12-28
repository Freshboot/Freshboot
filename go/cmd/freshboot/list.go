package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

// listed reads a list and prints it, as JSON the way the server sent it.
func listed[T any](a *app, cmd *cobra.Command, path string, query url.Values, limit int, head []string, row func(T) []string, empty string) error {
	c, err := a.client()
	if err != nil {
		return err
	}
	raw, err := list[json.RawMessage](cmd.Context(), c, path, query, limit)
	if err != nil {
		return err
	}
	if a.json {
		return a.printJSON(raw)
	}
	rows := make([][]string, len(raw))
	for i, one := range raw {
		var item T
		if err := json.Unmarshal(one, &item); err != nil {
			return err
		}
		rows[i] = row(item)
	}
	if len(rows) == 0 {
		a.errorf("%s\n", empty)
		return nil
	}
	a.table(head, rows)
	return nil
}

// everything is more than any server has of hosts, systems or apps.
const everything = 100_000

func (a *app) systemsCommand() *cobra.Command {
	type system struct {
		ID        string `json:"id"`
		Name      string `json:"name"`
		Available bool   `json:"available"`
		Hosts     []struct {
			State string `json:"state"`
		} `json:"hosts"`
	}
	return &cobra.Command{
		Use:     "systems",
		Short:   "List the systems you can open",
		Example: "  freshboot systems\n  freshboot systems --json",
		Args:    exactArgs(0),
		RunE: func(cmd *cobra.Command, _ []string) error {
			return listed(a, cmd, "/api/v1/systems", nil, everything, []string{"SYSTEM", "NAME", "STATE"}, func(s system) []string {
				state := "not built"
				for _, host := range s.Hosts {
					if host.State != "not_built" {
						state = host.State
					}
				}
				if s.Available {
					state = "ready"
				}
				return []string{s.ID, s.Name, strings.ReplaceAll(state, "_", " ")}
			}, "There are no systems. Is a host connected? See freshboot hosts")
		},
	}
}

func (a *app) hostsCommand() *cobra.Command {
	type host struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		State   string `json:"state"`
		Enabled bool   `json:"enabled"`
		Facts   *struct {
			Version string `json:"version"`
			Arch    string `json:"arch"`
		} `json:"facts"`
		Health *struct {
			Machines int `json:"machines"`
		} `json:"health"`
	}
	return &cobra.Command{
		Use:     "hosts",
		Short:   "List the servers that run machines",
		Example: "  freshboot hosts",
		Args:    exactArgs(0),
		RunE: func(cmd *cobra.Command, _ []string) error {
			return listed(a, cmd, "/api/v1/hosts", nil, everything, []string{"ID", "NAME", "STATE", "MACHINES", "VERSION"}, func(h host) []string {
				state, machines, facts := strings.ReplaceAll(h.State, "_", " "), "", ""
				if !h.Enabled {
					state += ", off"
				}
				if h.Health != nil && h.State == "connected" {
					machines = strconv.Itoa(h.Health.Machines)
				}
				if h.Facts != nil {
					facts = h.Facts.Version + " " + h.Facts.Arch
				}
				return []string{h.ID, h.Name, state, machines, facts}
			}, "There are no hosts")
		},
	}
}

type appItem struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Builds int    `json:"builds"`
	Newest *struct {
		ID      string  `json:"id"`
		Number  int     `json:"number"`
		Version *string `json:"version"`
	} `json:"newest"`
}

func versionOf(number int, version *string) string {
	if version != nil && *version != "" {
		return *version
	}
	return "#" + strconv.Itoa(number)
}

func (a *app) appsCommand() *cobra.Command {
	return &cobra.Command{
		Use:     "apps",
		Short:   "List your apps",
		Example: "  freshboot apps",
		Args:    exactArgs(0),
		RunE: func(cmd *cobra.Command, _ []string) error {
			return listed(a, cmd, "/api/v1/apps", nil, everything, []string{"APP", "NEWEST", "BUILD", "BUILDS"}, func(one appItem) []string {
				newest, build := "", ""
				if one.Newest != nil {
					newest, build = versionOf(one.Newest.Number, one.Newest.Version), one.Newest.ID
				}
				return []string{one.Name, newest, build, strconv.Itoa(one.Builds)}
			}, "There are no apps yet. Add one with freshboot push <file or link>")
		},
	}
}

func (a *app) lsCommand() *cobra.Command {
	var all bool
	var limit int
	command := &cobra.Command{
		Use:     "ls",
		Short:   "List tests and their machines",
		Example: "  freshboot ls\n  freshboot ls --all --limit 100",
		Args:    exactArgs(0),
		RunE: func(cmd *cobra.Command, _ []string) error {
			if limit < 1 {
				return usage("--limit is at least 1")
			}
			query, empty := url.Values{"open": {"true"}}, "Nothing is open. See older tests with freshboot ls --all"
			if all {
				query, empty = nil, "There are no tests yet"
			}
			return listed(a, cmd, "/api/v1/tests", query, limit, []string{"TEST", "NAME", "STATE", "CREATED", "MACHINES"}, func(t test) []string {
				machines := make([]string, len(t.Machines))
				for i, m := range t.Machines {
					machines[i] = fmt.Sprintf("%s %s %s", m.ID, m.System.ID, strings.ReplaceAll(m.State.State, "_", " "))
				}
				return []string{t.ID, t.Name, t.State, when(t.CreatedAt), strings.Join(machines, ", ")}
			}, empty)
		},
	}
	command.Flags().BoolVar(&all, "all", false, "also tests that are over")
	command.Flags().IntVar(&limit, "limit", 50, "how many at most, newest first")
	return command
}

func (a *app) openCommand() *cobra.Command {
	var only bool
	command := &cobra.Command{
		Use:     "open <test or machine>",
		Short:   "Open the page of a test in the browser",
		Example: "  freshboot open t_abc123\n  freshboot open m_abc123 --print",
		Args:    exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := a.client()
			if err != nil {
				return err
			}
			id := args[0]
			if strings.HasPrefix(id, "m_") {
				m, err := c.machine(cmd.Context(), id)
				if err != nil {
					return err
				}
				id = m.Test
			} else if err := c.get(cmd.Context(), "/api/v1/tests/"+url.PathEscape(id), nil, nil); err != nil {
				return err
			}
			page := c.testPage(id)
			if a.json {
				return a.printJSON(map[string]string{"url": page})
			}
			a.printf("%s\n", page)
			if !only && a.outTTY {
				_ = a.openBrowser(page)
			}
			return nil
		},
	}
	command.Flags().BoolVar(&only, "print", false, "only print the address")
	return command
}

func (c *client) testPage(id string) string { return c.server + "/tests/" + url.PathEscape(id) }
