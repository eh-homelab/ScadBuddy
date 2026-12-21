"""``python -m scadbuddy.bambuddy.layout_child <job directory>``: one file's layout for a
printer (`bambuddy/send.py` `_laid_out_for`) in a process of its own (#10237).

A layout inflates every entry of the 3MF, reads each mesh for its box and draws the
plate covers again, and glibc keeps the memory that takes in the arena of the thread
that ran it. Measured on 2026-12-10 (WSL2, Python 3.12, glibc 2.39) in a process with
the print worker's imports, on a four-part sculpt of 741,040 triangles (a 10 MiB file
that inflates to 59 MiB), two callers at a time for six rounds, the repaired file given
on every other round; ``VmRSS`` of the process and its children from ``/proc``, sampled
every 50 ms:

- With the layouts in threads of the process, it went from 220 MiB to 744 MiB after the
  first round and to 918 MiB after the fourth, and stayed there. In a run of the layout
  alone, tracemalloc's count was the same before and after it (91 MiB) and
  ``malloc_trim`` gave the memory back, so nothing in Python held it. A print worker
  (1Gi) that ran a few preview slices of such a file was then stopped for its memory by
  the next one (#10237).
- With each layout in a child, the process stayed at 227 MiB after every round. A child
  peaked at 402 MiB (``ru_maxrss``), and the process and its child together at 657 MiB.

In a process of its own the layout's memory goes back to the pod when the layout ends,
and the worker's process holds the file as found, the repaired file and the laid-out
file only. Where the kernel stops one process for a container's memory, a layout that
takes too much is that process (``oom_score_adj``), not the worker with its printer
watches; `render/repair_child.py` says when it stops the whole container instead.

`ChildLayouts` is the side of the process that asks: its layouts (`send.use_layouts`),
at most `MAX_CONCURRENT` children at a time in the print worker, and
`slicing/component.py` `API_LAYOUTS` in the API (#10249).

What a layout's limits measure (#10276). A child has two limits, both of its own run and
neither of its wait for a slot: its processor time (`CHILD_CPU_S`, the kernel's
``RLIMIT_CPU``, which the child sets on itself) and the clock time from its start
(`CHILD_WALL_S`). A child past its processor time is the file's fault and is refused
(`LAYOUT_STOPPED_PROBLEM`). A child past its clock time with processor time left ran on
a server too busy to give it a processor: `LAYOUT_BUSY_PROBLEM`, which an activity tries
again. One that used next to no processor time in its clock time hung, and is refused,
unless it was in an uninterruptible wait when stopped (`out_of_clock`). A layout that
waits for a slot waits as long as its caller does, and its caller's
activity heartbeats meanwhile. Measured on prod on 2026-12-11 (the cluster's Prometheus,
`container_cpu_usage_seconds_total`, `container_pressure_cpu_waiting_seconds_total`,
`node_cpu_seconds_total` and `node_load1` at 30 s to 60 s steps): two layouts of the
741,040-triangle sculpt above that no other layout waited behind were stopped at 180 s
of clock time, the one limit then. Their worker's container had 0.63 to 0.85 of a
processor for those 180 s and waited for one 0.3 s of each second; its node (16
processors) had a load of 26 to 55 and its processors' counted time came to 8 to 10 s
per second, where it is 13 to 15 on a quiet morning. The same layout took 45 s and 95 s
on that day's quieter nodes, and 17 s of clock and 31 s of processor time on the
development machine. So neither limit is a time a busy node comes near: each is many
times the measured layout.

Layouts of the same file for the same target share one child (`layout_key`), and a
process keeps its last layouts as files (`KEPT_BYTES`), so the checks, the preview and
the plan of one print that reach one worker lay the file out once. Across workers
(#10278) a layout is also kept where every worker reads it (`SharedLayouts`; the print
worker's is `bambuddy/shared_layouts.py` `ApiLayouts`, the blob store through the API):
a worker looks there before it starts a child, and keeps there what its child made.

The job directory is the worker's own, made for one layout and removed after it:

- ``payload.3mf``: the file as found.
- ``mended.3mf``: the repaired file, when the caller ran the repair already.
- ``target.json``: the `send.Target`, checked against its types when it is read.
- ``laid.3mf``: the answer, written by the child; absent when the layout is the file as
  found (``same``).
- ``boxes.json``: each plate's box of the laid-out file (`render/objects3mf.py`
  `plate_boxes`), when the worker asked for them (`ChildLayouts` ``boxes``): the API's
  tower judgement reads them, and so parses no mesh in its own process (#10249).
- ``refused.json``: the layout's `ApiError` (a plate that does not fit, part settings
  the file cannot take); ``raised.json``: the class names and text of any other exception
  it raised, which the worker raises as the refusal a layout in a thread raises
  (`send.layout_refusal`, #10311): a file that cannot be read is refused once.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import math
import os
import re
import resource
import shutil
import signal
import sys
import tempfile
import threading
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

import numpy as np
from fastapi import status
from pydantic import TypeAdapter
from temporalio import activity

from scadbuddy.bambuddy.errors import LAYOUT_BUSY_PROBLEM
from scadbuddy.bambuddy.file_slots import LoopGate
from scadbuddy.bambuddy.send import (
    Target,
    _laid_out_for,
    class_name,
    layout_refusal,
    refusal_level,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.render.objects3mf import (
    PlateBoxes,
    keep_plate_boxes,
    kept_plate_boxes,
    plate_boxes,
)

logger = logging.getLogger(__name__)

#: The kernel's highest score: under memory pressure this process is stopped before
#: any other in its container.
OOM_SCORE_ADJ = "1000"
#: How many layouts' children one worker process runs at a time. By the module
#: docstring's numbers a child peaks at 402 MiB, of which 160 MiB are its imports, beside
#: a worker's process of 227 MiB: two children at a time would pass the worker's 1Gi.
MAX_CONCURRENT = 1
#: The processor time one layout's child may use, in seconds: the limit that says a file
#: is too large. The module docstring has the measured layout (31 s) and what a busy
#: node did to it.
CHILD_CPU_S = 600.0
#: The clock time one child may run, from its start, in seconds: the limit for a child
#: that does not get a processor, or that hangs. More than `CHILD_CPU_S`, so a child
#: that has a processor to itself meets that limit first.
#: `file_slots.LAYOUT_ACTIVITY_TIMEOUT` is more than this.
CHILD_WALL_S = 900.0
#: How often a caller that waits for its layout heartbeats, inside an activity.
BEAT_S = 5.0
#: The laid-out files one process keeps on disk, by `layout_key`, in bytes; the oldest
#: go first. The measured file's layout is 10 MiB. On disk only: in a directory that
#: memory backs (`on_memory`), a kept file would count against the worker's memory,
#: which #10237 measured, so nothing is kept there. Prod's print worker has no volume
#: at its temporary directory and a writable root file system, so the files are on the
#: node's disk (`kubectl -n bambuddy get deploy scadbuddy-print -o json`, 2026-12-11).
KEPT_BYTES = 128 * 1024 * 1024
#: mountinfo(5) writes a space, a tab, a newline and a backslash of a mount point as a
#: backslash and three octal digits.
_OCTAL = re.compile(r"\\([0-7]{3})")
#: The file systems that memory backs.
MEMORY_FILE_SYSTEMS = frozenset({"tmpfs", "ramfs"})
#: The share of its clock time under which a child's processor time says that it hung:
#: a child that got this little of a processor did not wait for one. The measured
#: starved children had 0.63 of a processor and more (the module docstring).
HUNG_SHARE = 0.02
#: The version of the layout code's output, part of `layout_key`. Raise it with every
#: change that makes `send._laid_out_for` give other bytes for the same file and target
#: (the plate's placement, the tower, the covers, the settings written, the 3MF writer):
#: a layout kept under the old version, in this process or where the workers share
#: theirs (`SharedLayouts`), is then asked for by no worker and is laid out again.
LAYOUT_VERSION = 1
#: How long a layout's read from where the workers share theirs may take, and its
#: keeping there, in seconds each. Past it the layout is this worker's own: the read is
#: left and a child lays the file out, or the layout made is not kept there.
SHARED_FIND_S = 60.0
SHARED_KEEP_S = 60.0
#: The problem type of a layout whose process was stopped.
LAYOUT_STOPPED_PROBLEM = "https://scadbuddy.dev/problems/layout-stopped"

#: How long after `CHILD_CPU_S` the kernel stops a child that went on, in seconds.
CPU_GRACE_S = 5

#: The module a child runs.
CHILD_MODULE = "scadbuddy.bambuddy.layout_child"

PAYLOAD = "payload.3mf"
MENDED = "mended.3mf"
TARGET = "target.json"
LAID = "laid.3mf"
SAME = "same"
REFUSED = "refused.json"
RAISED = "raised.json"
BOXES = "boxes.json"
#: How many layouts a process keeps at most, whatever their size: a layout that left the
#: file as found is an empty marker of no size, which `KEPT_BYTES` does not bound.
KEPT_LAYOUTS = 1024
#: The child's argument that asks for ``boxes.json``.
WITH_BOXES = "boxes"

_TARGET: TypeAdapter[Target] = TypeAdapter(Target)


class LayoutChildFailedError(RuntimeError):
    """The layout's process ended without an answer, for a reason that is not the
    layout's own refusal or error (its interpreter failed to start, its directory was
    lost). Nothing was laid out; a retry may succeed."""


class SharedLayouts(Protocol):
    """Where the workers of one deployment keep their layouts for each other (#10278),
    by `layout_key`. Neither method raises but for a cancel: a layout that cannot be
    found or kept there is the worker's own, as with none."""

    async def find(self, key: str, into: Path) -> Path | bool:
        """The layout kept under ``key``, as a file in ``into`` whose bytes were
        checked against what was kept; ``True`` for a layout that is the file as found;
        ``False`` for none."""
        ...

    async def keep(self, key: str, laid: bytes | None) -> bool:
        """Keep ``laid`` under ``key``; ``None`` is the file as found. Whether it was
        kept. Two workers that keep one key at once both succeed."""
        ...


def layout_key(payload: bytes, target: Target, mended: bytes | None) -> str:
    """What names one layout: the file, its repaired file, the target and the layout
    code's version (`LAYOUT_VERSION`). Two layouts with one key give the same bytes in
    every process of one build (`send._laid_out_for` reads nothing else), and the key
    is the same in each of them: it is made of SHA-256 digests and the target's JSON."""
    key = hashlib.sha256()
    version = f"layout-v{LAYOUT_VERSION}".encode()
    for part in (version, payload, mended or b"", _TARGET.dump_json(target)):
        key.update(len(part).to_bytes(8, "big"))
        key.update(hashlib.sha256(part).digest())
    return key.hexdigest()


def _limit_cpu(seconds: float) -> None:
    """The kernel stops this process with ``SIGXCPU`` once it has used ``seconds`` of
    processor time, and with ``SIGKILL`` a little later should it go on."""
    soft = max(1, math.ceil(seconds))
    # A system that refuses the limit keeps the worker's clock limit.
    with contextlib.suppress(OSError, ValueError):
        resource.setrlimit(resource.RLIMIT_CPU, (soft, soft + CPU_GRACE_S))


def _write_boxes(directory: Path, laid: bytes) -> None:
    """``laid``'s plate boxes as ``boxes.json``. Advisory: a file whose boxes cannot be
    read has none here, and the reader that wants them reads the file itself and says
    why."""
    try:
        read = plate_boxes(laid)
        sent = {
            "count": read.count,
            "boxes": {str(index): box.tolist() for index, box in read.boxes.items()},
        }
        (directory / BOXES).write_text(json.dumps(sent))
    except Exception as error:
        logger.info("the laid-out file's boxes were not read: %s", type(error).__name__)


def _read_boxes(directory: Path) -> PlateBoxes | None:
    """The child's ``boxes.json``, checked: ``None`` for none, or one that is not each
    plate's two finite corners."""
    try:
        sent = json.loads((directory / BOXES).read_text())
        boxes = {
            int(index): np.array(box, dtype=np.float64) for index, box in sent["boxes"].items()
        }
        count = int(sent["count"])
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    if count < 1 or any(
        box.shape != (2, 3) or not np.isfinite(box).all() for box in boxes.values()
    ):
        return None
    return PlateBoxes(boxes, count)


def main(argv: list[str], layout: Callable[..., bytes] = _laid_out_for) -> int:
    where, *limits = argv
    directory = Path(where)
    if limits:
        _limit_cpu(float(limits[0]))
    with_boxes = len(limits) > 1 and limits[1] == WITH_BOXES
    # A process may always raise its own score; a system with no /proc changes nothing.
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text(OOM_SCORE_ADJ)
    payload = (directory / PAYLOAD).read_bytes()
    mended_path = directory / MENDED
    mended = mended_path.read_bytes() if mended_path.exists() else None
    target = _TARGET.validate_json((directory / TARGET).read_bytes())
    try:
        laid = layout(payload, target, mended)
    except ApiError as refused:
        (directory / REFUSED).write_text(
            json.dumps(
                {
                    "status": refused.status,
                    "detail": refused.detail,
                    "title": refused.title,
                    "type": refused.type,
                    "headers": refused.headers,
                    "extensions": refused.extensions,
                },
                # An extension that is not JSON crosses as its text: the refusal stays
                # the layout's own.
                default=str,
            )
        )
        return 0
    except Exception as raised:
        (directory / RAISED).write_text(
            json.dumps(
                {
                    "type": type(raised).__qualname__,
                    # Its own class first: what `send.layout_refusal` reads the fault from.
                    "types": [class_name(each) for each in type(raised).__mro__],
                    "text": str(raised),
                }
            )
        )
        # Its traceback goes to stderr, which the worker logs.
        raise
    if laid is payload:
        (directory / SAME).touch()
    else:
        (directory / LAID).write_bytes(laid)
    if with_boxes:
        _write_boxes(directory, laid)
    return 0


async def _stop(child: asyncio.subprocess.Process) -> None:
    """Stop ``child`` when it still runs, and wait for its end."""
    if child.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            child.kill()
        await child.wait()


def _refusal(sent: dict[str, Any]) -> ApiError:
    return ApiError(
        int(sent["status"]),
        str(sent["detail"]),
        title=sent.get("title"),
        type_=str(sent.get("type") or "about:blank"),
        headers=sent.get("headers") or None,
        **(sent.get("extensions") or {}),
    )


def _stopped(why: str) -> ApiError:
    """A layout that the next attempt would stop the same way: refused once, in words
    a person can act on."""
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        f"The file could not be laid out for the printer: {why}. The file may be too"
        " large for this server to lay out.",
        type_=LAYOUT_STOPPED_PROBLEM,
    )


