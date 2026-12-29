//go:build linux

package android

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/Freshboot/Freshboot/go/internal/android/control"
	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	// firstUser and users are after the ones of package vm. Systemd gives out
	// the ones from 61184 on.
	firstUser = 61100
	users     = 84
	// firstPort is where the ports of phones begin. Each has three, and all of
	// them are only for this computer. They are below the ones that Linux gives
	// out by itself.
	firstPort = 28000
	// phoneName is what the emulator calls every phone.
	phoneName = "phone"
	// maxScreen is the biggest screen, in pixels.
	maxScreen = 1920 * 1200
	// answerTime is how long the emulator may take until it answers, and
	// retryEvery how often we ask.
	answerTime = time.Minute
	retryEvery = 5 * time.Millisecond
)

// errOff is the end of a phone that turned itself off.
var errOff = errors.New("the phone turned itself off")

// phone is one running emulator.
type phone struct {
	group  *process.Group
	dir    string
	user   int
	cmd    *exec.Cmd
	output *process.Tail
	// network has the frames of its Wi-Fi, see package netwall.
	network net.Conn
	// cell is the network of its SIM card, which leads nowhere.
	cell net.Conn
	// pixels is the file in memory that the emulator draws into.
	pixels *os.File
	// memory is the memory of a phone that will be saved.
	memory *os.File

	control control.EmulatorControllerClient
	rpc     *grpc.ClientConn
	key     *rsa.PrivateKey
	adbPort int

	mu      sync.Mutex
	closing bool
	// readers use the pixels.
	readers sync.WaitGroup
	err     error
	shell   *adb
	done    chan struct{}
	close   func() error
}

// start is how a phone is started.
type start struct {
	name  string
	image installed
	// saved is the folder of a saved phone. The new one is a copy of it.
	saved string
	// boot is the folder of a phone that is off. It starts from its disk and
	// keeps what it writes there. Save saves it when it ends.
	boot string
	save bool
}

// ports finds three that are free, for the console, adb and gRPC.
func ports(user int) (first int, err error) {
	for try := range 20 {
		first = firstPort + 4*(user-firstUser) + 400*try
		free := true
		for port := first; port < first+3 && free; port++ {
			for _, address := range []string{"127.0.0.1", "::1"} {
				listener, err := net.Listen("tcp", net.JoinHostPort(address, strconv.Itoa(port))) //nolint:noctx // It takes no time.
				if err == nil {
					_ = listener.Close()
				} else if errors.Is(err, syscall.EADDRINUSE) {
					free = false
				}
			}
		}
		if free {
			return first, nil
		}
	}
	return 0, errors.New("no ports are free")
}

// startPhone starts an emulator behind the fence. It returns when the emulator
// answers, which is before the system in it does.
func startPhone(ctx context.Context, group *process.Group, how start) (_ *phone, err error) {
	p := &phone{group: group, dir: filepath.Join(group.Folder, how.name), key: how.image.key, output: &process.Tail{}, done: make(chan struct{})}
	var free bool
	if p.user, free = group.Take(); !free {
		return nil, protocol.Errorf(protocol.CodeNoRoom, "This host runs too many phones")
	}
	if err := os.Mkdir(p.dir, 0o700); err != nil {
		group.Give(p.user)
		return nil, err
	}
	p.close = sync.OnceValue(p.closeOnce)
	// Their order is the one of their numbers, from 3 on.
	var theirs []*os.File
	defer func() {
		for _, file := range theirs {
			_ = file.Close()
		}
		if err != nil {
			err = errors.Join(err, p.Close())
		}
	}()
	var gate net.Conn
	for _, conn := range []*net.Conn{&gate, &p.network, &p.cell} {
		ours, end, err := process.Socket()
		if err != nil {
			return nil, err
		}
		*conn = ours
		theirs = append(theirs, end)
	}
	defer func() { _ = gate.Close() }()
	first, err := ports(p.user)
	if err != nil {
		return nil, err
	}
	p.adbPort = first + 1
	if err := p.folders(how); err != nil {
		return nil, err
	}
	if err := p.makePixels(); err != nil {
		return nil, err
	}
	if err := p.run(how, first, theirs); err != nil {
		return nil, err
	}
	// Without our copies of its ends, the sockets close when it ends.
	for _, file := range theirs {
		_ = file.Close()
	}
	theirs = nil
	go func() { _, _ = io.Copy(io.Discard, p.cell) }()

	f := &fence{user: p.user, own: func(port int) bool { return waitsAt(p.user, port) }}
	if f.listener, err = fenceOf(gate.(*net.UnixConn)); err != nil {
		return nil, p.explain(fmt.Errorf("could not wall off the emulator: %w", err))
	}
	if how.saved != "" {
		f.name = filepath.Join(p.dir, stateFolder, memoryFile)
		f.memory, err = os.Open(filepath.Join(how.saved, memoryFile))
	} else {
		f.name = filepath.Join(how.boot, memoryFile)
		f.memory, p.memory, err = newMemory()
	}
	if err != nil {
		return nil, errors.Join(err, unix.Close(f.listener))
	}
	go f.answer()
	wait, cancel := context.WithTimeout(ctx, answerTime)
	defer cancel()
	if err := p.connect(wait, first+2); err != nil {
		return nil, p.explain(fmt.Errorf("the emulator did not answer: %w: %s", err, p.output))
	}
	return p, nil
}

