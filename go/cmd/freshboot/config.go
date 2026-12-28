package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// config is what login keeps.
type config struct {
	Server string `json:"server,omitempty"`
	Token  string `json:"token,omitempty"`
}

func (a *app) configPath() (string, error) {
	if path := a.env("FRESHBOOT_CONFIG"); path != "" {
		return path, nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("there is no place for settings here, set FRESHBOOT_CONFIG to a file: %w", err)
	}
	return filepath.Join(dir, "freshboot", "config.json"), nil
}

func (a *app) loadConfig() (config, error) {
	var saved config
	path, err := a.configPath()
	if err != nil {
		return saved, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return saved, nil
	}
	if err != nil {
		return saved, err
	}
	if err := json.Unmarshal(data, &saved); err != nil {
		return saved, fmt.Errorf("%s is damaged, delete it and run freshboot login again: %w", path, err)
	}
	return saved, nil
}

// saveConfig writes it so that only you can read it.
func (a *app) saveConfig(saved config) error {
	path, err := a.configPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(saved, "", "  ")
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), "config-*") // Made with 0600.
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	_, err = file.Write(append(data, '\n'))
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

// serverAddress reads an address as people type it.
func serverAddress(text string) (string, error) {
	text = strings.TrimSpace(text)
	if !strings.Contains(text, "://") {
		scheme := "https://"
		if host, _, _ := strings.Cut(text, "/"); local(host) {
			scheme = "http://"
		}
		text = scheme + text
	}
	address, err := url.Parse(text)
	if err != nil || address.Host == "" || address.Scheme != "http" && address.Scheme != "https" {
		return "", usage("%q is not the address of a server, like https://freshboot.example.com", text)
	}
	if address.User != nil || address.RawQuery != "" || address.Fragment != "" {
		return "", usage("give only the address of the server, without a user or a question mark")
	}
	return strings.TrimRight(address.String(), "/"), nil
}

// local says if an address is this computer.
func local(hostPort string) bool {
	host, _, err := net.SplitHostPort(hostPort)
	if err != nil {
		host = strings.Trim(hostPort, "[]")
	}
	ip := net.ParseIP(host)
	return host == "localhost" || ip != nil && ip.IsLoopback()
}

// client gives the way to the server. The saved key only goes to the server it
// was made for.
func (a *app) client() (*client, error) {
	saved, err := a.loadConfig()
	if err != nil {
		return nil, err
	}
	address := a.env("FRESHBOOT_URL")
	if address == "" {
		address = saved.Server
	}
	if address == "" {
		return nil, errors.New("no server yet. Run freshboot login <address>, or set FRESHBOOT_URL and FRESHBOOT_TOKEN")
	}
	if address, err = serverAddress(address); err != nil {
		return nil, err
	}
	token := strings.TrimSpace(a.env("FRESHBOOT_TOKEN"))
	if token == "" && address == saved.Server {
		token = saved.Token
	}
	if token == "" {
		return nil, fmt.Errorf("no key for %s. Run freshboot login %s, or set FRESHBOOT_TOKEN", address, address)
	}
	return a.newClient(address, token), nil
}