def _busy(wall: float, *, blocked: bool = False) -> ApiError:
    """A layout whose child ran out of clock time with processor time left: the server
    was busy, which says nothing of the file. An activity tries it again
    (`bambuddy/errors.py` `tried_again`). For a child that was ``blocked``, in an
    uninterruptible wait, the problem says so (and carries ``blocked``), so one that
    waits for good (a store that does not answer) shows in each attempt's answer."""
    waited = " Its process waited for the server's disk or memory." if blocked else ""
    extensions: dict[str, Any] = {"blocked": True} if blocked else {}
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        f"The file is not laid out for the printer yet: this server was too busy to end"
        f" its layout within {wall:.0f} s.{waited} Try again.",
        type_=LAYOUT_BUSY_PROBLEM,
        **extensions,
    )


def on_memory(directory: Path, mounts: Path = Path("/proc/self/mountinfo")) -> bool:
    """Whether memory backs ``directory``: the file system of the mount it is in is one
    of `MEMORY_FILE_SYSTEMS`. ``False`` where the mounts cannot be read."""
    try:
        lines = mounts.read_text().splitlines()
        where = directory.resolve()
    except OSError:
        return False
    found: tuple[int, str] | None = None
    for line in lines:
        # mountinfo(5): "... <mount point> <options> [optional fields] - <type> ...".
        fields, _, after = line.partition(" - ")
        parts = fields.split()
        if len(parts) < 5 or not after:
            continue
        point = Path(_OCTAL.sub(lambda found: chr(int(found.group(1), 8)), parts[4]))
        if where != point and point not in where.parents:
            continue
        if found is None or len(point.parts) >= found[0]:
            found = (len(point.parts), after.split()[0])
    return found is not None and found[1] in MEMORY_FILE_SYSTEMS


