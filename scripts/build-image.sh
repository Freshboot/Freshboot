#!/bin/bash
# Builds the image of Freshboot.
#   scripts/build-image.sh [tag]        for this Docker, freshboot:local by default
#   scripts/build-image.sh --file <f>   for amd64 and arm64 into a file, with SBOM and provenance
# QEMU comes from QEMU_IMAGE, else from our registry when it is there and we may
# read it, else it is built. QEMU_IMAGE=build always builds it.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${QEMU_IMAGE:-}" = build ]; then
  QEMU_IMAGE=
elif [ -z "${QEMU_IMAGE:-}" ]; then
  QEMU_IMAGE=$(scripts/qemu-image.sh)
  docker buildx imagetools inspect "$QEMU_IMAGE" >/dev/null 2>&1 || QEMU_IMAGE=
fi
export QEMU_IMAGE
if [ "${1:-}" != --file ]; then
  TAG=${1:-freshboot:local} exec docker buildx bake --load
fi
file=${2:?"needs a file name"}
# Docker's own builder can't make this kind of file everywhere.
buildkit=moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
sbom=docker/buildkit-syft-scanner:stable-1@sha256:a190379321cf51fba8c284a1834555b55e7bf58d577d574db23370461defc430
docker buildx inspect freshboot >/dev/null 2>&1 ||
  docker buildx create --name freshboot --driver docker-container --driver-opt "image=$buildkit" >/dev/null
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
docker buildx bake --builder freshboot --allow "fs.write=$(realpath "$(dirname "$file")")" \
  --set "freshboot.platform=linux/amd64,linux/arm64" \
  --set "freshboot.labels.org.opencontainers.image.version=$version" \
  --set "freshboot.labels.org.opencontainers.image.revision=$(git rev-parse HEAD 2>/dev/null || echo unknown)" \
  --set "freshboot.output=type=oci,dest=$file" \
  --set "freshboot.attest=type=sbom,generator=$sbom" \
  --set "freshboot.attest+=type=provenance,mode=max"
