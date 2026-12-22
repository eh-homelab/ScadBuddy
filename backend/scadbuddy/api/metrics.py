from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable

import psycopg
from fastapi import APIRouter, Response

from scadbuddy.api.deps import AppState, StateDep
from scadbuddy.core.metrics import CONTENT_TYPE_LATEST
from scadbuddy.filament import metrics_export
from scadbuddy.filament.component import FILAMENT
from scadbuddy.inventory.component import INVENTORY
from scadbuddy.inventory.pricer import spool_pricer
from scadbuddy.store.cache import CachedBlobStore
from scadbuddy.store.factory import store_usage

logger = logging.getLogger(__name__)

router = APIRouter(tags=["health"])


def refresh_asset_metrics(state: AppState) -> None:
    """The upload store's usage gauges (#296), read per scrape. A failed read keeps
    the last values rather than failing the scrape, as the render queue's gauges do
    when their store is unavailable."""
    try:
        usage = state.assets.usage()
    except (OSError, psycopg.Error):
        logger.exception("could not read the upload store's usage")
        return
    state.metrics.assets_stored.set(usage.count)
    state.metrics.assets_bytes.set(usage.bytes)
    state.metrics.assets_max_count.set(usage.max_count)
    state.metrics.assets_max_bytes.set(usage.max_total_bytes)


#: Each subscriber's lag in one read: the newest seq less its cursor, and the age of the
#: oldest event past it (both read the primary key), and the event it stopped at (#8074).
_SUBSCRIBER_LAG = (
    "SELECT s.name, coalesce(s.stopped_seq, 0) AS stopped_seq,"
    " greatest(coalesce((SELECT max(seq) FROM events), 0) - s.seq, 0) AS lag_events,"
    " coalesce(extract(epoch FROM clock_timestamp() - (SELECT e.logged_at FROM events e"
    " WHERE e.seq > s.seq ORDER BY e.seq LIMIT 1)), 0)::float8 AS lag_seconds"
    " FROM event_subscribers s"
)


def refresh_subscriber_metrics(state: AppState) -> None:
    """Each event subscriber's lag (#6949, design §4.8), read per scrape. A failed read
    keeps the last values, as `refresh_asset_metrics` does."""
    try:
        with state.projection.pool.connection() as conn:
            rows = conn.execute(_SUBSCRIBER_LAG).fetchall()
    except psycopg.Error:
        logger.exception("could not read the event subscribers' lag")
        return
    for row in rows:
        state.metrics.event_subscriber_lag_events.labels(row["name"]).set(row["lag_events"])
        state.metrics.event_subscriber_lag_seconds.labels(row["name"]).set(row["lag_seconds"])
        state.metrics.event_subscriber_stopped_seq.labels(row["name"]).set(row["stopped_seq"])


#: Seconds a store usage answers the scraper for: a local store's walk, or a remote
#: store's snapshot (`BlobIndex.usage`, #11193).
STORE_USAGE_MAX_AGE = 60.0
#: Seconds a walk of the piece cache answers the scraper for (#6354): it is a walk of
#: the shared NFS volume in the API, 13 s or more.
CACHE_BYTES_MAX_AGE = 300.0


async def refresh_store_metrics(state: AppState) -> None:
    # A scrape every 15-30s would otherwise walk the local store, or aggregate every row
    # of a remote one, each time.
    usage = await asyncio.to_thread(
        store_usage, state.store, state.config, max_age=STORE_USAGE_MAX_AGE
    )
    if usage is not None:  # None: the process's first read is still in progress
        state.metrics.store_blobs.set(usage.count)
        for kind, size in usage.by_kind.items():
            state.metrics.store_bytes.labels(kind).set(size)
        state.metrics.store_max_blobs.set(usage.max_count)
        state.metrics.store_max_bytes.set(usage.max_total_bytes)
    if isinstance(state.store.blobs, CachedBlobStore):
        cached = await asyncio.to_thread(
            state.store.blobs.cached_bytes, max_age=CACHE_BYTES_MAX_AGE
        )
        if cached is not None:
            state.metrics.worker_cache_bytes.set(cached)


#: Seconds a filament snapshot answers the scraper for (#6269 plan Decision 3).
FILAMENT_METRICS_MAX_AGE = 60.0


async def refresh_filament_metrics(
    state: AppState, *, now: Callable[[], float] = time.monotonic
) -> None:
    """The filament series from a snapshot at most every `FILAMENT_METRICS_MAX_AGE`
    seconds, swapped in whole (`FilamentCollector`, #6785). A try counts as a read,
    failed or not, so a database that does not answer is asked once a minute, not on
    every scrape. A failure is logged and sets
    ``scadbuddy_filament_metrics_up`` 0; the series keep the whole last good snapshot. The
    stock values are Go's (`filament/values.py`, one call per snapshot); when Go does not
    answer, the snapshot has no stock value and ``scadbuddy_filament_stock_value`` has no
    series, never a wrong 0."""
    metrics = state.metrics
    at = now()
    last = metrics.filament_snapshot_at
    if last is not None and at - last < FILAMENT_METRICS_MAX_AGE:
        return
    # Set before the read, so a scrape that arrives during it does not read again.
    metrics.filament_snapshot_at = at
    try:
        store = state.components.get(FILAMENT).metrics
        prices = spool_pricer(state.components.get(INVENTORY).core, "the stock values are unknown")
        snapshot = await asyncio.to_thread(store.snapshot, prices)
        metrics_export.export(metrics, snapshot)
    except Exception:
        logger.exception("could not read the filament metrics")
        metrics.filament_metrics_up.set(0)
        return
    metrics.filament_metrics_up.set(1)


# Beside /healthz rather than under /api/v1: it is for the scraper, not the SPA, and
# its body is Prometheus text rather than anything the generated client could type.
@router.get("/metrics", include_in_schema=False)
async def metrics(state: StateDep) -> Response:
    # The queue gauges are read from the job store per scrape; a failed read is
    # reported as scadbuddy_render_store_up 0 rather than failing the scrape.
    await asyncio.to_thread(state.render.refresh_metrics)
    await asyncio.to_thread(refresh_asset_metrics, state)
    await asyncio.to_thread(refresh_subscriber_metrics, state)
    try:
        await refresh_store_metrics(state)
    except Exception:
        # Like the upload store's gauges: keep the last values, never fail the scrape.
        logger.exception("could not read the blob store's usage")
    await refresh_filament_metrics(state)
    return Response(state.metrics.exposition(), media_type=CONTENT_TYPE_LATEST)
