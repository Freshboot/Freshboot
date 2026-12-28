package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/spf13/cobra"

	"github.com/Freshboot/Freshboot/go/internal/version"
)

// message is one JSON-RPC message of the Model Context Protocol.
type message struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  map[string]any  `json:"params,omitempty"`
}

// bridge passes messages between an agent on standard input and output and the
// /mcp of a server. It also sends and saves local files, which the server can't.
type bridge struct {
	app *app
	c   *client

	mu sync.Mutex
	// protocol is the version that initialize settled on.
	protocol string
	running  map[string]context.CancelFunc
}

func (a *app) mcpCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "mcp",
		Short: "Let an AI agent on this computer use Freshboot",
		Long: `Let an AI agent on this computer use Freshboot through the Model Context
Protocol, with your saved login or FRESHBOOT_URL and FRESHBOOT_TOKEN. Your agent
starts it, you don't. It can also send app files from this computer and save
files from machines here.`,
		Example: `  claude mcp add freshboot -- freshboot mcp`,
		Args:    argsBetween(0, 0),
		RunE: func(cmd *cobra.Command, _ []string) error {
			c, err := a.client()
			if err != nil {
				return err
			}
			b := &bridge{app: a, c: c, running: map[string]context.CancelFunc{}}
			return b.run(cmd.Context(), a.in)
		},
	}
}

func (b *bridge) run(ctx context.Context, in io.Reader) error {
	ctx, stop := context.WithCancel(ctx)
	var working sync.WaitGroup
	defer func() {
		stop()
		working.Wait()
	}()
	lines := make(chan []byte)
	var broken error
	go func() {
		defer close(lines)
		reader := bufio.NewReader(in)
		for {
			line, err := reader.ReadBytes('\n')
			if len(bytes.TrimSpace(line)) > 0 {
				select {
				case lines <- line:
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					broken = err
				}
				return
			}
		}
	}()
	// The agent closes the input to end us, what runs by then still answers.
	var answering sync.WaitGroup
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case line, open := <-lines:
			if !open {
				answering.Wait()
				return broken
			}
			var one message
			if err := json.Unmarshal(line, &one); err != nil {
				b.fail(nil, -32700, "That is not a JSON-RPC message")
				continue
			}
			if one.Method == "notifications/cancelled" {
				b.cancel(one.Params["requestId"])
				continue
			}
			// A notification goes before what follows it.
			if one.ID == nil {
				b.pass(ctx, one, line)
				continue
			}
			call, done := context.WithCancel(ctx)
			b.mu.Lock()
			b.running[string(one.ID)] = done
			b.mu.Unlock()
			finish := func() {
				b.mu.Lock()
				delete(b.running, string(one.ID))
				b.mu.Unlock()
				done()
			}
			// Everything after it needs what it says.
			if one.Method == "initialize" {
				b.pass(call, one, line)
				finish()
				continue
			}
			working.Add(1)
			answering.Add(1)
			go func() {
				defer working.Done()
				defer answering.Done()
				defer finish()
				b.pass(call, one, line)
			}()
		}
	}
}

func (b *bridge) cancel(id any) {
	key, err := json.Marshal(id)
	if err != nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if stop := b.running[string(key)]; stop != nil {
		stop()
	}
}

// write sends one message to the agent, on one line.
func (b *bridge) write(data []byte) {
	var line bytes.Buffer
	if err := json.Compact(&line, data); err != nil {
		return
	}
	line.WriteByte('\n')
	b.mu.Lock()
	defer b.mu.Unlock()
	_, _ = b.app.out.Write(line.Bytes())
}

func (b *bridge) fail(id json.RawMessage, code int, text string) {
	if id == nil {
		id = json.RawMessage("null")
	}
	data, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": text},
	})
	if err == nil {
		b.write(data)
	}
}

