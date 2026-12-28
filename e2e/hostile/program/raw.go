//go:build !linux

package main

import "errors"

func raw(Targets) error { return errors.New("frames are only sent from Linux and Android") }