// newMemory makes an empty file that is only in memory, and opens it twice. On a
// disk, Linux would write the memory of a running phone over and over, which
// makes the phone very slow.
func newMemory() (theirs, ours *os.File, err error) {
	made, err := unix.MemfdCreate("phone", unix.MFD_CLOEXEC)
	if err != nil {
		return nil, nil, err
	}
	theirs = os.NewFile(uintptr(made), "phone")
	if ours, err = os.OpenFile(fmt.Sprintf("/proc/self/fd/%d", made), os.O_RDWR, 0); err != nil {
		return nil, nil, errors.Join(err, theirs.Close())
	}
	return theirs, ours, nil
}

// writeMemory writes the memory of a phone that ended to a file, without the
// parts that are empty.
func (p *phone) writeMemory(to string) error {
	info, err := p.memory.Stat()
	if err != nil {
		return err
	}
	file, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600) //nolint:gosec // Our own folder.
	if err != nil {
		return err
	}
	err = file.Truncate(info.Size())
	part, empty := make([]byte, 64<<10), make([]byte, 64<<10)
	for at := int64(0); err == nil && at < info.Size(); {
		var n int
		if n, err = p.memory.ReadAt(part, at); n > 0 {
			err = nil
		}
		if err == nil && !bytes.Equal(part[:n], empty[:n]) {
			_, err = file.WriteAt(part[:n], at)
		}
		at += int64(n)
	}
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

// fenceOf waits until the emulator is behind its fence.
func fenceOf(from *net.UnixConn) (listener int, err error) {
	raw, err := from.SyscallConn()
	if err != nil {
		return -1, err
	}
	if err := from.SetReadDeadline(time.Now().Add(answerTime)); err != nil {
		return -1, err
	}
	var problem error
	err = raw.Read(func(socket uintptr) bool {
		listener, problem = receiveFence(int(socket))
		return !errors.Is(problem, unix.EAGAIN)
	})
	return listener, errors.Join(err, problem)
}

// makePixels makes the file that both sides see. The emulator only takes one in
// a few folders. Of these the first is always in memory, but Docker makes it
// small. The emulator could make the file shorter, so it is read and not mapped.
func (p *phone) makePixels() error {
	var problems error
	for _, folder := range []string{"/dev/shm", filepath.Join(p.dir, tempFolder)} {
		name := filepath.Join(folder, p.userName())
		if err := os.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		file, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
		if err != nil {
			problems = errors.Join(problems, err)
			continue
		}
		// With the space for it, or the emulator ends when there is none.
		if err := errors.Join(unix.Fallocate(int(file.Fd()), 0, 0, 4*maxScreen), file.Chown(p.user, p.user)); err != nil {
			problems = errors.Join(problems, err, file.Close(), os.Remove(name))
			continue
		}
		p.pixels = file
		return nil
	}
	return fmt.Errorf("there is no space for the screen: %w", problems)
}

// Folders of a running phone, for the emulator.
const (
	homeFolder  = "home"
	tempFolder  = "tmp"
	stateFolder = "avd"
)

