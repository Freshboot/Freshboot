#!/bin/bash
# Runs the finished image like a person would, with a real machine: first the
# small Debian of scripts/test-host.sh is built with it, then
# scripts/test-image.mjs uses it. Needs Docker, KVM, Go, Node and genisoimage.
#   scripts/test-image.sh <image> [port]
set -euo pipefail
[ $# -ge 1 ] || { sed -n '5p' "$0" >&2; exit 2; }
cd "$(dirname "$0")/.."
FRESHBOOT_TEST_VOLUME=freshboot-test-$$
export FRESHBOOT_TEST_VOLUME
docker volume create "$FRESHBOOT_TEST_VOLUME" >/dev/null
trap 'docker volume rm --force "$FRESHBOOT_TEST_VOLUME" >/dev/null' EXIT
scripts/test-host.sh "$1" -test.run 'TestMachines/^$'
node scripts/test-image.mjs "$1" "$FRESHBOOT_TEST_VOLUME" "${2:-8400}"
