#!/usr/bin/env bash
#
# Cases for cups-version.sh: the inputs hash moves when, and only when, the cups
# image's own files change, and a build gets the next `1.0.N` only then. The
# registry and the GitHub API are a stub `curl` and `gh`; each case edits a
# scratch copy of the files the script reads. Runs in ci.yml's `lint` job.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
script="$here/cups-version.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }

fresh() {
  rm -rf "$work/repo" && mkdir -p "$work/repo/deploy"
  cp -R "$repo/deploy/cups" "$work/repo/deploy/"
  cp "$repo/Dockerfile" "$work/repo/"
}
hash() { (cd "$work/repo" && bash "$script" --inputs); }

# ── The inputs ───────────────────────────────────────────────────────────────
fresh
base=$(hash)
[[ "$base" =~ ^[0-9a-f]{64}$ ]] || fail "not a sha256: $base"
[ "$base" = "$(hash)" ] || fail "two runs differ"

files=$(cd "$work/repo" && bash "$script" --files | paste -sd' ')
want="deploy/cups/cupsd.conf deploy/cups/start.sh deploy/cups/zebra Dockerfile#cups"
[ "$files" = "$want" ] || fail "--files: $files, want $want"

for f in cupsd.conf start.sh zebra; do
  fresh; echo '# edit' >> "$work/repo/deploy/cups/$f"
  [ "$(hash)" != "$base" ] || fail "an edit of $f does not move the hash"
done
fresh; echo edit >> "$work/repo/deploy/cups/README.md"
[ "$(hash)" = "$base" ] || fail "a README edit moves the hash"
fresh; sed -i 's/^FROM debian:\(.*\)@sha256:[0-9a-f]* AS cups$/FROM debian:\1@sha256:0000 AS cups/' "$work/repo/Dockerfile"
[ "$(hash)" != "$base" ] || fail "a new Debian base digest does not move the hash"
fresh; sed -i 's/^\(FROM .*\) AS mediamtx$/\1 AS mediamtx\n# edit/' "$work/repo/Dockerfile"
cmp -s "$repo/Dockerfile" "$work/repo/Dockerfile" && fail "the mediamtx edit changed nothing"
[ "$(hash)" = "$base" ] || fail "an edit of another stage moves the hash"
# The comment above the next FROM describes the next stage.
fresh; sed -i 's/^\(FROM .* AS mediamtx\)$/# edit\n\n\1/' "$work/repo/Dockerfile"
cmp -s "$repo/Dockerfile" "$work/repo/Dockerfile" && fail "the mediamtx header edit changed nothing"
[ "$(hash)" = "$base" ] || fail "an edit of the next stage's header comment moves the hash"
fresh; sed -i 's/^EXPOSE 8631$/EXPOSE 8632/' "$work/repo/Dockerfile"
[ "$(hash)" != "$base" ] || fail "an edit of a cups instruction does not move the hash"
# A COPY over several lines, with a source on the second.
fresh; sed -i 's#^COPY deploy/cups/start.sh .*#COPY deploy/cups/start.sh \\\n  deploy/cups/README.md /opt/#' "$work/repo/Dockerfile"
grep -qx deploy/cups/README.md < <(cd "$work/repo" && bash "$script" --files) || fail "a source on a continued COPY line is not an input"
# The JSON form is refused, never hashed without its files.
fresh; sed -i 's#^COPY deploy/cups/start.sh .*#COPY ["deploy/cups/start.sh", "/opt/"]#' "$work/repo/Dockerfile"
hash >/dev/null 2>&1 && fail "a JSON-form COPY, but a hash"
fresh; sed -i 's/ AS cups$/ AS printing/' "$work/repo/Dockerfile"
hash >/dev/null 2>&1 && fail "no cups stage, but a hash"
fresh; rm "$work/repo/deploy/cups/zebra"
hash >/dev/null 2>&1 && fail "a copied file is missing, but a hash"

