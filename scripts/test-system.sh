#!/bin/bash
# Tries a system that freshboot-host built: its screen, sound, size, keys, apps
# and keyring, and how fast it opens. For Android there are other tests, see
# go/cmd/freshboot-host/android_test.go. Needs root, KVM and Go.
#   scripts/test-system.sh <system> <data folder> <folder of QEMU> [test arguments]
# FRESHBOOT_TEST_PICTURES is a folder for screenshots, and FRESHBOOT_TEST_APP a
# .deb or .rpm with an app that keeps something in the keyring. FRESHBOOT_TEST_OPENS and
# FRESHBOOT_TEST_P95 say how many to open and how long the slow ones may take.
set -euo pipefail
[ $# -ge 3 ] || { sed -n '5p' "$0" >&2; exit 2; }
system=$1 data=$(realpath "$2") qemu=$(realpath "$3")
shift 3
cd "$(dirname "$0")/../go"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export CGO_ENABLED=0
go build -trimpath -o "$work/freshboot-host" ./cmd/freshboot-host
go build -trimpath -o "$work/freshboot-helper-linux-amd64" ./cmd/freshboot-helper
GOOS=windows go build -trimpath -o "$work/freshboot-helper-windows-amd64.exe" ./cmd/freshboot-helper
go test -c -o "$work/host.test" ./cmd/freshboot-host

FRESHBOOT_TEST_SYSTEM=$system FRESHBOOT_TEST_BUILT=$data FRESHBOOT_TEST_QEMU=$qemu FRESHBOOT_TEST_BIN=$work \
  "$work/host.test" -test.v -test.timeout 30m -test.run 'TestSystem|TestPhone' "$@"
