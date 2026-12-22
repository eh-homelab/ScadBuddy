"""``python -m scadbuddy.intake_worker``: the intake worker (`worker.py`)."""

from __future__ import annotations

import asyncio
import logging
import os
import sys
from collections.abc import Sequence

from scadbuddy.core.instruments import REGISTRY
from scadbuddy.core.logging import configure_logging
from scadbuddy.core.metrics_push import pushing
from scadbuddy.core.tracing import configure_tracing
from scadbuddy.intake_worker.hardening import forbid_dumping
from scadbuddy.intake_worker.settings import IntakeRefusal, IntakeSettings, check_environment
from scadbuddy.intake_worker.worker import SERVICE_NAME, install_stop, run

logger = logging.getLogger(__name__)


async def _main(settings: IntakeSettings) -> None:
    stop = asyncio.Event()
    install_stop(stop)
    async with pushing(SERVICE_NAME, REGISTRY):
        await run(settings, stop=stop)


def main(argv: Sequence[str] | None = None) -> int:
    try:
        check_environment(os.environ)
    except IntakeRefusal as refusal:
        configure_logging()
        for reason in refusal.reasons:
            logger.error(reason)
        return 2
    # Before the proof is read: no process of this user may ptrace this one or read its
    # memory, where the service credential lives (`hardening.py`).
    forbid_dumping()
    settings = IntakeSettings()  # type: ignore[call-arg]  # read from the environment
    configure_logging(settings.log_level)
    # httpx logs each request's whole URL at INFO; a presigned URL's query is its signature.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    configure_tracing(
        SERVICE_NAME,
        version=settings.version,
        revision=settings.revision,
        instrument_database=False,
    )
    asyncio.run(_main(settings))
    return 0


if __name__ == "__main__":
    sys.exit(main())