# ── The version ──────────────────────────────────────────────────────────────
mkdir -p "$work/bin"
# The stub registry: two tag pages, then the manifest and config of the tag the
# script asks for. FAIL_AT names a URL part whose request fails.
cat > "$work/bin/curl" <<'STUB'
#!/usr/bin/env bash
url="${*: -1}" headers=
while [ $# -gt 0 ]; do [ "$1" = -D ] && headers=$2; shift; done
[ -n "${FAIL_AT:-}" ] && [[ "$url" == *"$FAIL_AT"* ]] && exit 22
case "$url" in
  *'/token?'*) echo '{"token":"t"}' ;;
  *last=page1*) : > "$headers"; echo "${LAST_PAGE:-{\"tags\":[$PAGE2]\}}" ;;
  *'/tags/list'*)
    printf 'link: </v2/eh-homelab/scadbuddy-cups/tags/list?last=page1&n=1000>; rel="next"\r\n' > "$headers"
    echo "{\"tags\":[$PAGE1]}" ;;
  */manifests/*) echo "${url##*/}" > "$ASKED"; echo '{"config":{"digest":"sha256:c"}}' ;;
  */blobs/*)
    jq -nc --arg h "$OLD_HASH" --arg r "$OLD_REV" \
      '{config:{Labels:{"io.scadbuddy.cups.inputs":$h,"org.opencontainers.image.revision":$r}}}' ;;
  *) echo "unexpected url $url" >&2; exit 2 ;;
esac
STUB
cat > "$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ "$COMPARE" = error ] && exit 1
echo "$COMPARE"
STUB
chmod +x "$work/bin/curl" "$work/bin/gh"
export ASKED="$work/asked"
old=1111111111111111111111111111111111111111
new=2222222222222222222222222222222222222222
# version <compare status> <published hash> <page 1 tags> <page 2 tags>
version() {
  (cd "$work/repo" && PATH="$work/bin:$PATH" COMPARE="$1" OLD_HASH="$2" OLD_REV="$old" \
    PAGE1="$3" PAGE2="$4" GITHUB_REPOSITORY=eh-homelab/ScadBuddy GITHUB_SHA="$new" bash "$script")
}
expect() {
  local want="$1" name="$2" got; shift 2
  got=$(version "$@" 2>"$work/err") || { fail "$name: exit $?: $(cat "$work/err")"; return; }
  [ "$got" = "$want" ] || fail "$name: '$got', want '$want'"
}
refuse() {
  local name="$1" got; shift
  if got=$(version "$@" 2>/dev/null); then fail "$name: passed with '$got'"; fi
}
other=$(printf '0%.0s' {1..64})
fresh
expect 1.0.1 "no version yet" ahead "$other" '"main","sha-22d6582"' '"sha-1234567"'
expect "" "same inputs" ahead "$base" '"main","1.0.1"' '"sha-1234567"'
expect 1.0.2 "changed inputs" ahead "$other" '"1.0.1","main"' '"sha-1234567"'
# 1.0.10 is newer than 1.0.9, and it is on the second page.
expect 1.0.11 "numeric order over pages" ahead "$other" '"1.0.9","1.0.2"' '"1.0.10"'
[ "$(cat "$ASKED")" = 1.0.10 ] || fail "compared with $(cat "$ASKED"), want 1.0.10"
# The registry's last page has no tags when their count is a multiple of the page size.
expect 1.0.2 "an empty last page" ahead "$other" '"1.0.1","main"' ''
for last in '{"tags":null}' '{"name":"eh-homelab/scadbuddy-cups","tags":[]}'; do
  export LAST_PAGE="$last"
  expect 1.0.2 "the last page is $last" ahead "$other" '"1.0.1","main"' ''
done
for last in '{"errors":[]}' '[]' 'null' 'no JSON' ' '; do
  export LAST_PAGE="$last"
  refuse "the last page is $last" ahead "$other" '"1.0.1","main"' ''
done
unset LAST_PAGE
# Tags of another shape are no version.
expect 1.0.3 "other tag shapes" ahead "$other" '"1.0.2","1.1.0","1.0","1.0.9-rc1","2.0.0"' '"x1.0.8"'
# A rerun of an older build must not publish old content as the newest version.
expect "" "a rerun of an older commit" behind "$other" '"1.0.2"' '"main"'
expect "" "a rerun of the versioned commit" identical "$other" '"1.0.2"' '"main"'
refuse "a commit off main's history" diverged "$other" '"1.0.2"' '"main"'
refuse "compare failed" error "$other" '"1.0.2"' '"main"'
refuse "the version has no inputs label" ahead "" '"1.0.2"' '"main"'
for at in '/token?' '/tags/list' 'last=page1' '/manifests/' '/blobs/'; do
  export FAIL_AT="$at"
  refuse "registry request $at failed" ahead "$other" '"1.0.2"' '"main"'
done
unset FAIL_AT

[ "$failures" = 0 ] || { echo "$failures failure(s)" >&2; exit 1; }
echo "cups-version: all cases pass"
