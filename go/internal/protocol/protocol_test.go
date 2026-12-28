package protocol

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

type shape struct{ params, result any }

// methods has the types of every request.
var methods = map[string]shape{
	"hello":              {HelloParams{}, HelloResult{}},
	"systems.list":       {None{}, SystemsListResult{}},
	"systems.build":      {SystemsBuildParams{}, None{}},
	"systems.cancel":     {SystemParams{}, None{}},
	"systems.delete":     {SystemParams{}, None{}},
	"systems.log":        {SystemsLogParams{}, SystemsLogResult{}},
	"systems.files":      {None{}, SystemsFilesResult{}},
	"machine.open":       {OpenParams{}, None{}},
	"machine.list":       {None{}, MachineListResult{}},
	"machine.wipe":       {MachineParams{}, WipeResult{}},
	"machine.close":      {MachineParams{}, None{}},
	"machine.limits":     {LimitsParams{}, None{}},
	"machine.put_file":   {PutFileParams{}, PutFileResult{}},
	"machine.list_files": {ListFilesParams{}, ListFilesResult{}},
	"machine.install":    {InstallParams{}, InstallResult{}},
	"machine.launch":     {LaunchParams{}, LaunchResult{}},
	"machine.apps":       {MachineParams{}, AppsResult{}},
	"machine.uninstall":  {UninstallParams{}, UninstallResult{}},
	"machine.exec":       {ExecParams{}, ExecResult{}},
	"machine.input":      {InputParams{}, None{}},
	"machine.clipboard":  {ClipboardParams{}, ClipboardResult{}},
	"machine.phone":      {PhoneParams{}, PhoneSettings{}},
	"machine.screenshot": {MachineParams{}, ArtifactResult{}},
	"machine.look":       {LookParams{}, LookResult{}},
	"machine.wait":       {WaitParams{}, WaitResult{}},
	"machine.windows":    {MachineParams{}, WindowsResult{}},
	"machine.elements":   {MachineParams{}, ElementsResult{}},
	"machine.logs":       {LogsParams{}, ArtifactResult{}},
	"machine.record":     {RecordParams{}, None{}},
	"machine.network":    {NetworkParams{}, None{}},
	"machine.changes":    {MachineParams{}, ChangesResult{}},
	"stream.open":        {StreamOpenParams{}, None{}},
	"artifact.list":      {None{}, ArtifactListResult{}},
	"artifact.delete":    {ArtifactParams{}, None{}},
}

var events = []Event{
	SystemsChanged{}, State{}, Progress{}, Connections{}, ClosingSoon{},
	ArtifactReady{}, RecordingStarted{}, ArtifactDropped{}, Health{},
}

type example struct {
	Method    string           `json:"method"`
	Request   jsontext.Value   `json:"request"`
	More      []jsontext.Value `json:"more"`
	Responses []jsontext.Value `json:"responses"`
	Event     string           `json:"event"`
	Events    []jsontext.Value `json:"events"`
}

func readExamples(t *testing.T) map[string]example {
	t.Helper()
	files, err := filepath.Glob("../../../protocol/examples/*.json")
	if err != nil || len(files) == 0 {
		t.Fatalf("no example files: %v", err)
	}
	examples := map[string]example{}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var one example
		if err := json.Unmarshal(data, &one); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		examples[strings.TrimSuffix(filepath.Base(file), ".json")] = one
	}
	return examples
}

// sameAgain reads a JSON text into a new value of the type of sample, writes it
// back and expects the same thing. A field Go does not know fails.
func sameAgain(t *testing.T, name string, text jsontext.Value, sample any) any {
	t.Helper()
	into := reflect.New(reflect.TypeOf(sample))
	if err := json.Unmarshal(text, into.Interface(), json.RejectUnknownMembers(true)); err != nil {
		t.Errorf("%s: %v", name, err)
		return into.Elem().Interface()
	}
	back, err := Encode(into.Interface())
	if err != nil {
		t.Errorf("%s: %v", name, err)
		return into.Elem().Interface()
	}
	var want, got any
	if json.Unmarshal(text, &want) != nil || json.Unmarshal(back, &got) != nil {
		t.Fatalf("%s: not JSON", name)
	}
	if !reflect.DeepEqual(want, got) {
		t.Errorf("%s changed on the way:\nwant %s\n got %s", name, text, back)
	}
	return into.Elem().Interface()
}