func (p *phone) folders(how start) error {
	for _, name := range []string{homeFolder, tempFolder} {
		if err := os.Mkdir(filepath.Join(p.dir, name), 0o700); err != nil {
			return err
		}
	}
	// The emulator only takes its folder for temporary files from here.
	if err := os.Remove(p.tempLink()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.Symlink(filepath.Join(p.dir, tempFolder), p.tempLink()); err != nil {
		return err
	}
	if how.saved != "" {
		state := filepath.Join(p.dir, stateFolder)
		if err := errors.Join(how.image.copySaved(how.saved, state), belongsTo(p.user, state)); err != nil {
			return err
		}
	} else {
		// When Android starts from its disk, the emulator tells it our key.
		packed, err := x509.MarshalPKCS8PrivateKey(p.key)
		if err != nil {
			return err
		}
		key := pem.EncodeToMemory(&pem.Block{Type: keyKind, Bytes: packed})
		if err := os.WriteFile(filepath.Join(p.dir, homeFolder, "adbkey"), key, 0o600); err != nil {
			return err
		}
		if err := belongsTo(p.user, how.boot); err != nil {
			return err
		}
	}
	return process.Own(p.dir, p.user)
}

// userName is what the emulator thinks that its user is called.
func (p *phone) userName() string { return "freshboot-" + strconv.Itoa(p.user) }

func (p *phone) tempLink() string { return "/tmp/android-" + p.userName() }

// emulatorFolder is where the emulator is in the files of a system.
const emulatorFolder = "emulator"

func (p *phone) run(how start, first int, files []*os.File) error {
	kvm, err := os.Stat(kvmDevice)
	if err != nil {
		return fmt.Errorf("this server can't run phones: %w", err)
	}
	emulator := filepath.Join(how.image.dir, emulatorFolder)
	args := []string{
		filepath.Join(emulator, "qemu/linux-x86_64/qemu-system-x86_64-headless"),
		"-avd", phoneName,
		"-no-window", "-no-boot-anim", "-no-metrics", "-crash-report-mode", "disabled",
		"-ports", fmt.Sprintf("%d,%d", first, first+1),
		"-grpc", strconv.Itoa(first + 2), "-grpc-use-token",
		"-wifi-socket", "fd=4", "-net-socket", "fd=5",
		// They start more programs and look for servers on this computer.
		"-feature", "-BluetoothEmulation,-Uwb,-WiFiPacketStream",
	}
	state := filepath.Join(p.dir, stateFolder)
	if how.boot != "" {
		args, state = append(args, "-no-snapshot-load"), how.boot
	}
	if !how.save {
		args = append(args, "-no-snapshot-save")
	}
	if how.saved != "" {
		// Copy all of the saved memory before Android runs. Else it is stopped at
		// each page that it changes, which is very slow when this server is a
		// virtual machine. This has to be the last option.
		args = append(args, "-qemu", "-mem-prealloc")
	}
	home, temp := filepath.Join(p.dir, homeFolder), filepath.Join(p.dir, tempFolder)
	libraries := []string{"lib64", "lib64/qt/lib", "lib64/gles_angle", "lib64/vulkan"}
	for i, name := range libraries {
		libraries[i] = filepath.Join(emulator, name)
	}
	//nolint:noctx // It lives until Close and not as long as a request.
	p.cmd = exec.Command("/proc/self/exe")
	p.cmd.Args = append([]string{fenceName}, args...)
	p.cmd.Dir = p.dir
	p.cmd.Env = []string{
		"PATH=/usr/bin:/bin", "HOME=" + home, "USER=" + p.userName(),
		"ANDROID_EMULATOR_HOME=" + home, "ANDROID_AVD_HOME=" + state, "ANDROID_SDK_ROOT=" + how.image.dir,
		"TMPDIR=" + temp,
		// We leave out the program that is meant to start the emulator, since it
		// would close the sockets.
		"LD_LIBRARY_PATH=" + strings.Join(libraries, ":"), "ANDROID_EMULATOR_LAUNCHER_DIR=" + emulator,
		// The memory of a phone is a file. The emulator only does it when it is
		// told to.
		"ANDROID_EMU_FORCE_QUICKBOOT_FILE_BACKED=1",
		// On its own it kills a phone that takes longer than 20 seconds to turn
		// off, which happens on a busy server.
		fmt.Sprintf("ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL=%.0f", offTime.Seconds()),
	}
	p.cmd.Stdout, p.cmd.Stderr = p.output, p.output
	p.cmd.ExtraFiles = files
	if err := p.group.Start(p.cmd, p.user, int(kvm.Sys().(*syscall.Stat_t).Gid)); err != nil {
		p.cmd = nil
		return fmt.Errorf("could not start the emulator: %w", err)
	}
	go p.wait()
	return nil
}

func (p *phone) wait() {
	err := p.cmd.Wait()
	p.mu.Lock()
	switch {
	case p.closing:
	case err == nil:
		p.err = errOff
	default:
		p.err = fmt.Errorf("the emulator ended by itself (%w): %s", err, p.output)
	}
	p.mu.Unlock()
	close(p.done)
}

// explain says why the emulator ended when that is why something failed.
func (p *phone) explain(err error) error {
	if err == nil {
		return nil
	}
	select {
	case <-p.done:
		return errors.Join(err, p.Err())
	case <-time.After(100 * time.Millisecond):
		return err
	}
}

// Err says why it ended. It is nil after Close, and errOff when the system in
// the phone turned it off.
func (p *phone) Err() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.err
}

