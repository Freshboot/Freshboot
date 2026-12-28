#!/bin/bash
# Runs the tests of the helper that need root and a desktop, on a hidden X
# server. Needs gio, xvfb, openbox and xterm. "installed" also installs the service on
# this computer and gives it a new name and time, so only use it on a throwaway one.
set -euo pipefail
cd "$(dirname "$0")/../go"

work=$(mktemp -d)
display=:97
trap 'kill $(jobs -p) 2>/dev/null || true; sudo rm -rf "$work"' EXIT

go test -c -o "$work/guest.test" ./internal/guest
# Like the one we ship, since its size is checked too.
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$work/freshboot-helper" ./cmd/freshboot-helper

Xvfb "$display" -screen 0 1280x800x24 -nolisten tcp 2>/dev/null &
for _ in $(seq 100); do
	[ -S "/tmp/.X11-unix/X${display#:}" ] && break
	sleep 0.1
done
DISPLAY=$display openbox --sm-disable &
sleep 1
# The tests run as root, the service of an installed helper adds its own rule.
DISPLAY=$display xhost +si:localuser:root >/dev/null

variables=("DISPLAY=$display" FRESHBOOT_TEST_EVERYTHING=1)
if [ "${1:-}" = installed ]; then
	sudo loginctl enable-linger "$USER"
	variables+=("FRESHBOOT_TEST_INSTALL=$work/freshboot-helper" "FRESHBOOT_TEST_USER=$USER")
fi
cd internal/guest
sudo env "${variables[@]}" "$work/guest.test" -test.v -test.timeout 5m
