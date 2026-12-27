#!/bin/bash
# Fails when the image has a known hole that is high or critical and has a fix.
#   scripts/scan-image.sh <file of build-image.sh>
set -euo pipefail
[ $# = 1 ] || { sed -n '3p' "$0" >&2; exit 2; }
grype=anchore/grype:v0.124.0@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77
# So the list of holes is downloaded once.
cache=$(mktemp -d)
trap 'rm -rf "$cache"' EXIT
for arch in amd64 arm64; do
  docker run --rm --user "$(id -u):$(id -g)" --env GRYPE_DB_CACHE_DIR=/cache --env TMPDIR=/cache --volume "$cache:/cache" \
    --volume "$(realpath "$1"):/image.tar:ro" "$grype" \
    oci-archive:/image.tar --platform "linux/$arch" --only-fixed --fail-on high
done
