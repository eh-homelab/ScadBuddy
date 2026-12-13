"""What a print's routes derive from a 3MF's bytes alone, kept by the file's sha256
(#10293).

A print check and a run of the analyzers ask the same things of one file again and
again: who laid it out (`render/bambu3mf.py` `layout_of`), whether it states the prime
tower off (`stated_tower_off`), and its filament slots (`bambuddy/filaments3mf.py`
`read_filaments`). Each answer reads and parses entries of the archive, and the dialog
checks again on every change. Measured on 2026-12-13 (WSL2, a stack sampler every
0.1 s over a check and a run of the checks sent together on the LAN path, the store
moto's S3; a four-part sculpt of 741,040 triangles): `read_filaments` 0.8 s to 1.2 s
and `layout_of` with `stated_tower_off` 0.5 s to 1.5 s of every round, in threads of
the API's process, which share one interpreter lock with its event loop.

:class:`Kept` is the memo: an answer by the bytes' sha256, at most so many, the least
recently used first out. The readers keep their own answers in one
(`bambu3mf._LAYOUTS`, `bambu3mf._TOWERS_OFF`, `filaments3mf._FILAMENTS`), so a second
ask of a file parses nothing. Each answer is small (a word, a flag, a list of slots).

:func:`warm` is where a route has a large file's answers read before it asks for
them: in a worker process (:func:`use_fact_workers`, the API's), which has a processor
of its own, so the API's threads parse nothing of the file. The answers come back and
are kept here. In a process with no fact workers, and for a small file, the readers
read in the caller's thread, as before.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import logging
import multiprocessing
import threading
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import Executor, ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar

logger = logging.getLogger(__name__)

T = TypeVar("T")

#: How many files' answers one memo keeps.
FACTS_KEPT = 64
#: How many fact workers the API's process keeps, and how many files each reads before
#: it is replaced by a new one, which gives its memory back.
FACT_WORKERS = 2
FACTS_PER_WORKER = 32
#: The kernel's highest score: under memory pressure a fact worker is stopped before the
#: process it works for.
OOM_SCORE_ADJ = "1000"


def digest_of(payload: bytes) -> bytes:
    """``payload``'s sha256: what names a file in a memo. Blocking (a hash)."""
    return hashlib.sha256(payload).digest()


class Kept[T]:
    """One reader's answers by the file's sha256, with whatever else decides the answer
    (``extra``), newest last. Read from threads, so a lock guards it."""

    def __init__(self, room: int = FACTS_KEPT) -> None:
        self._room = room
        self._kept: OrderedDict[tuple[bytes, object], T] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, digest: bytes, extra: object = None) -> tuple[bool, T | None]:
        """Whether an answer is kept, and the answer."""
        with self._lock:
            key = (digest, extra)
            if key not in self._kept:
                return False, None
            self._kept.move_to_end(key)
            return True, self._kept[key]

    def keep(self, digest: bytes, answer: T, extra: object = None) -> None:
        with self._lock:
            key = (digest, extra)
            self._kept[key] = answer
            self._kept.move_to_end(key)
            while len(self._kept) > self._room:
                self._kept.popitem(last=False)

    def forget(self) -> None:
        with self._lock:
            self._kept.clear()

    def read(self, payload: bytes, read: Callable[[bytes], T], extra: object = None) -> T:
        """The kept answer for ``payload``, else ``read(payload)``, which is then kept.
        An exception of ``read`` is not kept. Blocking."""
        digest = digest_of(payload)
        kept, answer = self.get(digest, extra)
        if kept:
            return answer  # type: ignore[return-value]
        answer = read(payload)
        self.keep(digest, answer, extra)
        return answer


@dataclass(frozen=True)
class FileFacts:
    """One file's answers, as a fact worker sends them back. ``filaments`` is
    `LocalFilaments` as JSON, or ``None`` with ``unreadable`` the reason
    (`UnreadableFilamentsError`)."""

    layout: str
    tower_off: bool
    filaments: str | None
    unreadable: str | None


def _start_worker() -> None:
    """A fact worker's start: it goes first when the kernel must stop a process for the
    container's memory. A system with no /proc changes nothing."""
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text(OOM_SCORE_ADJ)


def read_facts(payload: bytes) -> FileFacts:
    """``payload``'s answers, read with the readers themselves. Runs in a fact worker."""
    from scadbuddy.bambuddy.filaments3mf import UnreadableFilamentsError, read_filaments
    from scadbuddy.render.bambu3mf import layout_of, stated_tower_off

    filaments: str | None = None
    unreadable: str | None = None
    try:
        filaments = read_filaments(io.BytesIO(payload)).model_dump_json()
    except UnreadableFilamentsError as error:
        unreadable = str(error)
    return FileFacts(layout_of(payload), stated_tower_off(payload), filaments, unreadable)


