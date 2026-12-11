"""``python -m scadbuddy.render.geometry_child <source> <warnings> <result>``: the mesh
analysis of every plate of one 3MF (`render/geometry.py` `analyze_3mf`) in a process of
its own (#10216).

The analysis of a large mesh holds the mesh and its slices in memory. In a process of
its own that memory goes back to the pod when the analysis ends, and under memory
pressure the kernel stops this process first (``oom_score_adj``), as it does the mesh
repair's (`render/repair_child.py`). `workflows/mesh_check.py` runs it.

``<warnings>`` is a JSON list of the render's warnings, which say which parts are split
fallbacks. The result is ``{"plates": [<GeometryAnalysis>, ...]}`` in plate order,
written as JSON to ``<result>``."""

from __future__ import annotations

import contextlib
import json
import sys
from pathlib import Path

from scadbuddy.render.geometry import analyze_3mf

#: The kernel's highest score: under memory pressure this process is stopped before
#: any other in its container.
OOM_SCORE_ADJ = "1000"


def main(argv: list[str]) -> int:
    source, warnings_path, result_path = (Path(each) for each in argv)
    # A process may always raise its own score; a system with no /proc changes nothing.
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text(OOM_SCORE_ADJ)
    warnings: list[str] = json.loads(warnings_path.read_text())
    first = analyze_3mf(source, warnings=warnings, plate=1)
    plates = [first]
    for plate in range(2, first.plates + 1):
        plates.append(analyze_3mf(source, warnings=warnings, plate=plate))
    result_path.write_text(
        json.dumps({"plates": [each.model_dump(mode="json") for each in plates]})
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
