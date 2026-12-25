"""One plate of a 3MF as a preview, or measured for the print checks, in a child process
(#11650).

A plate's read (`render/objects3mf.py` `read_plate_parts`) parses the file's mesh XML in
Python, and its measurement (`render/geometry.py` `analyze_geometry`) runs numpy over
every triangle. In a thread of the API's process both hold the interpreter lock for
seconds at a time and keep their memory in that process. Measured in prod on 2026-12-24
(its logs in Loki and the container's metrics in Prometheus): a print dialog open on one
29.7 MB file asked for both again and again; up to four reads of it ran at once in each
API process, the event loop stopped 124 times for 3 to 35 s, each container went from
0.45 GB to its 4Gi limit, and the liveness probe and the kernel stopped all three copies
of the site within three minutes.

`ViewChildren` runs each in a child of its own:

- **One child of each kind at a time** in one process, so a preview does not wait behind
  a measurement, which takes several times as long (measured on the development machine
  on a made-up 1.4 million triangle file: 6 s to read, 0.5 s to write the GLB, 24 s to
  measure, with peaks of 0.45 GB and 1.2 GB).
- **A limit on the child's memory** (``RLIMIT_DATA``), a share of the container's own
  (:data:`MEMORY_SHARE`): past it the child gets a `MemoryError`, which is the file's
  refusal, where the kernel would stop the container's other processes with it.
- **A limit on its processor time** (:data:`CHILD_CPU_S`) and its clock time.

The child ends with its job, so its memory goes back to the container.

Callers that ask for the same view while it is made share the one child
(`bambuddy/library_view.py` `_shared`)."""

from __future__ import annotations

import contextlib
import logging
import multiprocessing
import os
import resource
import tempfile
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Any, BinaryIO, Final, Literal

from scadbuddy.render import view_start
from scadbuddy.render.geometry import GeometryAnalysis, NoSuchPlateError, analyze_geometry
from scadbuddy.render.glb import write_glb
from scadbuddy.render.objects3mf import (
    OverBudgetError,
    PlateRead,
    UnreadableObjectsError,
    read_plate_parts,
)
from scadbuddy.render.read_budget import ReadBudget

logger = logging.getLogger(__name__)

Kind = Literal["glb", "analysis"]

#: The kernel's highest score: under memory pressure this process is stopped first.
OOM_SCORE_ADJ = "1000"
#: The share of the container's memory limit each kind's child may take. A container with
#: no limit gives its children none.
MEMORY_SHARE: Final[dict[Kind, float]] = {"glb": 0.3, "analysis": 0.45}
#: Where a container reads its own memory limit (cgroup v2).
CGROUP_LIMIT = Path("/sys/fs/cgroup/memory.max")
#: The processor time one child may use, and the clock time it may run, in seconds. Both
#: are many times the measured file's, so a busy node does not come near them.
CHILD_CPU_S = 300
CHILD_WALL_S = 600.0
#: A 3MF up to this size, in bytes, is read in a thread: it takes less than the start of
#: a child (1.3 s on the development machine).
THREAD_VIEW_BYTES = 1024 * 1024


class ViewStoppedError(RuntimeError):
    """The child ended without an answer: it passed its processor or clock time, or the
    kernel stopped it."""

    def __init__(self) -> None:
        super().__init__("reading it took more time or memory than this server gives one file")


@dataclass(frozen=True)
class _Failed:
    """What the child raised, as it crosses to the parent. An exception's own pickle
    does not always rebuild it (`NoSuchPlateError` takes other arguments than it keeps)."""

    kind: Literal["plate", "budget", "unreadable", "memory", "source", "other"]
    text: str = ""
    plate: int = 0
    plates: int = 0


def glb_of(read: PlateRead) -> bytes:
    """``read``'s parts as a preview GLB, in their colours."""
    with tempfile.TemporaryDirectory() as scratch:
        out = Path(scratch) / "preview.glb"
        write_glb(read.parts, out)
        return out.read_bytes()


