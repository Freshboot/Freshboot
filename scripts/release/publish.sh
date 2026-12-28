#!/bin/bash
# Publishes what scripts/release/files.sh gathered: a draft with every file
# first, then the image with its version tag, then the release, and the latest
# tag last. Needs gh and skopeo, both signed in, and GITHUB_REPOSITORY.
#   scripts/release/publish.sh <version> <folder> <image file> <commit>
set -euo pipefail
[ $# = 4 ] || { sed -n '4p' "$0" >&2; exit 2; }
version=$1 folder=$2 tar=$3 commit=$4
image=ghcr.io/freshboot/freshboot
tag=v$version
repo=${GITHUB_REPOSITORY:?}

die() {
  echo "$1" >&2
  exit 1
}
(cd "$folder/files" && sha256sum --check --quiet SHA256SUMS)
digest=$(sha256sum "$folder/image-index.json" | cut -d' ' -f1)
pushed() { skopeo inspect --raw "docker://$image:$version" | sha256sum | cut -d' ' -f1; }
latest() {
  skopeo copy --all --preserve-digests --retry-times 3 \
    "docker://$image@sha256:$digest" "docker://$image:latest"
}

case $(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft 2>/dev/null || true) in
false)
  # A run that stopped after publishing only has latest left to do.
  [ "$(pushed)" = "$digest" ] || die "$tag is published with another image. A fix is a new version."
  latest
  exit
  ;;
# Left by a run that stopped before publishing.
true) gh release delete "$tag" --repo "$repo" --yes ;;
esac

gh release create "$tag" --repo "$repo" --draft --target "$commit" --title "$tag" \
  --notes-file "$folder/notes.md" "$folder"/files/*
want=$(find "$folder/files" -type f -printf '%f\n' | sort)
got=$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name' | sort)
[ "$got" = "$want" ] || die "The draft does not have every file"

skopeo copy --all --preserve-digests --retry-times 3 "oci-archive:$tar" "docker://$image:$version"
[ "$(pushed)" = "$digest" ] || die "The registry has another image than the one that was signed"

gh release edit "$tag" --repo "$repo" --draft=false --latest
latest
echo "Published $tag"