def _cpu_used(pid: int) -> tuple[float, bool] | None:
    """The processor time process ``pid`` has used, in seconds, and whether it is in an
    uninterruptible wait now (proc(5), ``stat``'s ``utime`` and ``stime``, and its
    ``state`` ``D``: a read or write of a disk, or memory the kernel is getting back);
    ``None`` where they cannot be read. The state is one sample, taken when the child is
    stopped: a child that hangs while it moves in and out of such waits can be read
    either way."""
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
        # After the command's name, which may hold spaces, in its brackets.
        fields = stat.rsplit(")", 1)[1].split()
        used = (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
        return used, fields[0] == "D"
    except (OSError, ValueError, IndexError):
        return None


def out_of_clock(used: float | None, wall: float, *, blocked: bool = False) -> ApiError:
    """What a layout raises when its child ran for ``wall`` seconds of clock time and
    used ``used`` seconds of processor time. A child that used next to none
    (`HUNG_SHARE`) hung: it is refused once, since the next attempt would hang too. Any
    other child ran on a busy server (`_busy`), as does one whose time cannot be read,
    and one that is ``blocked``, in an uninterruptible wait when it was stopped: a
    slow disk or a pod short of memory is the server's state, not the child's fault."""
    if used is not None and not blocked and used < wall * HUNG_SHARE:
        return ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"The file could not be laid out for the printer: its layout stopped making"
            f" progress (it used {used:.0f} s of processor time in {wall:.0f} s).",
            type_=LAYOUT_STOPPED_PROBLEM,
        )
    return _busy(wall, blocked=blocked)


