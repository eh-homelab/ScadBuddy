"""A model's lifecycle and edits as operations (#1054, spec 2026-10-01 §4.3, the
``library`` row): create, import, patch, duplicate and delete (phase 3c); source saves and
patches, thumbnail, README and sibling-file writes, restore, and the upstream's merge,
dismiss and detach (phase 3d). Each route keeps the refusals that read only its request;
the kind's check makes the ones that read the volume, and its run is the route's former
body. The merge's conflict is the route's own refusal, so ``merged`` stays out of the
operation's history.

A create's source, thumbnail and README, a patch's presets, an import's URL, a saved
source, a patch's body, a thumbnail, a README, a README's image and a sibling file arrive
as claims (``operations/claims.py``), never as workflow payloads.
"""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any

from fastapi import status

from scadbuddy.api import library_pins, model_files
from scadbuddy.api import models as models_api
from scadbuddy.api import readme_images as readme_images_api
from scadbuddy.api import upstream as upstream_api
from scadbuddy.api import versions as versions_api
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import ModelMeta, ModelPatch, ModelRecord
from scadbuddy.library.libraries import CheckoutFetcher
from scadbuddy.library.operations import PIN_TIMEOUT, answered_as_routes
from scadbuddy.operations.claims import ClaimStore
from scadbuddy.operations.kinds import OperationKind, record, recorded

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState

#: The ids of the outputs a ``model_delete`` attempt deleted with the model, in the run's
#: record (#8734).
DELETED_OUTPUTS = "deleted_output_ids"


