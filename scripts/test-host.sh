#!/bin/bash
# Runs freshboot-host with real machines: a small Debian desktop that it builds
# first. Needs Docker, KVM, Go and genisoimage.
#   scripts/test-host.sh <qemu image> [test arguments]
# FRESHBOOT_TEST_OPENS and FRESHBOOT_TEST_P95 are passed on. With the disk of an
# earlier run in FRESHBOOT_TEST_DISK nothing is downloaded. The data folder is
# kept in the Docker volume FRESHBOOT_TEST_VOLUME when there is one.
set -euo pipefail
[ $# -ge 1 ] || { sed -n '4p' "$0" >&2; exit 2; }
qemu=$1
shift
cd "$(dirname "$0")/../go"

debian=https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-generic-amd64-20261217-2695.qcow2
debian_sha512=9f1a8c1fbca490070086a4c815400a9e6da6815aabe14cc855f295177feb51b4d24eb88beeafcd8979231f7b0571b03cea264aa4a1c4eb8e18fcbcf8fb953c96

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
disk=${FRESHBOOT_TEST_DISK:-$work/debian.qcow2}
[ -e "$disk" ] || curl -fsSL --retry 3 -o "$disk" "$debian"
echo "$debian_sha512  $disk" | sha512sum --check --quiet

export CGO_ENABLED=0
mkdir "$work/bin" "$work/seed"
go build -trimpath -o "$work/bin/freshboot-host" ./cmd/freshboot-host
go build -trimpath -o "$work/bin/freshboot-helper-linux-amd64" ./cmd/freshboot-helper
go test -c -o "$work/host.test" ./cmd/freshboot-host
cp cmd/freshboot-host/testdata/seed/* "$work/seed"
cp "$work/bin/freshboot-helper-linux-amd64" "$work/seed/freshboot-helper"
../e2e/apps/programs/build.sh "$work/programs" linux
genisoimage -quiet -output "$work/seed.iso" -volid cidata -rational-rock "$work/seed"

# No --privileged: this is all that machines need.
docker run --rm --init --device /dev/kvm --entrypoint /work/host.test \
  -v "${FRESHBOOT_TEST_VOLUME:+$FRESHBOOT_TEST_VOLUME:}/data" \
  -v "$work:/work:ro" -v "$(realpath "$disk"):/disk.qcow2:ro" \
  -e FRESHBOOT_TEST_BIN=/work/bin -e FRESHBOOT_TEST_QEMU=/opt/qemu -e FRESHBOOT_TEST_DATA=/data \
  -e FRESHBOOT_TEST_DISK=/disk.qcow2 -e FRESHBOOT_TEST_SEED=/work/seed.iso \
  -e FRESHBOOT_TEST_OPENS -e FRESHBOOT_TEST_P95 -e FRESHBOOT_TEST_PROGRAMS=/work/programs \
  "$qemu" -test.v -test.timeout 20m "$@"
