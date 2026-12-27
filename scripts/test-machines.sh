#!/bin/bash
# Runs the tests of go/internal/vm with real machines, in the container image of
# our QEMU. Needs Docker, KVM, Go and genisoimage.
#   scripts/test-machines.sh <qemu image> [test arguments]
# The system is a small Alpine Linux, or the cloud image in FRESHBOOT_TEST_DISK.
# FRESHBOOT_TEST_OPENS and FRESHBOOT_TEST_P95 are passed on.
set -euo pipefail
[ $# -ge 1 ] || { sed -n '4p' "$0" >&2; exit 2; }
qemu=$1
shift
cd "$(dirname "$0")/../go"

alpine=https://dl-cdn.alpinelinux.org/alpine/v3.25/releases/cloud/alpine-3.25.1-x86_64-cloudinit-r0.qcow2
alpine_sha512=4d63904efaf98fa2ac46b15a5ba5260e961e8638c328705ff410aa7246211d4c68c91b736d2a442b562cf3521ea7428b107a08d97b7de60db2610db8fd5bf641

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -n "${FRESHBOOT_TEST_DISK:-}" ]; then
  disk=$(realpath "$FRESHBOOT_TEST_DISK")
else
  disk=$work/alpine.qcow2
  curl -fsSL --retry 3 -o "$disk" "$alpine"
  echo "$alpine_sha512  $disk" | sha512sum --check --quiet
fi
genisoimage -quiet -output "$work/seed.iso" -volid cidata -rational-rock internal/vm/testdata/seed
CGO_ENABLED=0 go test -c -o "$work/vm.test" ./internal/vm

# No --privileged: this is all that machines need. The data is on a volume,
# like in a real installation.
docker run --rm --init --device /dev/kvm --network none -v /data \
  -v "$work:/work:ro" -v "$disk:/disk.qcow2:ro" \
  -e FRESHBOOT_TEST_QEMU=/opt/qemu -e FRESHBOOT_TEST_DATA=/data \
  -e FRESHBOOT_TEST_DISK=/disk.qcow2 -e FRESHBOOT_TEST_SEED=/work/seed.iso \
  -e FRESHBOOT_TEST_OPENS -e FRESHBOOT_TEST_P95 \
  "$qemu" /work/vm.test -test.v -test.timeout 15m "$@"