def keep_facts(digest: bytes, facts: FileFacts) -> None:
    """Keep a worker's ``facts`` as the readers' own answers for the file of ``digest``."""
    from scadbuddy.bambuddy import filaments3mf
    from scadbuddy.render import bambu3mf

    if facts.layout not in ("scadbuddy", "author", "as_is"):
        return
    bambu3mf._LAYOUTS.keep(digest, facts.layout)  # type: ignore[arg-type]
    bambu3mf._TOWERS_OFF.keep(digest, bool(facts.tower_off))
    if facts.filaments is not None:
        read = filaments3mf.LocalFilaments.model_validate_json(facts.filaments)
        filaments3mf._FILAMENTS.keep(digest, read, False)
    elif facts.unreadable is not None:
        filaments3mf._FILAMENTS.keep(
            digest, filaments3mf.UnreadableFilamentsError(facts.unreadable), False
        )


def _facts_kept(digest: bytes) -> bool:
    from scadbuddy.bambuddy import filaments3mf
    from scadbuddy.render import bambu3mf

    return (
        bambu3mf._LAYOUTS.get(digest)[0]
        and bambu3mf._TOWERS_OFF.get(digest)[0]
        and filaments3mf._FILAMENTS.get(digest, False)[0]
    )


class FactWorkers:
    """A process's fact workers: worker processes that read files' facts, at most
    ``workers`` at a time. Asks for one file while its read is under way share that
    read."""

    def __init__(self, workers: int = FACT_WORKERS, per_worker: int = FACTS_PER_WORKER) -> None:
        self._workers = workers
        self._per_worker = per_worker
        self._pool: Executor | None = None
        self._reading: dict[bytes, asyncio.Future[FileFacts]] = {}
        #: How many reads the workers were given: for the tests.
        self.read = 0

    def _executor(self) -> Executor:
        if self._pool is None:
            self._pool = ProcessPoolExecutor(
                self._workers,
                # A new interpreter: a fork of a process with threads may hold their locks.
                mp_context=multiprocessing.get_context("spawn"),
                initializer=_start_worker,
                max_tasks_per_child=self._per_worker,
            )
        return self._pool

    async def facts(self, digest: bytes, payload: bytes) -> FileFacts:
        """The facts of ``payload`` from a worker. Raises what the worker's end raises
        (`BrokenProcessPool` for a worker the kernel stopped): the caller then lets the
        readers read in their own thread."""
        reading = self._reading.get(digest)
        if reading is None or reading.get_loop() is not asyncio.get_running_loop():
            self.read += 1
            try:
                reading = asyncio.get_running_loop().run_in_executor(
                    self._executor(), read_facts, payload
                )
            except BrokenProcessPool:
                # The pool cannot be used again: the next ask makes a new one.
                self.close()
                raise
            self._reading[digest] = reading
            reading.add_done_callback(lambda done: self._ended(digest, done))
        # Shielded: another caller may wait for the same read.
        return await asyncio.shield(reading)

    def _ended(self, digest: bytes, done: asyncio.Future[FileFacts]) -> None:
        if self._reading.get(digest) is done:
            del self._reading[digest]
        if not done.cancelled() and isinstance(done.exception(), BrokenProcessPool):
            self.close()

    def close(self) -> None:
        """Stop the workers; a later ask starts new ones."""
        pool, self._pool = self._pool, None
        if pool is not None:
            pool.shutdown(wait=False, cancel_futures=True)


_WORKERS: FactWorkers | None = None


def use_fact_workers(workers: FactWorkers | None) -> FactWorkers | None:
    """Read this process's large files' facts in ``workers``; ``None`` reads them in the
    caller's thread again. What it replaces comes back, for the caller to restore."""
    global _WORKERS
    previous, _WORKERS = _WORKERS, workers
    return previous


def has_fact_workers() -> bool:
    """Whether this process reads large files' facts in workers (:func:`warm` does
    something)."""
    return _WORKERS is not None


async def warm(payload: bytes | None, large: Callable[[bytes], bool]) -> None:
    """Have ``payload``'s facts kept before the caller's readers ask for them: read in a
    fact worker when this process has them and ``large(payload)`` says the file is not
    a small one. Never raises: on any failure the readers read the file themselves."""
    workers = _WORKERS
    if payload is None or workers is None:
        return
    try:
        if not await asyncio.to_thread(large, payload):
            return
        digest = await asyncio.to_thread(digest_of, payload)
        if _facts_kept(digest):
            return
        keep_facts(digest, await workers.facts(digest, payload))
    except asyncio.CancelledError:
        raise
    except Exception as error:
        logger.warning("a file's facts were not read in a worker: %s", type(error).__name__)
