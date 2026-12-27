package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/desktop"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
	"github.com/Freshboot/Freshboot/go/internal/screen"
	"github.com/Freshboot/Freshboot/go/internal/systems"
)

const systemsUsage = `freshboot-host systems builds systems without a server.

  systems list            what this version can build and what is there
  systems build SYSTEM    build a system, or build it again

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
	case command != "build" || system == "":
		flag.Usage()
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	s.log = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	order := systems.Order{System: protocol.SystemID(system), Refresh: *refresh}
	for license := range strings.SplitSeq(*accept, ",") {
		if license = strings.TrimSpace(license); license != "" {
			order.Accepted = append(order.Accepted, protocol.Accepted{License: protocol.ID(license), At: protocol.Now()})
		}
	}
	return s.build(ctx, store, order)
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

func (s settings) build(ctx context.Context, store *systems.Store, order systems.Order) error {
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
	desktops, err := desktop.New(ctx, desktop.Config{Qemu: s.qemu, Data: s.data, Systems: store, Helpers: s.helpers, Log: s.log})
	if err != nil {
		return err
	}
	defer desktops.Close()
	factory := systems.NewFactory(s.data, store, map[string]systems.Maker{protocol.Linux: desktops}, s.log)
	work, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	// Whoever stops this command does not want the rest later.
	defer context.AfterFunc(ctx, func() { cancel(systems.ErrCancelled) })()
	made, err := factory.Build(work, order, &printer{})
	if errors.Is(err, context.Canceled) {
		return systems.ErrCancelled
	}
	if err != nil {
		return err
	}
	fmt.Printf("%s is ready, it takes %d MB\n", made.Name, made.DiskMb)
	return nil
}

// printer shows a build in a terminal.
type printer struct {
	message string
	percent float64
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
func (*printer) Screen(screen.Source) {}
