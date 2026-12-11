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

`ChildLayouts` is the worker's side: the process's layouts (`send.use_layouts`), at most
`MAX_CONCURRENT` children at a time.

The job directory is the worker's own, made for one layout and removed after it:

- ``payload.3mf``: the file as found.
- ``mended.3mf``: the repaired file, when the caller ran the repair already.
- ``target.json``: the `send.Target`, checked against its types when it is read.
- ``laid.3mf``: the answer, written by the child; absent when the layout is the file as
  found (``same``).
- ``refused.json``: the layout's `ApiError` (a plate that does not fit, part settings
  the file cannot take); ``raised.json``: the type and text of any other exception it
  raised, which the worker raises as `LayoutRaisedError`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import shutil
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import status
from pydantic import TypeAdapter

from scadbuddy.bambuddy.file_slots import LoopGate
from scadbuddy.bambuddy.send import Target, _laid_out_for
from scadbuddy.core.problems import ApiError

logger = logging.getLogger(__name__)

#: The kernel's highest score: under memory pressure this process is stopped before
#: any other in its container.
OOM_SCORE_ADJ = "1000"
#: How many layouts' children one worker process runs at a time. By the module
#: docstring's numbers a child peaks at 402 MiB, of which 160 MiB are its imports, beside
#: a worker's process of 227 MiB: two children at a time would pass the worker's 1Gi.
MAX_CONCURRENT = 1
#: How long one layout may take, its wait for a slot and its child's run together. The
#: measured layout takes 18 s with its process's start; an operation's run and a print's
#: plan each have 5 minutes for the repair, the layout and the upload.
CHILD_TIMEOUT_S = 180.0
#: The share of `CHILD_TIMEOUT_S` a child must have had to itself for its running past
#: it to be the file's fault (`out_of_time`).
STOPPED_SHARE = 0.5
#: The problem type of a layout whose process was stopped.
LAYOUT_STOPPED_PROBLEM = "https://scadbuddy.dev/problems/layout-stopped"

#: The module a child runs.
CHILD_MODULE = "scadbuddy.bambuddy.layout_child"

PAYLOAD = "payload.3mf"
MENDED = "mended.3mf"
TARGET = "target.json"
LAID = "laid.3mf"
SAME = "same"
REFUSED = "refused.json"
RAISED = "raised.json"

_TARGET: TypeAdapter[Target] = TypeAdapter(Target)


class LayoutRaisedError(RuntimeError):
    """The layout raised an exception that is not an `ApiError` (a file it cannot
    read). ``kind`` is that exception's type name."""

    def __init__(self, kind: str, text: str) -> None:
        super().__init__(f"{kind}: {text}")
        self.kind = kind


class LayoutsBusyError(RuntimeError):
    """Other layouts held the process's slots for the whole budget. Nothing was laid
    out; a retry may find a slot."""


class LayoutChildFailedError(RuntimeError):
    """The layout's process ended without an answer, for a reason that is not the
    layout's own refusal or error (its interpreter failed to start, its directory was
    lost). Nothing was laid out; a retry may succeed."""


def main(argv: list[str], layout: Callable[..., bytes] = _laid_out_for) -> int:
    (directory,) = (Path(each) for each in argv)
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
            json.dumps({"type": type(raised).__qualname__, "text": str(raised)})
        )
        # Its traceback goes to stderr, which the worker logs.
        raise
    if laid is payload:
        (directory / SAME).touch()
    else:
        (directory / LAID).write_bytes(laid)
    return 0


def out_of_time(budget: float, timeout: float) -> Exception:
    """What a layout raises when its child ran past ``budget``, the part of ``timeout``
    its wait for a slot left. A child that had at least `STOPPED_SHARE` of the whole
    time is refused as stopped (`_stopped`): a file that large is refused whether or
    not another layout held the slot when it came. A child that had less may be tried
    again (`LayoutsBusyError`)."""
    if budget >= timeout * STOPPED_SHARE:
        return _stopped(f"the layout ran past the {budget:.0f} s it had of its {timeout:.0f} s")
    return LayoutsBusyError(
        f"the layout waited for other layouts and ran past the {budget:.0f} s left of"
        f" its {timeout:.0f} s"
    )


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


def _write_job(directory: Path, payload: bytes, target: Target, mended: bytes | None) -> None:
    (directory / PAYLOAD).write_bytes(payload)
    if mended is not None:
        (directory / MENDED).write_bytes(mended)
    (directory / TARGET).write_bytes(_TARGET.dump_json(target))


