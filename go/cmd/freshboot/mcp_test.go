package main

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// talk gives the bridge some messages and reads its answers by their id.
func talk(t *testing.T, s *tool, lines ...string) map[string]map[string]any {
	t.Helper()
	s.app.in = strings.NewReader(strings.Join(lines, "\n") + "\n")
	if code := s.app.run(t.Context(), []string{"mcp"}); code != 0 {
		t.Fatalf("exit code %d: %s", code, s.err.String())
	}
	answers := map[string]map[string]any{}
	for line := range strings.Lines(s.out.String()) {
		var one map[string]any
		if err := json.Unmarshal([]byte(line), &one); err != nil {
			t.Fatalf("not a message: %q", line)
		}
		id, _ := json.Marshal(one["id"])
		answers[string(id)] = one
	}
	return answers
}

func textOf(t *testing.T, answer map[string]any) string {
	t.Helper()
	data, err := json.Marshal(answer)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// called reads the message the server got.
func called(t *testing.T, r *http.Request) (message, map[string]any) {
	t.Helper()
	var one message
	if err := json.NewDecoder(r.Body).Decode(&one); err != nil {
		t.Error(err)
	}
	args, _ := one.Params["arguments"].(map[string]any)
	return one, args
}

func result(w http.ResponseWriter, id json.RawMessage, value map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": value})
}

func TestMCPPassesMessagesOn(t *testing.T) {
	s := serve(t, map[string]http.HandlerFunc{
		"POST /mcp": func(w http.ResponseWriter, r *http.Request) {
			one, _ := called(t, r)
			if r.Header.Get("Authorization") != "Bearer fbk_secret" || r.Header.Get("X-Freshboot-Bridge") != "1" {
				t.Error("the key or the bridge header is missing")
			}
			switch one.Method {
			case "initialize":
				result(w, one.ID, map[string]any{"protocolVersion": "2025-11-25"})
			case "notifications/initialized":
				w.WriteHeader(http.StatusAccepted)
			case "tools/list":
				if got := r.Header.Get("MCP-Protocol-Version"); got != "2025-11-25" {
					t.Errorf("version header %q", got)
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n\n")
			case "tools/call":
				if r.Header.Get("MCP-Protocol-Version") != "2026-07-28" ||
					r.Header.Get("Mcp-Method") != "tools/call" || r.Header.Get("Mcp-Name") != "list_systems" {
					t.Errorf("headers %v", r.Header)
				}
				result(w, one.ID, map[string]any{"content": []any{}})
			}
		},
	})
	tool := newTool(t, s.URL)
	answers := talk(t, tool,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_systems","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}`,
		`not json`,
	)
	for _, id := range []string{"1", "2", "3", "null"} {
		if answers[id] == nil {
			t.Errorf("no answer with id %s: %s", id, tool.out.String())
		}
	}
	if len(answers) != 4 {
		t.Errorf("answers %s", tool.out.String())
	}
}

func TestMCPSaysWhatTheServerSaid(t *testing.T) {
	s := serve(t, map[string]http.HandlerFunc{
		"POST /mcp": answer(http.StatusUnauthorized, map[string]any{"error": map[string]string{"code": "unauthorized", "message": "Sign in first"}}),
	})
	answers := talk(t, newTool(t, s.URL), `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	if got := textOf(t, answers["1"]); !strings.Contains(got, "did not take the key") || strings.Contains(got, "fbk_") {
		t.Error(got)
	}
}

func TestMCPSendsLocalFiles(t *testing.T) {
	dir := t.TempDir()
	app := filepath.Join(dir, "hello.deb")
	secret := filepath.Join(dir, ".secret", "key")
	for _, path := range []string{app, secret} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("content"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var sent []map[string]any
	s := serve(t, map[string]http.HandlerFunc{
		"POST /api/v1/uploads": answer(http.StatusOK, map[string]string{"id": "f_1"}),
		"POST /api/v1/app-uploads": answer(http.StatusOK, map[string]any{
			"id": "u_1", "offset": 7, "chunkSize": 100,
		}),
		"POST /mcp": func(w http.ResponseWriter, r *http.Request) {
			one, args := called(t, r)
			sent = append(sent, args)
			result(w, one.ID, map[string]any{"content": []any{}})
		},
	})
	call := func(id int, name string, args map[string]any) map[string]any {
		data, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": id, "method": "tools/call",
			"params": map[string]any{"name": name, "arguments": args},
		})
		if err != nil {
			t.Fatal(err)
		}
		return talk(t, newTool(t, s.URL), string(data))[string([]byte{byte('0' + id)})]
	}
	call(1, "put_file", map[string]any{"machine": "m_1", "local_file": app})
	call(2, "open_test", map[string]any{"local_file": app})
	for id, path := range map[int]string{3: secret, 4: filepath.Join(dir, "gone")} {
		if got := textOf(t, call(id, "put_file", map[string]any{"local_file": path})); !strings.Contains(got, `"isError":true`) {
			t.Errorf("%s was sent: %s", path, got)
		}
	}
	if len(sent) != 2 || sent[0]["file"] != "f_1" || sent[0]["local_file"] != nil || sent[1]["upload"] != "u_1" {
		t.Errorf("the server got %v", sent)
	}
}

func TestMCPSavesAFileAndNeverReplacesOne(t *testing.T) {
	s := serve(t, map[string]http.HandlerFunc{
		"POST /mcp": func(w http.ResponseWriter, r *http.Request) {
			one, args := called(t, r)
			if args["whole"] != true || args["save_to"] != nil {
				t.Errorf("the server got %v", args)
			}
			result(w, one.ID, map[string]any{"content": []any{map[string]any{
				"type": "resource",
				"resource": map[string]string{
					"uri": "freshboot://file", "blob": base64.StdEncoding.EncodeToString([]byte("from a machine")),
				},
			}}})
		},
	})
	target := filepath.Join(t.TempDir(), "report.txt")
	quoted, err := json.Marshal(target)
	if err != nil {
		t.Fatal(err)
	}
	line := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_file","arguments":{"save_to":` + string(quoted) + `}}}`
	if got := textOf(t, talk(t, newTool(t, s.URL), line)["1"]); !strings.Contains(got, "Saved 14 bytes") {
		t.Error(got)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "from a machine" {
		t.Fatal(string(data), err)
	}
	if got := textOf(t, talk(t, newTool(t, s.URL), line)["1"]); !strings.Contains(got, "there already") {
		t.Error(got)
	}
}
