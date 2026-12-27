#!/bin/bash
# Builds the image of Freshboot.
#   scripts/build-image.sh [tag]        for this Docker, freshboot:local by default
#   scripts/build-image.sh --file <f>   for amd64 and arm64 into a file, with SBOM and provenance
# With QEMU_IMAGE it takes QEMU from that image instead of building it.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" != --file ]; then
  TAG=${1:-freshboot:local} exec docker buildx bake --load
fi
file=${2:?"needs a file name"}
# Docker's own builder can't make this kind of file everywhere.
buildkit=moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
docker buildx inspect freshboot >/dev/null 2>&1 ||
  docker buildx create --name freshboot --driver docker-container --driver-opt "image=$buildkit" >/dev/null
docker buildx bake --builder freshboot \
  --set "freshboot.platform=linux/amd64,linux/arm64" \
  --set "freshboot.output=type=oci,dest=$file" \
  --set "freshboot.attest=type=sbom" \
  --set "freshboot.attest+=type=provenance,mode=max"
