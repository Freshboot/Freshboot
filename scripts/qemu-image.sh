#!/bin/bash
# The container image with our QEMU. Its tag is the version and a hash of
# docker/qemu, so a new one is only built when something there changes.
#   scripts/qemu-image.sh        prints its name
#   scripts/qemu-image.sh get    pulls it, or builds it when there is none yet
# With GHCR_USER and GHCR_TOKEN it logs in first.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(sed -n 's/^ARG QEMU_VERSION=//p' docker/qemu/Dockerfile)
hash=$(cat docker/qemu/Dockerfile docker/qemu/busy.patch docker/qemu/freshboot.mak | sha256sum | cut -c1-12)
image=ghcr.io/freshboot/qemu:$version-$hash
if [ "${1:-}" != get ]; then
  echo "$image"
  exit
fi

if [ -n "${GHCR_TOKEN:-}" ]; then
  printf %s "$GHCR_TOKEN" | docker login ghcr.io --username "$GHCR_USER" --password-stdin >&2
fi
built=false
if ! docker pull --quiet "$image" >&2; then
  docker buildx build --load --tag "$image" docker/qemu >&2
  built=true
fi
echo "image=$image"
echo "built=$built"
