#!/usr/bin/env bash
#
# The Bambu Studio bump PRs a release supersedes (#8426), for bambu-studio-bump.yml.
#
#   bambu-studio-superseded.sh [--landed] <NN.NN.NN.NN>
#
# Reads `<number> <head branch>` lines on stdin and prints the number of each PR whose
# branch is `chore/bambu-studio-<NN.NN.NN.NN>` of a version older than the one given, by
# `sort -V`. With --landed, the given version is main's pin, so its own PR is superseded
# too. Other lines are skipped.
set -euo pipefail

landed=false
if [ "${1:-}" = "--landed" ]; then
  landed=true
  shift
fi
version="${1:-}"
pattern='^[0-9]{2}\.[0-9]{2}\.[0-9]{2}\.[0-9]{2}$'
if ! [[ "$version" =~ $pattern ]]; then
  echo "bambu-studio-superseded: '$version' is not NN.NN.NN.NN" >&2
  exit 1
fi

while read -r number branch; do
  other="${branch#chore/bambu-studio-}"
  if [ "$other" = "$branch" ] || ! [[ "$other" =~ $pattern ]] || ! [[ "$number" =~ ^[0-9]+$ ]]; then
    continue
  fi
  if [ "$other" = "$version" ]; then
    if [ "$landed" = true ]; then
      echo "$number"
    fi
    continue
  fi
  if [ "$(printf '%s\n%s\n' "$other" "$version" | sort -V | head -n 1)" = "$other" ]; then
    echo "$number"
  fi
done
