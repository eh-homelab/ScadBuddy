#!/usr/bin/env bash
#
# `cups-version.sh`: the `1.0.N` tag this build of the label print server image
# publishes, or nothing when the image's own files have not changed since the newest
# published version. build-image.yml's `cups` job runs it; Renovate in
# eh-homelab/clusters reads the tags to move the pin there.
#
# The inputs are the instructions of the Dockerfile's `cups` stage (the Debian base digest
# too, comments not) and each file that stage copies from the repo. Their sha256 is the
# image label `io.scadbuddy.cups.inputs`; a build whose hash differs from the newest
# version's label takes the next N.
#
# Not an input: the Debian packages the stage installs are not pinned, so an update to
# them gets a version only when the base digest or another input changes.
#
# A failed or unreadable answer from the registry or GitHub fails the script: a guessed
# number could publish a version twice or below the newest.
#
#   --inputs   print the inputs' sha256 only (no network)
#   --files    print the input paths only (the stage as `Dockerfile#cups`)
#
# Environment for the version: GITHUB_REPOSITORY, GITHUB_SHA, and a token for `gh`.
set -euo pipefail

inputs() {
  python3 -I - "$1" <<'PY'
import hashlib
import pathlib
import re
import sys

root = pathlib.Path.cwd()
block: list[str] = []
inside = False
for line in (root / "Dockerfile").read_text().splitlines():
    if re.match(r"^FROM\s", line, re.IGNORECASE):
        inside = re.search(r"\sAS\s+cups\s*$", line, re.IGNORECASE) is not None
    # No comments: the lines above the next FROM describe the next stage, and a comment
    # changes nothing in the image.
    if inside and line.strip() and not line.lstrip().startswith("#"):
        block.append(line)
if not block:
    sys.exit("cups-version: the Dockerfile has no stage cups")

files: set[str] = set()
for line in re.sub(r"\\\n", " ", "\n".join(block)).splitlines():
    if not re.match(r"^(COPY|ADD)\s", line, re.IGNORECASE):
        continue
    words = line.split()[1:]
    if any(word.startswith("--from") for word in words):
        continue
    paths = [word for word in words if not word.startswith("--")]
    for source in paths[:-1]:
        if not (root / source).is_file():
            sys.exit(f"cups-version: the cups stage copies {source}, which is not a file")
        files.add(source)

if sys.argv[1] == "--files":
    print("\n".join([*sorted(files), "Dockerfile#cups"]))
    sys.exit(0)
digest = hashlib.sha256()
for path in sorted(files):
    digest.update(f"{path}\0{hashlib.sha256((root / path).read_bytes()).hexdigest()}\n".encode())
text = "\n".join(block).rstrip("\n").encode()
digest.update(f"Dockerfile#cups\0{hashlib.sha256(text).hexdigest()}\n".encode())
print(digest.hexdigest())
PY
}

case "${1:-}" in
  --inputs|--files) inputs "$1"; exit ;;
  '') ;;
  *) echo "usage: cups-version.sh [--inputs|--files]" >&2; exit 2 ;;
esac

die() { echo "::error::cups-version: $*" >&2; exit 1; }

repo=eh-homelab/scadbuddy-cups
registry=https://ghcr.io
hash=$(inputs --inputs)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The package is public, so an anonymous pull token reads it.
get() { curl -fsSL --retry 3 --max-time 60 "$@"; }
token=$(get "$registry/token?scope=repository:$repo:pull" | jq -er .token) || die "no pull token"
auth="Authorization: Bearer $token"

# Every page of the tag list: a version can be on any of them.
path="/v2/$repo/tags/list?n=1000"
: > "$tmp/tags"
while [ -n "$path" ]; do
  get -D "$tmp/headers" -H "$auth" "$registry$path" > "$tmp/page" || die "cannot read $path"
  # The last page can be empty: null, or an empty list, when the count is a multiple of n.
  # `input` fails on an empty body.
  jq -nr 'input | if has("tags") then .tags // [] | .[] else error("no tags") end' "$tmp/page" \
    >> "$tmp/tags" || die "no tags in $path"
  path=$(sed -nE 's/^[Ll]ink: <([^>]+)>; *rel="next".*/\1/p' "$tmp/headers")
done

newest=$(sed -nE 's/^1\.0\.([0-9]+)$/\1/p' "$tmp/tags" | sort -n | tail -1)
if [ -z "$newest" ]; then
  echo "no 1.0.N version is published yet" >&2
  echo 1.0.1
  exit
fi

config=$(get -H "$auth" -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
  "$registry/v2/$repo/manifests/1.0.$newest" | jq -er .config.digest) || die "cannot read the manifest of 1.0.$newest"
get -H "$auth" "$registry/v2/$repo/blobs/$config" > "$tmp/config" || die "cannot read the config of 1.0.$newest"
label() { jq -er --arg l "$1" '.config.Labels[$l] | select(. != null and . != "")' "$tmp/config"; }
published=$(label io.scadbuddy.cups.inputs) || die "1.0.$newest has no inputs label"
revision=$(label org.opencontainers.image.revision) || die "1.0.$newest has no revision label"

if [ "$published" = "$hash" ]; then
  echo "1.0.$newest has the same inputs ($hash)" >&2
  exit
fi

# A rerun of an older build must not publish its older files as the newest version.
status=$(gh api "repos/$GITHUB_REPOSITORY/compare/$revision...$GITHUB_SHA" --jq .status) \
  || die "cannot compare $GITHUB_SHA with $revision"
case "$status" in
  ahead) ;;
  behind|identical)
    echo "$GITHUB_SHA is not newer than 1.0.$newest ($revision)" >&2
    exit ;;
  *) die "$GITHUB_SHA is $status from 1.0.$newest ($revision)" ;;
esac
echo "inputs $hash, 1.0.$newest has $published" >&2
echo "1.0.$((newest + 1))"