def _read_answer(directory: Path, payload: bytes) -> bytes:
    refused = directory / REFUSED
    if refused.exists():
        raise _refusal(json.loads(refused.read_text()))
    raised = directory / RAISED
    if raised.exists():
        sent = json.loads(raised.read_text())
        if sent.get("type") == MemoryError.__qualname__:
            # The next attempt would run out the same way, as a child the kernel stops.
            raise _stopped("its process ran out of memory")
        raise LayoutRaisedError(str(sent.get("type")), str(sent.get("text")))
    if (directory / SAME).exists():
        return payload
    try:
        return (directory / LAID).read_bytes()
    except FileNotFoundError:
        raise LayoutChildFailedError("the layout's process wrote no answer") from None


class ChildLayouts:
    """A process's layouts (`send.Layouts`), each in a child process of this module, at
    most ``concurrent`` at a time. A child that a signal stops (the kernel's, for its
    memory), that runs out of memory itself or that runs past what it was left of
    ``timeout`` after having at least `STOPPED_SHARE` of it (`out_of_time`) is an
    `ApiError` (503, `LAYOUT_STOPPED_PROBLEM`), which an activity refuses once: the next
    attempt would be stopped the same way. Cancelled, it stops the child."""

    def __init__(
        self,
        *,
        concurrent: int = MAX_CONCURRENT,
        timeout: float = CHILD_TIMEOUT_S,
        directory: Path | None = None,
    ) -> None:
        self._timeout = timeout
        self._directory = directory
        self._slots = LoopGate(concurrent)
        #: How many children run now, and the most that ran at once: for the tests.
        self.running = 0
        self.most_running = 0

    async def laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        """`send._laid_out_for` in a child, once one of the process's slots is free. The
        wait for the slot and the child's run share one budget, ``timeout``, and the
        child gets what the wait left. A caller whose whole budget went on the wait
        gets `LayoutsBusyError`, which may be tried again; a child that runs past what
        it was left is judged by `out_of_time`."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._timeout
        gate = self._slots.semaphore()
        # Read before the acquire, with no suspension between: whether this caller waits.
        queued = gate.locked()
        try:
            async with asyncio.timeout_at(deadline):
                await gate.acquire()
        except TimeoutError:
            raise LayoutsBusyError(
                f"no layout slot came free within {self._timeout:.0f} s"
            ) from None
        try:
            budget = deadline - loop.time() if queued else self._timeout
            return await self._laid_out(payload, target, mended, budget)
        finally:
            gate.release()

    async def _laid_out(
        self, payload: bytes, target: Target, mended: bytes | None, budget: float
    ) -> bytes:
        # Made on the loop: a cancel cannot arrive between its making and the `try`.
        directory = Path(tempfile.mkdtemp(prefix="scadbuddy-layout-", dir=self._directory))
        try:
            await asyncio.to_thread(_write_job, directory, payload, target, mended)
            await self._run(directory, budget)
            return await asyncio.to_thread(_read_answer, directory, payload)
        finally:
            await asyncio.shield(asyncio.to_thread(shutil.rmtree, directory, True))

    async def _run(self, directory: Path, budget: float) -> None:
        starting = asyncio.ensure_future(
            asyncio.create_subprocess_exec(
                sys.executable,
                "-m",
                CHILD_MODULE,
                str(directory),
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
        self.most_running = max(self.most_running, self.running)
        try:
            _, stderr = await asyncio.wait_for(child.communicate(), max(budget, 0.0))
        except TimeoutError:
            raise out_of_time(budget, self._timeout) from None
        finally:
            self.running -= 1
            await asyncio.shield(_stop(child))
        said = stderr.decode(errors="replace")[-2000:].strip()
        if child.returncode is not None and child.returncode < 0:
            # Stopped by a signal it did not ask for: the kernel's, for its memory.
            logger.warning("a layout's process was stopped by signal %d", -child.returncode)
            raise _stopped(f"its process was stopped (signal {-child.returncode})")
        if child.returncode != 0:
            if (directory / RAISED).exists():
                # The layout's own exception: `_read_answer` raises it.
                logger.warning("a layout raised: %s", said)
                return
            raise LayoutChildFailedError(f"the layout exited {child.returncode}: {said}")
        if said:
            # What the layout logged (a file past a cap that prints as it is): the
            # child's own logging writes warnings to its stderr. At info, so a warning
            # an import of the child gives is not repeated as one for each layout.
            logger.info("a layout's process said: %s", said)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
