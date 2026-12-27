// Command freshboot-host runs machines on a server for Freshboot.
package main

import (
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/android"
	"github.com/Freshboot/Freshboot/go/internal/computer"
	"github.com/Freshboot/Freshboot/go/internal/desktop"
	"github.com/Freshboot/Freshboot/go/internal/fake"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
	"github.com/Freshboot/Freshboot/go/internal/version"
)

// reserveDisk stays free on the disk, in MB.
const reserveDisk = 5 << 10

func main() {
	android.Fenced()
	run := serve
	if len(os.Args) > 1 {
		if other := map[string]func() error{"check": check, "systems": buildSystems}[os.Args[1]]; other != nil {
			run = other
			os.Args = append(os.Args[:1], os.Args[2:]...)
		}
	}
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "freshboot-host:", err)
		os.Exit(1)
	}
}

type settings struct {
	data, qemu, helpers string
	screens             screen.Options
	log                 *slog.Logger
}

// commonFlags are the ones that the other commands have too.
func commonFlags(s *settings) {
	flag.StringVar(&s.data, "data", "", "folder for systems and machines, or FRESHBOOT_DATA (default /data)")
	flag.StringVar(&s.qemu, "qemu", env("FRESHBOOT_QEMU", "/opt/qemu"), "folder of QEMU, or FRESHBOOT_QEMU")
	flag.StringVar(&s.screens.FFmpeg, "ffmpeg", env("FRESHBOOT_FFMPEG", "ffmpeg"), "ffmpeg for video and recordings, or FRESHBOOT_FFMPEG")
}

func helperFlag(s *settings) {
	flag.StringVar(&s.helpers, "helpers", env("FRESHBOOT_HELPERS", besideUs()), "folder with the programs for inside machines, or FRESHBOOT_HELPERS")
}

func serve() error {
	var s settings
	commonFlags(&s)
	helperFlag(&s)
	var join host.JoinOptions
	flag.StringVar(&join.Server, "server", env("FRESHBOOT_SERVER", ""), "address of the Freshboot server, or FRESHBOOT_SERVER. It is remembered")
	flag.StringVar(&join.Fingerprint, "server-fingerprint", env("FRESHBOOT_SERVER_FINGERPRINT", ""), "SHA-256 of a certificate of the server that is not trusted otherwise, or FRESHBOOT_SERVER_FINGERPRINT")
	flag.BoolVar(&join.AllowHTTP, "allow-http", env("FRESHBOOT_ALLOW_HTTP", "") == "true", "take a plain http address, or FRESHBOOT_ALLOW_HTTP=true")
	tokenFile := flag.String("token-file", env("FRESHBOOT_HOST_TOKEN_FILE", ""), "file with the token of the host beside the server, which does not join, or FRESHBOOT_HOST_TOKEN_FILE")
	flag.StringVar(&s.screens.Encoder, "video-encoder", env("FRESHBOOT_VIDEO_ENCODER", screen.EncoderSoftware), "software, vaapi or nvenc, or FRESHBOOT_VIDEO_ENCODER")
	memory := flag.String("memory", env("FRESHBOOT_MEMORY_MB", "0"), "most memory for all machines in MB, 0 for what is free, or FRESHBOOT_MEMORY_MB")
	spares := flag.String("spares", env("FRESHBOOT_SPARES", ""), "unused machines to keep open, like android-17-phone=2, or FRESHBOOT_SPARES")
	lostAfter := flag.String("server-lost-after", env("FRESHBOOT_SERVER_LOST_AFTER", host.LostAfter.String()), "how long machines stay open without a server, or FRESHBOOT_SERVER_LOST_AFTER")
	useFake := flag.Bool("fake", false, "make up machines instead of running them")
	fakeEmpty := flag.Bool("fake-empty", false, "with --fake: nothing is built yet, and a build takes 20 seconds")
	showVersion := flag.Bool("version", false, "print the version")
	flag.Parse()
	if *showVersion {
		fmt.Println(version.Version)
		return nil
	}
	s.log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	s.screens.Log = s.log
	if err := s.screens.Check(); err != nil {
		return err
	}
	memoryMb, err := strconv.Atoi(*memory)
	if err != nil || memoryMb < 0 {
		return fmt.Errorf("%q is not an amount of memory in MB", *memory)
	}
	lost, err := time.ParseDuration(*lostAfter)
	if err != nil || lost <= 0 {
		return fmt.Errorf("%q is not a time like 10m", *lostAfter)
	}
	wanted, err := parseSpares(*spares)
	if err != nil {
		return err
	}
	// It has no flag, as everybody on the computer can read those.
	join.Code = strings.TrimSpace(os.Getenv("FRESHBOOT_JOIN_CODE"))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// A second signal ends the program at once.
	context.AfterFunc(ctx, stop)

	if *useFake && s.data == "" {
		// FRESHBOOT_DATA is for the server then.
		if s.data, err = os.MkdirTemp("", "freshboot-fake-"); err != nil {
			return err
		}
		defer func() { _ = os.RemoveAll(s.data) }()
	} else if err := s.dataFolder(); err != nil {
		return err
	}
	server, err := s.findServer(ctx, *tokenFile, join)
	if errors.Is(err, host.ErrNotJoined) {
		// Starting again would only end the same way.
		s.log.Error("this host does nothing now", "error", err)
		<-ctx.Done()
		return nil
	}
	if ctx.Err() != nil {
		return nil
	}
	if err != nil {
		return err
	}

	var backend *host.Host
	if *useFake {
		// The fake host downloads and checks the files like a real one, so
		// tests prove that way too.
		files, err := host.NewCache(filepath.Join(s.data, "cache"), host.CacheSize, server)
		if err != nil {
			return err
		}
		start := fake.New
		if *fakeEmpty {
			start = fake.NewEmpty
		}
		backend, err = start(version.Version, s.data, s.screens, files, s.log)
		if err != nil {
			return err
		}
	} else {
		var end func()
		backend, end, err = s.real(ctx, server, memoryMb, wanted)
		defer end()
	}
	if err != nil {
		return err
	}
	link := host.NewLink(server, backend, s.log)
	link.LostAfter = lost
	link.Run(ctx)
	return nil
}

