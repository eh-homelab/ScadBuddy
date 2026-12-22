#!/usr/bin/env bash
#
# Cases for apt-install.sh, with sudo and apt-get replaced by stubs on PATH. No network.
#
# Runs in ci.yml's `lint` job.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
install="$here/apt-install.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

mkdir -p "$work/bin"
printf '#!/bin/sh\nexec "$@"\n' > "$work/bin/sudo"
# APT_UPDATE_EXIT is the update's exit status; a package named `missing` cannot be had.
cat > "$work/bin/apt-get" <<'STUB'
#!/bin/sh
case "$1" in
  update) exit "${APT_UPDATE_EXIT:-0}" ;;
  install)
    for arg in "$@"; do
      [ "$arg" = missing ] && { echo "E: Unable to locate package missing" >&2; exit 100; }
    done
    echo "$*" > "$APT_LOG" ;;
esac
STUB
chmod +x "$work/bin/sudo" "$work/bin/apt-get"
export APT_LOG="$work/installed"

run() {
  rm -f "$APT_LOG"
  PATH="$work/bin:$PATH" "$install" "$@" > "$work/out" 2>&1
}

# A failed update (a source of the runner image answering 403, #11201) still installs.
status=0; APT_UPDATE_EXIT=100 run --no-install-recommends mosquitto || status=$?
[ "$status" -eq 0 ] || fail "a failed update ended the run with $status"
grep -qx 'install -y --no-install-recommends mosquitto' "$APT_LOG" 2>/dev/null || fail "a failed update skipped the install"
grep -q '^::warning::apt-get update failed' "$work/out" || fail "a failed update gave no warning"

# A good update installs with no warning.
status=0; APT_UPDATE_EXIT=0 run fuse3 || status=$?
[ "$status" -eq 0 ] || fail "a good update ended the run with $status"
grep -qx 'install -y fuse3' "$APT_LOG" 2>/dev/null || fail "a good update did not install"
grep -q '::warning::' "$work/out" && fail "a good update gave a warning"

# A package that cannot be had fails the run, after a failed update too.
status=0; APT_UPDATE_EXIT=100 run missing || status=$?
[ "$status" -ne 0 ] || fail "a missing package did not fail the run"

# No package is a usage error.
status=0; run || status=$?
[ "$status" -eq 2 ] || fail "no package ended the run with $status, not 2"

if [ "$failures" -gt 0 ]; then
  echo "$failures case(s) failed" >&2
  exit 1
fi
echo "apt-install.sh: every case passed"
