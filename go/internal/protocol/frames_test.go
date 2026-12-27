package protocol

import (
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"os"
	"reflect"
	"testing"
)

// framesFile holds messages of a screen stream as bytes and what they mean.
type framesFile struct {
	Machine []struct {
		Name string `json:"name"`
		Hex  string `json:"hex"`
	} `json:"machine"`
	Viewer []struct {
		Name  string         `json:"name"`
		Hex   string         `json:"hex"`
		Frame jsontext.Value `json:"frame"`
	} `json:"viewer"`
}

func readFrames(t *testing.T) framesFile {
	t.Helper()
	data, err := os.ReadFile("../../../protocol/frames.json")
	if err != nil {
		t.Fatal(err)
	}
	var file framesFile
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	return file
}

func control(t *testing.T, value any) []byte {
	t.Helper()
	data, err := EncodeControl(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestMachineFramesMatchTheSharedFile(t *testing.T) {
	made := map[string][]byte{
		"tiles": Tiles{Sequence: 7, Time: 5_000_000_000, Lossless: true, Tiles: []Tile{
			{X: 64, Y: 128, Width: 64, Height: 32, Format: TileJPEG, Data: []byte{0xff, 0xd8}},
			{X: 0, Y: 0, Width: 1280, Height: 800, Format: TilePNG, Data: []byte{0x89}},
		}}.Encode(),
		"tiles with more to come": Tiles{Sequence: 8, Time: 1, More: true}.Encode(),
		"video":                   Video{Sequence: 9, Time: 33_000, KeyFrame: true, X: 64, Y: 128, Width: 640, Height: 256, Data: []byte{0, 0, 0, 1, 0x67}}.Encode(),
		"audio":                   Audio{Time: 20_000, Data: []byte{0xfc, 1, 2}}.Encode(),
		"cursor hidden":           CursorHidden(),
		"cursor shape":            CursorShape{Width: 24, Height: 32, HotX: 1, HotY: 2, PNG: []byte{0x89, 0x50}}.Encode(),
		"cursor moved":            CursorMoved(640, 400),
		"clipboard":               EncodeClipboard("héllo"),
		"size":                    ScreenSize{Width: 1080, Height: 2400, PictureWidth: 216, PictureHeight: 480, ScalePercent: 100, Rotation: 90}.Encode(),
		"control mode":            control(t, ControlMode{Type: "mode", Mode: ModeVideo, Codec: "avc1.42e01f", Audio: true}),
		"control pong":            control(t, ControlPong{Type: "pong", ID: 3}),
		"control ended":           control(t, ControlEnded{Type: "ended", Code: "closed", Message: "The machine was closed"}),
	}
	file := readFrames(t)
	if len(file.Machine) != len(made) {
		t.Errorf("the file has %d messages, this test makes %d", len(file.Machine), len(made))
	}
	for _, want := range file.Machine {
		if got := hex.EncodeToString(made[want.Name]); got != want.Hex {
			t.Errorf("%s: got %s, want %s", want.Name, got, want.Hex)
		}
	}
}

func TestViewerFramesMatchTheSharedFile(t *testing.T) {
	want := map[string]any{
		"key down":         KeyInput{Code: KeyCodes["KeyA"], Down: true},
		"pointer":          PointerInput{X: 300, Y: 500, Buttons: ButtonLeft | ButtonRight},
		"wheel":            WheelInput{DX: 0, DY: -240},
		"touch":            TouchInput{Finger: 1, Phase: TouchMove, X: 10, Y: 2000},
		"text":             TextInput{Text: "ok 👋"},
		"device button":    DeviceInput{Button: DeviceHome, Down: true},
		"release":          ReleaseInput{},
		"set clipboard":    SetClipboard{Text: "paste"},
		"set size":         SetSize{Width: 1440, Height: 900, ScalePercent: 125},
		"viewer start":     ViewerControl{Type: "start", Modes: []string{ModeVideo, ModeTiles}, Audio: true, MaxFPS: 30, MaxWidth: 480},
		"viewer seen":      ViewerControl{Type: "seen", Sequence: 7},
		"viewer key frame": ViewerControl{Type: "key_frame"},
	}
	file := readFrames(t)
	if len(file.Viewer) != len(want) {
		t.Errorf("the file has %d messages, this test knows %d", len(file.Viewer), len(want))
	}
	for _, sent := range file.Viewer {
		data, err := hex.DecodeString(sent.Hex)
		if err != nil {
			t.Fatal(err)
		}
		got, err := ReadViewerFrame(data)
		if err != nil || !reflect.DeepEqual(got, want[sent.Name]) {
			t.Errorf("%s: got %#v, %v, want %#v", sent.Name, got, err, want[sent.Name])
		}
	}
}

func FuzzReadViewerFrame(f *testing.F) {
	f.Add([]byte{FrameInput, 1, 1, 0, 30})
	f.Add([]byte{FrameViewer, '{', '}'})
	f.Add([]byte{FrameSetSize, 0, 0, 0, 0, 0, 0})
	f.Fuzz(func(_ *testing.T, data []byte) {
		_, _ = ReadViewerFrame(data)
	})
}
