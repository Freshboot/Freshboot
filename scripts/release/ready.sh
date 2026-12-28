#!/bin/bash
# Asks GitHub if this commit may become a release. Needs gh, signed in, and
# GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_REF and DRY_RUN as Actions sets them.
#   scripts/release/ready.sh <version>
set -euo pipefail
[ $# = 1 ] || { sed -n '4p' "$0" >&2; exit 2; }
tag=v$1
die() {
  echo "$1" >&2
  exit 1
}
if [ "$DRY_RUN" != true ]; then
  [ "$GITHUB_REF" = refs/heads/main ] || die "A release is only made from main"
  # A tag only exists once a release is published.
  if gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag" >/dev/null 2>&1; then
    die "$tag exists already. A fix is a new version."
  fi
fi
passed=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$GITHUB_SHA&status=success" --jq .total_count)
[ "$passed" -gt 0 ] || die "CI has not passed for $GITHUB_SHA. Wait for it, or start it by hand on this branch."
echo "CI passed for $GITHUB_SHA"
