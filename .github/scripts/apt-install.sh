#!/usr/bin/env bash
# Installs Ubuntu packages on a hosted runner: apt-install.sh [apt-get install flags] package...
#
# A source the runner image adds can fail `apt-get update` with nothing to do with the
# packages asked for (packages.microsoft.com answered 403 "no longer signed" on run
# 50785379409, 2026-12-21, #11201). A failed update is a warning here, and the install
# still runs on the package lists the update did fetch. The install fails on its own when
# a package cannot be had, so a missing package is never a silent skip.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: apt-install.sh [apt-get install flags] package..." >&2
  exit 2
fi

if ! sudo apt-get update -qq; then
  echo "::warning::apt-get update failed; installing $* from the package lists it read."
fi
sudo apt-get install -y "$@"
