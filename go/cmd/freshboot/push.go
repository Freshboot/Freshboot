package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

type build struct {
	ID      string  `json:"id"`
	Number  int     `json:"number"`
	Version *string `json:"version"`
	State   string  `json:"state"`
	App     struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"app"`
	Error *struct {
		Message string   `json:"message"`
		Details []string `json:"details"`
	} `json:"error"`
	Progress *struct {
		Done  int64  `json:"done"`
		Total *int64 `json:"total"`
	} `json:"progress"`
	CI *struct {
		PullRequest *int `json:"pullRequest"`
	} `json:"ci"`
	raw json.RawMessage
}

// ofPullRequest says if a CI job made it to try out a change.
func (b *build) ofPullRequest() bool {
	return b.CI != nil && b.CI.PullRequest != nil
}

func (b *build) UnmarshalJSON(data []byte) error {
	type plain build
	b.raw = append(b.raw[:0], data...)
	return json.Unmarshal(data, (*plain)(b))
}

// adding says what to make a build from, and whose it is.
type adding struct {
	app, version string
	private, web bool
	ci           ciRun
}

// ciRun is what a CI job says about the run that made the files.
type ciRun struct {
	repo, branch, commit, author, backLink string
	pullRequest                            int
}

func (r ciRun) given() bool { return r != ciRun{} }

func (r ciRun) check() error {
	switch {
	case !r.given():
		return nil
	case r.repo == "":
		return usage("say with --repo which repository this is, like group/app")
	case r.pullRequest < 0:
		return usage("--pull-request is the number of the pull or merge request")
	}
	return nil
}

func (r ciRun) body() map[string]any {
	body := map[string]any{"repo": r.repo}
	if r.pullRequest > 0 {
		body["pullRequest"] = r.pullRequest
	}
	for name, value := range map[string]string{
		"branch": r.branch, "commit": r.commit, "author": r.author, "url": r.backLink,
	} {
		if value != "" {
			body[name] = value
		}
	}
	return body
}

// flags adds the flags that say where a new build came from.
func (r *ciRun) flags(flags *pflag.FlagSet) {
	flags.StringVar(&r.repo, "repo", "", "in CI: the repository the build is from, like group/app")
	flags.IntVar(&r.pullRequest, "pull-request", 0, "in CI: the pull or merge request, only its newest build is kept")
	flags.StringVar(&r.branch, "branch", "", "in CI: the branch")
	flags.StringVar(&r.commit, "commit", "", "in CI: the commit, as hex")
	flags.StringVar(&r.author, "author", "", "in CI: who wrote the change")
	flags.StringVar(&r.backLink, "back-link", "", "in CI: the address of the pull request or the run")
}

func (o adding) fields(into map[string]any) map[string]any {
	if o.app != "" {
		into["name"] = o.app
	}
	if o.version != "" {
		into["version"] = o.version
	}
	if o.private {
		into["private"] = true
	}
	if o.ci.given() {
		into["ci"] = o.ci.body()
	}
	return into
}

func isLink(text string) bool {
	return strings.HasPrefix(text, "http://") || strings.HasPrefix(text, "https://")
}

// addBuild makes a build from files or from one link, and waits until the
// server has it.
func (a *app) addBuild(ctx context.Context, c *client, sources []string, o adding) (*build, error) {
	if err := o.ci.check(); err != nil {
		return nil, err
	}
	input := map[string]any{}
	if len(sources) == 1 && isLink(sources[0]) {
		input["link"] = sources[0]
		if o.web {
			input["as"] = "web"
		}
	} else {
		if o.web {
			return nil, usage("--web is for the address of a website, like https://example.com")
		}
		// All of them before the first byte goes, so a typo costs no time.
		files := make([]os.FileInfo, len(sources))
		for i, path := range sources {
			info, err := os.Stat(path)
			if err != nil || !info.Mode().IsRegular() {
				return nil, usage("there is no file %s. A link starts with https://", path)
			}
			files[i] = info
		}
		var uploads []string
		for i, path := range sources {
			id, err := a.upload(ctx, c, path, files[i].Size())
			if err != nil {
				return nil, err
			}
			uploads = append(uploads, id)
		}
		input["uploads"] = uploads
	}
	made := &build{}
	if err := c.post(ctx, "/api/v1/builds", o.fields(input), made); err != nil {
		return nil, err
	}
	for said := -1; made.State == "fetching"; {
		if p := made.Progress; p != nil && p.Total != nil && *p.Total > 0 {
			if percent := int(p.Done * 100 / *p.Total); percent/10 > said/10 || said < 0 {
				said = percent
				a.errorf("The server is downloading it, %d%%\n", percent)
			}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
		if err := c.get(ctx, "/api/v1/builds/"+url.PathEscape(made.ID), nil, made); err != nil {
			return nil, err
		}
	}
	if made.State == "failed" {
		message := "the server could not take it"
		if made.Error != nil {
			message = strings.Join(append([]string{made.Error.Message}, made.Error.Details...), "\n  ")
		}
		return nil, errors.New(message)
	}
	return made, nil
}

// upload sends a file in pieces and goes on where it was after a broken line.
func (a *app) upload(ctx context.Context, c *client, path string, size int64) (string, error) {
	name := filepath.Base(path)
	var state struct {
		ID        string `json:"id"`
		Offset    int64  `json:"offset"`
		ChunkSize int64  `json:"chunkSize"`
	}
	if err := c.post(ctx, "/api/v1/app-uploads", map[string]any{"name": name, "size": size}, &state); err != nil {
		return "", err
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = file.Close() }()
	a.errorf("Uploading %s, %s\n", clean(name), sizeOf(size))
	route := "/api/v1/app-uploads/" + url.PathEscape(state.ID)
	failures, said := 0, time.Now()
	for state.Offset < size {
		piece := min(size-state.Offset, state.ChunkSize)
		if piece <= 0 {
			return "", errors.New("the server asked for pieces of no size")
		}
		_, err := c.do(ctx, request{
			method: http.MethodPut, path: route,
			query: url.Values{"offset": {strconv.FormatInt(state.Offset, 10)}},
			raw:   io.NewSectionReader(file, state.Offset, piece), length: piece,
		}, &state)
		if err == nil {
			failures = 0
			if a.outTTY && time.Since(said) > 2*time.Second {
				said = time.Now()
				a.errorf("  %d%%\n", state.Offset*100/size)
			}
			continue
		}
		var api *apiError
		if errors.As(err, &api) && api.Status < 500 && api.Status != http.StatusConflict {
			return "", err
		}
		if failures++; failures > 3 || ctx.Err() != nil {
			return "", err
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(time.Duration(failures) * time.Second):
		}
		// Ask where it is, what arrived may differ from what was answered.
		if err := c.get(ctx, route, nil, &state); err != nil {
			return "", err
		}
	}
	return state.ID, nil
}

func (a *app) pushCommand() *cobra.Command {
	var o adding
	command := &cobra.Command{
		Use:   "push <file or link>...",
		Short: "Add a build of your app",
		Long: `Add a build of your app. Give the files of it, like the Windows installer and
the Linux package of one version, or one link to a file, a release or a
repository. The server reads which app and version it is.`,
		Example: `  freshboot push hello_1.4.0_amd64.deb
  freshboot push hello.exe hello.deb --app Hello --version 1.4.0
  freshboot push https://github.com/example/hello
  freshboot push https://hello.example.com --web`,
		Args: argsBetween(1, -1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c, err := a.client()
			if err != nil {
				return err
			}
			made, err := a.addBuild(cmd.Context(), c, args, o)
			if err != nil {
				return err
			}
			if a.json {
				return a.printJSON(made.raw)
			}
			a.printf("%s %s is in, build %s\n", clean(made.App.Name), clean(versionOf(made.Number, made.Version)), made.ID)
			return nil
		},
	}
	command.Flags().StringVar(&o.app, "app", "", "add it to your app of this name, or make one")
	command.Flags().StringVar(&o.version, "version", "", "the version, when the file does not say it")
	command.Flags().BoolVar(&o.private, "private", false, "only you and admins can see a new app")
	command.Flags().BoolVar(&o.web, "web", false, "the link is a website to open, not a download")
	o.ci.flags(command.Flags())
	return command
}