// pass sends one message to the server and writes what comes back.
func (b *bridge) pass(ctx context.Context, one message, line []byte) {
	save, line, err := b.localFiles(ctx, one, line)
	if err == nil {
		err = b.send(ctx, one, line, save)
	}
	// Nobody waits for the answer of what was cancelled.
	if err == nil || ctx.Err() != nil {
		return
	}
	if one.ID == nil {
		b.app.errorf("%v\n", err)
		return
	}
	var local *localError
	if errors.As(err, &local) {
		b.toolError(one.ID, local.Error())
		return
	}
	b.fail(one.ID, -32603, err.Error())
}

// localError is about a file on this computer, the agent can do better.
type localError struct{ text string }

func (e *localError) Error() string { return e.text }

func (b *bridge) toolError(id json.RawMessage, text string) {
	data, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id,
		"result": map[string]any{
			"resultType": "complete", "isError": true,
			"content": []any{map[string]string{"type": "text", "text": text}},
		},
	})
	if err == nil {
		b.write(data)
	}
}

// sendable is a file an agent may send. Hidden ones often hold secrets, and a
// machine may have asked the agent for them.
func sendable(path string) (os.FileInfo, string, error) {
	full, err := filepath.Abs(path)
	if err == nil {
		full, err = filepath.EvalSymlinks(full)
	}
	if err != nil {
		return nil, "", &localError{"There is no file " + path}
	}
	for part := range strings.SplitSeq(filepath.ToSlash(full), "/") {
		if strings.HasPrefix(part, ".") {
			return nil, "", &localError{"Hidden files and what is in hidden folders are not sent. Copy the file somewhere else first"}
		}
	}
	info, err := os.Stat(full)
	if err != nil || !info.Mode().IsRegular() {
		return nil, "", &localError{"There is no file " + path}
	}
	return info, full, nil
}

// localFiles uploads the local file a tool call names and puts the id of the
// upload in its place. It gives the path to save the answer to.
func (b *bridge) localFiles(ctx context.Context, one message, line []byte) (string, []byte, error) {
	if one.Method != "tools/call" {
		return "", line, nil
	}
	name, _ := one.Params["name"].(string)
	args, _ := one.Params["arguments"].(map[string]any)
	save := ""
	switch path, _ := args["local_file"].(string); {
	case path != "" && name == "open_test":
		info, full, err := sendable(path)
		if err != nil {
			return "", nil, err
		}
		id, err := b.app.upload(ctx, b.c, full, info.Size())
		if err != nil {
			return "", nil, &localError{err.Error()}
		}
		delete(args, "local_file")
		args["upload"] = id
	case path != "" && name == "put_file":
		info, full, err := sendable(path)
		if err != nil {
			return "", nil, err
		}
		id, err := b.sendFile(ctx, full, info.Size())
		if err != nil {
			return "", nil, &localError{err.Error()}
		}
		delete(args, "local_file")
		args["file"] = id
	default:
		save, _ = args["save_to"].(string)
		if save == "" || name != "get_file" {
			return "", line, nil
		}
		// Better to say so before the server reads the file.
		if _, err := os.Lstat(save); !errors.Is(err, fs.ErrNotExist) {
			return "", nil, &localError{save + " is there already, give a new path"}
		}
		delete(args, "save_to")
		args["whole"] = true
	}
	changed, err := json.Marshal(one)
	return save, changed, err
}

// sendFile uploads a file for a machine.
func (b *bridge) sendFile(ctx context.Context, path string, size int64) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = file.Close() }()
	var upload struct {
		ID string `json:"id"`
	}
	_, err = b.c.do(ctx, request{
		method: http.MethodPost, path: "/api/v1/uploads",
		query: url.Values{"name": {filepath.Base(path)}}, raw: file, length: size,
	}, &upload)
	return upload.ID, err
}

