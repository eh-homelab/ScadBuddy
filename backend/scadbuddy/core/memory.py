"""How the API's process keeps the memory of work it does in threads (#10249).

The API runs its blocking work on the event loop's default executor
(``asyncio.to_thread``): database calls, and whole-file reads of 3MFs (a plate's boxes,
a file's filaments, a mesh's analysis, a rezip). glibc gives each thread that allocates
an arena of its own, and an arena keeps the memory its thread's largest job took. An
idle thread of the executor takes the next job in turn, so the large jobs go round every
thread, and each thread's arena ends up as large as the largest job it ever ran. Nothing
in Python holds that memory: ``malloc_trim`` gives it back.

Measured on 2026-12-13 (WSL2, Python 3.12, glibc 2.39, 22 processors) with a scratch
script on a four-part sculpt of 741,040 triangles (a 10 MiB file that inflates to 59 MiB):
a process with the API's imports, every thread of its default executor started, small
jobs beside the large ones, and in each round one tower judgement and one printer
export's layout of a file it had not seen, one after the other. ``VmRSS`` from
``/proc/self/status`` after each of four rounds, the garbage collector run first:

- Layouts in threads, an arena per thread (the API before #10249): 170 MiB at the start,
  then 485, 727, 975 and 1178 MiB, still growing. tracemalloc's count stayed at 21 MiB.
  Prod's API pods grew the same way, from about 430 MiB to 1.0 to 1.6 GiB (#10249).
- The same with one arena: 393, 405, 415 and 415 MiB.
- Layouts in child processes (`bambuddy/layout_child.py`), an arena per thread: 254, 339,
  369 and 426 MiB, still growing: what the judgement and the export read of the laid-out
  file in threads.
- Layouts in child processes and one arena (the API since #10249): 216 MiB after every
  round. A child peaked at 404 MiB (``ru_maxrss``).

So the API's process shares one arena among its threads (:func:`share_one_arena`): what
one large job leaves free, the next job on any thread uses. The interpreter's lock
already serialises most of the process's allocations; the round's time did not change
(24 s to 28 s per round with an arena per thread, 22 s to 24 s with one).
"""

from __future__ import annotations

import ctypes
import logging

logger = logging.getLogger(__name__)

#: glibc's ``mallopt`` parameter for the most arenas a process makes (``M_ARENA_MAX``,
#: ``malloc.h``; https://man7.org/linux/man-pages/man3/mallopt.3.html).
M_ARENA_MAX = -8


#: Whether this process has asked already: it is a setting of the process, asked once.
_asked: bool | None = None


def share_one_arena() -> bool:
    """Have every thread this process starts from now on allocate from the main arena
    (glibc's ``mallopt(M_ARENA_MAX, 1)``). An arena a thread already has stays, so call
    it before the process starts its threads. ``False``, and nothing changed, where the
    C library has no ``mallopt`` or refuses the parameter (not glibc): the process then
    runs as before. Asked of the C library once per process; a later call answers what
    the first one did."""
    global _asked
    if _asked is None:
        _asked = _share_one_arena()
    return _asked


def _share_one_arena() -> bool:
    try:
        done = ctypes.CDLL(None).mallopt(M_ARENA_MAX, 1)
    except (AttributeError, OSError):
        return False
    if done != 1:
        logger.warning("the C library refused one malloc arena for this process")
        return False
    return True