def plate_analysis(read: PlateRead, plate: int) -> GeometryAnalysis:
    """``read`` measured for the print checks. The parts are read where the file places
    them, so z 0 is the bed."""
    analysis = analyze_geometry(
        read.parts, extruders=[part.material_index for part in read.parts], placed_z=0.0
    )
    return analysis.model_copy(
        update={"plate": plate, "plates": read.plates, "placed_offset": (0.0, 0.0, 0.0)}
    )


def view_of(
    kind: Kind, source: bytes | BinaryIO, plate: int, budget: ReadBudget | None
) -> bytes | GeometryAnalysis:
    read = read_plate_parts(source, plate, budget)
    return glb_of(read) if kind == "glb" else plate_analysis(read, plate)


def memory_limit(kind: Kind, limit: Path = CGROUP_LIMIT) -> int | None:
    """What a child of ``kind`` may take, in bytes; ``None`` where the container has no
    limit, or states none here."""
    try:
        stated = limit.read_text().strip()
        return None if stated == "max" else int(int(stated) * MEMORY_SHARE[kind])
    except (OSError, ValueError):
        return None


def _limit(memory: int | None) -> None:
    """The child's own limits. A system that refuses one keeps the clock limit."""
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text(OOM_SCORE_ADJ)
    with contextlib.suppress(OSError, ValueError):
        resource.setrlimit(resource.RLIMIT_CPU, (CHILD_CPU_S, CHILD_CPU_S + 5))
    if memory is not None:
        with contextlib.suppress(OSError, ValueError):
            resource.setrlimit(resource.RLIMIT_DATA, (memory, memory))


def child(
    answers: Connection,
    kind: Kind,
    source: bytes | str,
    plate: int,
    budget: ReadBudget | None,
    memory: int | None,
) -> None:
    """The child's whole run: one view, sent back as bytes or JSON, or its failure."""
    _limit(memory)
    answer: bytes | str | _Failed
    try:
        opened: contextlib.AbstractContextManager[Any]
        if isinstance(source, str):
            try:
                opened = open(source, "rb")  # noqa: SIM115 - closed by the ``with`` below
            except OSError as error:
                answers.send(_Failed("source", type(error).__name__))
                return
        else:
            opened = contextlib.nullcontext(source)
        with opened as payload:
            made = view_of(kind, payload, plate, budget)
        answer = made if isinstance(made, bytes) else made.model_dump_json()
    except NoSuchPlateError as error:
        answer = _Failed("plate", plate=error.plate, plates=error.plates)
    except OverBudgetError as error:
        answer = _Failed("budget", str(error))
    except UnreadableObjectsError as error:
        answer = _Failed("unreadable", str(error))
    except MemoryError:
        answer = _Failed("memory")
    except Exception as error:
        logger.exception("a plate could not be read in a child")
        answer = _Failed("other", f"{type(error).__name__}: {error}")
    answers.send(answer)


class SourceGoneError(OSError):
    """The child could not open the file it was given."""


def _raised(failed: _Failed) -> Exception:
    if failed.kind == "plate":
        return NoSuchPlateError(failed.plate, failed.plates)
    if failed.kind == "budget":
        return OverBudgetError(failed.text)
    if failed.kind == "unreadable":
        return UnreadableObjectsError(failed.text)
    if failed.kind == "memory":
        return MemoryError()
    if failed.kind == "source":
        return SourceGoneError(failed.text)
    return RuntimeError(f"the plate could not be read: {failed.text}")


