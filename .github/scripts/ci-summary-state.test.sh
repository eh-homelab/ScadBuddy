#!/usr/bin/env bash
# Tests for ci-summary-state.sh: the merge gate's sticky comment names a red or
# unfinished `CI Summary` (#8390).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/ci-summary-state.sh"
failures=0

check() {
  local name="$1" expected="$2" payload="$3" actual
  actual="$("$script" <<<"$payload")"
  if [ "$expected" = "$actual" ]; then
    printf 'ok   %s\n' "$name"
  else
    printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$name" "$expected" "$actual"
    failures=$((failures + 1))
  fi
}

run() { printf '{"id":%s,"name":"%s","status":"%s","conclusion":%s}' "$1" "$2" "$3" "$4"; }

check "passed" success "{\"check_runs\":[$(run 1 'CI Summary' completed '"success"')]}"
check "failed" failure "{\"check_runs\":[$(run 1 'CI Summary' completed '"failure"')]}"
check "cancelled" cancelled "{\"check_runs\":[$(run 1 'CI Summary' completed '"cancelled"')]}"
check "still running" pending "{\"check_runs\":[$(run 1 'CI Summary' in_progress null)]}"
check "no run for the commit" missing '{"check_runs":[]}'
check "only other checks" missing "{\"check_runs\":[$(run 1 'lint' completed '"success"')]}"
check "a re-run that passed after a failure" success \
  "{\"check_runs\":[$(run 5 'CI Summary' completed '"failure"'),$(run 9 'CI Summary' completed '"success"')]}"
check "a re-run still going after a pass" pending \
  "{\"check_runs\":[$(run 9 'CI Summary' in_progress null),$(run 5 'CI Summary' completed '"success"')]}"
check "another check's failure is not CI Summary's" success \
  "{\"check_runs\":[$(run 2 'lint' completed '"failure"'),$(run 1 'CI Summary' completed '"success"')]}"

if [ "$failures" -gt 0 ]; then
  echo "ci-summary-state.sh: $failures case(s) failed" >&2
  exit 1
fi
echo "ci-summary-state.sh: all cases pass"
