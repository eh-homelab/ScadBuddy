"""Where this process has a mesh analysed when not in its own time (#10194).

`render/geometry.py` `analyze_3mf` of a large mesh takes most of a minute of one core.
A process that must not spend that in a request (the API) names an :class:`Analyser`
(:func:`use_analyser`): the API's is `slicing/mesh_analysis.py` `MeshAnalyses`, which
has the file measured on the render worker. With none named (a deployment with no blob
store, a test, a worker) a caller analyses in its own process."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Protocol

from scadbuddy.render.geometry import GeometryAnalysis


class Analyser(Protocol):
    async def stored(
        self, key: str, sha256: str, plate: int, warnings: Sequence[str], *, wait: float
    ) -> GeometryAnalysis | None:
        """The analysis of ``plate`` of the stored 3MF ``key``, whose bytes have
        ``sha256``, waited for at most ``wait`` seconds; ``None`` while it still runs.
        Raises `render/geometry.py` `NoSuchPlateError`, `MeshAnalysisError` (a
        `ValueError`) for an analysis that could not be run, and
        `MeshAnalysisTooLargeError` for one the worker cannot answer: the caller then
        analyses in its own process."""
        ...

    async def of_bytes(
        self, payload: bytes, plate: int, warnings: Sequence[str], *, wait: float
    ) -> GeometryAnalysis | None:
        """:meth:`stored`, of a 3MF the store may not hold yet."""
        ...


class MeshAnalysisError(ValueError):
    """The analysis could not be run to an answer: its run failed, or it could not be
    started or read. A `ValueError`, so a caller that reports a file it cannot analyse
    reports this the same way."""


class MeshAnalysisTooLargeError(Exception):
    """The file's analyses are more than the worker's answer carries
    (`workflows/mesh_check.py` `MAX_RESULT_BYTES`)."""


AnalyserSource = Callable[[], Analyser | None]
_source: AnalyserSource | None = None


def use_analyser(source: AnalyserSource | None) -> AnalyserSource | None:
    """Name this process's analyser; the one named before, for the caller to put back."""
    global _source
    previous, _source = _source, source
    return previous


def analyser() -> Analyser | None:
    """This process's analyser, or ``None``: the caller analyses in its own process."""
    return _source() if _source is not None else None