class _Kept:
    """A process's last layouts, as files of a directory of its own, at most ``room``
    bytes and `KEPT_LAYOUTS` of them: the oldest go first. A layout that is the file as
    found is kept as an empty marker. A layout's plate boxes are kept and dropped with
    it."""

    def __init__(self, room: int, directory: Path | None = None) -> None:
        self._room = room
        self._directory = directory
        self._made: tempfile.TemporaryDirectory[str] | None = None
        #: Key to (bytes on disk, whether the layout is the file as found, the boxes a
        #: child read of the layout), oldest first.
        self._index: OrderedDict[str, tuple[int, bool, PlateBoxes | None]] = OrderedDict()
        #: The bytes on disk of every entry of `_index`.
        self._held = 0
        self._lock = threading.Lock()

    def _path(self, key: str) -> Path:
        if self._made is None:
            self._made = tempfile.TemporaryDirectory(
                prefix="scadbuddy-layouts-kept-", dir=self._directory
            )
            if on_memory(Path(self._made.name)):
                logger.info("memory backs %s: no layout is kept", self._made.name)
                self._room = 0
        return Path(self._made.name) / f"{key}.3mf"

    def boxes(self, key: str) -> PlateBoxes | None:
        """The boxes kept with ``key``'s layout."""
        with self._lock:
            entry = self._index.get(key)
            return None if entry is None else entry[2]

    def read(self, key: str) -> tuple[bool, bytes | None]:
        """Whether ``key`` is kept, and its layout: ``None`` for the file as found."""
        with self._lock:
            entry = self._index.get(key)
            if entry is None:
                return False, None
            self._index.move_to_end(key)
            if entry[1]:
                return True, None
            try:
                return True, self._path(key).read_bytes()
            except OSError:
                # Its file is gone (a cleaned temporary directory): laid out again.
                del self._index[key]
                self._held -= entry[0]
                return False, None

    def keep(self, key: str, laid: bytes | None, boxes: PlateBoxes | None = None) -> None:
        size = 0 if laid is None else len(laid)
        with self._lock:
            try:
                path = self._path(key)
                if size > self._room or not self._room:
                    return
                if laid is not None:
                    part = path.with_suffix(".part")
                    part.write_bytes(laid)
                    part.replace(path)
            except OSError as error:
                # A full disk keeps nothing; the layout itself is the caller's already.
                logger.warning("a layout was not kept: %s", error)
                return
            before = self._index.get(key)
            self._held += size - (0 if before is None else before[0])
            self._index[key] = (size, laid is None, boxes)
            self._index.move_to_end(key)
            while self._held > self._room or len(self._index) > KEPT_LAYOUTS:
                oldest, dropped = self._index.popitem(last=False)
                self._held -= dropped[0]
                with contextlib.suppress(OSError):
                    self._path(oldest).unlink()


