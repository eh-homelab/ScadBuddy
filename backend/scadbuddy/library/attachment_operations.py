"""A print's attachments as operations (#309): adding a photo or video, removing one,
and promoting one into a template's gallery.

They run on the library queue, beside the template media kinds, because the upload's
file arrives as a claim on the data volume (``operations/claims.py``) that the print
worker does not hold. Neither run is repeated: Bambuddy does not dedupe an upload.
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import uuid
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import status

from scadbuddy.api import media as media_api
from scadbuddy.api.models import require_model_exists
from scadbuddy.attachments.component import PRINT_ATTACHMENTS
from scadbuddy.bambuddy import attachments
from scadbuddy.bambuddy.archive_cache import ArchiveCache
from scadbuddy.bambuddy.attachments import (
    MAX_ATTACHMENTS,
    AlreadyPromotedError,
    Attachment,
    AttachmentGoneError,
    PromoteInProgressError,
    TooManyAttachmentsError,
    file_path,
    newest_run,
)
from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.component import ARCHIVE_CACHE
from scadbuddy.bambuddy.models import ArchiveDetail
from scadbuddy.core.events import ModelEvent, emit
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import ModelNotFoundError, ModelRecord, TooManyMediaError
from scadbuddy.library.media import (
    MAX_IMAGE_BYTES,
    MAX_MEDIA_ITEMS,
    MEDIA_UPLOAD_PREFIX,
    SNIFF_BYTES,
    StagedMedia,
    sniff_kind,
)
from scadbuddy.library.operations import PIN_TIMEOUT
from scadbuddy.operations.claims import ClaimStore
from scadbuddy.operations.kinds import (
    OPERATION_RUN,
    OperationKind,
    to_thread_to_end,
    waiting_on_bambuddy,
)

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState
    from scadbuddy.core.components import Components

#: Where to look when a run may have done its work before failing.
WHERE = "the print in Bambuddy, and its project's Media folder"
#: A promote's: the template's gallery, and the attachment's own mark of it.
PROMOTE_WHERE = "the template's media, and the attachment's gallery list"
#: How long a promote's claim holds off another: twice the run's timeout, since a run
#: cancelled at its timeout still waits for its copy to end (`to_thread_to_end`).
PROMOTE_LEASE = 2 * PIN_TIMEOUT
ACCEPTED = "a PNG, JPEG or WebP photo, or an MP4 or WebM video"


logger = logging.getLogger(__name__)


def attachment_kinds(state: AppState, components: Components) -> list[OperationKind]:
    cache = components.get(ARCHIVE_CACHE)
    store = components.get(PRINT_ATTACHMENTS)

    async def _archive_of_print(archive_id: int) -> ArchiveDetail:
        if await state.print_links.linked(archive_id) is None:
            raise ApiError(status.HTTP_404_NOT_FOUND, f"print {archive_id} is not ScadBuddy's")
        settings = await asyncio.to_thread(state.settings_store.load)
        async with waiting_on_bambuddy(), client_for(settings) as client:
            archive = await cache.archive(client, archive_id)
        if archive is None:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"archive {archive_id} was deleted in Bambuddy, so nothing can be attached to it",
            )
        return archive

    async def add_check(request: dict[str, Any]) -> dict[str, Any]:
        archive_id: int = request["archive_id"]
        await _archive_of_print(archive_id)
        if len(await store.for_archive(archive_id)) >= MAX_ATTACHMENTS:
            raise _too_many_attachments()
        settings = await asyncio.to_thread(state.settings_store.load)
        async with waiting_on_bambuddy(), client_for(settings) as client:
            await run_of(cache, client, archive_id, request.get("run_id"))
        return {}

    async def add_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        archive_id: int = request["archive_id"]
        staging = state.paths.cache / f"{MEDIA_UPLOAD_PREFIX}{uuid.uuid4().hex}"
        staging.mkdir(parents=True)
        try:
            staged = staging / "file"
            try:
                ClaimStore(state.paths.claims).link(request["file"], staged)
            except LookupError:
                raise ApiError(
                    status.HTTP_409_CONFLICT,
                    "this request's upload is no longer held; send it again",
                ) from None
            settings = await asyncio.to_thread(state.settings_store.load)
            async with client_for(settings) as client:
                archive = await cache.archive(client, archive_id)
                if archive is None:
                    raise ApiError(
                        status.HTTP_409_CONFLICT, f"archive {archive_id} was deleted in Bambuddy"
                    )
                # Resolved before the upload, so a refused run posts nothing.
                run_id = await run_of(cache, client, archive_id, request.get("run_id"))
                with staged.open("rb") as file:
                    photo, copy = await attachments.upload(
                        client,
                        archive,
                        kind=request["kind"],
                        filename=request["filename"],
                        content_type=request["content_type"],
                        file=file,
                        inbox_folder_id=settings.library_folder_id,
                    )
                cache.forget(client, archive_id)
        finally:
            await asyncio.to_thread(shutil.rmtree, staging, True)
        try:
            added = await store.add(
                Attachment(
                    id=0,
                    archive_id=archive_id,
                    kind=request["kind"],
                    archive_photo=photo,
                    library_file_id=copy,
                    filename=request["filename"],
                    size_bytes=request["size"],
                    # Stripped as a PATCH strips it: a blank caption is none (#3402).
                    caption=(request["caption"] or "").strip() or None,
                    run_id=run_id,
                )
            )
        except TooManyAttachmentsError:
            # Another upload filled the print meanwhile: take this one's files off again.
            # A failure there still answers the 409, and names what it left (#3402).
            try:
                settings = await asyncio.to_thread(state.settings_store.load)
                async with client_for(settings) as client:
                    await attachments.remove(
                        client,
                        Attachment(
                            id=0,
                            archive_id=archive_id,
                            kind=request["kind"],
                            archive_photo=photo,
                            library_file_id=copy,
                            filename=request["filename"],
                            size_bytes=request["size"],
                        ),
                    )
                    cache.forget(client, archive_id)
            except Exception:
                logger.warning(
                    "an attachment past the cap could not be taken off Bambuddy again",
                    exc_info=True,
                    extra={
                        "archive_id": archive_id,
                        "archive_photo": photo,
                        "library_file_id": copy,
                    },
                )
            raise _too_many_attachments() from None
        except Exception:
            # Uploaded but not recorded: name what is left in Bambuddy so it can be found.
            logger.exception(
                "an attachment was uploaded but could not be recorded",
                extra={"archive_id": archive_id, "archive_photo": photo, "library_file_id": copy},
            )
            raise
        dumped: dict[str, Any] = added.model_dump(mode="json")
        return dumped

    async def delete_check(request: dict[str, Any]) -> dict[str, Any]:
        found = await store.get(request["archive_id"], request["attachment_id"])
        if found is None:
            raise ApiError(
                status.HTTP_404_NOT_FOUND,
                f"print {request['archive_id']} has no attachment {request['attachment_id']}",
            )
        return {}

    async def delete_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        found = await store.get(request["archive_id"], request["attachment_id"])
        if found is None:
            return {}
        settings = await asyncio.to_thread(state.settings_store.load)
        async with client_for(settings) as client:
            # Bambuddy first: a failure here keeps the row naming what is still there.
            await attachments.remove(client, found)
            cache.forget(client, found.archive_id)
        await store.remove(found.id)
        return {}

    async def _promotable(request: dict[str, Any]) -> Attachment:
        archive_id, attachment_id, slug = (
            request["archive_id"],
            request["attachment_id"],
            request["slug"],
        )
        found = await store.get(archive_id, attachment_id)
        if found is None:
            raise ApiError(
                status.HTTP_404_NOT_FOUND, f"print {archive_id} has no attachment {attachment_id}"
            )
        if slug in found.promoted_to:
            raise already_promoted(slug)
        return found

    async def promote_check(request: dict[str, Any]) -> dict[str, Any]:
        await _promotable(request)
        require_model_exists(state.catalogue, request["slug"])
        listed = await asyncio.to_thread(state.catalogue.list_media, request["slug"])
        if len(listed) >= MAX_MEDIA_ITEMS:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"a template holds at most {MAX_MEDIA_ITEMS} media items",
            )
        return {}

    async def _download(found: Attachment, to: Path) -> int:
        """The attachment's bytes, streamed from Bambuddy to ``to``: their size. Refused
        past the upload cap as they stream: the copy in Bambuddy's library may have been
        replaced since it was uploaded (#3401)."""
        size = 0
        cap = state.settings.media_upload_max_bytes
        settings = await asyncio.to_thread(state.settings_store.load)
        async with (
            client_for(settings) as client,
            client.stream(
                file_path(found), operation="media.attachment", what="copy the attachment"
            ) as upstream,
        ):
            with to.open("xb") as out:
                async for chunk in upstream.aiter_bytes():
                    size += len(chunk)
                    if size > cap:
                        raise ApiError(
                            status.HTTP_413_CONTENT_TOO_LARGE,
                            f"the attachment is now over the {cap:,}-byte upload limit",
                        )
                    await asyncio.to_thread(out.write, chunk)
        return size

    def _add_media(slug: str, media: StagedMedia, caption: str) -> ModelRecord:
        try:
            return state.catalogue.add_media(slug, media, caption, None)
        except ModelNotFoundError:
            raise media_api.no_model(slug) from None
        except TooManyMediaError:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"a template holds at most {MAX_MEDIA_ITEMS} media items",
            ) from None

    async def _settle(found: Attachment, slug: str, token: str, *, landed: bool) -> None:
        """A promote that raised: marked if its copy landed all the same (a cancel during
        the commit, or the mark itself failing), released if not. Best-effort, so the
        run's own error is the one reported; a claim left behind lapses with its lease."""
        try:
            if landed:
                await store.promote_landed(found.archive_id, found.id, slug, token)
                emit(state.events, ModelEvent(kind="model.updated", slug=slug))
            else:
                await store.release_promote(found.archive_id, found.id, slug, token)
        except Exception:
            logger.exception("could not settle the promote of attachment %s", found.id)

    async def promote_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        """The copy and its mark in one run, so a promote answered with 202, or one whose
        route never saw the end, is still marked once the copy lands (#2831 review)."""
        found = await _promotable(request)
        slug = request["slug"]
        # Claimed before the copy, under the row's lock, so a second promote sent while
        # this one copies is refused (#3401, #3785 review); marked once the copy lands.
        # The operation's, so its own retry takes the claim back (#3785 review); a run
        # outside an operation (a test calling it directly) gets one of its own.
        token = OPERATION_RUN.get() or uuid.uuid4().hex
        try:
            await store.claim_promote(found.archive_id, found.id, slug, token, PROMOTE_LEASE)
        except AlreadyPromotedError:
            raise already_promoted(slug) from None
        except PromoteInProgressError:
            raise ApiError(
                status.HTTP_409_CONFLICT, f"this attachment is being copied to {slug} already"
            ) from None
        except AttachmentGoneError:
            raise ApiError(
                status.HTTP_404_NOT_FOUND,
                f"print {found.archive_id} has no attachment {found.id}",
            ) from None
        landed: list[ModelRecord] = []
        staging = state.paths.cache / f"{MEDIA_UPLOAD_PREFIX}{uuid.uuid4().hex}"
        staging.mkdir(parents=True)
        try:
            staged = staging / "file"
            size = await _download(found, staged)
            with staged.open("rb") as handle:
                sniffed = sniff_kind(handle.read(SNIFF_BYTES))
            if sniffed is None:
                raise ApiError(
                    status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                    f"the attachment is no longer {ACCEPTED}",
                )
            media_kind, extension, _ = sniffed
            if media_kind == "image" and size > MAX_IMAGE_BYTES:
                raise ApiError(
                    status.HTTP_413_CONTENT_TOO_LARGE,
                    f"a template's image is at most {MAX_IMAGE_BYTES // (1024 * 1024)} MB",
                )
            media = StagedMedia(path=staged, kind=media_kind, extension=extension)
            # A git commit, and a move of up to a gigabyte: a cancel waits for both, and
            # `landed` still sees the copy a cancel raised past (#3785 review).
            record = await to_thread_to_end(
                partial(_add_media, slug, media, found.caption or ""), landed=landed.append
            )
            # Marked before the staging is cleaned up, so a cancel there cannot skip it.
            await store.promote_landed(found.archive_id, found.id, slug, token)
        except BaseException:
            await _settle(found, slug, token, landed=bool(landed))
            raise
        finally:
            await asyncio.to_thread(shutil.rmtree, staging, True)
        emit(state.events, ModelEvent(kind="model.updated", slug=slug))
        dumped: dict[str, Any] = record.model_dump(mode="json")
        return dumped

    def kind(name: str, check: Any, run: Any, **options: Any) -> OperationKind:
        return OperationKind(name, check, run, queue="library", **{"where": WHERE, **options})

    return [
        kind("print_attachment_add", add_check, add_run),
        kind("print_attachment_delete", delete_check, delete_run),
        # Copies up to a gigabyte from Bambuddy, then moves it into `media/` and commits.
        kind(
            "print_attachment_promote",
            promote_check,
            promote_run,
            run_timeout=PIN_TIMEOUT,
            where=PROMOTE_WHERE,
        ),
    ]


async def run_of(
    cache: ArchiveCache, client: BambuddyClient, archive_id: int, run_id: int | None
) -> int | None:
    """#9558: the run an attachment goes to. ``run_id`` when it is one of the archive's
    runs, else a 422; with none given, the newest run, or None for an archive with none."""
    runs = (await cache.runs(client, archive_id)).items
    if run_id is None:
        newest = newest_run(runs)
        return newest.id if newest is not None else None
    if all(run.id != run_id for run in runs):
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"print {archive_id} has no run {run_id}",
        )
    return run_id


def _too_many_attachments() -> ApiError:
    return ApiError(
        status.HTTP_409_CONFLICT, f"a print keeps at most {MAX_ATTACHMENTS} attachments"
    )


def already_promoted(slug: str) -> ApiError:
    return ApiError(status.HTTP_409_CONFLICT, f"this attachment is in {slug}'s gallery already")
