"""A print's timelapse kept as attachments (#7331, `camera/timelapse_attach.py`): the
recording's one `timelapse`, and a copy on each linked order attempt, once whatever runs
again."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera.timelapse_attach import timelapse_attach_activity
from scadbuddy.entities.attachments import EntityAttachmentStore
from scadbuddy.entities.refs import EntityRef
from scadbuddy.entities.registry import EntityStore
from scadbuddy.orders import attachments
from scadbuddy.store.cache import CachedBlobStore
from tests.conftest import PgPool
from tests.orders.test_archives import _shop, blobs, by_hand, recorded  # noqa: F401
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


def _ask(recording: str, sha: str, size: int) -> dict[str, Any]:
    return {
        "recording_id": recording,
        "sha256": sha,
        "size": size,
        "filename": "H2C-2026-12-14-0930.mp4",
        "frames": 5,
        "parked": 4,
    }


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
    await ActivityEnvironment().run(attach, _ask(recording, first, 15))
    second = await _kept(blobs, tmp_path, b"second timelapse")
    done = await ActivityEnvironment().run(attach, _ask(recording, second, 16))
    again = await ActivityEnvironment().run(attach, _ask(recording, second, 16))

    assert again == done and done["attempts"] == [attempt.id]
    own = store.list(EntityRef("print_recording", recording))
    assert [(a.role, a.sha256, a.kind) for a in own] == [("timelapse", second, "video")]
    on_attempt = [a for a in shop.rows.attachments(order.id) if a.role == "timelapse"]
    assert sorted(a.sha256 for a in on_attempt) == sorted([first, second])
    assert {a.fulfilment_id for a in on_attempt} == {attempt.id}


async def test_a_timelapse_not_in_the_store_is_tried_again(
    shop: Shop,
    pool: PgPool,
    blobs: CachedBlobStore,  # noqa: F811
) -> None:
    _, _, attempt = by_hand(shop)
    recorded(pool, attempt.id)
    store = EntityAttachmentStore(pool, EntityStore(pool))
    attach = timelapse_attach_activity(lambda: blobs, lambda: store, lambda: shop.lifecycle)
    with pytest.raises(ApplicationError) as missing:
        await ActivityEnvironment().run(attach, _ask(_recording(pool), "ab" * 32, 10))
    assert missing.value.type == "blob_missing" and not missing.value.non_retryable