class _Flight:
    """One layout under way, and the callers that wait for it."""

    def __init__(self) -> None:
        self.task: asyncio.Task[bytes | None] | None = None
        self.waiters = 0
        #: What a waiting caller's heartbeat says.
        self.state = "the layout waits for a slot"


def _write_job(directory: Path, payload: bytes, target: Target, mended: bytes | None) -> None:
    (directory / PAYLOAD).write_bytes(payload)
    if mended is not None:
        (directory / MENDED).write_bytes(mended)
    (directory / TARGET).write_bytes(_TARGET.dump_json(target))


def _read_answer(directory: Path, payload: bytes) -> bytes:
    laid = _read_laid(directory, payload)
    boxes = _read_boxes(directory)
    if boxes is not None:
        keep_plate_boxes(laid, boxes)
    return laid


def _raised_kinds(sent: dict[str, Any]) -> list[str]:
    """The classes of a layout's exception as its child wrote them (`main`), its own
    first."""
    names = sent.get("types")
    kinds = [str(name) for name in names] if isinstance(names, list) else []
    return kinds or [str(sent.get("type"))]


def _raised_level(directory: Path) -> int:
    """The log level of the exception the child wrote to ``directory``: the thread's
    (`send.refusal_level`), so a mistake of ScadBuddy's own code is an error here too. A
    child out of memory is a warning: it is stopped, not refused (`_read_laid`)."""
    sent = json.loads((directory / RAISED).read_text())
    if sent.get("type") == MemoryError.__qualname__:
        return logging.WARNING
    kinds = _raised_kinds(sent)
    reason = layout_refusal(kinds, str(sent.get("text"))).extensions["reason"]
    return refusal_level(reason, kinds[0])


