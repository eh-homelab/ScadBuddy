#!/usr/bin/env bash
# Tests for changed-paths.sh, against a repository made here: a pull request's merge commit
# that adds, edits, removes and renames a file.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp:?}"' EXIT
cd "$tmp"
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com \
  GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
git init -q -b main .
seq 50 >edited; seq 100 150 >removed; seq 200 250 >before
git add . && git commit -qm base
git checkout -qb change
echo more >>edited; git rm -q removed; git mv before after; echo new >added
git add . && git commit -qm change
git checkout -q main
git commit -q --allow-empty -m "main moved"
git merge -q --no-ff -m merge change
fail=0
expect() {
  local want="$1" got; shift
  got=$("$here/changed-paths.sh" "$@" | LC_ALL=C sort | paste -sd' ')
  [[ "$got" == "$want" ]] || { echo "FAIL: $EVENT_NAME $* -> $got, want $want"; fail=1; }
}
export EVENT_NAME=pull_request
expect "added after before edited removed"
expect "added after" --added
# The merge queue's commit, against the base it names.
git remote add origin "$tmp"
git config uploadpack.allowAnySHA1InWant true
export EVENT_NAME=merge_group QUEUE_BASE
QUEUE_BASE=$(git rev-parse 'HEAD^1')
expect "added after before edited removed"
expect "added after" --added
# No diff to read: a push, and a pull request's checkout with no merge commit.
if EVENT_NAME=push "$here/changed-paths.sh" --added >/dev/null 2>&1; then echo "FAIL: push"; fail=1; fi
git checkout -q change
if EVENT_NAME=pull_request "$here/changed-paths.sh" --added >/dev/null 2>&1; then echo "FAIL: no merge commit"; fail=1; fi
exit "$fail"
