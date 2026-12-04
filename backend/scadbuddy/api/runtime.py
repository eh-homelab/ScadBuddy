"""Putting the stored settings into effect (#322).

``AppState.settings`` is what this process is running with. At start the whole of the
store's resolution is applied, before anything is sized from it; after that only the
fields ``APPLIES`` calls ``live``, on every ``settings.changed`` from any replica. A
``restart`` field whose stored value differs from the running one is listed by
:func:`restart_required` until the next start.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable

from scadbuddy.api.deps import AppState, set_previews
from scadbuddy.core.events import Event, SettingsChanged
from scadbuddy.core.pg_events import EventLogRetention, PgNotifyEventBus
from scadbuddy.core.settings import APPLIES, ENV_SEEDED, Settings
from scadbuddy.render.previews import TIMEOUT_FACTOR
from scadbuddy.store.cache import CachedBlobStore
from scadbuddy.store.factory import StoreBundle

logger = logging.getLogger(__name__)

LIVE = tuple(name for name in ENV_SEEDED if APPLIES[name] == "live")
RESTART = tuple(name for name in ENV_SEEDED if APPLIES[name] == "restart")


#: The fields that size the housekeeping, spool refresh and preview Schedules: a change
#: sets them up again (`AppState.reschedule`, #9626).
SCHEDULED = ("asset_sweep_interval", "spool_overlay_refresh_seconds", "preview_renders")


def apply_runtime(state: AppState, values: Settings, *, booting: bool = False) -> None:
    """Run with ``values``: every env-seeded field when ``booting``, else the live ones."""
    names = ENV_SEEDED if booting else LIVE
    before = state.settings
    running = state.settings.model_copy(update={name: getattr(values, name) for name in names})
    config = running.to_config()
    state.settings = running
    state.config = config
    state.render.reconfigure(config)
    state.assets.max_total_bytes = config.asset_max_total_bytes
    state.assets.max_count = config.asset_max_count
    state.libraries.max_bytes = config.library_max_bytes
    state.catalogue.duplicate_staging_max_age = config.duplicate_staging_max_age
    state.fonts.catalogue_ttl = config.fonts_catalogue_ttl
    state.fonts.use_api_key(config.google_fonts_api_key)
    if isinstance(state.events, PgNotifyEventBus):
        state.events.retention = EventLogRetention(
            seconds=running.event_log_retention_seconds,
            rows=running.event_log_retention_rows,
            kinds=running.event_log_retention_kinds,
        )
    logging.getLogger().setLevel(running.log_level)
    # #9626: a smaller limit takes no permit back; it gives none until fewer are held.
    state.checks.resize(config.check_concurrency)
    state.language_servers.resize(config.lsp_sessions)
    state.realtime_sockets.resize(config.realtime_sockets)
    store: StoreBundle | None = getattr(state, "store", None)
    if store is not None:
        if store.content is not None:
            store.content.max_total_bytes = config.store_max_total_bytes
            store.content.max_count = config.store_max_count
        if isinstance(store.blobs, CachedBlobStore):
            store.blobs.max_bytes = config.worker_cache_max_bytes
        # Re-read the store settings now (an S3 key change, `store/factory.py` `_rekey`)
        # rather than at the end of their TTL.
        store.source.invalidate()
    if booting:
        set_previews(state, running.preview_renders)
    elif running.preview_renders != before.preview_renders:
        _switch_previews(state, running.preview_renders)
    rescheduled = any(getattr(running, name) != getattr(before, name) for name in SCHEDULED)
    if not booting and rescheduled and state.reschedule is not None:
        state.reschedule()
    if state.previews is not None:
        state.previews.timeout = config.render_timeout * TIMEOUT_FACTOR


def _switch_previews(state: AppState, enabled: bool) -> None:
    """Start or stop the default-render previews in a running process (#9626)."""
    stopped = state.previews
    set_previews(state, enabled)
    if state.previews is not None and state.previews is not stopped:
        state.previews.start()
    if stopped is not None and state.previews is not stopped:
        task = asyncio.get_running_loop().create_task(stopped.aclose())
        _closing.add(task)
        task.add_done_callback(_closing.discard)


#: The stopped preview schedulers while they close, so none is collected mid-close.
_closing: set[asyncio.Task[None]] = set()


def restart_required(state: AppState, values: Settings) -> list[str]:
    """The fields saved with a value this process does not run with until it restarts."""
    return [name for name in RESTART if getattr(values, name) != getattr(state.settings, name)]


def follow_changes(state: AppState) -> Callable[[], None]:
    """Re-read the store and apply the live fields on every ``settings.changed`` heard,
    this replica's own included (applying twice is harmless)."""
    loop = asyncio.get_running_loop()
    pending: set[asyncio.Task[None]] = set()

    async def reapply(release: Callable[[], None]) -> None:
        try:
            snapshot = await asyncio.to_thread(state.settings_store.snapshot)
        except Exception:
            logger.exception("could not re-read the settings after a change")
            return
        finally:
            # Applied below with no await between: no read sees the gap.
            release()
        apply_runtime(state, snapshot.runtime)

    def schedule(release: Callable[[], None]) -> None:
        task = loop.create_task(reapply(release))
        pending.add(task)
        task.add_done_callback(pending.discard)
        task.add_done_callback(lambda _: release())  # cancelled before it ran

    def on_event(event: Event) -> None:
        if isinstance(event, SettingsChanged) and event.section == "connection":
            # Until it is applied, a read stamped with this event would show the old
            # runtime settings: hold reads' cursors back (#1039).
            settle = getattr(state.events, "settle", None)
            release: Callable[[], None] = settle() if settle is not None else lambda: None
            # The loop may have closed first, at shutdown.
            try:
                loop.call_soon_threadsafe(schedule, release)
            except RuntimeError:
                release()

    remove: Callable[[], None] = state.events.add_listener(on_event)
    return remove