def _read_laid(directory: Path, payload: bytes) -> bytes:
    refused = directory / REFUSED
    if refused.exists():
        raise _refusal(json.loads(refused.read_text()))
    raised = directory / RAISED
    if raised.exists():
        sent = json.loads(raised.read_text())
        if sent.get("type") == MemoryError.__qualname__:
            # The next attempt would run out the same way, as a child the kernel stops.
            raise _stopped("its process ran out of memory")
        raise layout_refusal(_raised_kinds(sent), str(sent.get("text")))
    if (directory / SAME).exists():
        return payload
    try:
        return (directory / LAID).read_bytes()
    except FileNotFoundError:
        raise LayoutChildFailedError("the layout's process wrote no answer") from None


class ChildLayouts:
    """A process's layouts (`send.Layouts`), each in a child process of this module, at
    most ``concurrent`` at a time. Callers that ask for the same layout (`layout_key`)
    while it is under way share its one child, and the last layouts are kept as files
    (``keep`` bytes of them), so the same layout asked again starts no child. A child
    that a signal stops (the kernel's, for its memory), that runs out of memory itself
    or that uses more than ``cpu`` seconds of processor time is an `ApiError` (503,
    `LAYOUT_STOPPED_PROBLEM`), which an activity refuses once: the next attempt would
    be stopped the same way. A child that runs for ``wall`` seconds is judged by
    `out_of_clock`: busy (503, `LAYOUT_BUSY_PROBLEM`, which an activity tries again),
    or hung, which is refused once too. ``kept`` is where the kept files'
    directory is made; the system's temporary directory when left out. With ``shared``
    (`SharedLayouts`) a layout this process does not keep is looked for there before a
    child starts, and a child's layout is kept there for the other workers, behind
    its callers' answer (`shared` waits for that keep, `aclose` stops it). One keep
    runs at a time: a layout made while one is under way is not kept there.
    The wait for a slot has no limit of its own. A layout that every caller left stops
    its child.

    With ``boxes`` each child also reads the laid-out file's plate boxes, which this
    process keeps as `render/objects3mf.py` `plate_boxes`' answer for that file."""

    def __init__(
        self,
        *,
        concurrent: int = MAX_CONCURRENT,
        cpu: float = CHILD_CPU_S,
        wall: float = CHILD_WALL_S,
        keep: int = KEPT_BYTES,
        directory: Path | None = None,
        kept: Path | None = None,
        shared: SharedLayouts | None = None,
        boxes: bool = False,
    ) -> None:
        if boxes and shared is not None:
            # A layout the workers share carries no boxes: its judgement would read the
            # meshes in this process.
            raise ValueError("layouts with boxes are not shared between workers")
        self._boxes = boxes
        self._cpu = cpu
        self._wall = wall
        self._directory = directory
        self._slots = LoopGate(concurrent)
        self._kept = _Kept(keep, kept)
        self._shared = shared
        self._flights: dict[str, _Flight] = {}
        #: How many children run now, the most that ran at once, and how many were
        #: started: for the tests.
        self.running = 0
        self.most_running = 0
        self.started = 0
        #: How many layouts came from where the workers share theirs, and how many
        #: were kept there.
        self.shared_found = 0
        self.shared_kept = 0
        #: The keep of a made layout that is under way (`_share`); `_fly` starts no
        #: second one.
        self._sharing: set[asyncio.Task[None]] = set()

    async def laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        """`send._laid_out_for` in a child, once one of the process's slots is free, or
        the answer of the same layout that is kept or under way. While it waits, inside
        an activity, it heartbeats with what the layout does."""
        key = await asyncio.to_thread(layout_key, payload, target, mended)
        flight = self._flights.get(key)
        if flight is None:
            flight = self._flights[key] = _Flight()
            flight.task = asyncio.ensure_future(self._fly(key, flight, payload, target, mended))
            flight.task.add_done_callback(lambda _: self._landed(key, flight))
        task = flight.task
        assert task is not None
        flight.waiters += 1
        try:
            while True:
                # `wait` never cancels the layout: other callers may wait for it.
                done, _ = await asyncio.wait({task}, timeout=BEAT_S)
                if done:
                    break
                if activity.in_activity():
                    activity.heartbeat(flight.state)
        finally:
            flight.waiters -= 1
            if flight.waiters == 0 and not task.done():
                # No caller is left: the child stops, and a caller that comes now
                # starts a layout of its own.
                self._landed(key, flight)
                task.cancel()
                await asyncio.wait({task})
            if flight.waiters == 0 and task.done() and not task.cancelled():
                # Read, so a failure no caller is left to raise is not logged as lost.
                task.exception()
        laid = task.result()
        return payload if laid is None else laid

    def _landed(self, key: str, flight: _Flight) -> None:
        if self._flights.get(key) is flight:
            del self._flights[key]

    async def _fly(
        self, key: str, flight: _Flight, payload: bytes, target: Target, mended: bytes | None
    ) -> bytes | None:
        """The layout of ``key``: the one this process keeps, else the one the workers
        share, else a child's. ``None`` is the file as found."""
        kept, laid = await asyncio.to_thread(self._kept.read, key)
        if kept:
            boxes = self._kept.boxes(key)
            if boxes is not None:
                # The memo of boxes may have dropped this file since its child ran. The
                # boxes are those of the bytes the caller gets: the file as found when
                # the layout left it as it is.
                answered = payload if laid is None else laid
                await asyncio.to_thread(keep_plate_boxes, answered, boxes)
            return laid
        if self._shared is not None:
            flight.state = "the layout is looked for among the workers' kept layouts"
            kept, laid = await self._from_shared(self._shared, key)
            if kept:
                self.shared_found += 1
                return laid
            flight.state = "the layout waits for a slot"
        gate = self._slots.semaphore()
        await gate.acquire()
        try:
            began = asyncio.get_running_loop().time()
            flight.state = "the layout runs"
            found = await self._laid_out(payload, target, mended)
            laid = None if found is payload else found
            logger.info(
                "a layout's child ended in %.1f s", asyncio.get_running_loop().time() - began
            )
            # The boxes the child read of the bytes its caller gets (a hash finds them),
            # kept with the layout so an answer from the kept files has them again.
            boxes = await asyncio.to_thread(kept_plate_boxes, found) if self._boxes else None
            await asyncio.to_thread(self._kept.keep, key, laid, boxes)
        finally:
            gate.release()
        if self._shared is not None and self._sharing:
            # One keep at a time: each holds its layout's bytes until it ends, so with a
            # slow store a keep per layout would hold every layout made meanwhile
            # (#10237). This one stays this worker's own.
            logger.info("a layout was not kept for the other workers: a keep is under way")
        elif self._shared is not None:
            # Behind the callers' answer and after the slot is free: neither a print nor
            # the next layout's child waits for the keep.
            sharing = asyncio.ensure_future(self._share(self._shared, key, laid))
            self._sharing.add(sharing)
            sharing.add_done_callback(self._sharing.discard)
        return laid

    async def shared(self) -> None:
        """Return once no keep of a made layout is under way."""
        while self._sharing:
            await asyncio.wait(set(self._sharing))

    async def aclose(self) -> None:
        """Stop the keeps that are under way: the process ends, and a layout that is
        not kept is laid out again by the worker that needs it."""
        sharing = set(self._sharing)
        for keep in sharing:
            keep.cancel()
        if sharing:
            await asyncio.wait(sharing)

    async def _from_shared(self, shared: SharedLayouts, key: str) -> tuple[bool, bytes | None]:
        """Whether ``key`` is kept where the workers share their layouts, and its
        layout, which this process then keeps too. The bytes arrive as a file of a
        directory made for the one read and removed after it. A read that fails or runs
        past `SHARED_FIND_S` is no layout: a child lays the file out."""
        directory = Path(tempfile.mkdtemp(prefix="scadbuddy-layout-shared-", dir=self._directory))
        try:
            found = await asyncio.wait_for(shared.find(key, directory), SHARED_FIND_S)
            if found is False:
                return False, None
            laid = None if found is True else await asyncio.to_thread(found.read_bytes)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.warning("a kept layout was not read: %s", type(error).__name__)
            return False, None
        finally:
            await asyncio.shield(
                asyncio.to_thread(lambda: shutil.rmtree(directory, ignore_errors=True))
            )
        await asyncio.to_thread(self._kept.keep, key, laid)
        return True, laid

    async def _share(self, shared: SharedLayouts, key: str, laid: bytes | None) -> None:
        """Keep a child's layout where the workers share theirs, as a task of its own
        (`_fly`): its callers have the layout already. One that is not kept within
        `SHARED_KEEP_S`, or at all, is this worker's own."""
        try:
            if await asyncio.wait_for(shared.keep(key, laid), SHARED_KEEP_S):
                self.shared_kept += 1
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.warning("a layout was not kept for the other workers: %s", type(error).__name__)

    async def _laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        # Made on the loop: a cancel cannot arrive between its making and the `try`.
        directory = Path(tempfile.mkdtemp(prefix="scadbuddy-layout-", dir=self._directory))
        try:
            await asyncio.to_thread(_write_job, directory, payload, target, mended)
            await self._run(directory)
            return await asyncio.to_thread(_read_answer, directory, payload)
        finally:
            await asyncio.shield(
                asyncio.to_thread(lambda: shutil.rmtree(directory, ignore_errors=True))
            )

    async def _run(self, directory: Path) -> None:
        starting = asyncio.ensure_future(
            asyncio.create_subprocess_exec(
                sys.executable,
                "-m",
                CHILD_MODULE,
                str(directory),
                str(self._cpu),
                *((WITH_BOXES,) if self._boxes else ()),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
        )
        try:
            child = await asyncio.shield(starting)
        except asyncio.CancelledError:
            # The start runs on: a child it made is stopped before the cancel goes on.
            with contextlib.suppress(Exception):
                await _stop(await starting)
            raise
        self.running += 1
        self.started += 1
        self.most_running = max(self.most_running, self.running)
        try:
            _, stderr = await asyncio.wait_for(child.communicate(), self._wall)
        except TimeoutError:
            # Read before the child is stopped: its entry in /proc goes with it.
            read = _cpu_used(child.pid)
            used, blocked = read if read is not None else (None, False)
            logger.warning(
                "a layout's process ran past %.0f s and was stopped; processor time used: %s%s",
                self._wall,
                "not read" if used is None else f"{used:.1f} s",
                ", in an uninterruptible wait" if blocked else "",
            )
            raise out_of_clock(used, self._wall, blocked=blocked) from None
        finally:
            self.running -= 1
            await asyncio.shield(_stop(child))
        said = stderr.decode(errors="replace")[-2000:].strip()
        if child.returncode == -signal.SIGXCPU:
            logger.warning("a layout's process used more than %.0f s of processor time", self._cpu)
            raise _stopped(f"its layout used more than {self._cpu:.0f} s of processor time")
        if child.returncode is not None and child.returncode < 0:
            # Stopped by a signal it did not ask for: the kernel's, for its memory.
            logger.warning("a layout's process was stopped by signal %d", -child.returncode)
            raise _stopped(f"its process was stopped (signal {-child.returncode})")
        if child.returncode != 0:
            if (directory / RAISED).exists():
                # The layout's own exception: `_read_answer` raises it.
                logger.log(_raised_level(directory), "a layout raised: %s", said)
                return
            raise LayoutChildFailedError(f"the layout exited {child.returncode}: {said}")
        if said:
            # What the layout logged (a file past a cap that prints as it is): the
            # child's own logging writes warnings to its stderr. At info, so a warning
            # an import of the child gives is not repeated as one for each layout.
            logger.info("a layout's process said: %s", said)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
