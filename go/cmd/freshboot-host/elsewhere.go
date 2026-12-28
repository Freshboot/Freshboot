//go:build !linux

package main

import (
	"context"
	"errors"

	"github.com/Freshboot/Freshboot/go/internal/host"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Machines need Linux. On other computers only the fake host runs, which is
// what the tests of the command line tool need there.
var errLinux = errors.New("machines run on Linux only. Start it with --fake to try a server without machines")

func started() {}

func (s settings) real(context.Context, *host.Server, int, map[protocol.SystemID]int) (*host.Host, func(), error) {
	return nil, func() {}, errLinux
}

func check() error { return errLinux }

func buildSystems() error { return errLinux }
