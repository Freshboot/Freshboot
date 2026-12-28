//go:build linux

package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/android"
	"github.com/Freshboot/Freshboot/go/internal/desktop"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

const systemsUsage = `freshboot-host systems builds systems without a server.

  systems list            what this version can build and what is there
  systems build SYSTEM    build a system, or build it again
  systems learn SYSTEM    list again what a clean machine of a system has and
                          what changes in it by itself. It takes 20 minutes

A system that is there keeps working when a build fails. While a host runs on
the same data folder, use the web page.
`

// buildSystems is for servers without a web page, and for tests.
func buildSystems() error {
	command := ""
	if len(os.Args) > 1 {
		command = os.Args[1]
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	var s settings
	commonFlags(&s)
	helperFlag(&s)
	refresh := flag.Bool("refresh", false, "only update the packages of the system that is there")
	from := flag.String("from", "", "what to build Windows from: publisher, evaluation or the path of an ISO file")
	key := flag.String("key", "", "file with your license key for Windows, for an own ISO file")
	pictures := flag.String("pictures", "", "folder that gets pictures of the screen while it builds")
	accept := flag.String("accept", "", "licenses that you read and accept, like windows")
	flag.Usage = func() {
		fmt.Fprint(os.Stderr, systemsUsage, "\n")
		flag.PrintDefaults()
	}
	// The system may stand before the flags.
	system := ""
	if len(os.Args) > 1 && !strings.HasPrefix(os.Args[1], "-") {
		system = os.Args[1]
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	flag.Parse()
	if system == "" {
		system = flag.Arg(0)
	}
	if err := s.dataFolder(); err != nil {
		return err
	}
	store := systems.NewStore(s.data)
	switch {
	case command == "list":
		return list(store)
	case command != "build" && command != "learn" || system == "":
		flag.Usage()
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	s.log = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	if command == "learn" {
		return s.learn(ctx, store, protocol.SystemID(system))
	}
	order := systems.Order{System: protocol.SystemID(system), Refresh: *refresh}
	for license := range strings.SplitSeq(*accept, ",") {
		if license = strings.TrimSpace(license); license != "" {
			order.Accepted = append(order.Accepted, protocol.Accepted{License: protocol.ID(license), At: protocol.Now()})
		}
	}
	var err error
	if order.Source, err = s.source(*from, *key); err != nil {
		return err
	}
	return s.build(ctx, store, order, *pictures)
}

// source reads what somebody wants to build from. Files from elsewhere are linked
// into the folder for them.
func (s settings) source(from, keyFile string) (*protocol.BuildSource, error) {
	source := &protocol.BuildSource{Kind: from}
	if keyFile != "" {
		key, err := os.ReadFile(keyFile)
		if err != nil {
			return nil, err
		}
		source.Key = strings.TrimSpace(string(key))
	}
	switch from {
	case "", protocol.FromPublisher, protocol.FromEvaluation:
		if from == "" && source.Key == "" {
			return nil, nil //nolint:nilnil // Nil means that nobody cares.
		}
		return source, nil
	}
	path, err := filepath.Abs(from)
	if err != nil {
		return nil, err
	}
	source.Kind, source.Name = protocol.FromFile, filepath.Base(path)
	folder := filepath.Join(s.data, systems.OwnFolder)
	if filepath.Dir(path) == folder {
		return source, nil
	}
	link := filepath.Join(folder, source.Name)
	_ = os.Remove(link + ".new")
	return source, errors.Join(os.MkdirAll(folder, 0o700), os.Symlink(path, link+".new"), os.Rename(link+".new", link))
}

func list(store *systems.Store) error {
	all, err := store.List()
	if err != nil {
		return err
	}
	for _, system := range all {
		state := system.State
		if state == protocol.SystemReady {
			state = fmt.Sprintf("%s, %d days old, %d MB", state, int(time.Since(system.BuiltAt).Hours()/24), system.DiskMb)
		}
		fmt.Printf("%-18s %-18s %s\n", system.ID, system.Name, state)
	}
	return nil
}

func (s settings) build(ctx context.Context, store *systems.Store, order systems.Order, pictures string) error {
	all := systems.Definitions()
	at := slices.IndexFunc(all, func(d systems.Definition) bool { return d.ID == order.System })
	if at < 0 {
		return fmt.Errorf("there is no system called %s, see freshboot-host systems list", order.System)
	}
	for _, license := range all[at].Licenses {
		if !slices.ContainsFunc(order.Accepted, func(a protocol.Accepted) bool { return a.License == license }) {
			return fmt.Errorf("%s needs a license. Read it and add -accept %s", all[at].Name, license)
		}
	}
	family := all[at].Family
	maker, end, err := s.maker(ctx, family, store)
	if err != nil {
		return err
	}
	defer end()
	factory := systems.NewFactory(s.data, store, map[string]systems.Maker{family: maker}, s.log)
	work, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	// Whoever stops this command does not want the rest later.
	defer context.AfterFunc(ctx, func() { cancel(systems.ErrCancelled) })()
	made, err := factory.Build(work, order, &printer{pictures: pictures})
	if errors.Is(err, context.Canceled) {
		return systems.ErrCancelled
	}
	if err != nil {
		return err
	}
	fmt.Printf("%s is ready, it takes %d MB\n", made.Name, made.DiskMb)
	return nil
}

// learn makes the lists that machines are compared with. A system from before
// there were any does not need a whole build for them.
func (s settings) learn(ctx context.Context, store *systems.Store, id protocol.SystemID) error {
	all := systems.Definitions()
	at := slices.IndexFunc(all, func(d systems.Definition) bool { return d.ID == id })
	if at < 0 || all[at].Family == protocol.Android {
		return fmt.Errorf("there is no Windows or Linux called %s, see freshboot-host systems list", id)
	}
	dir, done, err := store.Use(id)
	if err != nil {
		return err
	}
	defer done()
	desktops, err := desktop.New(ctx, desktop.Config{Qemu: s.qemu, Data: s.data, Systems: store, Helpers: s.helpers, Log: s.log})
	if err != nil {
		return err
	}
	defer desktops.Close()
	return desktops.Learn(ctx, systems.NewJob(all[at], dir, os.Stderr, &printer{}))
}

// maker gives who builds a family of systems, and what ends it.
func (s settings) maker(ctx context.Context, family string, store *systems.Store) (systems.Maker, func(), error) {
	if family == protocol.Android {
		phones, err := android.New(android.Config{Data: s.data, Systems: store, Log: s.log})
		if err != nil {
			return nil, nil, err
		}
		return phones, phones.Close, nil
	}
	desktops, err := desktop.New(ctx, desktop.Config{Qemu: s.qemu, Data: s.data, Systems: store, Helpers: s.helpers, Log: s.log})
	if err != nil {
		return nil, nil, err
	}
	return desktops, desktops.Close, nil
}

// printer shows a build in a terminal.
type printer struct {
	message string
	percent float64
	// pictures is a folder for pictures of the screen, or empty.
	pictures string
	stop     func()
}

// Progress implements systems.Watch.
func (p *printer) Progress(now protocol.BuildProgress) {
	percent, text := 0.0, ""
	if now.Percent != nil {
		percent = *now.Percent
		text = fmt.Sprintf(" %.0f%%", percent)
	}
	if now.Message == p.message && percent < p.percent+10 {
		return
	}
	p.message, p.percent = now.Message, percent
	fmt.Printf("%s [%d/%d] %s%s\n", time.Now().Format(time.TimeOnly), now.Number, now.Steps, now.Message, text)
}

// Screen implements systems.Watch. A terminal can't show it.
func (p *printer) Screen(source screen.Source) {
	if p.stop != nil {
		p.stop()
		p.stop = nil
	}
	if p.pictures == "" || source == nil {
		return
	}
	session, err := screen.New(source, screen.Options{})
	if err != nil {
		return
	}
	ctx, stop := context.WithCancel(context.Background())
	p.stop = stop
	go p.keepPictures(ctx, session)
}

// keepPictures writes one whenever the screen looks different.
func (p *printer) keepPictures(ctx context.Context, session *screen.Session) {
	var last []byte
	for ctx.Err() == nil {
		picture, err := session.Screenshot(ctx)
		if err == nil && !bytes.Equal(picture, last) {
			last = picture
			_ = os.WriteFile(filepath.Join(p.pictures, time.Now().Format("150405")+".png"), picture, 0o600)
		}
		select {
		case <-ctx.Done():
		case <-time.After(5 * time.Second):
		}
	}
}
