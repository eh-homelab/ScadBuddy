"""``python -m scadbuddy.render.geometry_child <source> <plate> <warnings> <result>``:
one plate's mesh analysis (`render/geometry.py` `analyze_3mf`) in a process of its own
(#10194).

The analysis of a large mesh takes most of a minute of one core and holds the mesh
several times over. In a process of its own that memory goes back to the pod when the
analysis ends, and the kernel stops this process first under memory pressure
(``oom_score_adj``), as it does the mesh repair's child (`render/repair_child.py`).
`workflows/mesh_analysis.py` runs it.

``<warnings>`` is a JSON list of the render's warnings. It writes one JSON object to
``<result>``: ``{"analysis": …}`` (a `GeometryAnalysis`), or ``{"problem": …,
"detail": …}`` for a file that has no such plate (``no_such_plate``, with ``plates``,
how many it has) or cannot be analysed (``invalid``). Both are answers about the file,
so the process exits 0."""

from __future__ import annotations

import contextlib
import json
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from scadbuddy.render.geometry import NoSuchPlateError, analyze_3mf

#: The kernel's highest score: under memory pressure this process is stopped before
#: any other in its container.
OOM_SCORE_ADJ = "1000"
NO_SUCH_PLATE = "no_such_plate"
INVALID = "invalid"


def main(argv: list[str]) -> int:
    source, plate, warnings_path, result_path = argv
    # A process may always raise its own score; a system with no /proc changes nothing.
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text(OOM_SCORE_ADJ)
    warnings = json.loads(Path(warnings_path).read_text())
    result: dict[str, object]
    try:
        analysis = analyze_3mf(Path(source), warnings=warnings, plate=int(plate))
    except NoSuchPlateError as error:
        result = {"problem": NO_SUCH_PLATE, "detail": str(error), "plates": error.plates}
    except (ValueError, KeyError, zipfile.BadZipFile, ET.ParseError) as error:
        result = {"problem": INVALID, "detail": str(error)}
    else:
        result = {"analysis": analysis.model_dump(mode="json")}
    Path(result_path).write_text(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
