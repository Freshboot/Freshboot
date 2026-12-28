//go:build linux

package vm

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/process"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// These tests run real machines. scripts/test-machines.sh sets all of this up.
//
//	FRESHBOOT_TEST_QEMU   folder of our QEMU
//	FRESHBOOT_TEST_DISK   cloud image of a small Linux
//	FRESHBOOT_TEST_SEED   CD image made from testdata/seed
//	FRESHBOOT_TEST_DATA   folder for systems and machines
//	FRESHBOOT_TEST_OPENS  how many to open in a row
//	FRESHBOOT_TEST_P95    the most the slow ones may take, in ms
var (
	testSize    = protocol.MachineSize{CPUs: 2, MemoryMb: 1024}
	testDisplay = protocol.Display{Width: 1280, Height: 800}
)

func setting(name string, otherwise int) int {
	if n, err := strconv.Atoi(os.Getenv("FRESHBOOT_TEST_" + name)); err == nil {
		return n
	}
	return otherwise
}

func testConfig(data string) Config {
	return Config{
		Qemu:     os.Getenv("FRESHBOOT_TEST_QEMU"),
		Machines: filepath.Join(data, "machines"),
		Log:      slog.New(slog.NewTextHandler(os.Stderr, nil)),
		// 64 MB that every copy has at the same place in its memory.
		Settle: func(ctx context.Context, _ Image, v *VM) error {
			ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
			defer cancel()
			stop := context.AfterFunc(ctx, func() { _ = v.Helper().SetDeadline(time.Now()) })
			defer stop()
			for lines := bufio.NewReader(v.Helper()); ; {
				line, err := lines.ReadString('\n')
				if err != nil {
					return errors.Join(err, v.Err())
				}
				if line == "ready\n" {
					break
				}
			}
			_, err := ask(ctx, v, "mount -o remount,size=300M /dev/shm; yes saved | head -c 67108864 > /dev/shm/shared && sync && sleep 5")
			return err
		},
		// 16 of them are written to, so later copies have them from the start.
		// Whether they still have the right content is seen in "clean".
		Rehearse: func(ctx context.Context, _ Image, v *VM) (func(), error) {
			_, err := ask(ctx, v, "yes learned | head -c 16777216 | dd of=/dev/shm/shared conv=notrunc bs=1M 2>/dev/null")
			return func() {}, err
		},
	}
}

// ask runs a command in a machine.
func ask(ctx context.Context, v *VM, command string) (string, error) {
	stop := context.AfterFunc(ctx, func() { _ = v.Helper().SetDeadline(time.Now()) })
	defer stop()
	if _, err := io.WriteString(v.Helper(), command+"\n"); err != nil {
		return "", err
	}
	line, err := bufio.NewReader(v.Helper()).ReadString('\n')
	if err != nil {
		return "", errors.Join(err, v.Err())
	}
	code, text, _ := strings.Cut(strings.TrimSpace(line), " ")
	out, err := base64.StdEncoding.DecodeString(text)
	if err == nil && code != "0" {
		err = fmt.Errorf("%q ended with %s: %s", command, code, out)
	}
	return strings.TrimSpace(string(out)), err
}

type lab struct {
	*testing.T
	engine *Engine
	image  Image
	data   string
}

func (l lab) open(t *testing.T, name string) *VM {
	t.Helper()
	v, err := l.engine.Open(t.Context(), l.image, Spec{Machine: protocol.ID(name), Size: testSize, Display: testDisplay})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = v.Close() })
	return v
}