def model_kinds(state: AppState) -> list[OperationKind]:
    """The model kinds, bound to this process's state; ``library/operations.py`` exports
    them with the pins."""

    def _record(record: ModelRecord) -> dict[str, Any]:
        dumped: dict[str, Any] = record.model_dump(mode="json")
        return dumped

    async def _claimed(name: str | None) -> bytes | None:
        if name is None:
            return None
        try:
            return await asyncio.to_thread(ClaimStore(state.paths.claims).get, name)
        except LookupError:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                # Not "send it again": a re-send with the same key replays this answer.
                "this request's upload is no longer held; start the edit again",
            ) from None

    async def create_check(request: dict[str, Any]) -> dict[str, Any]:
        models_api._require_new(state.catalogue, request["slug"])
        return {}

    async def create_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        source = await _claimed(request["source"])
        assert source is not None  # every create claims its source
        readme = await _claimed(request["readme"])
        async with library_pins.pinned_at_create(
            request["libraries"],
            ModelMeta.model_validate(request["meta"]),
            libraries=state.libraries,
            installs=state.installs,
            checkouts=state.checkouts,
        ) as meta:
            record = await models_api._create(
                state.catalogue,
                state.config,
                state.checks,
                state.events,
                slug=request["slug"],
                source=source.decode(),
                meta=meta,
                force=request["force"],
                thumbnail=await _claimed(request["thumbnail"]),
                readme=None if readme is None else readme.decode(),
                fetcher=CheckoutFetcher(state.libraries, state.installs, state.checkouts)
                if request["fetch"]
                else None,
            )
        return _record(record)

    async def import_check(request: dict[str, Any]) -> dict[str, Any]:
        models_api._require_import_permit(state.imports)
        return {}

    async def import_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        url = await _claimed(request["url"])
        assert url is not None  # every import claims its URL
        body = models_api.UrlImport.model_validate({**request, "url": url.decode()})
        return _record(await models_api.import_url(body, state))

    async def patch_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(models_api.require_model, state.catalogue, request["slug"])
        return {}

    async def patch_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        fields = request["patch"]
        presets = await _claimed(request["presets"])
        if presets is not None:
            fields = {**fields, "presets": json.loads(presets)}
        patch = ModelPatch.model_validate(fields)
        return _record(await models_api.patch_template(request["slug"], patch, state))

    async def duplicate_check(request: dict[str, Any]) -> dict[str, Any]:
        models_api.require_model_exists(state.catalogue, request["slug"])
        models_api._require_new(state.catalogue, models_api._slug_from_name(request["name"]))
        return {}

    async def duplicate_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        record = await asyncio.to_thread(
            models_api.duplicate_template, request["slug"], request["name"], state
        )
        return _record(record)

    async def delete_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(
            models_api.refuse_delete,
            request["slug"],
            state.catalogue,
            state.render,
            request["force"],
            renders=False,
        )
        # As an output delete's check: refused before anything is deleted (#5117).
        if request.get("delete_inbox_copies", False):
            running = await models_api.model_open_runs(request["slug"], state)
            if running:
                raise ApiError(
                    status.HTTP_409_CONFLICT,
                    f"print run {running[0]} of an output of this model is still running,"
                    " or has prints still to start, and its sliced files are in"
                    " ScadBuddy's library: delete the model once the run has ended",
                    run_id=running[0],
                )
        # The outputs the run forgets when an earlier attempt deleted the model (#8473).
        return {"output_ids": await asyncio.to_thread(state.outputs.ids_for, request["slug"])}

    async def delete_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        slug = request["slug"]
        # Absent from a delete started before #5117.
        inbox = request.get("delete_inbox_copies", False)
        if not await asyncio.to_thread(state.catalogue.exists, slug):
            # The check found the model, so a delete got there first: this operation's
            # earlier attempt, which then failed before its answer (#8473). The model is
            # gone, as asked. The steps after its delete run again over the outputs the
            # check read and the ones that attempt recorded it deleted (#8734), and the
            # answer is the delete's. An attempt whose process died before its heartbeat
            # recorded nothing: an output saved after the check then keeps its upload
            # rows and print links, and its Parts go with the hold reaper
            # (`reap_orphan_holds`, no row). This attempt records the ids again, so its own
            # heartbeat carries them to the next attempt (#10701).
            kept = recorded(DELETED_OUTPUTS)
            ids = list(checked.get("output_ids", []))
            if isinstance(kept, list):
                ids += [i for i in kept if isinstance(i, str) and i not in ids]
            record(DELETED_OUTPUTS, ids)
            await models_api.forget_deleted_template(slug, ids, state, delete_inbox_copies=inbox)
            return {}
        await models_api.delete_template(
            slug,
            request["force"],
            state,
            delete_inbox_copies=inbox,
            deleted=lambda ids: record(DELETED_OUTPUTS, ids),
        )
        return {}

    async def source_put_check(request: dict[str, Any]) -> dict[str, Any]:
        slug = request["slug"]
        models_api.require_model_exists(state.catalogue, slug)
        if request["base"] is not None:
            # The early stale refusal; `write_source` makes it again under the lock.
            current = await asyncio.to_thread(state.catalogue.version, slug)
            models_api.require_base(slug, request["base"], current)
        return {}

    async def source_put_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        source = await _claimed(request["source"])
        assert source is not None  # every save claims its source
        record = await models_api.save_source_run(
            request["slug"],
            source.decode(),
            message=request["message"],
            force=request["force"],
            merge_base=request["merge_base"],
            expected_version=request["base"],
            state=state,
        )
        return _record(record)

    async def source_patch_check(request: dict[str, Any]) -> dict[str, Any]:
        slug = request["slug"]
        models_api.require_model_exists(state.catalogue, slug)
        current = await asyncio.to_thread(state.catalogue.version, slug)
        models_api.require_base(slug, request["base"], current)
        return {}

    async def source_patch_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        claimed = await _claimed(request["body"])
        assert claimed is not None  # every patch claims its body
        body = models_api.SourcePatch.model_validate_json(claimed)
        return _record(await models_api.patch_source_run(request["slug"], body, state))

    async def exists_check(request: dict[str, Any]) -> dict[str, Any]:
        models_api.require_model_exists(state.catalogue, request["slug"])
        return {}

    async def _text(name: str) -> str:
        claimed = await _claimed(name)
        assert claimed is not None  # the route claims every text it sends
        return claimed.decode()

    async def thumbnail_delete_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(models_api.thumbnail_delete_check, request["slug"], state)
        return {}

    async def readme_delete_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(models_api.readme_delete_check, request["slug"], state)
        return {}

    async def file_put_check(request: dict[str, Any]) -> dict[str, Any]:
        slug = request["slug"]
        await asyncio.to_thread(model_files.file_put_check, slug, request["name"], state)
        # `get`: a request recorded before `base` was added (#813) has none.
        if request.get("base") is not None:
            # The early stale refusal; `write_file` makes it again under the lock.
            current = await asyncio.to_thread(state.catalogue.version, slug)
            models_api.require_base(slug, request["base"], current)
        return {}

    async def file_delete_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(
            model_files.file_delete_check, request["slug"], request["name"], state
        )
        return {}

    async def dismiss_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(upstream_api.dismiss_check, request["slug"], state)
        return {}

    async def detach_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(upstream_api.detach_check, request["slug"], state)
        return {}

    async def thumbnail_put_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        png = await _claimed(request["png"])
        assert png is not None  # every set claims its image
        return _record(await models_api.thumbnail_put_run(request["slug"], png, state))

    async def thumbnail_delete_run(
        request: dict[str, Any], checked: dict[str, Any]
    ) -> dict[str, Any]:
        return _record(await models_api.thumbnail_delete_run(request["slug"], state))

    async def readme_put_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        content = await _text(request["content"])
        return _record(
            await models_api.readme_put_run(
                request["slug"],
                content,
                state,
                message=request.get("message"),
                base=request.get("base"),
            )
        )

    async def image_add_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(readme_images_api.image_add_check, request["slug"], state)
        return {}

    async def image_add_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        data = await _claimed(request["image"])
        assert data is not None  # every add claims its image
        added = await readme_images_api.image_add_run(request["slug"], request["name"], data, state)
        dumped: dict[str, Any] = added.model_dump(mode="json")
        return dumped

    async def readme_delete_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        return _record(await models_api.readme_delete_run(request["slug"], state))

    async def file_put_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        content = await _text(request["content"])
        record = await model_files.file_put_run(
            request["slug"],
            request["name"],
            content,
            request["message"],
            request.get("base"),
            state,
        )
        return _record(record)

    async def file_delete_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        record = await model_files.file_delete_run(request["slug"], request["name"], state)
        return _record(record)

    async def restore_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(
            versions_api.restore_check, request["slug"], request["commit"], state
        )
        return {}

    async def restore_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        version = await asyncio.to_thread(
            versions_api.restore_run, request["slug"], request["commit"], state
        )
        dumped: dict[str, Any] = version.model_dump(mode="json")
        return dumped

    async def merge_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        merged = await asyncio.to_thread(upstream_api.merge_run, request["slug"], state)
        dumped: dict[str, Any] = merged.model_dump(mode="json")
        return dumped

    async def dismiss_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        return _record(await asyncio.to_thread(upstream_api.dismiss_run, request["slug"], state))

    async def detach_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        return _record(await asyncio.to_thread(upstream_api.detach_run, request["slug"], state))

    def kind(name: str, check: Any, run: Any, **options: Any) -> OperationKind:
        return OperationKind(
            name, answered_as_routes(check), answered_as_routes(run), queue="library", **options
        )

    return [
        # A create may clone the libraries it names, as a pin does.
        kind("model_create", create_check, create_run, run_timeout=PIN_TIMEOUT),
        kind("model_import", import_check, import_run),
        kind("model_patch", patch_check, patch_run),
        kind("model_duplicate", duplicate_check, duplicate_run),
        # #8473: a model an earlier attempt deleted is the answer (`delete_run`), and the
        # steps after the delete may run again.
        kind("model_delete", delete_check, delete_run, run_attempts=3),
        # A save parse-checks the source and may clone the checkouts it includes.
        kind("model_source_put", source_put_check, source_put_run, run_timeout=PIN_TIMEOUT),
        kind("model_source_patch", source_patch_check, source_patch_run, run_timeout=PIN_TIMEOUT),
        kind("model_thumbnail_put", exists_check, thumbnail_put_run),
        kind("model_thumbnail_delete", thumbnail_delete_check, thumbnail_delete_run),
        kind("model_readme_put", exists_check, readme_put_run),
        kind("model_readme_delete", readme_delete_check, readme_delete_run),
        kind("model_image_add", image_add_check, image_add_run),
        kind("model_file_put", file_put_check, file_put_run),
        kind("model_file_delete", file_delete_check, file_delete_run),
        kind("model_restore", restore_check, restore_run),
        kind("model_upstream_merge", exists_check, merge_run),
        kind("model_upstream_dismiss", dismiss_check, dismiss_run),
        kind("model_upstream_detach", detach_check, detach_run),
    ]
