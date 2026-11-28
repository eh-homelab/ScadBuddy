"""The content backends a non-local store runs on (spec 2026-10-16 §4), built by name."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from datetime import datetime
from typing import Protocol, runtime_checkable

from scadbuddy.core.config import StoreBackend
from scadbuddy.library.settings_store import RenderStoreSettings, StoreNotReadyError
from scadbuddy.store.api_uploads import ApiUploads, ApiUploadS3Backend
from scadbuddy.store.bambuddy import BambuddyContentBackend, StoreSettingsSource
from scadbuddy.store.content import ContentBackend
from scadbuddy.store.index import IndexesBlobs, Pool
from scadbuddy.store.s3 import S3ContentBackend

#: The recovery from a refused start: back to the local store (README, "Deploying").
RECOVER_LOCAL_SQL = "UPDATE settings SET value = '\"local\"' WHERE name = 'store_backend';"


class RemoteBackend(ContentBackend, Protocol):
    async def aclose(self) -> None: ...


@runtime_checkable
class UnrecordedSweeper(Protocol):
    """A backend whose uploads can outlive a process that died before their row was
    written (#701); the blob sweep deletes those older than its cutoff."""

    async def sweep_unrecorded(
        self,
        *,
        cutoff: datetime,
        recorded: Callable[[str], bool],
        claim: Callable[[str], AbstractAsyncContextManager[bool]] | None = None,
    ) -> int | list[str]: ...


def build_backend(
    backend: StoreBackend,
    current: RenderStoreSettings,
    source: StoreSettingsSource,
    pool: Pool | None,
    index: IndexesBlobs | None = None,
    uploads: ApiUploads | None = None,
) -> RemoteBackend:
    """``backend`` by name, not ``current.store_backend``: a migration builds its target
    while the stored backend still names the old one. ``index``: the Bambuddy backend's
    (`BambuddyContentBackend`), which only the API builds, as a migration's source or
    for its start to refuse (#7257, #7882). ``uploads``: the render worker's uploads through
    core's area blobs (#8584), None for the store's keys alone (the API, a worker set to
    ``direct``)."""
    if backend == "local":
        raise ValueError("the local store has no content backend")
    if backend == "bambuddy":
        # From any source, the environment's seed included: no process runs on the
        # Bambuddy store (#7257), and one without a URL or an inbox could not even be read.
        if not current.bambuddy_url or current.library_folder_id is None or pool is None:
            raise StoreNotReadyError(
                "store_backend is bambuddy, which ScadBuddy no longer starts on (#7257). To"
                f" start on the local store, run {RECOVER_LOCAL_SQL} in the API's database,"
                " in the schema the API's SCADBUDDY_DATABASE_URL uses (or, when no"
                " store_backend is stored, set SCADBUDDY_STORE_BACKEND=local), then choose"
                " the s3 store in Settings. A render worker refuses the local store (#5298"
                ' plan D11): keep its Deployments down. See README, "Recovering an unready'
                ' blob store".'
            )
        return BambuddyContentBackend(source.target, pool, index=index)
    if current.s3 is None or not current.s3.prefix:
        raise StoreNotReadyError(
            "store_backend is s3, but the S3 store needs an endpoint, a bucket, a prefix,"
            " an access key id and a secret access key. To start on the local store, run"
            f" {RECOVER_LOCAL_SQL} in the API's database, in the schema the"
            " API's SCADBUDDY_DATABASE_URL uses (or, when no store_backend is"
            " stored, set SCADBUDDY_STORE_BACKEND=local), then set them in Settings."
            " A render worker refuses the local store (#5298 plan D11): keep its"
            ' Deployments down. See README, "Recovering an unready blob store".'
        )
    if uploads is not None:
        return ApiUploadS3Backend(current.s3, uploads)
    return S3ContentBackend(current.s3)
