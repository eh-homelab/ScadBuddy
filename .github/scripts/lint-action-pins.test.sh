#!/usr/bin/env bash
# lint-action-pins.sh passes on this checkout and on pinned, local and docker://
# references, and fails on a tag, a branch or a short SHA, naming each line.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

"$here/lint-action-pins.sh" "$root" >/dev/null

mkdir -p "$work/.github/workflows"
cat >"$work/.github/workflows/ok.yml" <<'YML'
jobs:
  call:
    uses: ./.github/workflows/reusable.yml
  steps:
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
      - name: a sub-path action
        uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9
      - uses: "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550"
      - uses: docker://alpine:3
      - run: |
          echo "uses: not/a-step@v1"
YML
"$here/lint-action-pins.sh" "$work" >/dev/null

cat >"$work/.github/workflows/bad.yml" <<'YML'
jobs:
  steps:
    steps:
      - uses: actions/checkout@v7
      - uses: docker/login-action@main # a branch
      - uses: actions/setup-node@3d3c42e # a short SHA
  call:
    uses: other/repo/.github/workflows/w.yml@v1
YML
if out="$("$here/lint-action-pins.sh" "$work")"; then
  echo "FAIL: unpinned references passed" >&2
  exit 1
fi
for want in "bad.yml:4: actions/checkout@v7" "bad.yml:5: docker/login-action@main" \
  "bad.yml:6: actions/setup-node@3d3c42e" "bad.yml:8: other/repo/.github/workflows/w.yml@v1"; do
  if ! grep -qF ".github/workflows/$want is not pinned" <<<"$out"; then
    echo "FAIL: missing \"$want\" in:" >&2
    echo "$out" >&2
    exit 1
  fi
done
if [ "$(grep -c "is not pinned" <<<"$out")" != 4 ]; then
  echo "FAIL: flagged a pinned line:" >&2
  echo "$out" >&2
  exit 1
fi
echo "ok"
