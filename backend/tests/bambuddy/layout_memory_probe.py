"""``python -m tests.bambuddy.layout_memory_probe <3mf> <child|thread> <rounds> <at once>``:
a process's memory after each round of layouts of one file (#10237), as JSON on stdout.

A process of its own, so that what a pytest process already holds is not in the numbers.
`tests/bambuddy/test_layout_child.py` runs it with ``child``, the print worker's setting
(`bambuddy/layout_child.py` `ChildLayouts`); ``thread`` is every other process's, which
shows the growth the child process removes.

``rss`` is ``VmRSS`` from ``/proc/self/statm``, in bytes: ``start`` after the imports and
one read of the file, ``rounds`` after each round, with the garbage collector run first.
``children_peak`` is the largest child's ``ru_maxrss``, in bytes.
"""

from __future__ import annotations

import asyncio
import gc
import json
import os
import resource
import sys
from pathlib import Path

from scadbuddy.bambuddy import send
from scadbuddy.bambuddy.layout_child import ChildLayouts
from scadbuddy.bambuddy.send import Target, laid_out_for
from scadbuddy.render.plate import plate_for

TARGET = Target(plate_for("Bambu Lab H2C"), "0.4", ("#FF6AC1", "#1F6FEB"))


def rss() -> int:
    with open("/proc/self/statm") as statm:
        return int(statm.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")


async def _round(path: Path, at_once: int) -> None:
    async def one() -> int:
        payload = await asyncio.to_thread(path.read_bytes)
        return len(await laid_out_for(payload, TARGET))

    await asyncio.gather(*(one() for _ in range(at_once)))


async def probe(path: Path, where: str, rounds: int, at_once: int) -> dict[str, object]:
    if where == "child":
        # Nothing kept: each round's layout is a child's, as a new file's is.
        send.use_layouts(ChildLayouts(keep=0))
    len(path.read_bytes())
    gc.collect()
    start = rss()
    after: list[int] = []
    for _ in range(rounds):
        await _round(path, at_once)
        gc.collect()
        after.append(rss())
    return {
        "start": start,
        "rounds": after,
        "children_peak": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024,
    }


if __name__ == "__main__":
    file, where, rounds, at_once = sys.argv[1:]
    print(json.dumps(asyncio.run(probe(Path(file), where, int(rounds), int(at_once)))))
