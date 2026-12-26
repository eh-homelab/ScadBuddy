"""What a view child (`render/view_child.py`) does with numpy, told from inside a real one:
`test_library_view.py` has `ViewChildren` start :func:`run` in place of `view_start.run`.
It imports what `view_start` does and nothing more, or it would load numpy itself."""

from __future__ import annotations

import json
import os
import sys
from multiprocessing.connection import Connection
from typing import Any, Literal, cast

from scadbuddy.render import view_start
from scadbuddy.render.read_budget import ReadBudget


class _Kept:
    """The view's own answer, kept here."""

    def __init__(self) -> None:
        self.sent: list[Any] = []

    def send(self, answer: Any) -> None:
        self.sent.append(answer)


def run(
    answers: Connection,
    kind: Literal["glb", "analysis"],
    source: bytes | str,
    plate: int,
    budget: ReadBudget | None,
    memory: int | None,
) -> None:
    """The child's run, answered with whether numpy was loaded before it and after it, how
    many threads the process then has, and whether it made its view."""
    before = "numpy" in sys.modules
    kept = _Kept()
    view_start.run(cast(Connection, kept), kind, source, plate, budget, memory)
    told = {
        "numpy_before": before,
        "numpy_after": "numpy" in sys.modules,
        "threads": len(os.listdir("/proc/self/task")),
        "made": [type(answer).__name__ for answer in kept.sent],
    }
    answers.send(json.dumps(told).encode())