func (l lab) ask(t *testing.T, v *VM, command string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	out, err := ask(ctx, v, command)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// hashes has the hash of every file of the system.
func (l lab) hashes(t *testing.T) map[string]string {
	t.Helper()
	all := map[string]string{}
	err := filepath.WalkDir(l.image.Dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer func() { _ = file.Close() }()
		hash := sha256.New()
		_, err = io.Copy(hash, file)
		all[strings.TrimPrefix(path, l.image.Dir)] = hex.EncodeToString(hash.Sum(nil))
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return all
}

// nothingLeft checks that no process, folder or user is in use any more.
func (l lab) nothingLeft(t *testing.T) {
	t.Helper()
	if found := l.processes(t); len(found) > 0 {
		t.Errorf("processes are left: %v", found)
	}
	entries, err := os.ReadDir(l.engine.config.Machines)
	if err != nil || len(entries) > 0 {
		t.Errorf("files are left: %v %v", entries, err)
	}
	if free := l.engine.group.Free(); free != users {
		t.Errorf("%d of %d users are free", free, users)
	}
}

func (l lab) processes(t *testing.T) (found []string) {
	t.Helper()
	all, err := filepath.Glob("/proc/[0-9]*")
	if err != nil {
		t.Fatal(err)
	}
	for _, one := range all {
		command, _ := os.ReadFile(one + "/cmdline")
		if bytes.Contains(command, []byte(l.engine.config.Machines+"/")) {
			found = append(found, one)
		}
	}
	return found
}

func TestMachines(t *testing.T) {
	data := os.Getenv("FRESHBOOT_TEST_DATA")
	if data == "" {
		t.Skip("real machines are tested by scripts/test-machines.sh")
	}
	engine, err := New(t.Context(), testConfig(data))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(engine.Close)
	t.Logf("this host: %+v", engine.host)
	l := lab{T: t, engine: engine, data: data}
	l.install(t)
	for _, test := range []struct {
		name string
		run  func(lab, *testing.T)
	}{
		{"process", lab.testProcess},
		{"sockets", lab.testSockets},
		{"touched", lab.testTouched},
		{"clean", lab.testClean},
		{"identity", lab.testIdentity},
		{"speed", lab.testSpeed},
		{"cold", lab.testCold},
		{"end", lab.testEnd},
		{"crash", lab.testCrash},
		{"changed", lab.testChanged},
	} {
		if !t.Run(test.name, func(t *testing.T) { test.run(l, t) }) {
			continue
		}
		l.nothingLeft(t)
	}
}

func (l *lab) install(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	image := Image{Dir: filepath.Join(l.data, "system"), System: "test", Profile: "linux", DiskGB: 8}
	if done, err := LoadImage(image.Dir); err == nil {
		t.Log("using the system that is there")
		l.image = done
		l.save(ctx, t)
		return
	}
	started := time.Now()
	image, err := l.engine.Create(ctx, image, os.Getenv("FRESHBOOT_TEST_DISK"))
	if err != nil {
		t.Fatal(err)
	}
	spec := Spec{Machine: "install", Size: testSize, Display: testDisplay, Media: []string{os.Getenv("FRESHBOOT_TEST_SEED")}}
	v, err := l.engine.Build(ctx, image, spec)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = v.Close() }()
	select {
	case <-v.Done():
	case <-ctx.Done():
		t.Fatal("the system did not turn itself off")
	}
	if !errors.Is(v.Err(), ErrOff) {
		t.Fatal(v.Err())
	}
	if err := v.Close(); err != nil {
		t.Fatal(err)
	}
	t.Logf("installed in %v", time.Since(started).Round(time.Second))
	if l.image, err = LoadImage(image.Dir); err != nil {
		t.Fatal(err)
	}
	if err := l.engine.Fits(l.image, testSize); !errors.Is(err, ErrNotSaved) {
		t.Fatalf("it is not saved yet, but got %v", err)
	}
	l.save(ctx, t)
}

func (l lab) save(ctx context.Context, t *testing.T) {
	started := time.Now()
	// Two at once must save it only once.
	var both sync.WaitGroup
	for range 2 {
		both.Go(func() {
			if err := l.engine.Prepare(ctx, l.image, testSize); err != nil {
				t.Error(err)
			}
		})
	}
	both.Wait()
	if t.Failed() {
		t.FailNow()
	}
	t.Logf("saved in %v", time.Since(started).Round(100*time.Millisecond))
	entries, _ := filepath.Glob(l.image.saved(testSize) + "/*")
	for _, path := range entries {
		if info, err := os.Stat(path); err == nil {
			t.Logf("%s: %d MB, %d MB on the disk", filepath.Base(path), info.Size()>>20, info.Sys().(*syscall.Stat_t).Blocks*512>>20)
		}
	}
}

func (l lab) testTouched(t *testing.T) {
	v := l.open(t, "touched")
	err := v.asUser(func() error {
		pages, _, err := v.touched(int64(testSize.MemoryMb) << 20)
		t.Logf("a new copy has %d pages of its own", len(pages))
		if len(pages) < 16<<20/pageSize {
			t.Error("the pages of the first copy are not there")
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func (l lab) testProcess(t *testing.T) {
	v, other := l.open(t, "one"), l.open(t, "two")
	proc := fmt.Sprintf("/proc/%d/", v.cmd.Process.Pid)
	status := map[string]string{}
	text, err := os.ReadFile(proc + "status")
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.Lines(string(text)) {
		name, value, _ := strings.Cut(line, ":")
		status[name] = strings.Join(strings.Fields(value), " ")
	}
	id := strconv.Itoa(v.user)
	for name, want := range map[string]string{
		"Name": "qemu-system-x86", "Uid": strings.Join([]string{id, id, id, id}, " "), "Gid": strings.Join([]string{id, id, id, id}, " "),
		"Groups": "", "Seccomp": "2", "Seccomp_filters": "3", "NoNewPrivs": "1", "CapEff": "0000000000000000", "CapPrm": "0000000000000000", "CapInh": "0000000000000000",
	} {
		if status[name] != want {
			t.Errorf("%s is %q and not %q", name, status[name], want)
		}
	}
	if v.user < firstUser || v.user == other.user {
		t.Errorf("the users are %d and %d", v.user, other.user)
	}
	if env := look(t, v, "cat", proc+"environ"); strings.Trim(env, "\x00") != "TMPDIR="+v.dir {
		t.Errorf("the environment is %q", env)
	}
	limits, err := os.ReadFile(proc + "limits")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{fmt.Sprintf("Max core file size %d %[1]d", process.NoCore()), "Max processes 256 256", "Max open files 1024 1024"} {
		if !strings.Contains(strings.Join(strings.Fields(string(limits)), " "), want) {
			t.Errorf("a limit is missing: %s", want)
		}
	}
	info, err := os.Stat(v.dir)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o700 || int(info.Sys().(*syscall.Stat_t).Uid) != v.user {
		t.Errorf("the folder is %v of %d", info.Mode(), info.Sys().(*syscall.Stat_t).Uid)
	}
	// Every map of the saved memory is private, so no write can reach another
	// machine or the file.
	found := 0
	for line := range strings.Lines(look(t, v, "cat", proc+"maps")) {
		if strings.Contains(line, l.image.Dir) {
			found++
			if fields := strings.Fields(line); len(fields) < 2 || !strings.HasSuffix(fields[1], "p") {
				t.Errorf("the saved memory is mapped shared: %s", line)
			}
		}
	}
	if found == 0 {
		t.Error("the saved memory is not mapped at all")
	}
	// "dd" keeps the memory out of crash dumps.
	_, after, _ := strings.Cut(look(t, v, "cat", proc+"smaps"), l.image.saved(testSize)+"/"+memoryFile)
	if _, flags, _ := strings.Cut(after, "VmFlags:"); !strings.Contains(strings.SplitN(flags, "\n", 2)[0], " dd") {
		t.Error("the memory would be in a crash dump")
	}
	// And no file of the system is open for writing.
	modes := map[string]int64{}
	for line := range strings.Lines(look(t, v, "grep", "-r", "^flags:", proc+"fdinfo")) {
		file, flags, _ := strings.Cut(line, ":flags:")
		mode, err := strconv.ParseInt(strings.TrimSpace(flags), 8, 64)
		if err != nil {
			t.Fatal(err)
		}
		modes[filepath.Base(file)] = mode
	}
	for line := range strings.Lines(look(t, v, "find", proc+"fd", "-type", "l", "-printf", "%f %l\n")) {
		fd, path, _ := strings.Cut(strings.TrimSpace(line), " ")
		mode, known := modes[fd]
		if !known {
			t.Errorf("nobody knows how %s is open", path)
		}
		if strings.HasPrefix(path, l.image.Dir) && mode&syscall.O_ACCMODE != syscall.O_RDONLY {
			t.Errorf("%s is open for writing", path)
		}
		if !strings.HasPrefix(path, l.data) && strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "/dev/") &&
			!strings.HasPrefix(path, "/memfd:") && // The picture, which the screen gets.
			!strings.HasPrefix(path, "/opt/qemu") && !strings.HasPrefix(path, l.engine.config.Qemu) {
			t.Errorf("it has %s open", path)
		}
	}
}

// look runs a program as the user of a machine. Root in a container may not see
// everything in /proc of another user.
func look(t *testing.T, v *VM, name string, args ...string) string {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(v.user), Gid: uint32(v.user)}}
	out, err := cmd.Output()
	if err != nil || len(out) == 0 {
		t.Fatalf("%s %v: %v", name, args, err)
	}
	return string(out)
}

// testSockets checks what the packages screen and netwall build on.
func (l lab) testSockets(t *testing.T) {
	v := l.open(t, "sockets")
	deadline := time.Now().Add(10 * time.Second)
	_, _ = v.Display().SetDeadline(deadline), v.Network().SetDeadline(deadline)
	// The greeting of D-Bus: we are user 0, written as hex of its digits.
	if _, err := io.WriteString(v.Display(), "\x00AUTH EXTERNAL 30\r\n"); err != nil {
		t.Fatal(err)
	}
	if line, err := bufio.NewReader(v.Display()).ReadString('\n'); err != nil || !strings.HasPrefix(line, "OK ") {
		t.Errorf("the screen answers %q (%v)", line, err)
	}
	// QEMU announces a copy to the network with a frame of its own.
	head := make([]byte, 4)
	if _, err := io.ReadFull(v.Network(), head); err != nil {
		t.Fatal(err)
	}
	frame := make([]byte, min(binary.BigEndian.Uint32(head), 65535))
	if _, err := io.ReadFull(v.Network(), frame); err != nil || len(frame) < 14 {
		t.Fatalf("got a frame of %d bytes (%v)", len(frame), err)
	}
	if from := net.HardwareAddr(frame[6:12]).String(); from != "52:54:00:fb:00:01" {
		t.Errorf("the frame is from %s", from)
	}
}

func (l lab) testClean(t *testing.T) {
	before := l.hashes(t)
	letters := []string{"a", "b", "c"}
	machines := make([]*VM, len(letters))
	for i, letter := range letters {
		machines[i] = l.open(t, "clean-"+letter)
	}
	want := l.ask(t, machines[0], "md5sum < /dev/shm/shared")
	// All write to the same pages at the same time, again and again.
	var wait sync.WaitGroup
	for i, letter := range letters {
		wait.Go(func() {
			ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
			defer cancel()
			out, err := ask(ctx, machines[i], "for i in 1 2 3; do yes secret-"+letter+" | head -c 67108864 | dd of=/dev/shm/shared conv=notrunc bs=1M 2>/dev/null; done;"+
				"yes secret-"+letter+" | head -c 67108864 | cmp - /dev/shm/shared && "+
				"yes secret-"+letter+" | head -c 100000000 > /root/secret && sync && echo secret-"+letter+" >> /etc/hostname && sync && md5sum < /root/secret")
			if err != nil || out == "" {
				t.Errorf("machine %s could not write: %v", letter, err)
			}
		})
	}
	wait.Wait()
	next := l.open(t, "clean-next")
	if got := l.ask(t, next, "md5sum < /dev/shm/shared"); got != want {
		t.Error("the next copy has other memory")
	}
	if got := l.ask(t, next, "ls /root/secret 2>&1; grep -c secret /etc/hostname; true"); !strings.Contains(got, "No such file") || !strings.HasSuffix(got, "0") {
		t.Errorf("the next copy has files of another one: %s", got)
	}
	for _, v := range append(machines, next) {
		if err := v.Close(); err != nil {
			t.Error(err)
		}
	}
	after := l.hashes(t)
	for name, hash := range before {
		if after[name] != hash {
			t.Errorf("%s was changed", name)
		}
	}
	if len(before) != len(after) || len(before) < 9 {
		t.Errorf("there were %d files, now %d", len(before), len(after))
	}
	t.Logf("%d files have the same hash as before", len(before))
}

func (l lab) testIdentity(t *testing.T) {
	one, two := l.open(t, "one"), l.open(t, "two")
	random := "head -c 16 /dev/urandom | od -An -tx1"
	if l.ask(t, one, random) == l.ask(t, two, random) {
		t.Error("two copies have the same random numbers")
	}
	clock, err := strconv.ParseInt(l.ask(t, one, "cat /sys/class/rtc/rtc0/since_epoch"), 10, 64)
	if off := time.Since(time.Unix(clock, 0)); err != nil || off.Abs() > 3*time.Second {
		t.Errorf("the hardware clock is off by %v (%v)", off, err)
	}
	system, err := strconv.ParseInt(l.ask(t, one, "date +%s"), 10, 64)
	t.Logf("the clock of the system is %v behind (%v), the helper sets it", time.Since(time.Unix(system, 0)).Round(time.Second), err)
}

// memory gives what a process has for itself, in MB.
func memory(t *testing.T, v *VM) int {
	t.Helper()
	for line := range strings.Lines(look(t, v, "cat", fmt.Sprintf("/proc/%d/smaps_rollup", v.cmd.Process.Pid))) {
		if fields := strings.Fields(line); fields[0] == "Anonymous:" {
			kb, _ := strconv.Atoi(fields[1])
			return kb >> 10
		}
	}
	t.Fatal("Linux does not say how much memory it uses")
	return 0
}

func share(all []time.Duration, percent int) time.Duration {
	sorted := slices.Sorted(slices.Values(all))
	return sorted[min(len(sorted)-1, len(sorted)*percent/100)].Round(time.Millisecond)
}

func (l lab) testSpeed(t *testing.T) {
	var opens, answers, closes []time.Duration
	var own []int
	for i := range setting("OPENS", 10) {
		started := time.Now()
		v := l.open(t, fmt.Sprintf("row-%d", i))
		opens = append(opens, time.Since(started))
		l.ask(t, v, "true")
		answers = append(answers, time.Since(started))
		own = append(own, memory(t, v))
		started = time.Now()
		if err := v.Close(); err != nil {
			t.Fatal(err)
		}
		closes = append(closes, time.Since(started))
	}
	slices.Sort(own)
	t.Logf("%d in a row: running after p50 %v, p95 %v, max %v", len(opens), share(opens, 50), share(opens, 95), share(opens, 100))
	t.Logf("first answer from inside after p50 %v, p95 %v", share(answers, 50), share(answers, 95))
	t.Logf("closed after p50 %v, p95 %v", share(closes, 50), share(closes, 95))
	t.Logf("own memory after the first answer: p50 %d MB, max %d MB", own[len(own)/2], own[len(own)-1])
	if most := time.Duration(setting("P95", 3000)) * time.Millisecond; share(opens, 95) > most {
		t.Errorf("p95 is over %v", most)
	}
	l.nothingLeft(t)

	machines, took := make([]*VM, 5), make([]time.Duration, 5)
	var wait sync.WaitGroup
	for i := range machines {
		wait.Go(func() {
			started := time.Now()
			spec := Spec{Machine: protocol.ID(fmt.Sprintf("side-%d", i)), Size: testSize, Display: testDisplay}
			var err error
			if machines[i], err = l.engine.Open(t.Context(), l.image, spec); err != nil {
				t.Error(err)
			}
			took[i] = time.Since(started)
		})
	}
	wait.Wait()
	t.Logf("5 at once: running after p50 %v, the last after %v", share(took, 50), share(took, 100))
	for _, v := range machines {
		if v != nil {
			l.ask(t, v, "true")
			_ = v.Close()
		}
	}
}

// testCold compares the first copy after a start of the server, with the system
// still on the disk and read ahead.
func (l lab) testCold(t *testing.T) {
	const rounds = 5
	for _, ahead := range []bool{false, true} {
		var running, answers, reads []time.Duration
		for range rounds {
			unix.Sync()
			if err := os.WriteFile("/proc/sys/vm/drop_caches", []byte("3"), 0); err != nil {
				t.Skip("only root outside of a container can empty the cache")
			}
			started := time.Now()
			if ahead {
				if err := l.engine.Prepare(t.Context(), l.image, testSize); err != nil {
					t.Fatal(err)
				}
			}
			reads = append(reads, time.Since(started))
			started = time.Now()
			v := l.open(t, "cold")
			running = append(running, time.Since(started))
			l.ask(t, v, "true")
			answers = append(answers, time.Since(started))
			_ = v.Close()
		}
		t.Logf("read ahead %t (in %v): running after p50 %v, max %v, first answer after p50 %v, max %v", ahead,
			share(reads, 50), share(running, 50), share(running, 100), share(answers, 50), share(answers, 100))
	}
}

func (l lab) testEnd(t *testing.T) {
	v := l.open(t, "end")
	if err := syscall.Kill(v.cmd.Process.Pid, syscall.SIGSEGV); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	select {
	case <-v.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("nobody noticed that QEMU died")
	}
	t.Logf("noticed after %v: %v", time.Since(started).Round(time.Millisecond), v.Err())
	if err := v.Err(); err == nil || errors.Is(err, ErrOff) || !strings.Contains(err.Error(), "segmentation fault") ||
		(process.NoCore() == 1 && strings.Contains(err.Error(), "core dumped")) {
		t.Errorf("the reason is %v", err)
	}
	if err := errors.Join(v.Close(), v.Close()); err != nil {
		t.Error(err)
	}

	// A wipe: the same name again, with nothing from before.
	v = l.open(t, "end")
	l.ask(t, v, "touch /root/old && sync")
	if err := v.Close(); err != nil || v.Err() != nil {
		t.Errorf("closing gives %v and %v", err, v.Err())
	}
	v = l.open(t, "end")
	l.ask(t, v, "test ! -e /root/old")
	if _, err := l.engine.Open(t.Context(), l.image, Spec{Machine: "end", Size: testSize}); err == nil {
		t.Error("the same name was opened twice")
	}

	l.ask(t, v, "(sleep 0.2; poweroff -f) >/dev/null 2>&1 &")
	select {
	case <-v.Done():
	case <-time.After(20 * time.Second):
		t.Fatal("it did not turn itself off")
	}
	if !errors.Is(v.Err(), ErrOff) {
		t.Errorf("a machine that is off says %v", v.Err())
	}
}

// testCrash kills a whole program that runs a machine.
func (l lab) testCrash(t *testing.T) {
	data := filepath.Join(l.data, "crash")
	crash := exec.Command(os.Args[0], "-test.run=^TestCrashing$", "-test.v")
	crash.Env = append(os.Environ(), "FRESHBOOT_TEST_CRASH="+data, "FRESHBOOT_TEST_SYSTEM="+l.image.Dir)
	out, err := crash.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := crash.Start(); err != nil {
		t.Fatal(err)
	}
	pid := 0
	for lines := bufio.NewScanner(out); pid == 0 && lines.Scan(); {
		_, _ = fmt.Sscanf(lines.Text(), "running %d", &pid)
	}
	if pid == 0 {
		t.Fatal("the other program could not open a machine")
	}
	if _, err := New(t.Context(), testConfig(data)); err == nil {
		t.Error("two programs may use the same folder")
	}
	_ = crash.Process.Kill()
	_ = crash.Wait()
	gone := false
	for range 100 {
		if gone = syscall.Kill(pid, 0) != nil; gone {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !gone {
		t.Error("QEMU lives on without its host program")
	}

	// Should one survive all the same, the next start ends it.
	machines := filepath.Join(data, "machines")
	left := exec.Command("/bin/sleep", "300")
	left.Args[0] = machines + "/left/disk"
	left.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: firstUser + 7, Gid: firstUser + 7}}
	if err := left.Start(); err != nil {
		t.Fatal(err)
	}
	// Its command line is only there a moment after it started.
	for command := []byte(nil); len(command) == 0; time.Sleep(time.Millisecond) {
		if command, err = os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", left.Process.Pid)); err != nil {
			t.Fatal(err)
		}
	}
	ended := make(chan error, 1)
	go func() { ended <- left.Wait() }()
	if entries, _ := os.ReadDir(machines); len(entries) != 1 {
		t.Errorf("the crash should leave one folder and not %d", len(entries))
	}
	next, err := New(t.Context(), testConfig(data))
	if err != nil {
		t.Fatal(err)
	}
	defer next.Close()
	select {
	case err := <-ended:
		t.Logf("the process that was left is gone: %v", err)
	case <-time.After(time.Second):
		t.Error("a process from before is still there")
		_ = left.Process.Kill()
	}
	lab{engine: next, image: l.image}.nothingLeft(t)
}

// TestCrashing is the program that testCrash kills.
func TestCrashing(t *testing.T) {
	data := os.Getenv("FRESHBOOT_TEST_CRASH")
	if data == "" {
		t.Skip("only for testCrash")
	}
	engine, err := New(t.Context(), testConfig(data))
	if err != nil {
		t.Fatal(err)
	}
	image, err := LoadImage(os.Getenv("FRESHBOOT_TEST_SYSTEM"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := engine.Open(t.Context(), image, Spec{Machine: "crash", Size: testSize, Display: testDisplay})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("running %d\n", v.cmd.Process.Pid)
	time.Sleep(time.Minute)
}

// testChanged moves the system to another processor, to the hardware Windows
// gets and to another QEMU.
func (l lab) testChanged(t *testing.T) {
	installed := l.hashes(t)["/"+diskFile]
	check := func(e *Engine) {
		t.Helper()
		err := e.Fits(l.image, testSize)
		if err == nil || errors.Is(err, ErrNotSaved) {
			t.Fatalf("it should not fit, but got %v", err)
		}
		t.Logf("does not fit: %v", err)
		v, err := e.Open(t.Context(), l.image, Spec{Machine: "changed", Size: testSize, Display: testDisplay})
		if err != nil {
			t.Fatal(err)
		}
		if got := l.ask(t, v, "echo works"); got != "works" {
			t.Errorf("the new copy says %q", got)
		}
		if err := errors.Join(v.Close(), e.Fits(l.image, testSize)); err != nil {
			t.Error(err)
		}
	}

	path := filepath.Join(l.image.saved(testSize), savedFile)
	var was saved
	if err := readJSON(path, &was); err != nil {
		t.Fatal(err)
	}
	was.Fits.Processor = "another"
	if err := writeJSON(path, was); err != nil {
		t.Fatal(err)
	}
	check(l.engine)
	l.image.Profile = "windows"
	check(l.engine)
	l.image.Profile = "linux"

	// The same QEMU with something behind its end is another program that works.
	config := testConfig(filepath.Join(l.data, "other"))
	other := filepath.Join(t.TempDir(), "qemu")
	if out, err := exec.Command("cp", "-r", config.Qemu, other).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	program, err := os.OpenFile(filepath.Join(other, "bin/qemu-system-x86_64"), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = program.WriteString("changed")
	if err := errors.Join(err, program.Close()); err != nil {
		t.Fatal(err)
	}
	config.Qemu = other
	// Nobody else can get into the folder of a test, so it can't be started.
	started := time.Now()
	if _, err := New(t.Context(), config); err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Errorf("a QEMU that does not start gives %v", err)
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Errorf("that took %s to notice", took)
	}
	//nolint:gosec // The user of the machine has to get there.
	if err := os.Chmod(filepath.Dir(filepath.Dir(other)), 0o711); err != nil {
		t.Fatal(err)
	}
	engine, err := New(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	check(engine)
	if l.hashes(t)["/"+diskFile] != installed {
		t.Error("the system was installed again")
	}
}
