// Command freshboot-host runs machines on a server for Freshboot.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/Freshboot/Freshboot/go/internal/fake"
	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/version"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "freshboot-host:", err)
		os.Exit(1)
	}
}

func run() error {
	server := flag.String("server", env("FRESHBOOT_SERVER", "http://127.0.0.1:8400"), "address of the Freshboot server, or FRESHBOOT_SERVER")
	tokenFile := flag.String("token-file", env("FRESHBOOT_HOST_TOKEN_FILE", "/data/keys/host-token"), "file with the host token, or FRESHBOOT_HOST_TOKEN_FILE")
	useFake := flag.Bool("fake", false, "make up machines instead of running them")
	showVersion := flag.Bool("version", false, "print the version")
	flag.Parse()
	if *showVersion {
		fmt.Println(version.Version)
		return nil
	}
	if !*useFake {
		return errors.New("this version can only run made up machines, start it with --fake")
	}
	token, err := os.ReadFile(*tokenFile)
	if err != nil {
		return fmt.Errorf("could not read the host token: %w", err)
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	link, err := host.NewLink(*server, strings.TrimSpace(string(token)), fake.New(version.Version), log)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	link.Run(ctx)
	return nil
}

func env(name, otherwise string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return otherwise
}