func envelope(t *testing.T, name string, text jsontext.Value) Envelope {
	t.Helper()
	return sameAgain(t, name+" envelope", text, Envelope{}).(Envelope)
}

func TestExamplesReadAndWriteTheSame(t *testing.T) {
	examples := readExamples(t)
	for name, types := range methods {
		one, found := examples[name]
		if !found || one.Method != name {
			t.Errorf("no example for %s", name)
			continue
		}
		for _, text := range append(one.More, one.Request) {
			request := envelope(t, name, text)
			sameAgain(t, name+" params", request.Params, types.params)
		}
		for _, text := range one.Responses {
			if response := envelope(t, name, text); response.Error == nil {
				sameAgain(t, name+" result", response.Result, types.result)
			}
		}
	}
	for _, event := range events {
		name := event.EventName()
		if len(examples[name].Events) == 0 {
			t.Errorf("no example for %s", name)
		}
		for _, text := range examples[name].Events {
			value := sameAgain(t, name, envelope(t, name, text).Data, event)
			if state, ok := value.(State); ok {
				if err := state.Check(); err != nil {
					t.Errorf("%s: %v", state.State, err)
				}
			}
		}
	}
	if want := len(methods) + len(events); len(examples) != want {
		t.Errorf("%d example files for %d messages", len(examples), want)
	}
}

func TestUnknownFieldsAreIgnored(t *testing.T) {
	var params MachineParams
	if err := Decode([]byte(`{"machine":"m_1","later":{"a":1}}`), &params); err != nil {
		t.Fatal(err)
	}
}

func TestMessagesFit(t *testing.T) {
	log := errors.New("it ended: " + strings.Repeat("é", 5000) + "\xff the reason")
	for _, err := range []*Error{Errorf("x", "%v", log), AsError(log)} {
		if text := err.Message; len(text) > maxMessage || !utf8.ValidString(text) ||
			!strings.HasPrefix(text, "it ended") || !strings.HasSuffix(text, "the reason") {
			t.Errorf("%d bytes: %q", len(text), text)
		}
	}
}

func TestIDsAreSafeFileNames(t *testing.T) {
	for _, bad := range []string{"", "..", "../a", "a/b", `a\\b`, "a b", strings.Repeat("a", 65)} {
		var params MachineParams
		if err := Decode([]byte(`{"machine":"`+bad+`"}`), &params); err == nil {
			t.Errorf("%q was taken as an id", bad)
		}
	}
	for _, bad := range []string{"", "..", "Debian", "a/b"} {
		var params SystemParams
		if err := Decode([]byte(`{"system":"`+bad+`"}`), &params); err == nil {
			t.Errorf("%q was taken as a system id", bad)
		}
	}
}

func TestStatesNeedTheirProof(t *testing.T) {
	for _, name := range []StateName{Queued, Opened, NoWindow, Unverified, Failed, Closing, "nonsense"} {
		if (State{Machine: "m", Run: 1, At: Now(), State: name}).Check() == nil {
			t.Errorf("%s went through without its proof", name)
		}
	}
}

func TestSharedTables(t *testing.T) {
	read := func(name string, into any) {
		data, err := os.ReadFile("../../../protocol/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, into); err != nil {
			t.Fatal(err)
		}
	}
	var states map[StateName][]StateName
	read("states.json", &states)
	if !reflect.DeepEqual(states, Transitions) {
		t.Error("Transitions differ from protocol/states.json")
	}
	var keys map[string]uint16
	read("keys.json", &keys)
	if !reflect.DeepEqual(keys, KeyCodes) {
		t.Error("KeyCodes differ from protocol/keys.json")
	}
}
