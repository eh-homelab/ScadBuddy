#!/usr/bin/env bash
#
# Branch coverage for bambu-studio-bump.sh and bambu-studio-superseded.sh. No network: the release listing and
# the asset are local files.
#
# Runs in ci.yml's `lint` job.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bump="$here/bambu-studio-bump.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

old_sha="$(printf 'a%.0s' {1..64})"
new_sha="$(printf 'b%.0s' {1..64})"
failures=0

fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

# A repo root with the four lines the script edits and a neighbour it must not.
setup() {
  rm -rf "$work/repo"
  mkdir -p "$work/repo"
  cat > "$work/repo/Dockerfile" <<EOF
ARG BOSL2_REF=v2.0.761
ARG BAMBU_STUDIO_VERSION=02.08.02.61
ARG BAMBU_STUDIO_ASSET=BambuStudio_ubuntu24.04-v02.08.02.61-20260820225108.AppImage
ARG BAMBU_STUDIO_ASSET_ID=523226841
ARG BAMBU_STUDIO_SHA256_AMD64=$old_sha
ARG BAMBU_STUDIO_VERSION
EOF
}

# `release <tag> <prerelease> <draft> <asset json>...` prints one release object.
release() {
  local tag="$1" pre="$2" draft="$3"
  shift 3
  local IFS=,
  printf '{"tag_name":"%s","prerelease":%s,"draft":%s,"assets":[%s]}' "$tag" "$pre" "$draft" "$*"
}

# `asset <name> <id> [digest]` prints one asset object; its download is a local file.
asset() {
  local digest=null
  if [ -n "${3:-}" ]; then digest="\"$3\""; fi
  printf '{"name":"%s","id":%s,"digest":%s,"browser_download_url":"file://%s/asset.bin"}' \
    "$1" "$2" "$digest" "$work"
}

# `listing <release json>...` writes the listing.
listing() {
  local IFS=,
  printf '[%s]' "$*" > "$work/releases.json"
}

run() {
  BAMBU_STUDIO_RELEASES_URL="file://$work/releases.json" "$bump" "$work/repo"
}

# `refused <why> <stderr pattern>`: the run exits non-zero for the reason named.
refused() {
  if run >/dev/null 2>"$work/err"; then
    fail "$1: exited zero"
  elif ! grep -q -- "$2" "$work/err"; then
    fail "$1: failed for another reason: $(cat "$work/err")"
  fi
}

new_asset="BambuStudio_ubu24-v02.09.02.62-20261124164959.AppImage"
listing_new() {
  listing \
    "$(release v02.10.00.10 true false "$(asset BambuStudio_ubu24-v02.10.00.10-1.AppImage 9 "sha256:$new_sha")")" \
    "$(release v02.09.02.62 false false \
      "$(asset BambuStudio_ubu22-v02.09.02.62-20261124164959.AppImage 787354854 "sha256:$old_sha")" \
      "$(asset "$new_asset" 787358056 "$1")" \
      "$(asset Bambu_Studio_mac-v02.09.02.62-20261124164959.dmg 787323840 "sha256:$old_sha")")" \
    "$(release v02.08.02.61 false false "$(asset BambuStudio_ubuntu24.04-v02.08.02.61-20260820225108.AppImage 523226841 "sha256:$old_sha")")"
}

# 1. A newer stable release with a digest: all four ARGs move together; the
#    prerelease is skipped.
setup
listing_new "sha256:$new_sha"
out="$(run)" || fail "bump exited non-zero"
grep -qx "bump=true" <<<"$out" || fail "bump: expected bump=true, got: $out"
grep -qx "version=02.09.02.62" <<<"$out" || fail "bump: version"
grep -qx "sha256_from=digest" <<<"$out" || fail "bump: sha256_from"
grep -qx "ARG BAMBU_STUDIO_VERSION=02.09.02.62" "$work/repo/Dockerfile" || fail "bump: version ARG"
grep -qx "ARG BAMBU_STUDIO_ASSET=$new_asset" "$work/repo/Dockerfile" || fail "bump: asset ARG"
grep -qx "ARG BAMBU_STUDIO_ASSET_ID=787358056" "$work/repo/Dockerfile" || fail "bump: asset id ARG"
grep -qx "ARG BAMBU_STUDIO_SHA256_AMD64=$new_sha" "$work/repo/Dockerfile" || fail "bump: sha256 ARG"
grep -qx "ARG BOSL2_REF=v2.0.761" "$work/repo/Dockerfile" || fail "bump: touched another ARG"
grep -qx "ARG BAMBU_STUDIO_VERSION" "$work/repo/Dockerfile" || fail "bump: touched the stage's bare ARG"

# 2. No digest: the asset is downloaded and hashed.
setup
printf 'appimage bytes' > "$work/asset.bin"
listing_new ""
out="$(run)" || fail "no digest exited non-zero"
want="$(sha256sum "$work/asset.bin" | cut -d ' ' -f 1)"
grep -qx "sha256=$want" <<<"$out" || fail "no digest: sha256, got: $out"
grep -qx "sha256_from=download" <<<"$out" || fail "no digest: sha256_from"
grep -qx "ARG BAMBU_STUDIO_SHA256_AMD64=$want" "$work/repo/Dockerfile" || fail "no digest: sha256 ARG"