// connect waits until the gRPC service is there. Only somebody with the token
// gets in, which the emulator writes into a file that is only for its user.
func (p *phone) connect(ctx context.Context, port int) error {
	about := filepath.Join(p.dir, homeFolder, "avd/running", fmt.Sprintf("pid_%d.ini", p.cmd.Process.Pid))
	var token string
	for token == "" {
		if text, err := os.ReadFile(about); err == nil {
			token = iniValue(string(text), "grpc.token")
		}
		if token == "" {
			if err := p.pause(ctx, retryEvery); err != nil {
				return err
			}
		}
	}
	with := func(ctx context.Context) context.Context {
		return metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
	}
	var err error
	p.rpc, err = grpc.NewClient(net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithUnaryInterceptor(func(ctx context.Context, method string, request, reply any, conn *grpc.ClientConn, call grpc.UnaryInvoker, options ...grpc.CallOption) error {
			return call(with(ctx), method, request, reply, conn, options...)
		}),
		grpc.WithStreamInterceptor(func(ctx context.Context, about *grpc.StreamDesc, conn *grpc.ClientConn, method string, open grpc.Streamer, options ...grpc.CallOption) (grpc.ClientStream, error) {
			return open(with(ctx), about, conn, method, options...)
		}))
	if err != nil {
		return err
	}
	p.control = control.NewEmulatorControllerClient(p.rpc)
	for {
		if _, err = p.control.GetStatus(ctx, &emptypb.Empty{}); err == nil {
			return nil
		}
		if waited := p.pause(ctx, retryEvery); waited != nil {
			return errors.Join(waited, err)
		}
		p.rpc.ResetConnectBackoff()
	}
}

func iniValue(text, name string) string {
	for lines := bufio.NewScanner(strings.NewReader(text)); lines.Scan(); {
		if key, value, found := strings.Cut(lines.Text(), "="); found && strings.TrimSpace(key) == name {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

// pause waits a moment, unless the phone ends.
func (p *phone) pause(ctx context.Context, long time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.done:
		return errors.New("the emulator ended")
	case <-time.After(long):
		return nil
	}
}

// adb gives the connection to the phone. It makes a new one when the phone was
// restarted.
func (p *phone) adb(ctx context.Context) (*adb, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closing {
		return nil, net.ErrClosed
	}
	if p.shell != nil && p.shell.works() {
		return p.shell, nil
	}
	made, err := dialADB(ctx, net.JoinHostPort("127.0.0.1", strconv.Itoa(p.adbPort)), p.key)
	if err != nil {
		return nil, err
	}
	p.shell = made
	return made, nil
}

// Used is how much memory and disk the phone has for itself, in bytes.
func (p *phone) Used() (memory, disk int64) {
	_ = filepath.WalkDir(p.dir, func(_ string, entry os.DirEntry, err error) error {
		if err != nil {
			return nil //nolint:nilerr // It was deleted meanwhile.
		}
		if info, err := entry.Info(); err == nil {
			disk += info.Sys().(*syscall.Stat_t).Blocks * 512
		}
		return nil
	})
	return process.Memory(p.cmd.Process.Pid), disk
}

// off ends the phone the slow way, so everything is on the disk. When it was
// started for that, the emulator saves it.
func (p *phone) off(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, offTime)
	defer cancel()
	if _, err := p.control.SetVmState(ctx, &control.VmRunState{State: control.VmRunState_SHUTDOWN}); err != nil {
		return p.explain(fmt.Errorf("could not turn the phone off: %w", err))
	}
	select {
	case <-p.done:
	case <-ctx.Done():
		return fmt.Errorf("the phone did not turn off: %w: %s", ctx.Err(), p.output)
	}
	if err := p.Err(); !errors.Is(err, errOff) {
		return err
	}
	return nil
}

// Close kills the emulator and deletes everything it had. It returns when both
// are done, and may be called twice.
func (p *phone) Close() error { return p.close() }

func (p *phone) closeOnce() error {
	if p.cmd != nil {
		_ = p.cmd.Process.Kill() // It may be gone already.
	}
	p.mu.Lock()
	p.closing = true
	shell := p.shell
	p.mu.Unlock()
	if p.cmd != nil {
		<-p.done
	}
	if shell != nil {
		_ = shell.Close()
	}
	if p.rpc != nil {
		_ = p.rpc.Close()
	}
	for _, conn := range []net.Conn{p.network, p.cell} {
		if conn != nil {
			_ = conn.Close()
		}
	}
	p.readers.Wait()
	_ = os.Remove(p.tempLink())
	var err error
	if p.pixels != nil {
		err = errors.Join(os.Remove(p.pixels.Name()), p.pixels.Close())
	}
	if p.memory != nil {
		err = errors.Join(err, p.memory.Close())
	}
	err = errors.Join(err, os.RemoveAll(p.dir))
	p.group.Give(p.user)
	return err
}
