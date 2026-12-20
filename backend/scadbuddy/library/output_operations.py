"""Saving, re-covering and deleting an output as operations (#1054, spec 2026-10-01
§4.3, the ``library`` row). Each route keeps the refusals that read only its request;
the check makes the ones that read the volume, the render's job or the blob store,
and the run is the route's former body.

An output delete with ``delete_inbox_copies`` deletes the Bambuddy inbox copies before
the files. Since #1060 that is its prelude on ``bambuddy`` (``output_inbox_delete``);
a delete an API from before it started (no ``PRELUDE_REQUESTED`` in the request) still
deletes them in its run, as plan 3e Ruling 4 had it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from contextlib import AsyncExitStack
from typing import TYPE_CHECKING, Any

import psycopg
from fastapi import status

from scadbuddy.api import outputs as outputs_api
from scadbuddy.api.jobs import require_job
from scadbuddy.api.models import require_model_exists
from scadbuddy.api.params import schema_of
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.project_file import ProjectFile, output_stem
from scadbuddy.bambuddy.send import delete_inbox_copies as remove_inbox_copies
from scadbuddy.core.events import OutputEvent, emit
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span
from scadbuddy.library.catalogue import declares_pipeline
from scadbuddy.library.libraries import CheckoutFetcher
from scadbuddy.library.operations import answered_as_routes
from scadbuddy.library.outputs import (
    BACK_OFFICE,
    OutputMeta,
    OutputNotFoundError,
    hold_parts,
    release_parts,
    require_output,
)
from scadbuddy.library.settings_store import PUBLIC_URL
from scadbuddy.operations.claims import ClaimStore
from scadbuddy.operations.kinds import OPERATION_RUN, OperationKind
from scadbuddy.print_library.component import PRINT_LIBRARY
from scadbuddy.print_library.copies import open_runs_on_copies, trash_copies
from scadbuddy.print_library.filing import file_output, put_saved_in_folder, trash_filed
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.render.inputs import InputsDisagreeError, InputsError, normalize_inputs
from scadbuddy.render.job_models import Job, PipelineOutput
from scadbuddy.render.runner import OpenSCADError, with_defaults
from scadbuddy.store.cache import materialize_result, result_file
from scadbuddy.store.content import template_title
from scadbuddy.store.content_models import StoreFullError
from scadbuddy.workflows.models import ArrangeInputs
from scadbuddy.workflows.operation_models import PRELUDE_REQUESTED

if TYPE_CHECKING:
    from pathlib import Path

    from scadbuddy.api.deps import AppState
    from scadbuddy.core.components import Components

logger = logging.getLogger(__name__)

#: A native-library kind run while `library_backend` is ``bambuddy`` (#4507).
NATIVE_LIBRARY_OFF_PROBLEM = "https://scadbuddy.dev/problems/native-library-not-in-use"
#: The run attempts of the output kinds whose every step may run again (#8473).
RUN_ATTEMPTS = 3


def run_output_id(request: dict[str, Any]) -> str | None:
    """The id an ``output_create`` run saves a new output under when its request names
    none (#8473): one per operation (its workflow's id, the same on every attempt) and
    request, so an attempt that runs again after an earlier one saved the output finds
    it and saves no second. A run that another operation's run calls (an order item's
    render, a storefront slice) shares that operation's id, so the request is in the id
    too: two saves in one operation are two outputs, one save run again is one. None
    outside an operation."""
    operation = OPERATION_RUN.get()
    if operation is None:
        return None
    canonical = json.dumps(request, sort_keys=True, separators=(",", ":"))
    return uuid.uuid5(uuid.NAMESPACE_URL, f"scadbuddy:output_create:{operation}:{canonical}").hex


def output_kinds(state: AppState, components: Components) -> list[OperationKind]:
    """The output kinds, bound to this process's state; ``library/operations.py``
    exports them with the pins."""

    def _gone(job: Job) -> ApiError:
        return ApiError(status.HTTP_404_NOT_FOUND, f"the result of job {job.id!r} is gone")

    async def _done(slug: str, job_id: str) -> Job:
        """The job, done and of ``slug``."""
        job = await asyncio.to_thread(require_job, state.render, job_id)
        if job.slug != slug:
            raise ApiError(
                status.HTTP_409_CONFLICT, f"job {job.id!r} rendered {job.slug!r}, not {slug!r}"
            )
        if job.state != "done" or job.result is None:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"job {job.id!r} is {job.state}, so there is nothing to save",
            )
        return job

    async def _done_with(slug: str, job_id: str, index: int) -> tuple[Job, PipelineOutput | None]:
        """``_done``, and which of a pipeline job's outputs ``index`` names (§5.2): None
        for a job with one result."""
        job = await _done(slug, job_id)
        count = len(job.outputs) or 1
        if index >= count:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT, f"job {job.id} has no output {index}"
            )
        return job, job.outputs[index] if job.outputs else None

    async def _with_job_defaults(job: Job, sent: dict[str, Any], refusal: str) -> dict[str, Any]:
        """``sent`` with each parameter it omits at its default in the job's revision
        (#4774), if that makes them the job's own: the render route fills them so, and a
        caller that saves with the params it sent (an agent's ``save_output``) names the
        same render. Not for a pipeline template, whose params the route leaves as sent:
        they need not be `model.scad`'s. Otherwise, or with no schema to read,
        ``refusal`` as before."""
        given = normalize_inputs(sent, None)
        # The slow path: only a save whose params disagree with the job's gets here, and
        # the read can run openscad when the revision's schema is not cached yet.
        try:
            source, schema = await schema_of(
                job.slug,
                job.model_version,
                paths=state.paths,
                history=state.history,
                config=state.config,
                fetcher=CheckoutFetcher(state.libraries, state.installs, state.checkouts),
            )
        except (ApiError, OpenSCADError):
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, refusal) from None
        if await asyncio.to_thread(declares_pipeline, source.scad.parent, job.slug):
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, refusal)
        filled = {**given.data, "params": with_defaults(schema, given.params)}
        try:
            return normalize_inputs(filled, job.params).data
        except InputsDisagreeError:
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, refusal) from None

    async def create_check(request: dict[str, Any]) -> dict[str, Any]:
        require_model_exists(state.catalogue, request["slug"])
        await _done_with(request["slug"], request["job_id"], request["index"])
        return {}

    def _saved(output_id: str) -> OutputMeta | None:
        try:
            return state.outputs.get(output_id)
        except OutputNotFoundError:
            return None

    async def announce_and_file(meta: OutputMeta, model_3mf: Path | None) -> None:
        """``output.created``, then the output's filing into the native library. Ruling
        8: the save is the output; filing is logged, never a failure of the save. With
        no ``model_3mf`` (an attempt that answers an earlier one's save, #8473, or a
        re-save of a quote's ``output_id``), the 3MF is read from the output's blob, and
        only when no copy of the output is in the library at all (#8896): a copy the user
        moved out of the template folder counts, and stays where it is. So a quote's
        ``output_id`` saved again files nothing while any row names the output, moved
        or trashed; a retry of this operation's own save does the same (#8895). Both
        steps may run again: the event only tells open pages to read the outputs again,
        and `file_output` finds the copy an earlier run filed, wherever it is now."""
        emit(state.events, OutputEvent(kind="output.created", output_id=meta.id, slug=meta.slug))
        try:
            native = await components.get(PRINT_LIBRARY).serving_native()
            if native is None:
                return
            title = await asyncio.to_thread(
                template_title, state.paths.model_source(meta.slug).parent, meta.slug
            )
            if model_3mf is not None:
                await file_output(native, meta, model_3mf, title)
            elif not await asyncio.to_thread(native.rows.rows_for_output, meta.id):
                async with state.outputs.local_role(meta.id, "model") as path:
                    if path is not None:
                        await file_output(native, meta, path, title)
        except Exception:
            logger.exception("could not file a saved output in the library", extra={"id": meta.id})

    async def create_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        # The id this save claims: the caller's (a quote's, #5390), else the operation's.
        requested: str | None = request.get("output_id") or run_output_id(request)
        # An earlier attempt that saved the output and then failed (its worker stopped,
        # its answer lost) left it: that output is the answer (#8473). Read before the
        # job, whose files may have aged out since. What that attempt may not have done
        # after the save (the announcement, the filing) is done again.
        before = None if requested is None else await asyncio.to_thread(_saved, requested)
        if (
            before is not None
            and before.slug == request["slug"]
            and before.job_id == request["job_id"]
        ):
            await announce_and_file(before, None)
            copies = await state.uploads.for_outputs([before.id])
            found = await asyncio.to_thread(
                outputs_api.detail, state.outputs, before, copies[before.id]
            )
            answer: dict[str, Any] = found.model_dump(mode="json")
            return answer
        index: int = request["index"]
        job, chosen = await _done_with(request["slug"], request["job_id"], index)
        inputs: dict[str, Any] | None = None
        if request["inputs"] is not None:
            rendered = f"inputs.params are not the parameters job {job.id} rendered"
            # One pass: the shape checks, then the typed comparison with what the job
            # rendered (12.0 is not 12, True is not 1), which skips a job with no params.
            try:
                inputs = normalize_inputs(request["inputs"], job.params).data
            except InputsDisagreeError:
                inputs = await _with_job_defaults(job, request["inputs"], rendered)
            except InputsError as error:
                raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
            # A template's own pipeline read the job's whole inputs (§3.4), so the output
            # records exactly those (§8.4), not only matching params.
            own_pipeline = chosen is not None and chosen.record.pipeline_version != "default"
            if own_pipeline and inputs != job.inputs:
                raise ApiError(
                    status.HTTP_422_UNPROCESSABLE_CONTENT,
                    f"inputs are not the ones job {job.id} rendered",
                )
            # The job with no params: nothing was compared above, so compare here.
            if inputs["params"] != job.params:
                raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, rendered)
        result = chosen.result if chosen is not None else job.result
        assert result is not None  # `_done` refuses a job without one
        blobs = state.store.blobs
        # The copy reads the job's files, which on a remote store come through the
        # cache. Not in the check: a fetch may take longer than its budget.
        # #2755: the fetch (a download when this process has not got the piece) and the
        # write are the save's two long steps; each is its own span.
        with span("output.fetch_result", attributes={"scadbuddy.job_id": job.id}):
            await materialize_result(blobs, result)
        # A piece the store no longer has (aged out, or the store unreachable)
        # is not fetched, and the copy would fail with a server path in its message.
        files = (result.model_3mf, result.preview_glb)
        root = state.outputs.paths.root
        if not all(result_file(blobs, root, name).is_file() for name in files):
            raise _gone(job)
        files_dir = None
        if chosen is not None and chosen.files_key is not None:
            if not await blobs.fetch(chosen.files_key):
                # Before the save, so a refused save leaves no row and no blob.
                raise ApiError(
                    status.HTTP_409_CONFLICT,
                    "the job's extra files are no longer in the store; render again",
                )
            files_dir = blobs.dir_for(chosen.files_key) / "files"
        public_url = await asyncio.to_thread(state.settings_store.get, PUBLIC_URL)
        # Written into the saved 3MF, which a download then serves as it is (#2652). A
        # model.json made invalid since the render fails the save on purpose (#2868):
        # saved without them, the file would open in Bambu Studio missing the template's
        # settings and nothing would say so. ``answered_as_routes`` answers it as a 409.
        print_settings = await asyncio.to_thread(state.catalogue.print_settings, job.slug)
        # The Parts outlive the job that rendered them: Arrange reads them later (§7).
        # They are held before the write, so a failed hold leaves nothing saved to retry
        # over; inside the `try`, so a hold that fails part way is released too.
        # A quote's run names the id (`orders/quote.py` `operation_output_id`, #5390);
        # `POST /outputs`'s body cannot, so its run takes the operation's
        # (`run_output_id`, #8473). Either way the next attempt finds this output. Saved
        # under it only by the save that claims it: an overlapping attempt already
        # writing it has the claim, and this save gets an id of its own, so a failure
        # here never removes that output or releases its Parts.
        output_id = uuid.uuid4().hex
        claimed = False
        if requested is not None and await asyncio.to_thread(
            state.outputs.claim, job.slug, requested
        ):
            claimed = True
            output_id = requested
        manifest = chosen.manifest if chosen is not None else []
        # An arranged output has no template inputs to reopen; it records its sources (§7).
        arranged = job.kind == "arrange"
        sources = ArrangeInputs.model_validate(job.inputs).sources if arranged else []
        # The staged files stay until the filing below has read the 3MF.
        stack = AsyncExitStack()
        try:
            await asyncio.to_thread(hold_parts, state.refs, output_id, manifest)
            with span(
                "output.write",
                attributes={"scadbuddy.job_id": job.id, "scadbuddy.output_id": output_id},
            ):
                # #7256, #7257: staged on the spool, then the bytes in the blob store, then
                # the row.
                saving = state.outputs.saving(
                    job,
                    name=request["name"],
                    public_url=public_url,
                    inputs={} if arranged else inputs,
                    index=index,
                    files_dir=files_dir,
                    blobs_root=blobs.root,
                    arranged_from=sources,
                    output_id=output_id,
                    claimed=claimed,
                    print_settings=print_settings,
                    # #6371: only the storefront slice run names one; `POST /outputs`'s
                    # body cannot, so its outputs are the back office's.
                    source=request.get("source", BACK_OFFICE),
                )
                saved = await stack.enter_async_context(saving)
        except Exception as error:
            # Not on cancellation: the commit thread cannot be stopped and may still finish
            # the output, and an output written without its holds loses its Parts at the
            # next sweep. A cancel during the puts stops the save at once; the output has
            # no row, so the hold reaper releases its holds (#1007).
            try:
                await asyncio.to_thread(release_parts, state.refs, output_id)
            except psycopg.Error:
                logger.exception("could not release a failed save's Parts", extra={"id": output_id})
            if claimed:
                # The claim, so a later attempt can claim the id again (#7257). A release
                # that fails leaves the claim to the hold reaper's prune.
                try:
                    await asyncio.to_thread(state.outputs.rows.release_claim, output_id)
                except psycopg.Error:
                    logger.exception(
                        "could not release a failed save's claim", extra={"id": output_id}
                    )
            if isinstance(error, OSError):
                # Evicted or swept after the check above, or unreadable: the same answer,
                # not the copy's path. Only after the release, so this path leaks no holds.
                raise _gone(job) from None
            if isinstance(error, StoreFullError):
                # Ruling R2, as a render's snapshot put (`api/jobs.py`): the save's staged
                # files are gone (`OutputStore.saving`), and its Parts are released above.
                raise ApiError(
                    status.HTTP_507_INSUFFICIENT_STORAGE,
                    f"the blob store has no room for this output: {error}",
                ) from None
            raise
        async with stack:
            meta = saved.meta
            # The 3MF the save staged and put: the same bytes as its blob, so the blob is
            # not downloaded again (#7256, #7257).
            await announce_and_file(meta, saved.model_3mf)
        # A new output has no uploads yet: no read to make.
        # In a thread: the detail reads the blob index and the row.
        detail = await asyncio.to_thread(outputs_api.detail, state.outputs, meta, [])
        dumped: dict[str, Any] = detail.model_dump(mode="json")
        return dumped

    async def output_check(request: dict[str, Any]) -> dict[str, Any]:
        await asyncio.to_thread(require_output, state.outputs, request["output_id"])
        return {}

    async def open_runs(request: dict[str, Any]) -> list[str]:
        """The output's print runs still open, when its delete would trash native copies
        and slices one of them may still read (#4312 re-review I-a): ``delete_inbox_copies``
        on the native library."""
        if not request["delete_inbox_copies"]:
            return []
        if await components.get(PRINT_LIBRARY).serving_native() is None:
            return []
        return await open_runs_on_copies(
            state.uploads, state.print_runs.store, request["output_id"]
        )

    async def delete_check(request: dict[str, Any]) -> dict[str, Any]:
        """Before Bambuddy's inbox prelude, so a refusal deletes nothing. Returns the
        output's slug, which the run announces the delete with even when an earlier
        attempt deleted the output (#8473)."""
        meta = await asyncio.to_thread(require_output, state.outputs, request["output_id"])
        running = await open_runs(request)
        if running:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"print run {running[0]} of this output is still running, or has prints"
                " still to start, and its sliced files are in ScadBuddy's library: delete"
                " the output once the run has ended",
                run_id=running[0],
            )
        return {"slug": meta.slug}

    async def thumbnail_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        output_id = request["output_id"]
        try:
            png = await asyncio.to_thread(ClaimStore(state.paths.claims).get, request["png"])
        except LookupError:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                "this request's upload is no longer held; send it again",
            ) from None
        meta = await asyncio.to_thread(require_output, state.outputs, output_id)
        try:
            await state.outputs.put_thumbnail(output_id, png)
        except StoreFullError as error:
            # Ruling R2, as `create_run`: the blob goes first, so the refused put changed
            # neither the file nor the row.
            raise ApiError(
                status.HTTP_507_INSUFFICIENT_STORAGE,
                f"the blob store has no room for this thumbnail: {error}",
            ) from None
        # #4822: an open History page shows the old image, or "No preview", until told.
        emit(state.events, OutputEvent(kind="output.updated", output_id=meta.id, slug=meta.slug))
        return {}

    async def rename_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        meta = await asyncio.to_thread(state.outputs.rename, request["output_id"], request["name"])
        emit(state.events, OutputEvent(kind="output.updated", output_id=meta.id, slug=meta.slug))
        copies = await state.uploads.for_outputs([meta.id])
        detail = await asyncio.to_thread(outputs_api.detail, state.outputs, meta, copies[meta.id])
        dumped: dict[str, Any] = detail.model_dump(mode="json")
        return dumped

    async def delete_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        output_id = request["output_id"]
        meta = await asyncio.to_thread(_saved, output_id)
        if meta is None:
            # The check found the output, so a delete got there first: this operation's
            # earlier attempt, which then failed before its answer (#8473). The output is
            # gone, as asked. The steps after its delete run again (each forgets only
            # what is still there), and the answer is the delete's.
            await forget_deleted(output_id, checked.get("slug"))
            return {}
        # The inbox copies went first, on `bambuddy` (`output_inbox_delete`, #1060), unless
        # an API from before that started this delete with no prelude: then they go here.
        if (
            request["delete_inbox_copies"]
            and PRELUDE_REQUESTED not in request
            and await state.uploads.for_output(meta.id)
        ):
            settings = await asyncio.to_thread(state.settings_store.load)
            async with client_for(settings) as client:
                await remove_inbox_copies(client, state.uploads, meta, settings)
        # A native library's copies still `filed` go to its trash with the inbox copies they
        # stand for; whatever was moved stays, no longer naming the deleted output.
        native = await components.get(PRINT_LIBRARY).serving_native()
        if native is not None and request["delete_inbox_copies"]:
            await trash_filed(native, output_id)
            # Its native per-print copies and their slices too, the native run's inbox
            # copies: they name no output, so the upload rows forgotten below are all
            # that leads to them (#4312 review I1).
            # A run opened since the check keeps its slices: never trash what it may read.
            await trash_copies(
                native, state.uploads, output_id, keep_slices=bool(await open_runs(request))
            )
        await asyncio.to_thread(state.outputs.delete, output_id)
        await forget_deleted(output_id, meta.slug)
        return {}

    async def forget_deleted(output_id: str, slug: str | None) -> None:
        """What goes after the output's delete: its native rows, its records and its
        Parts, then the announcement (none when the check named no slug: a delete
        started before #8473). Each step forgets only what is still there, so the steps
        may run again."""
        native = await components.get(PRINT_LIBRARY).serving_native()
        if native is not None:
            await asyncio.to_thread(native.rows.forget_output, output_id)
        # After the files: a failed delete keeps the output, and so must keep its records.
        # Best effort once the files are gone, as for a deleted model: the output is. Each
        # on its own, so a failed upload cleanup cannot leave links serving its archives.
        try:
            await state.uploads.delete_outputs([output_id])
        except psycopg.Error:
            logger.exception(
                "could not forget a deleted output's Bambuddy uploads", extra={"id": output_id}
            )
        if state.outputs.prints is not None:
            try:
                await asyncio.to_thread(state.outputs.prints.delete, output_id)
            except psycopg.Error:
                logger.exception(
                    "could not forget a deleted output's last print", extra={"id": output_id}
                )
        try:
            await state.print_links.delete_outputs([output_id])
        except psycopg.Error:
            logger.exception(
                "could not forget a deleted output's print links", extra={"id": output_id}
            )
        # Its Parts go with it, or no sweep ever removes them (blob_refs, §7).
        try:
            await asyncio.to_thread(release_parts, state.refs, output_id)
        except psycopg.Error:
            logger.exception("could not release a deleted output's Parts", extra={"id": output_id})
        if slug is not None:
            emit(state.events, OutputEvent(kind="output.deleted", output_id=output_id, slug=slug))

    async def serving_native() -> NativeLibrary:
        """The native library, or the 409 when the Bambuddy one is in use."""
        native = await components.get(PRINT_LIBRARY).serving_native()
        if native is None:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                "ScadBuddy's own library is not the one in use",
                type_=NATIVE_LIBRARY_OFF_PROBLEM,
            )
        return native

    async def native_file_check(request: dict[str, Any]) -> dict[str, Any]:
        """The folder must be the native library's (404 otherwise), before anything is
        written; the file's name, as a Bambuddy project file's is (#317)."""
        native = await serving_native()
        meta = await asyncio.to_thread(require_output, state.outputs, request["output_id"])
        # Any live native folder: unlike Bambuddy's (`require_destination_folder`), the
        # native library has no inbox, project or external folders to leave out, and no
        # root setting (`library_folder_id` is Bambuddy's inbox), as `require_native_folder`
        # says for a print's destination.
        await native.folder(request["folder_id"])
        return {"stem": await output_stem(meta, state.outputs, state.catalogue)}

    async def native_file_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        """Generate's filing into a native folder (#4507): the output's 3MF uploaded there
        once, with no Bambuddy at all (`put_in_folder`). A copy of this output already in
        the folder is the answer, ``created: false``."""
        native = await serving_native()
        meta = await asyncio.to_thread(require_output, state.outputs, request["output_id"])
        folder_id: int = request["folder_id"]
        row, created = await put_saved_in_folder(
            native, state.outputs, meta, folder_id, checked["stem"]
        )
        # The destination picker's "last touched" order (#3651), best effort as on Bambuddy.
        try:
            await state.uploads.touch_destination("folder", folder_id)
        except psycopg.Error:
            logger.warning("could not touch the destination of %s", meta.id, exc_info=True)
        filed = ProjectFile(
            project_id=None,
            folder_id=folder_id,
            library_file_id=row.id,
            filename=row.name,
            created=created,
            bambuddy_url=None,
        )
        dumped: dict[str, Any] = filed.model_dump(mode="json")
        return dumped

    def kind(name: str, check: Any, run: Any, where: str, **extra: Any) -> OperationKind:
        return OperationKind(
            name,
            answered_as_routes(check),
            answered_as_routes(run),
            queue="library",
            where=where,
            **extra,
        )

    return [
        # #8473: the run saves under the operation's id (`run_output_id`), and an attempt
        # that finds the output an earlier one saved answers it.
        kind(
            "output_create",
            create_check,
            create_run,
            "the template's outputs",
            run_attempts=RUN_ATTEMPTS,
        ),
        # #8473: the staged key is the image's sha256 and the last write wins; a retry
        # repeats `output.updated`, which only tells open pages to read the output again.
        kind(
            "output_thumbnail",
            output_check,
            thumbnail_run,
            "the output",
            run_attempts=RUN_ATTEMPTS,
        ),
        kind("output_rename", output_check, rename_run, "the output"),
        # #8473: a copy of the output already in the folder is the answer
        # (`put_saved_in_folder`), so a retry uploads nothing twice.
        kind(
            "output_native_file",
            native_file_check,
            native_file_run,
            "ScadBuddy's library",
            run_attempts=RUN_ATTEMPTS,
        ),
        # #8473: an output an earlier attempt deleted is the answer (`delete_run`).
        kind(
            "output_delete",
            delete_check,
            delete_run,
            "the output and Bambuddy's inbox folder",
            prelude="output_inbox_delete",
            needs_prelude=lambda request: bool(request["delete_inbox_copies"]),
            run_attempts=RUN_ATTEMPTS,
        ),
    ]
