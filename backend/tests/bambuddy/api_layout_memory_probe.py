"""``python -m tests.bambuddy.api_layout_memory_probe <3mf> <child|thread> <rounds>``: the
memory of a process that does the API's own layouts of one file, after each round
(#10249), as JSON on stdout.

A round is what a print dialog and a "Download for printer" ask of the API for a file it
has not seen: the print check's tower judgement (`tower_check.tower_checked`) and the
printer export's layout (`send.laid_out_for`, with the spools' colours), one after the
other. Nothing a round made is kept for the next, so each round is a new file's.

The process is set up as the API is under load: every thread of its default executor is
started, and small jobs (its database calls) run beside the large ones. An idle thread
takes the next job in turn, so the large jobs go round the threads. With ``thread`` each
of those threads keeps a layout's working memory in its own arena, which is the growth
the API's pods showed; ``child`` is the API's setting: its layouts in child processes
(`slicing/component.py`: `bambuddy/layout_child.py` `ChildLayouts`) and one malloc arena
for its threads (`core/memory.py` `share_one_arena`, which has the measured numbers).

A process of its own, so that what a pytest process already holds is not in the numbers.
``rss`` is ``VmRSS`` from ``/proc/self/statm``, in bytes: ``start`` after the imports, one
read of the file and the threads' start, ``rounds`` after each round, with the garbage
collector run first. ``children_peak`` is the largest child's ``ru_maxrss``, in bytes,
and ``children`` how many were started.
"""

from __future__ import annotations

import asyncio
import gc
import json
import os
import resource
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from scadbuddy.analyzers import builtin
from scadbuddy.bambuddy import send, tower_check
from scadbuddy.bambuddy.layout_child import ChildLayouts
from scadbuddy.bambuddy.send import Target, laid_out_for
from scadbuddy.core.memory import share_one_arena
from scadbuddy.render import objects3mf
from scadbuddy.render.plate import plate_for
from scadbuddy.slicing.component import API_LAYOUTS

PLATE = plate_for("Bambu Lab H2C")
EXPORT = Target(PLATE, "0.4", ("#FF6AC1", "#1F6FEB"))
#: The threads of the API's default executor on prod's 16-processor nodes
#: (``min(32, os.cpu_count() + 4)``).
THREADS = 20


def rss() -> int:
    with open("/proc/self/statm") as statm:
        return int(statm.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")


async def _small_jobs(stop: asyncio.Event) -> None:
    while not stop.is_set():
        await asyncio.gather(*(asyncio.to_thread(time.sleep, 0.005) for _ in range(3)))
        await asyncio.sleep(0.02)


async def _round(payload: bytes) -> None:
    tower_check.forget_laid_out()
    objects3mf.forget_plate_boxes()
    builtin.forget_plate_problems()
    stop = asyncio.Event()
    beside = asyncio.ensure_future(_small_jobs(stop))
    try:
        await tower_check.tower_checked(
            payload, PLATE, choice=None, overrides={}, template={}, plates=None
        )
        await laid_out_for(payload, EXPORT)
    finally:
        stop.set()
        await beside


async def probe(path: Path, where: str, rounds: int) -> dict[str, object]:
    layouts: ChildLayouts | None = None
    if where == "child":
        # As `main.create_app` does, before the threads start.
        share_one_arena()
        # Nothing kept: each round's layouts are children's, as a new file's are. And no
        # file is small: the probe's file stands for a large one.
        layouts = ChildLayouts(concurrent=API_LAYOUTS, keep=0)
        send.use_layouts(layouts)
        send.THREAD_LAYOUT_BYTES = 0
        send.THREAD_LAYOUT_INFLATED = 0
    payload = path.read_bytes()
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(THREADS))
    await asyncio.gather(*(asyncio.to_thread(time.sleep, 0.2) for _ in range(THREADS)))
    gc.collect()
    start = rss()
    after: list[int] = []
    for _ in range(rounds):
        await _round(payload)
        gc.collect()
        after.append(rss())
    return {
        "start": start,
        "rounds": after,
        "children_peak": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024,
        "children": layouts.started if layouts is not None else 0,
    }


if __name__ == "__main__":
    file, where, rounds = sys.argv[1:]
    print(json.dumps(asyncio.run(probe(Path(file), where, int(rounds)))))