class ViewChildren:
    """A process's view children: at most one of each `Kind` at a time, the rest wait in
    the order they were asked for."""

    def __init__(
        self,
        *,
        wall: float = CHILD_WALL_S,
        memory: Callable[[Kind], int | None] = memory_limit,
    ) -> None:
        self._wall = wall
        self._memory = memory
        # Threads of their own: a wait for a turn takes none of the process's others.
        self._lanes: dict[Kind, ThreadPoolExecutor] = {
            kind: ThreadPoolExecutor(1, thread_name_prefix=f"view-{kind}") for kind in MEMORY_SHARE
        }
        self._running: set[multiprocessing.process.BaseProcess] = set()
        self._lock = threading.Lock()
        self._closed = False
        #: How many children were started: for the tests.
        self.started = 0

    def submit(
        self, kind: Kind, source: bytes | BinaryIO, plate: int, budget: ReadBudget | None
    ) -> Future[bytes | GeometryAnalysis]:
        """The view of ``source``, made in a child. An open file must stay open until the
        answer: the child opens it again by its descriptor, so a file of any size crosses
        without a copy. Raises what :func:`view_of` raises, `ViewStoppedError` for a
        child that ended without an answer, and `SourceGoneError`."""
        if isinstance(source, bytes):
            given: bytes | str = source
        else:
            source.flush()
            given = f"/proc/{os.getpid()}/fd/{source.fileno()}"
        return self._lanes[kind].submit(self._run, kind, given, plate, budget)

    def _run(
        self, kind: Kind, source: bytes | str, plate: int, budget: ReadBudget | None
    ) -> bytes | GeometryAnalysis:
        # A new interpreter: a fork of a process with threads may hold their locks.
        spawn = multiprocessing.get_context("spawn")
        answers, sends = spawn.Pipe(duplex=False)
        child = spawn.Process(
            target=view_start.run,
            args=(sends, kind, source, plate, budget, self._memory(kind)),
            daemon=True,
        )
        with answers:
            with sends:
                with self._lock:
                    if self._closed:
                        raise ViewStoppedError
                    self.started += 1
                # Not under the lock: the start hands the child a source given as bytes.
                child.start()
            try:
                with self._lock:
                    self._running.add(child)
                    if self._closed:
                        raise ViewStoppedError
                # Ends at once when the child does: its end of the pipe closes.
                if not answers.poll(self._wall):
                    raise ViewStoppedError
                answer = answers.recv()
            except (EOFError, OSError):
                raise ViewStoppedError from None
            finally:
                self._end(child, kind)
        if isinstance(answer, _Failed):
            raise _raised(answer)
        if isinstance(answer, str):
            return GeometryAnalysis.model_validate_json(answer)
        return bytes(answer)

    def _end(self, child: multiprocessing.process.BaseProcess, kind: Kind) -> None:
        child.join(1.0)
        if child.is_alive():
            child.kill()
            child.join()
        with self._lock:
            self._running.discard(child)
        if child.exitcode:
            logger.warning(
                "a view child was stopped", extra={"kind": kind, "exitcode": child.exitcode}
            )
        child.close()

    def close(self) -> None:
        """Stop the children and what waits for one: its caller gets `ViewStoppedError`
        or a cancel."""
        with self._lock:
            self._closed = True
            running = list(self._running)
            for child in running:
                with contextlib.suppress(ValueError):
                    child.kill()
        for lane in self._lanes.values():
            lane.shutdown(wait=False, cancel_futures=True)


_CHILDREN: ViewChildren | None = None


def use_view_children(children: ViewChildren | None) -> ViewChildren | None:
    """Make this process's views of large files in ``children``; ``None`` makes them in
    the caller's thread again. What it replaces comes back, for the caller to restore."""
    global _CHILDREN
    previous, _CHILDREN = _CHILDREN, children
    return previous


def view_children() -> ViewChildren | None:
    return _CHILDREN


def in_child(source: bytes | BinaryIO) -> ViewChildren | None:
    """The children a view of ``source`` is made in; ``None`` for a small file
    (:data:`THREAD_VIEW_BYTES`), or in a process with none. Blocking only for a stat."""
    if _CHILDREN is None:
        return None
    try:
        size = len(source) if isinstance(source, bytes) else os.fstat(source.fileno()).st_size
    except (OSError, ValueError):
        return None
    return _CHILDREN if size > THREAD_VIEW_BYTES else None


def view_blocking(
    kind: Kind, source: bytes, plate: int, budget: ReadBudget | None
) -> bytes | GeometryAnalysis:
    """The view of ``source``, made where this process makes one of its size. Blocking;
    a child that ended without an answer is the file's `UnreadableObjectsError`."""
    children = in_child(source)
    if children is None:
        return view_of(kind, source, plate, budget)
    try:
        return children.submit(kind, source, plate, budget).result()
    except ViewStoppedError as error:
        raise UnreadableObjectsError(str(error)) from None
