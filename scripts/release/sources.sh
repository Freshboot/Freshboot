#!/bin/bash
# The source of the GPL and LGPL programs that we build into the image, so a
# release can offer it: QEMU, and ffmpeg with the x264 and the C library in it.
#   scripts/release/sources.sh <image> <folder>
set -euo pipefail
[ $# = 2 ] || { sed -n '4p' "$0" >&2; exit 2; }
image=$1 out=$(realpath "$2")
cd "$(dirname "$0")/../.."

arg() { sed -n "s/^ARG $1=//p" "$2"; }
# fetch <url> <sha256> <name>
fetch() {
  curl -fsSL --retry 5 -o "$out/$3" "$1"
  echo "$2  $out/$3" | sha256sum -c --quiet
}
qemu=$(arg QEMU_VERSION docker/qemu/Dockerfile)
fetch "https://download.qemu.org/qemu-$qemu.tar.xz" \
  "$(arg QEMU_SHA256 docker/qemu/Dockerfile)" "qemu-$qemu-source.tar.xz"
ffmpeg=$(arg FFMPEG_VERSION docker/ffmpeg/Dockerfile)
fetch "https://ffmpeg.org/releases/ffmpeg-$ffmpeg.tar.xz" \
  "$(arg FFMPEG_SHA256 docker/ffmpeg/Dockerfile)" "ffmpeg-$ffmpeg-source.tar.xz"

# x264 and glibc come from Debian. The image says which versions it was built with.
debian=$(sed -n 's/^FROM \([^ ]*\) AS build$/\1/p' docker/ffmpeg/Dockerfile)
for name in x264 glibc; do
  read -r package version < <(docker run --rm --entrypoint cat "$image" \
    "/usr/share/doc/freshboot/$name-version.txt")
  [ "$package" = "$name" ] || { echo "$name-version.txt names $package" >&2; exit 1; }
  # The last line gives the file to us, apt has to run as root.
  docker run --rm --volume "$out:/out" "$debian" bash -ec '
    sed -i "s/^Types: deb$/Types: deb deb-src/" /etc/apt/sources.list.d/debian.sources
    apt-get update -q >/dev/null
    mkdir /tmp/source && cd /tmp/source
    apt-get source -q --download-only --only-source "$1=$2" >/dev/null
    tar -cf "/out/$1-source.tar" -- *
    chown "$3" "/out/$1-source.tar"
  ' _ "$package" "$version" "$(id -u):$(id -g)"
done
