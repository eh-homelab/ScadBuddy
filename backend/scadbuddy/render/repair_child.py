"""``python -m scadbuddy.render.repair_child <source> <repaired> <report>``: one file's
mesh repair (`render/repair.py` `repair_3mf`) in a process of its own (#10190).

The repair of a large mesh holds several copies of it (the measured numbers are in
`render/repair.py`). In a process of its own that memory goes back to the pod when the
repair ends. Where the kernel stops one process for a container's memory, a repair that
takes too much is that process (``oom_score_adj``), not the worker that started it.
Where it stops the whole container (cgroup v2 ``memory.oom.group``, which Kubernetes
sets unless the kubelet's ``singleProcessOOMKill`` is on,
https://kubernetes.io/docs/reference/config-api/kubelet-config.v1beta1/), the worker
restarts and Temporal gives the repair to a worker again, within the activity's
attempts. `workflows/mesh_repair.py` runs it.

It writes the report as JSON to ``<report>``, and the repaired file to ``<repaired>``
only when the repair changed the file."""

from __future__ import annotations

import contextlib
import sys
from pathlib import Path

from scadbuddy.render.repair import repair_3mf

#: The kernel's highest score: under memory pressure this process is stopped before
#: any other in its container.
OOM_SCORE_ADJ = "1000"


def main(argv: list[str]) -> int:
    source, repaired_path, report_path = (Path(each) for each in argv)
    # A process may always raise its own score; a system with no /proc changes nothing.
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text(OOM_SCORE_ADJ)
    repaired, report = repair_3mf(source.read_bytes())
    if report.changed:
        repaired_path.write_bytes(repaired)
    report_path.write_text(report.model_dump_json())
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
