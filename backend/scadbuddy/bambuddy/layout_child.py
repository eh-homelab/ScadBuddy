"""``python -m scadbuddy.bambuddy.layout_child <job directory>``: one file's layout for a
printer (`bambuddy/send.py` `_laid_out_for`) in a process of its own (#10237).

A layout inflates every entry of the 3MF, reads each mesh for its box and draws the
plate covers again. Measured on 2026-12-10 (WSL2, Python 3.12, glibc 2.39, ``VmRSS`` from
``/proc/self/statm`` after each run) on a four-part sculpt of 741,040 triangles (a
10 MiB file that inflates to 59 MiB): one layout takes about 320 MiB over the process's
imports, and glibc keeps that memory in the arena of the thread that ran it. Two layouts
at a time in threads of one process left it 697 MiB over its imports, with tracemalloc
level, so nothing in Python held it. A print worker (1Gi) that ran a few preview slices
of such a file was then stopped for its memory by the next one.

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
from collections.abc import AsyncIterator, Callable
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
#: How many layouts' children one worker process runs at a time. Measured on 2026-12-10
#: (``ru_maxrss`` of the child, the file of the module docstring): one child peaks near
#: 500 MiB, of which 160 MiB are its imports, beside a print worker that idles at
#: 233 MiB. Two children at a time would pass the worker's 1Gi.
MAX_CONCURRENT = 1
#: How long one child may run. The measured layout takes 15 s; an operation's run and a
#: print's plan each have 5 minutes for the repair, the layout and the upload.
CHILD_TIMEOUT_S = 180.0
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
                }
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
    memory) or that runs past ``timeout`` is an `ApiError` (503,
    `LAYOUT_STOPPED_PROBLEM`), which an activity refuses once: the next attempt would
    be stopped the same way. Cancelled, it stops the child."""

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

    @contextlib.asynccontextmanager
    async def slot(self) -> AsyncIterator[None]:
        async with self._slots.semaphore():
            yield

    async def laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        """`send._laid_out_for` in a child. The caller holds :meth:`slot`."""
        directory = Path(
            await asyncio.to_thread(
                tempfile.mkdtemp, prefix="scadbuddy-layout-", dir=self._directory
            )
        )
        try:
            await asyncio.to_thread(_write_job, directory, payload, target, mended)
            await self._run(directory)
            return await asyncio.to_thread(_read_answer, directory, payload)
        finally:
            await asyncio.shield(asyncio.to_thread(shutil.rmtree, directory, True))

    async def _run(self, directory: Path) -> None:
        child = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            CHILD_MODULE,
            str(directory),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        self.running += 1
        self.most_running = max(self.most_running, self.running)
        try:
            _, stderr = await asyncio.wait_for(child.communicate(), self._timeout)
        except TimeoutError:
            raise _stopped(f"the layout ran past its {self._timeout:.0f} s") from None
        finally:
            self.running -= 1
            if child.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    child.kill()
                await asyncio.shield(child.wait())
        if child.returncode is not None and child.returncode < 0:
            # Stopped by a signal it did not ask for: the kernel's, for its memory.
            logger.warning("a layout's process was stopped by signal %d", -child.returncode)
            raise _stopped(f"its process was stopped (signal {-child.returncode})")
        if child.returncode != 0:
            tail = stderr.decode(errors="replace")[-2000:]
            if (directory / RAISED).exists():
                # The layout's own exception: `_read_answer` raises it.
                logger.warning("a layout raised: %s", tail)
                return
            raise LayoutChildFailedError(f"the layout exited {child.returncode}: {tail}")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
