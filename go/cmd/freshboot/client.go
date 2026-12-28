package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/version"
)

type client struct {
	app    *app
	server string
	token  string
	http   *http.Client
	warned sync.Once
}

// apiError is a no from the server.
type apiError struct {
	Status        int
	Code, Message string
	Details       []string
	server        string
}

func (e *apiError) Error() string {
	message := e.Message
	if len(e.Details) > 0 {
		message += "\n  " + strings.Join(e.Details, "\n  ")
	}
	switch {
	case e.Status == http.StatusUnauthorized:
		return fmt.Sprintf("%s did not take the key. Run freshboot login %s, or set FRESHBOOT_TOKEN to a key from Settings", e.server, e.server)
	case e.Status == http.StatusTooManyRequests:
		return "too many requests, try again in a minute"
	case e.Status >= 500:
		return fmt.Sprintf("the server had a problem: %s. Its log says more", message)
	}
	return message
}

// reachError means the server could not be asked at all.
type reachError struct {
	server string
	err    error
}

func (e *reachError) Error() string {
	return fmt.Sprintf("could not reach %s: %v. Check the address and that the server runs", e.server, e.err)
}

func (e *reachError) Unwrap() error { return e.err }

func (a *app) newClient(server, token string) *client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// A long poll answers after two minutes at the latest.
	transport.ResponseHeaderTimeout = 3 * time.Minute
	// The server closes an idle connection after 5 seconds. Sending on one just
	// as it goes away fails, so this side gives it up first.
	transport.IdleConnTimeout = 4 * time.Second
	c := &client{app: a, server: server, token: token, http: &http.Client{
		Transport: transport,
		// Following would take the key somewhere nobody typed.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	if address, err := url.Parse(server); err == nil && address.Scheme == "http" && !local(address.Host) {
		a.errorf("Warning: %s is plain HTTP, the key crosses the network unprotected.\n", server)
	}
	return c
}

// request is what goes to the server.
type request struct {
	method, path string
	query        url.Values
	header       http.Header
	// body is sent as JSON, raw as it is.
	body   any
	raw    io.Reader
	length int64
}

// send gives the answer of a request that went well. The caller closes it.
func (c *client) send(ctx context.Context, r request) (*http.Response, error) {
	address := c.server + r.path
	if len(r.query) > 0 {
		address += "?" + r.query.Encode()
	}
	body := r.raw
	if r.body != nil {
		data, err := json.Marshal(r.body)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, r.method, address, body)
	if err != nil {
		return nil, err
	}
	for name, values := range r.header {
		req.Header[name] = values
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	req.Header.Set("User-Agent", "freshboot-cli/"+version.Version)
	if r.body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if r.raw != nil {
		req.Header.Set("Content-Type", "application/octet-stream")
		req.ContentLength = r.length
	}
	res, err := c.http.Do(req) //nolint:gosec // The server is the one the person named.
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var wrapped *url.Error
		if errors.As(err, &wrapped) {
			err = wrapped.Err
		}
		return nil, &reachError{c.server, err}
	}
	c.compare(res.Header.Get("X-Freshboot-Version"))
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return res, nil
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode < 400 {
		return nil, fmt.Errorf("%s sends everyone on to %s. Use that address", c.server, clean(res.Header.Get("Location")))
	}
	var answer struct {
		Error struct {
			Code    string   `json:"code"`
			Message string   `json:"message"`
			Details []string `json:"details"`
		} `json:"error"`
	}
	problem := &apiError{Status: res.StatusCode, server: c.server}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&answer); err == nil && answer.Error.Message != "" {
		problem.Code, problem.Message, problem.Details = answer.Error.Code, answer.Error.Message, answer.Error.Details
	} else {
		problem.Message = fmt.Sprintf("%s answered %s. Is this the address of Freshboot?", c.server, res.Status)
	}
	return nil, problem
}

// compare warns once when tool and server are of different releases.
func (c *client) compare(server string) {
	release := func(version string) string {
		parts := strings.SplitN(version, ".", 3)
		if len(parts) < 3 {
			return ""
		}
		return parts[0] + "." + parts[1]
	}
	ours, theirs := release(version.Version), release(server)
	if ours == "" || theirs == "" || ours == theirs {
		return
	}
	c.warned.Do(func() {
		c.app.errorf("Warning: this tool is %s and the server is %s. Get the matching one from %s/downloads\n",
			version.Version, clean(server), c.server)
	})
}

// do sends a request and reads the answer into out, when there is one.
func (c *client) do(ctx context.Context, r request, out any) (int, error) {
	res, err := c.send(ctx, r)
	if err != nil {
		return 0, err
	}
	defer func() { _ = res.Body.Close() }()
	if out == nil || res.StatusCode == http.StatusNoContent {
		_, _ = io.Copy(io.Discard, res.Body)
		return res.StatusCode, nil
	}
	if err := json.NewDecoder(res.Body).Decode(out); err != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		return 0, fmt.Errorf("%s sent an answer that could not be read: %w", c.server, err)
	}
	return res.StatusCode, nil
}

func (c *client) get(ctx context.Context, path string, query url.Values, out any) error {
	_, err := c.do(ctx, request{method: http.MethodGet, path: path, query: query}, out)
	return err
}

func (c *client) post(ctx context.Context, path string, body, out any) error {
	_, err := c.do(ctx, request{method: http.MethodPost, path: path, body: body}, out)
	return err
}

// list reads pages until there are no more, or there are limit items.
func list[T any](ctx context.Context, c *client, path string, query url.Values, limit int) ([]T, error) {
	if query == nil {
		query = url.Values{}
	}
	all := []T{}
	for {
		query.Set("limit", strconv.Itoa(min(limit-len(all), 200)))
		var page struct {
			Items []T     `json:"items"`
			Next  *string `json:"next"`
		}
		if err := c.get(ctx, path, query, &page); err != nil {
			return nil, err
		}
		all = append(all, page.Items...)
		if page.Next == nil || len(all) >= limit {
			return all, nil
		}
		query.Set("cursor", *page.Next)
	}
}
