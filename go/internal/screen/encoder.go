package screen

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// Encoders for H.264. Software works everywhere. The others need an ffmpeg
// built with them and the graphics card in the container.
const (
	EncoderSoftware = "software"
	EncoderVAAPI    = "vaapi"
	EncoderNVENC    = "nvenc"
)

const (
	videoFPS     = 30
	recordingFPS = 15
	// maxUnit is the largest encoded picture that makes sense.
	maxUnit = 16 << 20
)

// encoderSettings is what differs between watching and recording.
type encoderSettings struct {
	program, kind string
	width, height int
	recording     bool
}

// even is a size as H.264 takes it. An odd picture gets one more column or row.
func even(size int) int { return size + size&1 }

func (s encoderSettings) arguments() []string {
	fps := strconv.Itoa(videoFPS)
	if s.recording {
		fps = strconv.Itoa(recordingFPS)
	}
	args := []string{
		"-hide_banner", "-loglevel", "error", "-nostdin",
		"-probesize", "32", "-analyzeduration", "0",
	}
	if s.kind == EncoderVAAPI {
		args = append(args, "-vaapi_device", "/dev/dri/renderD128")
	}
	args = append(args,
		"-f", "rawvideo", "-pix_fmt", "rgb0", "-s", fmt.Sprintf("%dx%d", even(s.width), even(s.height)),
		"-r", fps, "-i", "pipe:0", "-map", "0:v", "-fps_mode", "passthrough")
	format := "yuv420p"
	if s.kind == EncoderVAAPI {
		format = "nv12,hwupload"
	}
	args = append(args,
		"-vf", "scale=out_color_matrix=bt709:out_range=tv,format="+format,
		"-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "iec61966-2-1", "-color_range", "tv")
	switch {
	case s.kind == EncoderVAAPI:
		args = append(args, "-c:v", "h264_vaapi", "-qp", "23", "-bf", "0", "-async_depth", "1")
	case s.kind == EncoderNVENC:
		args = append(args, "-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull", "-zerolatency", "1", "-cq", "23", "-bf", "0", "-delay", "0")
	case s.recording:
		args = append(args, "-c:v", "libx264", "-preset", "superfast", "-tune", "zerolatency", "-profile:v", "main", "-crf", "23")
	default:
		args = append(args, "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline",
			"-crf", "21", "-maxrate", "12M", "-bufsize", "6M")
	}
	if s.recording {
		args = append(args, "-g", strconv.Itoa(10*recordingFPS))
	} else {
		// A new viewer gets a new encoder, so there is no need for more.
		args = append(args, "-g", "1000000", "-level:v", s.level().number)
	}
	threads := "1"
	if s.width*s.height > 2<<20 {
		threads = "2"
	}
	// The pictures go to one pipe and their sizes to another. The size comes
	// first, since a large picture does not fit in the pipe until it is read.
	return append(args, "-threads", threads, "-flush_packets", "1",
		"-f", "tee", "[f=framecrc]pipe:3|[f=data]pipe:1")
}

type h264Level struct {
	blocks int
	number string
	code   string
}

// level is the lowest H.264 level for the size at 30 pictures a second.
func (s encoderSettings) level() h264Level {
	levels := []h264Level{
		{3600, "3.1", "1f"}, {5120, "3.2", "20"}, {8192, "4.0", "28"},
		{8704, "4.2", "2a"}, {22080, "5.0", "32"}, {36864, "5.2", "34"},
	}
	blocks := ((s.width + 15) / 16) * ((s.height + 15) / 16)
	for _, level := range levels {
		if blocks <= level.blocks {
			return level
		}
	}
	return h264Level{139264, "6.2", "3e"}
}

// codec is the name browsers know this video by.
func (s encoderSettings) codec() string { return "avc1.42c0" + s.level().code }

// unit is one encoded picture and what it was made from.
type unit[T any] struct {
	data []byte
	key  bool
	from T
}

// encoder is one ffmpeg process. Each picture written gives one unit, in order.
type encoder[T any] struct {
	encoderSettings
	started time.Time
	process *exec.Cmd
	input   *os.File
	units   func(unit[T])
	errors  *tail
	gone    chan struct{}

	mu      sync.Mutex
	waiting []T
	err     error
	any     bool
}

// startEncoder starts ffmpeg. units is called from one goroutine.
func startEncoder[T any](settings encoderSettings, units func(unit[T])) (*encoder[T], error) {
	e := &encoder[T]{encoderSettings: settings, started: time.Now(), units: units, errors: &tail{}, gone: make(chan struct{})}
	var pipes []*os.File
	closeAll := func(files ...*os.File) {
		for _, file := range files {
			_ = file.Close()
		}
	}
	for range 3 {
		read, write, err := os.Pipe()
		if err != nil {
			closeAll(pipes...)
			return nil, err
		}
		pipes = append(pipes, read, write)
	}
	// Fewer, larger writes. It works without, only slower.
	if raw, err := pipes[1].SyscallConn(); err == nil {
		_ = raw.Control(func(fd uintptr) { _, _ = unix.FcntlInt(fd, unix.F_SETPIPE_SZ, 1<<20) })
	}
	e.input = pipes[1]
	// It ends when its input does, also when this process crashed.
	e.process = exec.Command(settings.program, settings.arguments()...) //nolint:noctx // finish ends it.
	e.process.Stdin, e.process.Stdout, e.process.Stderr = pipes[0], pipes[3], e.errors
	e.process.ExtraFiles = []*os.File{pipes[5]}
	err := e.process.Start()
	closeAll(pipes[0], pipes[3], pipes[5])
	if err != nil {
		closeAll(pipes[1], pipes[2], pipes[4])
		return nil, fmt.Errorf("could not start ffmpeg: %w", err)
	}
	go e.read(pipes[2], pipes[4])
	return e, nil
}

func (e *encoder[T]) read(data, sizes *os.File) {
	err := e.readUnits(data, sizes)
	_ = data.Close()
	_ = sizes.Close()
	_ = e.process.Process.Kill()
	_ = e.process.Wait()
	if text := e.errors.String(); text != "" {
		err = errors.New(text)
	}
	e.mu.Lock()
	e.err = err
	e.mu.Unlock()
	close(e.gone)
}

func (e *encoder[T]) readUnits(data io.Reader, sizes io.Reader) error {
	lines := bufio.NewReader(sizes)
	for {
		line, err := lines.ReadString('\n')
		if err != nil {
			return err
		}
		// Stream, decoding time, time, duration and size.
		fields := strings.Split(line, ",")
		if strings.HasPrefix(line, "#") || len(fields) < 5 {
			continue
		}
		size, err := strconv.Atoi(strings.TrimSpace(fields[4]))
		if err != nil || size <= 0 || size > maxUnit {
			return fmt.Errorf("ffmpeg gave a broken size: %q", line)
		}
		buffer := make([]byte, size)
		if _, err := io.ReadFull(data, buffer); err != nil {
			return err
		}
		e.mu.Lock()
		if len(e.waiting) == 0 {
			e.mu.Unlock()
			return errors.New("ffmpeg gave more pictures than it got")
		}
		from := e.waiting[0]
		e.waiting, e.any = e.waiting[1:], true
		e.mu.Unlock()
		e.units(unit[T]{data: buffer, key: hasKeyFrame(buffer), from: from})
	}
}

// write passes on one picture. It returns when ffmpeg took it.
func (e *encoder[T]) write(pixels []byte, from T) error {
	e.mu.Lock()
	if e.input == nil {
		e.mu.Unlock()
		return os.ErrClosed
	}
	input := e.input
	e.waiting = append(e.waiting, from)
	e.mu.Unlock()
	_, err := input.Write(pixels)
	return err
}

// behind is how many pictures are still in ffmpeg.
func (e *encoder[T]) behind() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.waiting)
}

