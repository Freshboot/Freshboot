package screen_test

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
)

// TestDesktop measures the pipeline with a real Linux desktop. It needs
//
//	FRESHBOOT_DESKTOP      the QMP socket of a running QEMU, see NewQEMU
//	FRESHBOOT_DESKTOP_SSH  a command that runs its last argument in the
//	                       machine as the user of the desktop
//
// and in the machine xterm, xdotool, mpv and a file /tmp/clip.mp4.
func TestDesktop(t *testing.T) {
	socket, shell := os.Getenv("FRESHBOOT_DESKTOP"), strings.Fields(os.Getenv("FRESHBOOT_DESKTOP_SSH"))
	if socket == "" || len(shell) == 0 {
		t.Skip("no desktop to measure")
	}
	guest := func(command string) {
		t.Helper()
		args := append(slices.Clone(shell[1:]), "export DISPLAY=:0; "+command)
		if out, err := exec.CommandContext(t.Context(), shell[0], args...).CombinedOutput(); err != nil {
			t.Fatalf("%s: %v, %s", command, err, out)
		}
	}
	source, err := screen.NewQEMU(displayOf(t, socket), nil)
	if err != nil {
		t.Fatal(err)
	}
	session, err := screen.New(source, screen.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = session.Close() }()
	guest("pkill mpv; pkill xterm; sleep 1; true")

	for _, mode := range []struct {
		name string
		want protocol.ViewerControl
	}{{"tiles", tiles}, {"video", video}} {
		for _, recorded := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s recorded=%v", mode.name, recorded), func(t *testing.T) {
				if recorded {
					recording, err := session.Record(filepath.Join(t.TempDir(), "screen.mp4"), screen.Limits{})
					if err != nil {
						t.Fatal(err)
					}
					defer func() {
						if err := recording.Stop(); err != nil {
							t.Error(err)
						}
					}()
				}
				b := join(t, session, mode.want)
				defer b.leave()
				b.wait("the desktop", exactSince(0))
				measure := func(name string) {
					before, load := len(b.got()), usage()
					began := time.Now()
					time.Sleep(6 * time.Second)
					took := time.Since(began).Seconds()
					used := usage() - load
					frames := b.got()[before:]
					var late []time.Duration
					size, pictures := 0, 0
					for _, f := range frames {
						size += len(f.data)
						for _, tile := range f.tiles {
							size += len(tile.Data)
						}
						if (f.kind == protocol.FrameTiles || f.kind == protocol.FrameVideo) && !f.more {
							pictures++
							if !f.exact {
								late = append(late, f.arrived-f.at)
							}
						}
					}
					t.Logf("%-8s %5.1f%% of a core, %4.1f pictures a second (%d of video), %6.0f kbit/s, changed to sent %v", name,
						used.Seconds()/took*100, float64(pictures)/took, count(frames, protocol.FrameVideo), float64(size)*8/1000/took, middle(late))
				}
				guest("xsetroot -cursor_name left_ptr; true")
				time.Sleep(3 * time.Second)
				measure("at rest")

				guest("setsid xterm -geometry 150x50+100+50 -e 'stty -echo; while read -rsn1 k; do printf \"$k\"; done' >/dev/null 2>&1 & sleep 1.5; xdotool search --class xterm windowfocus")
				t.Logf("key to sent frame %v", middle(keyTimes(t, session, b)))
				guest("pkill xterm; setsid xterm -geometry 150x50+100+50 -e 'while :; do dmesg 2>/dev/null; cat /etc/services; sleep 0.03; done' >/dev/null 2>&1 & sleep 1.5")
				measure("scroll")
				guest("pkill xterm; setsid mpv --fs --loop --no-terminal --vo=x11 /tmp/clip.mp4 >/dev/null 2>&1 & sleep 3")
				measure("video")
				guest("pkill mpv; sleep 0.5")
				stopped := screen.Now()
				b.wait("an exact picture", exactSince(stopped))
				time.Sleep(time.Second)
				shot, err := session.Screenshot(t.Context())
				if err != nil {
					t.Fatal(err)
				}
				picture, err := png.Decode(bytes.NewReader(shot))
				if err != nil {
					t.Fatal(err)
				}
				real := image.NewRGBA(picture.Bounds())
				draw.Draw(real, real.Rect, picture, image.Point{}, draw.Src)
				if problem := different(b.draw(), real); problem != "" {
					t.Error(problem)
				}
			})
		}
	}
}

