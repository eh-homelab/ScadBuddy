"""A print's timelapse kept as attachments (#7331, `camera/timelapse_attach.py`): the
recording's one `timelapse`, and a copy on each linked order attempt, once whatever runs
again."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera.timelapse_attach import TIMELAPSE_ACTOR, timelapse_attach_activity
from scadbuddy.entities.attachments import EntityAttachmentStore
from scadbuddy.entities.refs import EntityRef
from scadbuddy.entities.registry import EntityStore
from scadbuddy.orders import attachments
from scadbuddy.orders.store import OPEN_RECORDING_MAX
from scadbuddy.store.cache import CachedBlobStore
from tests.conftest import PgPool
from tests.orders.test_archives import (  # noqa: F401
    LIMIT,
    Archives,
    Step,
    _shop,
    blobs,
    by_hand,
    facts,
    recorded,
    step,
)
from tests.orders.test_lifecycle import Shop

pytestmark = pytest.mark.requires_postgres


def _recording(pool: PgPool) -> str:
    with pool.connection() as conn:
        row = conn.execute("SELECT recording_id::text AS id FROM print_recording_links").fetchone()
    assert row is not None
    return str(row["id"])


async def _kept(blobs: CachedBlobStore, tmp_path: Path, data: bytes) -> str:  # noqa: F811
    source = tmp_path / "timelapse.mp4"
    source.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    with source.open("rb") as handle:
        await attachments.keep_file(blobs, handle, sha)
    return sha


RUN = "6a000000-0000-4000-8000-000000000001"
OTHER_RUN = "6a000000-0000-4000-8000-000000000002"


def _made(pool: PgPool, recording: str, sha: str, size: int, status: str = "running") -> None:
    """What the route and core's make step record on the recording's row, for run `RUN`."""
    with pool.connection() as conn:
        conn.execute(
            "UPDATE print_recordings SET timelapse_status = %s, timelapse_run_id = %s,"
            " timelapse_sha256 = %s, timelapse_bytes = %s,"
            " timelapse_filename = 'H2C-2026-12-14-0930.mp4',"
            " timelapse_frames = 5, timelapse_parked = 4 WHERE id = %s",
            (status, RUN, sha, size, recording),
        )


def _ask(recording: str, run: str = RUN) -> dict[str, Any]:
    return {"recording_id": recording, "run_id": run}


async def test_the_timelapse_is_the_recordings_and_each_attempts(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    tmp_path: Path,
) -> None:
    order, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    recording = _recording(pool)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)

    first = await _kept(blobs, tmp_path, b"first timelapse")
    _made(pool, recording, first, 15)
    await ActivityEnvironment().run(attach, _ask(recording))
    second = await _kept(blobs, tmp_path, b"second timelapse")
    _made(pool, recording, second, 16)
    done = await ActivityEnvironment().run(attach, _ask(recording))
    again = await ActivityEnvironment().run(attach, _ask(recording))

    assert again == done and done["attempts"] == [attempt.id]
    own = store.list(EntityRef("print_recording", recording))
    assert [(a.role, a.sha256, a.kind) for a in own] == [("timelapse", second, "video")]
    on_attempt = [a for a in shop.rows.attachments(order.id) if a.role == "timelapse"]
    assert sorted(a.sha256 for a in on_attempt) == sorted([first, second])
    assert {a.fulfilment_id for a in on_attempt} == {attempt.id}


async def test_an_attempt_with_the_archives_timelapse_keeps_only_that_one(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    tmp_path: Path,
) -> None:
    """#10656: an attempt whose recording stayed open past `OPEN_RECORDING_MAX` imported
    the archive's timelapse; the recording's, made once it closed, is the recording's
    alone, so the attempt has one timelapse."""
    order, item, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    recording = _recording(pool)
    archived = await _kept(blobs, tmp_path, b"the archive's timelapse")
    shop.lifecycle.add_attachment(
        order.id,
        item.id,
        TIMELAPSE_ACTOR,
        attachment_id="6a000000-0000-4000-8000-0000000000aa",
        kind="video",
        role="timelapse",
        filename="archive.mp4",
        media_type="video/mp4",
        size_bytes=len(b"the archive's timelapse"),
        sha256=archived,
        blob_key=attachments.blob_key(archived),
        caption="Attempt 1, Bambuddy archive 81",
        fulfilment_id=attempt.id,
        archive_id=81,
        archive_media="timelapse",
        source="archive",
    )
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)

    made = await _kept(blobs, tmp_path, b"the recording's timelapse")
    _made(pool, recording, made, len(b"the recording's timelapse"))
    done = await ActivityEnvironment().run(attach, _ask(recording))

    assert done["attempts"] == []
    own = store.list(EntityRef("print_recording", recording))
    assert [(a.role, a.sha256) for a in own] == [("timelapse", made)]
    on_attempt = [a for a in shop.rows.attachments(order.id) if a.role == "timelapse"]
    assert [(a.sha256, a.archive_media) for a in on_attempt] == [(archived, "timelapse")]


@pytest.mark.parametrize("deleted", [False, True], ids=["kept", "deleted"])
async def test_an_attempt_with_the_recordings_timelapse_takes_none_from_the_archive(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    step: Step,  # noqa: F811
    tmp_path: Path,
    deleted: bool,
) -> None:
    """#10671: the recording's timelapse reaches the attempt first; the media sweep that
    reads the attempt's archive later, past `RECORDING_FRESH` and `OPEN_RECORDING_MAX`,
    and after the recording is deleted, imports no second one."""
    order, _, attempt = by_hand(shop)
    recorded(pool, attempt.id, "running")
    recording = _recording(pool)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    made = await _kept(blobs, tmp_path, b"the recording's timelapse")
    _made(pool, recording, made, len(b"the recording's timelapse"))
    done = await ActivityEnvironment().run(attach, _ask(recording))
    assert done["attempts"] == [attempt.id]
    with pool.connection() as conn:
        conn.execute(
            "UPDATE print_recordings SET timelapse_status = 'done',"
            " started_at = now() - %s::interval, ended_at = now() - %s::interval,"
            " deleted_at = CASE WHEN %s THEN now() END WHERE id = %s",
            (
                OPEN_RECORDING_MAX + timedelta(hours=3),
                OPEN_RECORDING_MAX + timedelta(hours=1),
                deleted,
                recording,
            ),
        )
    seam = Archives(facts(81, completed_at=datetime.now(UTC)))

    found = await step(seam, attempt.id, LIMIT)

    assert not found.missing
    assert [what for _, what, _ in seam.downloads] == ["finished_photo"]
    on_attempt = [a for a in shop.rows.attachments(order.id) if a.role == "timelapse"]
    assert [(a.sha256, a.archive_media) for a in on_attempt] == [(made, None)]
    now = datetime.now(UTC)
    assert shop.rows.attempts_missing_media(now - timedelta(days=1), now, LIMIT, batch=10) == []


async def test_a_timelapse_not_in_the_store_is_tried_again(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
) -> None:
    _, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    recording = _recording(pool)
    _made(pool, recording, "ab" * 32, 10)
    with pytest.raises(ApplicationError) as missing:
        await ActivityEnvironment().run(attach, _ask(recording))
    assert missing.value.type == "blob_missing" and not missing.value.non_retryable


@pytest.mark.parametrize("status", ["done", "failed", "pending", "none"])
async def test_a_recording_whose_timelapse_is_not_running_gets_nothing(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    tmp_path: Path,
    status: str,
) -> None:
    order, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    recording = _recording(pool)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    sha = await _kept(blobs, tmp_path, b"a timelapse")
    _made(pool, recording, sha, 11, status)
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(attach, _ask(recording))
    assert refused.value.type == "not_running" and refused.value.non_retryable
    assert store.list(EntityRef("print_recording", recording)) == []
    assert [a for a in shop.rows.attachments(order.id) if a.role == "timelapse"] == []


async def test_an_ask_that_names_a_file_is_refused(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    tmp_path: Path,
) -> None:
    """A sha256 in the input is never read: an input that sends one is refused whole, and a
    run with none attaches the file the row names, not the one the caller kept."""
    order, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    recording = _recording(pool)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    named = await _kept(blobs, tmp_path, b"the recorded timelapse")
    forged = await _kept(blobs, tmp_path, b"another file")
    _made(pool, recording, named, 22)
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(attach, {**_ask(recording), "sha256": forged, "size": 12})
    assert refused.value.type == "invalid_input" and refused.value.non_retryable
    assert store.list(EntityRef("print_recording", recording)) == []
    await ActivityEnvironment().run(attach, _ask(recording))
    own = store.list(EntityRef("print_recording", recording))
    assert [a.sha256 for a in own] == [named]
    assert [a.sha256 for a in shop.rows.attachments(order.id) if a.role == "timelapse"] == [named]


async def test_another_runs_attach_writes_nothing(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    tmp_path: Path,
) -> None:
    order, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    recording = _recording(pool)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    sha = await _kept(blobs, tmp_path, b"a timelapse")
    _made(pool, recording, sha, 11)
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(attach, _ask(recording, OTHER_RUN))
    assert refused.value.type == "not_running" and refused.value.non_retryable
    assert store.list(EntityRef("print_recording", recording)) == []
    assert [a for a in shop.rows.attachments(order.id) if a.role == "timelapse"] == []


async def test_a_deleted_recording_gets_nothing(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
    tmp_path: Path,
) -> None:
    _, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    recording = _recording(pool)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    sha = await _kept(blobs, tmp_path, b"a timelapse")
    _made(pool, recording, sha, 11)
    with pool.connection() as conn:
        conn.execute("UPDATE print_recordings SET deleted_at = now() WHERE id = %s", (recording,))
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(attach, _ask(recording))
    assert refused.value.type == "not_running"
    assert store.list(EntityRef("print_recording", recording)) == []