func (e *encoder[T]) dead() bool {
	select {
	case <-e.gone:
		return true
	default:
		return false
	}
}

// failure says why ffmpeg ended by itself and if it ever worked.
func (e *encoder[T]) failure() (worked bool, err error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.any, e.err
}

// finish lets ffmpeg end what it has, and returns when it is gone.
func (e *encoder[T]) finish() {
	e.mu.Lock()
	input := e.input
	e.input = nil
	e.mu.Unlock()
	if input != nil {
		_ = input.Close()
	}
	select {
	case <-e.gone:
	case <-time.After(3 * time.Second):
		_ = e.process.Process.Kill()
		<-e.gone
	}
}

// eachNAL calls do with each part of an Annex B stream, without start codes.
func eachNAL(data []byte, do func(nal []byte)) {
	mark := []byte{0, 0, 1}
	at := bytes.Index(data, mark)
	for at >= 0 {
		data = data[at+3:]
		at = bytes.Index(data, mark)
		nal := data
		if at >= 0 {
			nal = data[:at]
		}
		if nal = bytes.TrimRight(nal, "\x00"); len(nal) > 0 {
			do(nal)
		}
	}
}

const (
	nalKeyFrame = 5
	nalSPS      = 7
	nalPPS      = 8
)

func hasKeyFrame(data []byte) bool {
	found := false
	// The settings come before the picture, so only the start matters.
	eachNAL(data[:min(len(data), 4096)], func(nal []byte) { found = found || nal[0]&0x1f == nalKeyFrame })
	return found
}

// tail keeps the end of what a program said.
type tail struct {
	mu   sync.Mutex
	text []byte
}

func (t *tail) Write(data []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.text = append(t.text, data...)
	t.text = t.text[max(0, len(t.text)-2000):]
	return len(data), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.text))
}
