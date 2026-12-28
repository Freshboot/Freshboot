#!/bin/sh
# Copies the license files of everything that is linked into the Go programs.
#   sh scripts/go-licenses.sh <new folder>, from the go folder
# The list below is what docker/Dockerfile builds.
set -eu
out=$1
list=$(mktemp)
trap 'rm -f "$list"' EXIT
modules() {
  target=$1
  shift
  GOOS=${target%/*} GOARCH=${target#*/} go list -deps \
    -f '{{with .Module}}{{if not .Main}}{{.Path}} {{.Dir}}{{end}}{{end}}' "$@" >>"$list"
}
modules linux/amd64 ./cmd/...
modules linux/arm64 ./cmd/freshboot-start ./cmd/freshboot
modules windows/amd64 ./cmd/freshboot-helper ./cmd/freshboot
for target in windows/arm64 darwin/amd64 darwin/arm64; do
  modules "$target" ./cmd/freshboot
done
sort -u "$list" | while read -r module folder; do
  mkdir -p "$out/$module"
  find "$folder" -maxdepth 1 -type f \
    \( -iname 'LICENSE*' -o -iname 'COPYING*' -o -iname 'NOTICE*' -o -iname 'PATENTS' \) \
    -exec cp {} "$out/$module/" \;
  [ -n "$(ls "$out/$module")" ] || {
    echo "$module has no license file" >&2
    exit 1
  }
done
mkdir -p "$out/go"
cp "$(go env GOROOT)/LICENSE" "$out/go/"