// headers are what the streamable HTTP transport wants with a message.
func (b *bridge) headers(one message) http.Header {
	header := http.Header{}
	header.Set("Content-Type", "application/json")
	header.Set("Accept", "application/json, text/event-stream")
	header.Set("Authorization", "Bearer "+b.c.token)
	header.Set("User-Agent", "freshboot-cli/"+version.Version)
	header.Set("X-Freshboot-Bridge", "1")
	meta, _ := one.Params["_meta"].(map[string]any)
	// Since 2026-07-28 each request says its version and repeats its method.
	if revision, ok := meta["io.modelcontextprotocol/protocolVersion"].(string); ok {
		header.Set("MCP-Protocol-Version", revision)
		header.Set("Mcp-Method", one.Method)
		if name, ok := one.Params["name"].(string); ok && one.Method == "tools/call" {
			header.Set("Mcp-Name", name)
		}
		return header
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.protocol != "" && one.Method != "initialize" {
		header.Set("MCP-Protocol-Version", b.protocol)
	}
	return header
}

func (b *bridge) send(ctx context.Context, one message, line []byte, save string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.c.server+"/mcp", bytes.NewReader(line))
	if err != nil {
		return err
	}
	req.Header = b.headers(one)
	res, err := b.c.http.Do(req) //nolint:gosec // The server is the one the person named.
	if err != nil {
		return &reachError{b.c.server, err}
	}
	defer func() { _ = res.Body.Close() }()
	b.c.compare(res.Header.Get("X-Freshboot-Version"))
	if res.StatusCode == http.StatusAccepted || res.StatusCode == http.StatusNoContent {
		return nil
	}
	kind, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if kind == "text/event-stream" {
		return b.events(one, res.Body, save)
	}
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	var answer struct {
		JSONRPC string `json:"jsonrpc"`
		Error   struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(data, &answer)
	if answer.JSONRPC == "" {
		if answer.Error.Message == "" {
			answer.Error.Message = "it answered " + res.Status
		}
		problem := &apiError{Status: res.StatusCode, Message: answer.Error.Message, server: b.c.server}
		return problem
	}
	b.answer(one, data, save)
	return nil
}

// events passes on a stream of messages.
func (b *bridge) events(one message, body io.Reader, save string) error {
	reader := bufio.NewReader(body)
	var data []byte
	for {
		line, err := reader.ReadBytes('\n')
		text := bytes.TrimRight(line, "\r\n")
		if part, ok := bytes.CutPrefix(text, []byte("data:")); ok {
			data = append(data, bytes.TrimPrefix(part, []byte(" "))...)
		} else if len(text) == 0 && len(data) > 0 {
			b.answer(one, data, save)
			data = data[:0]
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// answer writes a message of the server, after it looked at what it needs.
func (b *bridge) answer(one message, data []byte, save string) {
	if one.Method == "initialize" {
		var result struct {
			Result struct {
				ProtocolVersion string `json:"protocolVersion"`
			} `json:"result"`
		}
		if json.Unmarshal(data, &result) == nil && result.Result.ProtocolVersion != "" {
			b.mu.Lock()
			b.protocol = result.Result.ProtocolVersion
			b.mu.Unlock()
		}
	}
	if save != "" {
		data = saved(data, save)
	}
	b.write(data)
}

// saved writes the file that is in an answer and says so in its place. It never
// replaces a file, a machine may have talked the agent into the path.
func saved(data []byte, path string) []byte {
	var answer struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  map[string]any  `json:"result"`
	}
	if json.Unmarshal(data, &answer) != nil {
		return data
	}
	content, _ := answer.Result["content"].([]any)
	for i, block := range content {
		one, _ := block.(map[string]any)
		resource, _ := one["resource"].(map[string]any)
		blob, ok := resource["blob"].(string)
		if !ok {
			continue
		}
		text, err := writeNew(path, blob)
		if err != nil {
			text = fmt.Sprintf("Could not save it: %v", err)
			answer.Result["isError"] = true
		}
		content[i] = map[string]string{"type": "text", "text": text}
	}
	changed, err := json.Marshal(answer)
	if err != nil {
		return data
	}
	return changed
}

func writeNew(path, blob string) (string, error) {
	data, err := base64.StdEncoding.DecodeString(blob)
	if err != nil {
		return "", err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644) //nolint:gosec // The agent names it, and nothing is replaced.
	if err != nil {
		return "", err
	}
	_, err = file.Write(data)
	if err := errors.Join(err, file.Close()); err != nil {
		return "", err
	}
	full, err := filepath.Abs(path)
	if err != nil {
		full = path
	}
	return fmt.Sprintf("Saved %d bytes to %s", len(data), full), nil
}
