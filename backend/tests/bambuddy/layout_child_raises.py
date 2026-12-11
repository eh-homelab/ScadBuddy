"""``python -m tests.bambuddy.layout_child_raises <job directory>``: the layout's child
(`bambuddy/layout_child.py` `main`) made to end as `tests/bambuddy/test_layout_child.py`
asks through the environment: stopped by a signal, hung, asleep, busy on a processor, slow (asleep,
then the real layout), ended with an exit code and no answer, or with its layout raising (a
`ValueError`, or a `MemoryError`)."""

from __future__ import annotations

import os
import signal
import sys
import time

if os.environ.get("SCADBUDDY_TEST_LAYOUT_HANGS"):
    # Before the layout's imports: a hung child that used next to no processor time.
    time.sleep(3600)

from scadbuddy.bambuddy import layout_child


def _raises(*_: object) -> bytes:
    if os.environ.get("SCADBUDDY_TEST_LAYOUT_OUT_OF_MEMORY"):
        raise MemoryError
    raise ValueError(os.environ["SCADBUDDY_TEST_LAYOUT_RAISES"])


if __name__ == "__main__":
    if sent := os.environ.get("SCADBUDDY_TEST_LAYOUT_SIGNAL"):
        os.kill(os.getpid(), signal.Signals(int(sent)))
    if seconds := os.environ.get("SCADBUDDY_TEST_LAYOUT_SLEEPS"):
        time.sleep(float(seconds))
    if os.environ.get("SCADBUDDY_TEST_LAYOUT_SPINS"):
        # After `main`'s own limit: processor time used until the kernel stops it.
        def _spins(*_: object) -> bytes:
            while True:
                pass

        sys.exit(layout_child.main(sys.argv[1:], _spins))
    if seconds := os.environ.get("SCADBUDDY_TEST_LAYOUT_SLOW"):
        time.sleep(float(seconds))
        sys.exit(layout_child.main(sys.argv[1:]))
    if code := os.environ.get("SCADBUDDY_TEST_LAYOUT_EXITS"):
        sys.exit(int(code))
    sys.exit(layout_child.main(sys.argv[1:], _raises))
