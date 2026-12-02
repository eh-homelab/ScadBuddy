"""The intake worker's process (#6133, spec 2026-11-13 §7): ``python -m scadbuddy.intake_worker``.

It holds no database secret, no KEK and no store credential, and refuses to start with
one (`settings.check_environment`). It exchanges its proof for an ``intake`` service
credential (`exchange_source`), waits until the CRUD service serves its areas, then polls
``customer-files`` for `CustomerFileCheck` runs and for the activity ``invoice_text_read``
that core starts (#8774). It imports no database code
(`tests/intake_worker/test_worker.py`); each file is parsed only in a child process.
It is not versioned (no worker deployment), so a change to the workflow goes behind
`workflow.patched`. ``/healthz`` on `HEALTH_PORT` answers 200 while it runs, and ``/metrics``
there its metrics. It exports its traces and the Temporal SDK's metrics over OTLP as
`SERVICE_NAME` (`core/tracing.py`, `workflows/sdk_metrics.py`).
"""

from __future__ import annotations

import asyncio
import logging
import signal
from contextlib import suppress
from typing import Final

from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from temporalio.client import Client
from temporalio.contrib.opentelemetry import TracingInterceptor
from temporalio.contrib.pydantic import pydantic_data_converter
from temporalio.worker import Worker

from scadbuddy.auth.service_auth import ServiceAuth, exchange_source
from scadbuddy.crud.client import CrudClient, wait_for_areas
from scadbuddy.intake_worker.activities import IntakeActivities
from scadbuddy.intake_worker.settings import HEALTH_PORT, IntakeSettings
from scadbuddy.intake_worker.wire import INTAKE_AREAS
from scadbuddy.intake_worker.workflow import CustomerFileCheck
from scadbuddy.workflows.sdk_metrics import worker_runtime

logger = logging.getLogger(__name__)

#: The process's ``service.name``: its Deployment's name.
SERVICE_NAME: Final = "scadbuddy-intake"


async def _healthz(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """``GET /metrics`` is answered with the process's metrics
    (`runner.SANDBOX_FAILED` among them); any other request 200: the process runs and
    its loop turns."""
    with suppress(Exception):
        line = await asyncio.wait_for(reader.readline(), 5)
        if line.split(b" ")[1:2] == [b"/metrics"]:
            body, kind = generate_latest(), CONTENT_TYPE_LATEST.encode()
        else:
            body, kind = b"ok", b"text/plain"
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: "
            + kind
            + b"\r\nContent-Length: "
            + str(len(body)).encode()
            + b"\r\nConnection: close\r\n\r\n"
            + body
        )
        await writer.drain()
    writer.close()


async def run(
    settings: IntakeSettings,
    *,
    stop: asyncio.Event | None = None,
    health_port: int | None = HEALTH_PORT,
) -> None:
    stop = stop or asyncio.Event()
    auth = ServiceAuth(exchange_source("intake", settings))
    crud = CrudClient(settings.api_internal_url, "intake", auth)
    if settings.intake_sandbox != "true":
        logger.warning(
            "SCADBUDDY_INTAKE_SANDBOX=unsafe-local: checks run in this container; dev only"
        )
    activities = IntakeActivities(
        crud,
        settings.intake_work_dir,
        sandbox_url=settings.intake_sandbox_url if settings.intake_sandbox == "true" else None,
        sandbox_token=settings.sandbox_token,
    )
    health = (
        await asyncio.start_server(_healthz, "0.0.0.0", health_port)
        if health_port is not None
        else None
    )
    try:
        # During a roll the API pod may be older than the worker: poll only once it
        # serves every area the worker calls.
        if not await wait_for_areas(crud, "intake", INTAKE_AREAS, stop):
            logger.info("stopped before the CRUD service served the intake areas")
            return
        client = await Client.connect(
            settings.temporal_address,
            namespace=settings.temporal_namespace,
            data_converter=pydantic_data_converter,
            interceptors=[TracingInterceptor()],
            runtime=worker_runtime(SERVICE_NAME),
        )
        worker = Worker(
            client,
            task_queue=settings.temporal_task_queue_customer_files,
            workflows=[CustomerFileCheck],
            # `invoice_text` reads core's area `invoice-files`, which the start does not
            # wait for: against a core without it, the read is `invoice_files_unserved`.
            activities=[activities.check, activities.failed, activities.invoice_text],
            # One customer's file per pod at any moment (spec §7, the isolation rule):
            # scale with replicas, never with checks at once.
            max_concurrent_activities=1,
        )
        async with worker:
            logger.info("intake worker polling %s", settings.temporal_task_queue_customer_files)
            await stop.wait()
    finally:
        if health is not None:
            health.close()
        await activities.aclose()
        await crud.aclose()


def install_stop(stop: asyncio.Event) -> None:
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stop.set)