# 3. Already on the newest stable: nothing changes. A draft and a prerelease that
#    are newer do not count, nor does an oddly named tag.
setup
listing \
  "$(release v02.09.02.62 false true "$(asset "$new_asset" 1 "sha256:$new_sha")")" \
  "$(release v02.09.03.01 true false "$(asset "$new_asset" 1 "sha256:$new_sha")")" \
  "$(release v02.99.00.00-beta false false "$(asset "$new_asset" 1 "sha256:$new_sha")")" \
  "$(release v02.08.02.61 false false)" \
  "$(release v02.07.01.62 false false)"
cp "$work/repo/Dockerfile" "$work/before"
out="$(run)" || fail "up to date exited non-zero"
[ "$out" = "bump=false" ] || fail "up to date: got: $out"
cmp -s "$work/before" "$work/repo/Dockerfile" || fail "up to date: Dockerfile changed"

# 4. Newest by version, not by listing order.
setup
listing \
  "$(release v02.08.02.61 false false)" \
  "$(release v02.09.02.62 false false "$(asset "$new_asset" 787358056 "sha256:$new_sha")")" \
  "$(release v02.09.01.70 false false "$(asset BambuStudio_ubu24-v02.09.01.70-1.AppImage 7 "sha256:$old_sha")")"
out="$(run)" || fail "by version exited non-zero"
grep -qx "version=02.09.02.62" <<<"$out" || fail "by version: got: $out"

# 5. Failures change nothing and exit non-zero.
setup
cp "$work/repo/Dockerfile" "$work/before"
pin="$(release v02.08.02.61 false false)"
listing "$(release v02.09.02.62 false false "$(asset Bambu_Studio_mac-v02.09.02.62-1.dmg 1 "sha256:$new_sha")")" "$pin"
refused "no AppImage" "has 0 Ubuntu 24.04 AppImage assets"
listing "$(release v02.09.02.62 false false \
  "$(asset BambuStudio_ubu24-v02.09.02.62-1.AppImage 1 "sha256:$new_sha")" \
  "$(asset BambuStudio_ubuntu24.04-v02.09.02.62-2.AppImage 2 "sha256:$new_sha")")" "$pin"
refused "two AppImages" "has 2 Ubuntu 24.04 AppImage assets"
listing "$(release v02.08.02.61 true false)"
refused "no stable release" "no stable vNN.NN.NN.NN release"
rm -f "$work/asset.bin"
listing_new ""
refused "no digest, no download" "curl:.*asset\.bin"
listing "$(release v02.09.02.62 false false "$(asset "$new_asset" 787358056 "sha256:$new_sha")")"
refused "pin not in the listing" "the pinned release, is not in the listing"
rm -f "$work/releases.json"
refused "no listing" "curl:.*releases\.json"
cmp -s "$work/before" "$work/repo/Dockerfile" || fail "a failure changed the Dockerfile"

# 6. A Dockerfile without the pin is refused, not rewritten.
setup
sed -i 's|^ARG BAMBU_STUDIO_VERSION=.*|ARG BAMBU_STUDIO_VERSION=latest|' "$work/repo/Dockerfile"
listing_new "sha256:$new_sha"
refused "unpinned" "no 'ARG BAMBU_STUDIO_VERSION="
setup
sed -i '/^ARG BAMBU_STUDIO_ASSET_ID=/d' "$work/repo/Dockerfile"
refused "no asset id ARG" "no 'ARG BAMBU_STUDIO_ASSET_ID="

# 7. bambu-studio-superseded.sh: the open bump PRs older than a version, and with
#    --landed the one of that version too; other branches and bad names are left.
superseded="$here/bambu-studio-superseded.sh"
prs="$(printf '%s\n' \
  "11 chore/bambu-studio-02.08.02.61" \
  "12 chore/bambu-studio-02.09.02.62" \
  "13 chore/bambu-studio-02.10.00.10" \
  "14 chore/bambu-studio-02.09.10.01" \
  "15 chore/bambu-studio-2.08.02.61" \
  "16 chore/other-02.08.02.61")"
got="$("$superseded" 02.09.10.01 <<<"$prs" | tr '\n' ' ')"
[ "$got" = "11 12 " ] || fail "superseded: older than a new release, got: $got"
got="$("$superseded" --landed 02.09.10.01 <<<"$prs" | tr '\n' ' ')"
[ "$got" = "11 12 14 " ] || fail "superseded: through the landed pin, got: $got"
got="$("$superseded" 02.08.02.61 <<<"$prs" | tr '\n' ' ')"
[ -z "$got" ] || fail "superseded: nothing older, got: $got"
if "$superseded" latest <<<"$prs" >/dev/null 2>&1; then
  fail "superseded: a version that is not NN.NN.NN.NN was taken"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures failure(s)" >&2
  exit 1
fi
echo "bambu-studio-bump.sh, bambu-studio-superseded.sh: all cases pass"
