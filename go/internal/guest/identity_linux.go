package guest

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func setIdentity(identity helper.Identity, now func() time.Time) error {
	defer goFirst()()
	return errors.Join(
		// First, everything after it may need random numbers.
		addRandomness(identity.Seed),
		setTimeZone(identity.TimeZone),
		setName(identity.Name),
		setMachineID(identity.Seed),
		// Last, a new time wakes up many programs.
		setTime(now()),
	)
}

// goFirst lets this goroutine run before all other programs until the returned
// function is called. Many of them wake up in a copy that just opened, and a
// person waits for this one.
func goFirst() func() {
	runtime.LockOSThread()
	policy := func(policy, priority uint32) error {
		return unix.SchedSetAttr(0, &unix.SchedAttr{Size: unix.SizeofSchedAttr, Policy: policy, Priority: priority}, 0)
	}
	if err := policy(unix.SCHED_FIFO, 1); err != nil {
		return runtime.UnlockOSThread
	}
	return func() {
		// A thread that can't go back must not run anything else. It ends with
		// its goroutine when it stays locked.
		if policy(unix.SCHED_NORMAL, 0) == nil {
			runtime.UnlockOSThread()
		}
	}
}

// addRandomness gives new data to the kernel and makes it use it at once.
func addRandomness(seed []byte) error {
	device, err := os.OpenFile("/dev/urandom", os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer func() { _ = device.Close() }()
	// struct rand_pool_info: bits, bytes, data
	info := binary.NativeEndian.AppendUint32(nil, uint32(len(seed)*8))
	info = binary.NativeEndian.AppendUint32(info, uint32(len(seed)))
	info = append(info, seed...)
	return onFile(device, func(fd int) error {
		if _, _, problem := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), unix.RNDADDENTROPY,
			uintptr(unsafe.Pointer(&info[0]))); problem != 0 { //nolint:gosec // The kernel reads a struct.
			return fmt.Errorf("new random data: %w", problem)
		}
		_, err := unix.IoctlRetInt(fd, unix.RNDRESEEDCRNG)
		return err
	})
}

func setTime(now time.Time) error {
	clock := unix.NsecToTimespec(now.UnixNano())
	if err := unix.ClockSettime(unix.CLOCK_REALTIME, &clock); err != nil {
		return fmt.Errorf("set the time: %w", err)
	}
	return nil
}

func setTimeZone(zone string) error {
	path := "/usr/share/zoneinfo/" + zone
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return protocol.Errorf(protocol.CodeBadRequest, "This system does not know the time zone %s", zone)
	}
	const link, next = "/etc/localtime", "/etc/localtime.freshboot"
	_ = os.Remove(next)
	if err := os.Symlink(path, next); err != nil {
		return err
	}
	if err := os.Rename(next, link); err != nil {
		return err
	}
	return replaceFile("/etc/timezone", zone+"\n") // Only Debian and Ubuntu have it.
}

func setName(name string) error {
	old, err := os.Hostname()
	if err != nil {
		return err
	}
	if err := unix.Sethostname([]byte(name)); err != nil {
		return fmt.Errorf("set the name: %w", err)
	}
	if err := overwrite("/etc/hostname", name+"\n", 0o644); err != nil {
		return err
	}
	hosts, err := os.ReadFile("/etc/hosts")
	if err != nil || old == "" {
		return nil //nolint:nilerr // Many systems work without it.
	}
	word := regexp.MustCompile(`(^|\s)` + regexp.QuoteMeta(old) + `([\s.]|$)`)
	lines := strings.SplitAfter(string(hosts), "\n")
	for i, line := range lines {
		lines[i] = word.ReplaceAllString(line, "${1}"+name+"${2}")
	}
	return replaceFile("/etc/hosts", strings.Join(lines, ""))
}

// setMachineID makes the id from the new random data, so no copy can have the
// one of another.
func setMachineID(seed []byte) error {
	sum := sha256.Sum256(append([]byte("machine-id"), seed...))
	// The bits that mark it as a random UUID, like systemd does.
	sum[6], sum[8] = sum[6]&0x0F|0x40, sum[8]&0x3F|0x80
	id := hex.EncodeToString(sum[:16]) + "\n"
	return errors.Join(
		overwrite("/etc/machine-id", id, 0o444),
		replaceFile("/var/lib/dbus/machine-id", id), // A link to the other one on most systems.
	)
}

// replaceFile writes a file only when it is there and different.
func replaceFile(path, content string) error {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil //nolint:nilerr // Not every system has it.
	}
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, []byte(content)) {
		return nil
	}
	return overwrite(path, content, info.Mode().Perm())
}

// overwrite writes a file in its old place on the disk. Emptying it first makes
// ext4 look for a new place, and that can take 100 ms in a copy.
func overwrite(path, content string, mode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE, mode) //nolint:gosec // The paths are fixed above.
	if err != nil {
		return err
	}
	_, err = file.WriteString(content)
	return errors.Join(err, file.Truncate(int64(len(content))), file.Close())
}

// afterIdentity does what nobody has to wait for. The journal has its folder
// by machine id. Without this journalctl would show nothing.
func afterIdentity() {
	time.Sleep(helper.IdentityRest)
	if _, err := os.Stat("/run/systemd/system"); err == nil {
		_ = exec.Command("systemctl", "restart", "systemd-journald.service").Run() //nolint:noctx // Short.
	}
}
