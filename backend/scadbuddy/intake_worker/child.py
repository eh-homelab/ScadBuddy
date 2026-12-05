"""``python -m scadbuddy.intake_worker.child <name> <bytes> [<kind>]``: one check in a
process of its own, started by its launcher (`confine.py`: new user, network and mount
namespaces with the spool hidden, no capabilities, no new privileges, a seccomp filter) in
its job's box (its working directory). It caps its own address space at ``<bytes>`` before
it reads a byte of the file, so a file that would take more memory fails this process, not
the worker, and makes itself non-dumpable. It reads ``upload.bin`` and writes the verdict
as JSON to ``verdict.json`` and, for a ready file, the preview PNG to ``preview.png``, all
in its box; a crash writes nothing, which the runner answers as a failed check. A step the
launcher could not take (only without ``--strict``, in development) is reported in the
verdict's ``isolation``.

``<kind>`` is ``model`` (the default: `check.py`, as above) or ``pdf_text`` (`pdf_text.py`,
#8774): its verdict is ``{"outcome": "text", "pages": [...]}`` or ``{"outcome": "refused",
"reason": <code>}``, with no preview, written with ``ensure_ascii=False``, so a non-ASCII
character stays its UTF-8 bytes and is not escaped to six bytes of ``\\uXXXX``. Any other
kind exits 2 before the file is read."""

from __future__ import annotations

import json
import os
import resource
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from scadbuddy.intake_worker.hardening import forbid_dumping

UPLOAD = "upload.bin"
PREVIEW = "preview.png"
VERDICT = "verdict.json"
#: `confine.ISOLATION_ENV`, named here so the child imports nothing of the launcher.
ISOLATION_ENV = "SCADBUDDY_INTAKE_ISOLATION"


KINDS = ("model", "pdf_text")


def main(argv: Sequence[str]) -> int:
    name, limit, *rest = argv
    kind = rest[0] if rest else "model"
    if len(rest) > 1 or kind not in KINDS:
        return 2
    cap = int(limit)
    resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
    forbid_dumping()
    if kind == "pdf_text":
        return _pdf_text()
    # Imported under the cap: numpy, trimesh and the readers are part of what it bounds.
    from scadbuddy.intake_worker.check import Refused, check

    try:
        checked = check(Path(UPLOAD), name)
    except Refused as refusal:
        verdict: dict[str, Any] = {"outcome": "refused", "reason": refusal.reason}
    else:
        Path(PREVIEW).write_bytes(checked.preview)
        verdict = {"outcome": "ready", "facts": checked.facts.model_dump(mode="json")}
    verdict["isolation"] = os.environ.get(ISOLATION_ENV)
    Path(VERDICT).write_text(json.dumps(verdict))
    return 0


def _pdf_text() -> int:
    # Imported under the cap: `extract` loads PDFium.
    from scadbuddy.intake_worker.pdf_text import Refused, extract

    try:
        verdict: dict[str, Any] = {"outcome": "text", "pages": extract(Path(UPLOAD))}
    except Refused as refusal:
        verdict = {"outcome": "refused", "reason": refusal.reason}
    verdict["isolation"] = os.environ.get(ISOLATION_ENV)
    Path(VERDICT).write_text(json.dumps(verdict, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
