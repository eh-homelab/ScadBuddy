#!/usr/bin/env bash
# The state of the `CI Summary` check run for one commit (#8390), for the merge
# gate's sticky comment, which must not read "passing" while CI is red.
#
# Usage:
#   ci-summary-state.sh [check-runs.json]
#
# Reads the payload of `GET /repos/{owner}/{repo}/commits/{sha}/check-runs`
# (`{"check_runs": [...]}`) from the file or stdin. Takes the newest `CI Summary`
# run by id, as a re-run makes a new run, and prints one word:
#
#   success   it passed
#   pending   it has not finished
#   missing   no such run for the commit
#   <other>   its conclusion: failure, cancelled, skipped, timed_out, ...
#
# Kept free of `gh` so each case is testable offline; the caller fetches.
set -euo pipefail

jq -r '
  [(.check_runs // [])[] | select(.name == "CI Summary")]
  | max_by(.id)
  | if . == null then "missing"
    elif .status != "completed" then "pending"
    else (.conclusion // "pending")
    end
' "${1:-/dev/stdin}"
