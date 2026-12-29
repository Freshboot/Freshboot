package screen_test

import (
	"bytes"
	"encoding/json/v2"
	"image"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/screen/screentest"
)

// probe is what ffprobe says about a file.
type probe struct {
	Format struct {
		Name     string `json:"format_name"`
		Duration string `json:"duration"`
	} `json:"format"`
	Streams []struct {
		Codec    string `json:"codec_name"`
		Width    int    `json:"width"`
		Height   int    `json:"height"`
		Duration string `json:"duration"`
		Start    string `json:"start_time"`
	} `json:"streams"`
}

func look(t *testing.T, path string) (probe, float64) {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", path).CombinedOutput()
	if err != nil {
		t.Fatalf("ffprobe: %v, %s", err, out)
	}
	var about probe
	if err := json.Unmarshal(out, &about); err != nil {
		t.Fatalf("ffprobe said %s", out)
	}
	length, _ := strconv.ParseFloat(about.Format.Duration, 64)
	return about, length
}

// middlePicture is when the picture half way through a file begins. A slow
// computer leaves long gaps, so a fixed time may have no picture after it.
func middlePicture(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "default=nw=1:nk=1", path).Output()
	times := strings.Fields(string(out))
	if err != nil || len(times) == 0 {
		t.Fatalf("ffprobe: %v, %q", err, out)
	}
	at, err := strconv.ParseFloat(times[len(times)/2], 64)
	if err != nil {
		t.Fatalf("ffprobe said %q", out)
	}
	// A moment before, so rounding can't skip past it.
	return strconv.FormatFloat(max(0, at-0.001), 'f', 6, 64)
}