// keyTimes types and measures how long the picture takes to be sent.
func keyTimes(t *testing.T, session *screen.Session, b *browser) []time.Duration {
	var took []time.Duration
	for range 30 {
		time.Sleep(300 * time.Millisecond)
		before := len(b.got())
		pressed := screen.Now()
		for _, down := range []bool{true, false} {
			if err := session.Input(protocol.KeyInput{Code: protocol.KeyCodes["KeyA"], Down: down}); err != nil {
				t.Fatal(err)
			}
		}
		b.wait("the letter", func(frames []frame) bool {
			at := slices.IndexFunc(frames[before:], func(f frame) bool { return f.kind == protocol.FrameTiles || f.kind == protocol.FrameVideo })
			if at < 0 {
				return false
			}
			took = append(took, frames[before+at].arrived-pressed)
			return true
		})
	}
	return took
}

func middle(times []time.Duration) string {
	if len(times) == 0 {
		return "nothing"
	}
	slices.Sort(times)
	round := func(at int) time.Duration { return times[at].Round(100 * time.Microsecond) }
	return fmt.Sprintf("%v in the middle, %v at 95%%", round(len(times)/2), round(len(times)*95/100))
}

// usage is the processor time of this process and its ffmpegs.
func usage() time.Duration {
	total := ticks("self")
	children, _ := os.ReadFile("/proc/self/task/" + strconv.Itoa(os.Getpid()) + "/children")
	for _, child := range strings.Fields(string(children)) {
		total += ticks(child)
	}
	processes, _ := filepath.Glob("/proc/self/task/*/children")
	for _, path := range processes {
		if strings.Contains(path, "/task/"+strconv.Itoa(os.Getpid())+"/") {
			continue
		}
		children, _ := os.ReadFile(path)
		for _, child := range strings.Fields(string(children)) {
			total += ticks(child)
		}
	}
	return total
}

func ticks(process string) time.Duration {
	stat, err := os.ReadFile("/proc/" + process + "/stat")
	if err != nil {
		return 0
	}
	_, rest, _ := strings.Cut(string(stat), ") ")
	fields := strings.Fields(rest)
	var sum int
	for _, at := range []int{11, 12} {
		value, _ := strconv.Atoi(fields[at])
		sum += value
	}
	return time.Duration(sum) * 10 * time.Millisecond
}

// displayOf asks a running QEMU for a connection to its display.
func displayOf(t *testing.T, socket string) net.Conn {
	t.Helper()
	fail := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: socket, Net: "unix"})
	fail(err)
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	fail(err)
	answers := make([]byte, 64<<10)
	for _, step := range []struct {
		command   string
		arguments map[string]any
		handle    []byte
	}{
		{},
		{command: "qmp_capabilities"},
		{command: "getfd", arguments: map[string]any{"fdname": "screen"}, handle: unix.UnixRights(pair[1])},
		{command: "add_client", arguments: map[string]any{"protocol": "@dbus-display", "fdname": "screen"}},
	} {
		if step.command != "" {
			data, err := json.Marshal(map[string]any{"execute": step.command, "arguments": step.arguments}, json.OmitZeroStructFields(true))
			fail(err)
			_, _, err = conn.WriteMsgUnix(data, step.handle, nil)
			fail(err)
		}
		count, err := conn.Read(answers)
		fail(err)
		if strings.Contains(string(answers[:count]), `"error"`) {
			t.Fatalf("%s: %s", step.command, answers[:count])
		}
	}
	fail(unix.Close(pair[1]))
	// The machine drops the display when the monitor is gone.
	t.Cleanup(func() { _ = conn.Close() })
	file := os.NewFile(uintptr(pair[0]), "display")
	defer func() { _ = file.Close() }()
	display, err := net.FileConn(file)
	fail(err)
	return display
}

var _ = context.Background
