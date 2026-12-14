#!/usr/bin/env bash
#
# Decides what the `openscad-bump` workflow does for its branch
# `chore/openscad-<tag>`: one PR per nightly (#10474, #10497).
#
# Usage: openscad-bump-pr.sh <branch-exists: true|false> < prs.json
# stdin is `gh pr list --head <branch> --state all
#   --json number,state,isCrossRepository,autoMergeRequest`.
# Prints one line:
#   skip                 the branch has a PR of this repo in any state: a rerun,
#                        the next day's run while it is open, or a run after a
#                        person closed it adds nothing
#   enable-auto-merge N  as skip, but its open PR N has auto-merge off (a run
#                        whose `gh pr merge --auto` failed after the create)
#   open-pr              the branch exists with no PR (a run whose `gh pr create`
#                        failed after the push)
#   push-and-open-pr     neither: commit, push and open the PR
# A fork's PR may use the same head branch name; it never counts.
# Exits non-zero, printing nothing, on a bad argument or input.
set -euo pipefail

exists="${1:-}"
case "$exists" in
  true | false) ;;
  *)
    echo "usage: openscad-bump-pr.sh <true|false> < prs.json" >&2
    exit 2
    ;;
esac

own="$(jq -ce 'if type == "array" then [.[] | select(.isCrossRepository == false)] else error("not a list") end')"
if [ "$(jq length <<<"$own")" != 0 ]; then
  pr="$(jq -r '[.[] | select(.state == "OPEN" and .autoMergeRequest == null)][0].number // empty' <<<"$own")"
  if [ -n "$pr" ]; then
    echo "enable-auto-merge $pr"
  else
    echo "skip"
  fi
elif [ "$exists" = true ]; then
  echo "open-pr"
else
  echo "push-and-open-pr"
fi
