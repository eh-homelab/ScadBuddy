"""The start of a view child (`render/view_child.py`), before it loads numpy (#11650).

OpenBLAS, which numpy loads, starts a thread for every core of the machine and reserves
memory for each: about 41 MB of address space per thread, measured on 2026-12-24 with
numpy's own wheel. A child's limit (``RLIMIT_DATA``) counts what is reserved, so on a
16-core node half of a preview's 1.2 GB was spent before the file was opened, and a
painted file of 1.9 million triangles was refused for want of memory. A view does no
linear algebra that a second thread would help.

The setting is read when numpy loads, so this module imports nothing that loads it, and
neither may the module of any argument of :func:`run`: they are rebuilt in the child
before it is called."""

from __future__ import annotations

import os
from multiprocessing.connection import Connection
from typing import Literal

from scadbuddy.render.read_budget import ReadBudget


def one_thread() -> None:
    """Have the numpy this process has yet to load start no threads."""
    os.environ["OPENBLAS_NUM_THREADS"] = "1"
    os.environ["OMP_NUM_THREADS"] = "1"


def run(
    answers: Connection,
    kind: Literal["glb", "analysis"],
    source: bytes | str,
    plate: int,
    budget: ReadBudget | None,
    memory: int | None,
) -> None:
    """A view child's whole run."""
    one_thread()
    from scadbuddy.render.view_child import child

    child(answers, kind, source, plate, budget, memory)
