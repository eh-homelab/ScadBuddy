#!/usr/bin/env bash
# Usage: playwright-image-pin.sh [repo root, default this checkout]
#
# The auth e2e runs frontend's own @playwright/test inside the Playwright image that
# e2e-stack/compose.auth.yaml pins (#10477). That package looks only for the browser builds
# of its own version, so the image's tag must be the version frontend/pnpm-lock.yaml
# resolves, pinned by digest. Dependabot moves the lockfile and not the image, so this fails
# when the two differ, when the lockfile resolves more than one version, or when an image
# line has no digest.
set -euo pipefail
root="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
python3 - "$root" <<'PY'
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
lock = (root / "frontend/pnpm-lock.yaml").read_text()
compose_path = root / "e2e-stack/compose.auth.yaml"
compose = compose_path.read_text()

resolved = set(re.findall(r"^  '@playwright/test@([0-9][^':(]*)':", lock, re.M))
images = re.findall(r"^\s*image:\s*mcr\.microsoft\.com/playwright:(\S+)\s*$", compose, re.M)
problems = []
if len(resolved) != 1:
    problems.append(f"frontend/pnpm-lock.yaml resolves @playwright/test {sorted(resolved) or 'nowhere'}; want one version")
if not images:
    problems.append(f"{compose_path.relative_to(root)} has no mcr.microsoft.com/playwright image")
for ref in images:
    m = re.fullmatch(r"v([0-9][^-@]*)-[a-z]+@sha256:[0-9a-f]{64}", ref)
    if not m:
        problems.append(f"{compose_path.relative_to(root)}: {ref} is not v<version>-<distro>@sha256:<digest>")
    elif len(resolved) == 1 and m.group(1) not in resolved:
        problems.append(f"{compose_path.relative_to(root)}: image v{m.group(1)}, but frontend/pnpm-lock.yaml resolves @playwright/test {next(iter(resolved))}")
for p in problems:
    print(p, file=sys.stderr)
sys.exit(1 if problems else 0)
PY
