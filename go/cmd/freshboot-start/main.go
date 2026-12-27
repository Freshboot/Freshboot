//go:build linux

// Command freshboot-start is the first program in the container. It starts the
// server and the host program, each with only the rights it needs, and starts
// one again when it crashes. FRESHBOOT_MODE says which ones run.
package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	modeAll    = "all"
	modeServer = "server"
	modeHost   = "host"
)

func main() {
	config, err := readConfig(os.Getenv)
	if err == nil {
		if len(os.Args) > 1 && os.Args[1] == "health" {
			err = config.health()
		} else {
			err = config.start()
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Freshboot can't start:", err)
		os.Exit(1)
	}
}

type config struct {
	mode, data string
	// server is where the server in this container listens.
	server string
}

func readConfig(env func(string) string) (config, error) {
	or := func(name, otherwise string) string {
		if value := env(name); value != "" {
			return value
		}
		return otherwise
	}
	c := config{mode: or("FRESHBOOT_MODE", modeAll), data: filepath.Clean(or("FRESHBOOT_DATA", "/data"))}
	if !slices.Contains([]string{modeAll, modeServer, modeHost}, c.mode) {
		return c, fmt.Errorf("FRESHBOOT_MODE is %q. It can be all, server or host", c.mode)
	}
	address := or("FRESHBOOT_BIND", "0.0.0.0")
	if ip := net.ParseIP(address); ip != nil && ip.IsUnspecified() {
		address = "127.0.0.1"
	}
	c.server = "http://" + net.JoinHostPort(address, or("FRESHBOOT_PORT", "8400"))
	return c, nil
}

func (c config) start() error {
	root := os.Geteuid() == 0
	if !root && c.mode != modeServer {
		return fmt.Errorf("the container has to start as root, so remove --user or user:. " +
			"The server then runs as a user without rights, and the host gives each machine a user of its own")
	}
	if root {
		if err := dropRights(); err != nil {
			return fmt.Errorf("could not give up rights: %w", err)
		}
	}
	if err := prepareData(c.data, c.mode != modeHost, root); err != nil {
		return err
	}

	signals := make(chan os.Signal, 16)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT, syscall.SIGCHLD)
	s := &supervisor{spawn: spawn, out: os.Stdout, signals: signals}
	server := &part{name: "server", args: []string{"freshboot-server"}, needed: true}
	host := &part{name: "host", args: hostCommand(), env: os.Environ()}
	switch c.mode {
	case modeServer:
		s.parts = []*part{server}
	case modeHost:
		s.parts = []*part{host}
	default:
		host.env = setEnv(host.env, "FRESHBOOT_SERVER", c.server)
		host.env = setEnv(host.env, "FRESHBOOT_HOST_TOKEN_FILE", filepath.Join(c.data, "keys/host-token"))
		s.parts = []*part{server, host}
	}
	if c.mode != modeHost {
		server.env = os.Environ()
		s.up = make(chan struct{})
		go func() {
			for c.serverAnswers() != nil {
				time.Sleep(100 * time.Millisecond)
			}
			close(s.up)
		}()
	}
	return s.run()
}

// setEnv replaces a value. A program reads the first one of a name, so adding
// it at the end is not enough.
func setEnv(env []string, name, value string) []string {
	env = slices.DeleteFunc(env, func(one string) bool { return strings.HasPrefix(one, name+"=") })
	return append(env, name+"="+value)
}

// health is for the health check of Docker.
func (c config) health() error {
	if c.mode != modeHost {
		if err := c.serverAnswers(); err != nil {
			return fmt.Errorf("the server does not answer: %w", err)
		}
	}
	if c.mode != modeServer && !runs("freshboot-host") {
		return fmt.Errorf("the host program does not run")
	}
	return nil
}

func (c config) serverAnswers() error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.server+"/api/v1/health", nil)
	if err != nil {
		return err
	}
	answer, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer func() { _ = answer.Body.Close() }()
	if answer.StatusCode != http.StatusOK {
		return fmt.Errorf("it says %s", answer.Status)
	}
	return nil
}

// runs says if there is a process with this name.
func runs(name string) bool {
	all, _ := filepath.Glob("/proc/[0-9]*/comm")
	return slices.ContainsFunc(all, func(path string) bool {
		found, err := os.ReadFile(path)
		return err == nil && strings.TrimSpace(string(found)) == name
	})
}
