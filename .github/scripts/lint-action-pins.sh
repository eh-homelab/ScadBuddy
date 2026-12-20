#!/usr/bin/env bash
# Usage: lint-action-pins.sh [repo root, default this checkout]
#
# Every step or job that uses an action or a reusable workflow from another
# repository names it by a full 40-character commit SHA (#8482): a tag can move,
# and a moved tag runs new code with the job's secrets. The tag goes in a trailing
# comment (`uses: docker/login-action@<sha> # v4`), which Dependabot's
# github-actions updates read and rewrite. A local `./…` path and a `docker://`
# image are not checked. This fails naming each line that is not pinned.
set -euo pipefail
root="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
python3 - "$root" <<'PY'
import re
import sys
from pathlib import Path

USES = re.compile(r"^\s*(?:-\s+)?uses:\s*(['\"]?)([^\s'\"#]+)\1\s*(?:#.*)?$")
PINNED = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[^@\s]+)?@[0-9a-f]{40}$")

root = Path(sys.argv[1])
bad = []
for path in sorted((root / ".github" / "workflows").glob("*.y*ml")):
    for number, line in enumerate(path.read_text().splitlines(), 1):
        found = USES.match(line)
        if not found:
            continue
        ref = found.group(2)
        if ref.startswith("./") or ref.startswith("docker://") or PINNED.match(ref):
            continue
        bad.append(f"{path.relative_to(root)}:{number}: {ref} is not pinned to a commit SHA")
if bad:
    print("\n".join(bad))
    print("Pin each action to its full commit SHA, with the tag in a trailing comment (#8482).")
    sys.exit(1)
PY
