#!/bin/bash
# Gathers everything of a release from the image file that
# scripts/build-image.sh --file made. Needs Docker, skopeo and Node.
#   scripts/release/files.sh <image file> <version> <new folder>
# <folder>/files has what goes on the release page, <folder>/notes.md its text,
# <folder>/image-index.json what the image tag points at, and <folder>/subjects
# what gets signed.
set -euo pipefail
[ $# = 3 ] || { sed -n '4p' "$0" >&2; exit 2; }
tar=$(realpath "$1") version=$2 out=$(realpath -m "$3")
[ ! -e "$out" ] || { echo "$out is there already" >&2; exit 2; }
cd "$(dirname "$0")/../.."
image=ghcr.io/freshboot/freshboot
local=freshboot:release-$version
unpack=$(mktemp -d)
trap 'rm -rf "$unpack"' EXIT
mkdir -p "$out/files"

tar -xf "$tar" -C "$unpack"
node scripts/release/oci.mjs "$unpack" "$version" "$out"
skopeo copy --override-arch amd64 "oci-archive:$tar" "docker-daemon:$local" >/dev/null

# Every program in the image has to say it is this version.
says() {
  [ "$2" = "$version" ] || { echo "$1 says it is $2, not $version" >&2; exit 1; }
}
says freshboot-host "$(docker run --rm --entrypoint freshboot-host "$local" --version)"
says freshboot-helper "$(docker run --rm --entrypoint freshboot-helper-linux-amd64 "$local" version)"
# The command line tool, the same files the server offers at /downloads.
container=$(docker create "$local")
docker cp "$container:/opt/freshboot/app/downloads/." "$out/files/"
# The licenses of what is in those, for people who only download one.
docker cp "$container:/usr/share/doc/freshboot" "$unpack/licenses"
tar -czf "$out/files/freshboot-$version-licenses.tar.gz" -C "$unpack" licenses
docker rm "$container" >/dev/null
tool=$("$out/files/freshboot-linux-amd64" --version)
says freshboot "${tool##* }"

scripts/release/sources.sh "$local" "$out/files"

grep -q "image: $image:latest" compose.yaml
sed "s|image: $image:latest|image: $image:$version|" compose.yaml >"$out/files/compose.yaml"

(cd "$out/files" && sha256sum -- * >../SHA256SUMS && mv ../SHA256SUMS .)
node scripts/release/notes.mjs "$version" >"$out/notes.md"
{
  cat "$out/files/SHA256SUMS"
  (cd "$out/files" && sha256sum SHA256SUMS)
  echo "$(sha256sum "$out/image-index.json" | cut -d' ' -f1)  $image"
} >"$out/subjects"
ls -l "$out/files"
