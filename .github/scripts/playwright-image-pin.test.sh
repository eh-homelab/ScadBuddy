#!/usr/bin/env bash
# playwright-image-pin.sh against fixture trees (#10477): a matching digest pin passes; an
# image behind the lockfile, an image with no digest, a lockfile with two versions and a
# compose file with no Playwright image each fail saying why.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
digest="sha256:$(printf 'a%.0s' {1..64})"

tree() {  # tree <dir> <image ref or empty> <lockfile versions...>
  local dir="$1" ref="$2"
  shift 2
  mkdir -p "$dir/frontend" "$dir/e2e-stack"
  : >"$dir/frontend/pnpm-lock.yaml"
  for v in "$@"; do printf "  '@playwright/test@%s':\n    resolution: {}\n" "$v" >>"$dir/frontend/pnpm-lock.yaml"; done
  printf 'services:\n  playwright:\n' >"$dir/e2e-stack/compose.auth.yaml"
  [ -z "$ref" ] || printf '    image: mcr.microsoft.com/playwright:%s\n' "$ref" >>"$dir/e2e-stack/compose.auth.yaml"
}

fails() {  # fails <what> <expected text> <dir>
  local out
  if out="$("$here/playwright-image-pin.sh" "$3" 2>&1)"; then
    echo "FAIL: $1 passed"; exit 1
  fi
  grep -qF -- "$2" <<<"$out" || { echo "FAIL: $1 failed without saying '$2':"; echo "$out"; exit 1; }
}

tree "$work/ok" "v1.66.0-noble@$digest" 1.66.0
"$here/playwright-image-pin.sh" "$work/ok"

tree "$work/behind" "v1.65.2-noble@$digest" 1.66.0
fails "an image behind the lockfile" "image v1.65.2, but frontend/pnpm-lock.yaml resolves @playwright/test 1.66.0" "$work/behind"

tree "$work/tag" "v1.66.0-noble" 1.66.0
fails "an image with no digest" "v1.66.0-noble is not" "$work/tag"

tree "$work/two" "v1.66.0-noble@$digest" 1.66.0 1.65.2
fails "two resolved versions" "want one version" "$work/two"

tree "$work/none" "" 1.66.0
fails "no Playwright image" "has no mcr.microsoft.com/playwright image" "$work/none"

echo "playwright-image-pin: ok"