// findServer gives the way to the server. The host beside the server has a token
// in a file, any other one joins.
func (s settings) findServer(ctx context.Context, tokenFile string, join host.JoinOptions) (*host.Server, error) {
	if tokenFile == "" {
		return host.Join(ctx, filepath.Join(s.data, "keys", "host.json"), join, s.log)
	}
	token, err := os.ReadFile(tokenFile)
	if err != nil {
		return nil, fmt.Errorf("could not read the host token: %w", err)
	}
	return host.NewServer(cmp.Or(join.Server, "http://127.0.0.1:8400"), strings.TrimSpace(string(token)))
}

// real makes the host that runs real machines. When this server can't run any,
// it still connects and says why.
func (s settings) real(ctx context.Context, server *host.Server, memoryMb int, spares map[protocol.SystemID]int) (_ *host.Host, end func(), err error) {
	end = func() {}
	meter := &computer.Meter{Data: s.data}
	facts := computer.Look(version.Version, meter, s.screens.FFmpeg)
	runners := map[string]host.Runner{}
	store := systems.NewStore(s.data)
	makers := map[string]systems.Maker{}
	desktops, err := desktop.New(ctx, desktop.Config{Qemu: s.qemu, Data: s.data, Systems: store, Helpers: s.helpers, Log: s.log})
	if err == nil {
		runners[protocol.Windows], runners[protocol.Linux] = desktops, desktops
		makers[protocol.Windows], makers[protocol.Linux] = desktops, desktops
		end = desktops.Close
	}
	facts.Checks = append(facts.Checks, qemuCheck(desktops, err))
	phones, err := android.New(android.Config{Data: s.data, Systems: store, Log: s.log})
	if err == nil {
		runners[protocol.Android], makers[protocol.Android] = phones, phones
		closeDesktops := end
		end = func() {
			phones.Close()
			closeDesktops()
		}
	}
	facts.Checks = append(facts.Checks, phoneCheck(err))
	for _, check := range facts.Checks {
		if check.Status != protocol.CheckOK {
			s.log.Warn(check.Message, "check", check.ID, "status", check.Status)
		}
	}
	files, err := host.NewCache(filepath.Join(s.data, "cache"), host.CacheSize, server)
	if err != nil {
		return nil, end, err
	}
	factory := systems.NewFactory(s.data, store, makers, s.log)
	factory.Uploads = files.Get
	backend, err := host.New(host.Config{
		Facts: facts, Data: s.data, Runners: runners, Builder: factory, Files: files, Usage: meter.Usage,
		Reserve:  host.Room{MemoryMb: max(512, min(facts.MemoryMb/16, 2048)), DiskMb: reserveDisk},
		MemoryMb: memoryMb,
		Spares: func(system protocol.System) int {
			if n, found := spares[system.ID]; found {
				return n
			}
			if system.Family == protocol.Android {
				return 1 // Phones take long to start.
			}
			return 0
		},
		Screens: s.screens, Log: s.log,
	})
	return backend, end, err
}