// watchFile decodes all of a recording.
func watchFile(t *testing.T, path string, size image.Point) (pictures []*image.RGBA, sound []byte) {
	t.Helper()
	// A slow computer records pictures very close together, which the coarse
	// clock of a raw output would take for the same moment.
	raw := ffmpeg(t, nil, "-loglevel", "error", "-xerror", "-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-enc_time_base", "1/90000",
		"-vf", "scale=in_color_matrix=bt709:in_range=tv", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1")
	length := size.X * size.Y * 4
	for ; len(raw) >= length; raw = raw[length:] {
		pictures = append(pictures, &image.RGBA{Pix: raw[:length], Stride: size.X * 4, Rect: image.Rectangle{Max: size}})
	}
	sound = ffmpeg(t, nil, "-loglevel", "error", "-xerror", "-i", path, "-map", "0:a", "-ac", "1", "-f", "s16le", "pipe:1")
	return pictures, sound
}

// near says if two pictures look alike.
func near(a, b *image.RGBA) bool {
	sum := 0.0
	for at := range a.Pix {
		off := float64(a.Pix[at]) - float64(b.Pix[at])
		sum += off * off
	}
	return math.Sqrt(sum/float64(len(a.Pix))) < 12
}

// flash is a black picture, or a white one.
func flash(size image.Point, on bool) *image.RGBA {
	out := image.NewRGBA(image.Rectangle{Max: size})
	for at := range out.Pix {
		if on || at%4 == 3 {
			out.Pix[at] = 0xff
		}
	}
	return out
}

func TestRecording(t *testing.T) {
	needFFmpeg(t)
	size := image.Pt(640, 400)
	pictures := film(size)
	source, session := begin(t, screen.Options{})
	folder := t.TempDir()
	path := filepath.Join(folder, "screen.mp4")
	recording, err := session.Record(path, screen.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	last := play(source, pictures, 2500*time.Millisecond)

	// What is on the disk now is what a crash leaves. A crash can also cut a
	// piece in half. A slow computer needs longer to have some of them.
	var now []byte
	for end := time.Now().Add(10 * time.Second); bytes.Count(now, []byte("moof")) < 4; time.Sleep(50 * time.Millisecond) {
		if now, err = os.ReadFile(path); err != nil || time.Now().After(end) {
			t.Fatalf("the recording has %d bytes and too few pieces, %v", len(now), err)
		}
	}
	// The last one is still being written, so the one before is cut, inside its
	// pictures. The name of a box comes after 4 bytes for its size.
	whole := now[:bytes.LastIndex(now, []byte("moof"))-4]
	start := bytes.LastIndex(whole, []byte("mdat"))
	for name, cut := range map[string][]byte{"whole pieces": whole, "half a piece": whole[:start+(len(whole)-start)/2]} {
		cutPath := filepath.Join(folder, name+".mp4")
		if err := os.WriteFile(cutPath, cut, 0o600); err != nil {
			t.Fatal(err)
		}
		raw, err := exec.CommandContext(t.Context(), "ffmpeg", "-loglevel", "error", "-i", cutPath, "-map", "0:v", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1").Output()
		if shown := len(raw) / (size.X * size.Y); err != nil || shown < 10 {
			t.Errorf("%s: only %d pictures play, %v", name, shown, err)
		}
	}

	// Repaired, it knows its length and can be started in the middle.
	for _, name := range []string{"whole pieces", "half a piece"} {
		cutPath := filepath.Join(folder, name+".mp4")
		if complete, err := screen.Repair(cutPath); err != nil || complete {
			t.Fatalf("%s: repaired as complete %v, %v", name, complete, err)
		}
		if _, length := look(t, cutPath); length < 0.5 || length > 5 {
			t.Errorf("%s: the repaired file takes %v seconds", name, length)
		}
		raw := ffmpeg(t, nil, "-loglevel", "error", "-xerror", "-ss", middlePicture(t, cutPath), "-i", cutPath, "-map", "0:v", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1")
		if len(raw) != size.X*size.Y {
			t.Errorf("%s: the repaired file can't be started in the middle", name)
		}
		if complete, err := screen.Repair(cutPath); err != nil || !complete {
			t.Errorf("%s: repairing twice gives %v, %v", name, complete, err)
		}
	}
	empty := filepath.Join(folder, "nothing.mp4")
	if err := os.WriteFile(empty, now[:40], 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := screen.Repair(empty); err == nil {
		t.Error("a file without a picture was repaired")
	}

	time.Sleep(700 * time.Millisecond)
	if err := recording.Stop(); err != nil {
		t.Fatal(err)
	}
	if recording.Incomplete() {
		t.Error("a whole recording says it is incomplete")
	}
	about, length := look(t, path)
	if length < 3 || length > 8 {
		t.Errorf("the recording takes %v seconds", length)
	}
	if len(about.Streams) != 2 || about.Streams[0].Codec != "h264" || about.Streams[1].Codec != "opus" || about.Streams[0].Width != size.X {
		t.Errorf("the recording has %+v", about.Streams)
	}
	shown, _ := watchFile(t, path, size)
	// A slow computer skips pictures, so only a few are certain.
	if len(shown) < 10 || len(shown) > 45 {
		t.Errorf("%d pictures in 2.5 seconds", len(shown))
	}
	if !near(shown[len(shown)-1], last) {
		t.Error("the last picture is not what was on the screen")
	}
	// A plain file with one index can be started anywhere.
	raw := ffmpeg(t, nil, "-loglevel", "error", "-xerror", "-ss", "2", "-i", path, "-map", "0:v", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1")
	if len(raw) != size.X*size.Y {
		t.Error("the recording can't be started in the middle")
	}
}

func TestRecordingOfSoundAndPicture(t *testing.T) {
	needFFmpeg(t)
	size := image.Pt(320, 240)
	source, session := begin(t, screen.Options{})
	path := filepath.Join(t.TempDir(), "screen.mp4")
	recording, err := session.Record(path, screen.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	source.Show(flash(size, false))
	time.Sleep(1200 * time.Millisecond)
	// White and a tone at the same moment.
	source.Show(flash(size, true))
	at := screen.Now()
	for range 30 {
		source.Tell(func(to screen.Listener) { to.Audio(at, screentest.Tone(at, 10*time.Millisecond)) })
		at += 10 * time.Millisecond
		time.Sleep(at - screen.Now())
	}
	source.Show(flash(size, false))
	time.Sleep(500 * time.Millisecond)
	if err := recording.Stop(); err != nil {
		t.Fatal(err)
	}
	// Pictures at 100 a second, so their number is their time.
	gray := ffmpeg(t, nil, "-loglevel", "error", "-i", path, "-map", "0:v", "-vf", "fps=100,scale=1:1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1")
	seen := -1
	for i, value := range gray {
		if value > 128 {
			seen = i * 10
			break
		}
	}
	_, sound := watchFile(t, path, size)
	heard := -1
	for i := 0; i+1 < len(sound); i += 2 {
		if value := int16(uint16(sound[i]) | uint16(sound[i+1])<<8); value > 2000 {
			heard = i / 2 / 48
			break
		}
	}
	if seen < 1100 || seen > 1400 || heard < seen-100 || heard > seen+100 {
		t.Errorf("white after %d ms, the tone after %d ms", seen, heard)
	}
}

func TestRecordingFollowsTheScreen(t *testing.T) {
	needFFmpeg(t)
	source, session := begin(t, screen.Options{})
	path := filepath.Join(t.TempDir(), "screen.mp4")
	recording, err := session.Record(path, screen.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	size := image.Pt(320, 240)
	source.Show(flash(size, false))
	source.Tell(func(to screen.Listener) {
		to.Cursor(protocol.CursorShape{Width: 8, Height: 8, HotX: 4, HotY: 4, PNG: picturePNG(t, flash(image.Pt(8, 8), true))})
		to.Pointer(100, 50)
	})
	time.Sleep(300 * time.Millisecond)
	// Twice as large, the pointer moves with it.
	source.Show(flash(image.Pt(640, 480), false))
	source.Tell(func(to screen.Listener) { to.Pointer(600, 400) })
	time.Sleep(300 * time.Millisecond)
	if err := recording.Stop(); err != nil {
		t.Fatal(err)
	}
	pictures, _ := watchFile(t, path, size)
	first, last := pictures[0], pictures[len(pictures)-1]
	for i, picture := range pictures {
		if picture.RGBAAt(100, 50).G > 200 {
			first = pictures[i]
			break
		}
	}
	if first.RGBAAt(100, 50).G < 200 || first.RGBAAt(120, 50).G > 60 {
		t.Error("the pointer is not where it was")
	}
	if last.RGBAAt(300, 200).G < 200 || last.RGBAAt(100, 50).G > 60 {
		t.Error("the pointer is wrong on the larger screen")
	}
}

func TestRecordingLimits(t *testing.T) {
	needFFmpeg(t)
	size := image.Pt(640, 400)
	pictures := film(size)
	source, session := begin(t, screen.Options{})
	folder := t.TempDir()
	short, err := session.Record(filepath.Join(folder, "short.mp4"), screen.Limits{Length: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	small, err := session.Record(filepath.Join(folder, "small.mp4"), screen.Limits{Bytes: 500_000})
	if err != nil {
		t.Fatal(err)
	}
	empty, err := session.Record(filepath.Join(folder, "empty.mp4"), screen.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	if err := empty.Stop(); err == nil {
		t.Error("a recording without a picture is fine")
	}
	play(source, pictures, 3*time.Second)
	for name, recording := range map[string]*screen.Recording{"short": short, "small": small} {
		select {
		case <-recording.Done():
		case <-time.After(5 * time.Second):
			t.Fatalf("the %s recording goes on", name)
		}
		if err := recording.Stop(); err != nil {
			t.Error(err)
		}
		if !recording.Incomplete() {
			t.Errorf("the %s recording does not say that the limit cut it", name)
		}
		if _, length := look(t, filepath.Join(folder, name+".mp4")); length < 0.9 || name == "short" && length > 1.3 {
			t.Errorf("the %s recording takes %v seconds", name, length)
		}
	}
	files, err := os.ReadDir(folder)
	if err != nil || len(files) != 2 {
		t.Errorf("there are %d files, %v", len(files), err)
	}
	if about, err := os.Stat(filepath.Join(folder, "small.mp4")); err != nil || about.Size() > 1_500_000 {
		t.Errorf("the small recording is too large: %v", err)
	}
}