// findBuild makes a build from what somebody wants to test: a build, a file, a
// link or the name of an app.
func (a *app) findBuild(ctx context.Context, c *client, target string, o adding) (*build, error) {
	fresh := isLink(target)
	if info, err := os.Stat(target); err == nil && info.Mode().IsRegular() {
		fresh = true
	}
	if o.ci.given() && (!fresh || strings.HasPrefix(target, "b_")) {
		return nil, usage("--repo and --pull-request say where a new file or link came from")
	}
	if strings.HasPrefix(target, "b_") {
		found := &build{}
		return found, c.get(ctx, "/api/v1/builds/"+url.PathEscape(target), nil, found)
	}
	if fresh {
		return a.addBuild(ctx, c, []string{target}, o)
	}
	if o.web {
		return nil, usage("--web is for the address of a website, like https://example.com")
	}
	apps, err := list[appItem](ctx, c, "/api/v1/apps", url.Values{"q": {target}}, everything)
	if err != nil {
		return nil, err
	}
	var matches []appItem
	for _, one := range apps {
		if one.ID == target || strings.EqualFold(one.Name, target) {
			matches = append(matches, one)
		}
	}
	if strings.HasPrefix(target, "a_") && len(matches) == 0 {
		matches = []appItem{{ID: target, Name: target}}
	}
	switch {
	case len(matches) == 0:
		return nil, fmt.Errorf("there is no file and no app called %q. See freshboot apps", target)
	case len(matches) > 1:
		ids := make([]string, len(matches))
		for i, one := range matches {
			ids[i] = one.ID
		}
		return nil, fmt.Errorf("several apps are called %q, give one of %s", target, strings.Join(ids, ", "))
	}
	builds, err := list[*build](ctx, c, "/api/v1/apps/"+url.PathEscape(matches[0].ID)+"/builds", nil, everything)
	if err != nil {
		return nil, err
	}
	// What a pull request tries out is only taken when its version is asked for,
	// or when there is nothing else.
	var tried *build
	for _, one := range builds {
		if one.State != "ready" || o.version != "" && (one.Version == nil || *one.Version != o.version) {
			continue
		}
		if o.version != "" || !one.ofPullRequest() {
			return one, nil
		}
		if tried == nil {
			tried = one
		}
	}
	if tried != nil {
		return tried, nil
	}
	if o.version != "" {
		return nil, fmt.Errorf("%s has no build with version %s", matches[0].Name, o.version)
	}
	return nil, fmt.Errorf("%s has no build that is ready", matches[0].Name)
}