func (s *settings) dataFolder() error {
	if s.data == "" {
		s.data = env("FRESHBOOT_DATA", "/data")
	}
	//nolint:gosec // Machines run as other users and have to get to their folders.
	return os.MkdirAll(s.data, 0o755)
}

func qemuCheck(desktops *desktop.Runner, err error) protocol.Check {
	if err != nil {
		return protocol.Check{ID: "qemu", Status: protocol.CheckError, Message: fmt.Sprintf("Windows and Linux machines can't run: %v", err)}
	}
	return protocol.Check{ID: "qemu", Status: protocol.CheckOK, Message: "QEMU " + desktops.Engine().Version() + " works"}
}

// phoneCheck is no error: a server can run everything else without phones.
func phoneCheck(err error) protocol.Check {
	if err != nil {
		return protocol.Check{ID: "android", Status: protocol.CheckWarning, Message: fmt.Sprintf("Android phones and tablets are off: %v", err)}
	}
	return protocol.Check{ID: "android", Status: protocol.CheckOK, Message: "Android phones and tablets can be walled off"}
}

// check prints what the server thinks of this computer. It is safe while a host
// runs.
func check() error {
	var s settings
	commonFlags(&s)
	flag.Parse()
	if err := s.dataFolder(); err != nil {
		return err
	}
	facts := computer.Look(version.Version, &computer.Meter{Data: s.data}, s.screens.FFmpeg)
	facts.Checks = append(facts.Checks, s.tryQEMU(), phoneCheck(android.Works()))
	failed := false
	for _, check := range facts.Checks {
		failed = failed || check.Status == protocol.CheckError
		fmt.Printf("%-8s %-12s %s\n", check.Status, check.ID, check.Message)
	}
	if failed {
		return fmt.Errorf("this server can't run machines yet")
	}
	fmt.Println("This server can run machines")
	return nil
}

// tryQEMU starts it once, in a folder and with users of its own.
func (s settings) tryQEMU() protocol.Check {
	folder, err := os.MkdirTemp(s.data, "check-")
	if err != nil {
		return qemuCheck(nil, err)
	}
	defer func() { _ = os.RemoveAll(folder) }()
	//nolint:gosec // See dataFolder.
	if err := os.Chmod(folder, 0o711); err != nil {
		return qemuCheck(nil, err)
	}
	desktops, err := desktop.New(context.Background(), desktop.Config{
		Qemu: s.qemu, Data: folder, FirstUser: 60514, Log: slog.New(slog.DiscardHandler),
	})
	if err == nil {
		defer desktops.Close()
	}
	return qemuCheck(desktops, err)
}

func parseSpares(text string) (map[protocol.SystemID]int, error) {
	all := map[protocol.SystemID]int{}
	for one := range strings.SplitSeq(text, ",") {
		if one = strings.TrimSpace(one); one == "" {
			continue
		}
		id, count, _ := strings.Cut(one, "=")
		n, err := strconv.Atoi(count)
		if err != nil || n < 0 || n > 100 {
			return nil, fmt.Errorf("%q is not a number of spares like android-17-phone=2", one)
		}
		all[protocol.SystemID(id)] = n
	}
	return all, nil
}

func besideUs() string {
	program, err := os.Executable()
	if err != nil {
		return "."
	}
	return filepath.Dir(program)
}

func env(name, otherwise string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return otherwise
}
