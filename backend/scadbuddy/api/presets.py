"""Per-template presets: named parameter sets to start a customization from."""

from __future__ import annotations

import asyncio
import logging
from typing import Annotated, Any

import psycopg
from fastapi import APIRouter, Path, Response, status
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from scadbuddy.api.attachment_files import AttachmentFiles
from scadbuddy.api.deps import (
    AppState,
    CatalogueDep,
    EventsDep,
    PresetsDep,
    SettingsStoreDep,
    SlugPath,
)
from scadbuddy.api.models import require_model_exists
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    IdempotencyKey,
    operation_answer,
    run_operation,
)
from scadbuddy.api.params import require_valid_presets
from scadbuddy.core.config import Config
from scadbuddy.core.events import EventBus, PresetsChanged, emit
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library.assets import AssetStore
from scadbuddy.library.deeplink import preset_path, preset_url
from scadbuddy.library.fonts import FontService
from scadbuddy.library.history import ModelHistory
from scadbuddy.library.libraries import CheckoutFetcher
from scadbuddy.library.presets import (
    MAX_PRESET_DESCRIPTION,
    MAX_PRESET_NAME,
    MAX_PRESET_TAG,
    MAX_PRESET_TAGS,
    TEMPLATE_ID_PREFIX,
    ParamPreset,
    ParamPresetCreate,
    ParamPresetDuplicate,
    ParamPresetUpdate,
    PresetExistsError,
    PresetNotFoundError,
    PresetStore,
    TooManyPresetsError,
)
from scadbuddy.library.settings_store import PUBLIC_URL
from scadbuddy.library.slugs import MAX_SLUG_LENGTH
from scadbuddy.operations.component import OperationsDep
from scadbuddy.render.inputs import InputsError, legacy_inputs
from scadbuddy.render.schema import ParamValue

logger = logging.getLogger(__name__)

router = APIRouter(tags=["presets"])

#: A saved preset's 32 hex digits, or ``template-`` plus a template preset's key.
PresetIdPath = Annotated[
    str, Path(pattern=rf"^[a-z0-9-]{{1,{len(TEMPLATE_ID_PREFIX) + MAX_SLUG_LENGTH}}}$")
]


async def _require_valid(
    slug: str,
    params: dict[str, ParamValue],
    *,
    paths: DataPaths,
    history: ModelHistory,
    config: Config,
    assets: AssetStore,
    fetcher: CheckoutFetcher,
    fonts: FontService,
    files: AttachmentFiles | None,
) -> dict[str, ParamValue]:
    """422 unless ``params`` would render the template as it is now -- the same check
    a render makes, so a preset saved here never fails the render it is applied to.
    The params to keep: with ``files``, an attachment id is an asset id in them."""
    [checked] = await require_valid_presets(
        slug,
        [params],
        paths=paths,
        history=history,
        config=config,
        assets=assets,
        fetcher=fetcher,
        fonts=fonts,
        files=files,
    )
    return checked


# #357: problems are shown as they are, so they are written for people: no template
# or preset ids, and no Python quoting. The ids stay in the problem's own fields.


def invalid_copy_detail(error: InputsError | ValidationError) -> str:
    """Every problem with a copy that failed validation, not only the first (#1274)."""
    if isinstance(error, ValidationError):
        return "; ".join(str(e["msg"]) for e in error.errors())
    return str(error)


def _taken(error: PresetExistsError) -> ApiError:
    """Names the preset that has the name, as it is spelled, not the spelling asked for."""
    (name,) = error.args
    return ApiError(
        status.HTTP_409_CONFLICT,
        f'A preset named "{error.existing}" already exists.',
        name=name,
        existing=error.existing,
    )


def _missing(preset_id: str) -> ApiError:
    return ApiError(
        status.HTTP_404_NOT_FOUND,
        "That preset no longer exists; it may have been deleted elsewhere.",
        preset_id=preset_id,
    )


def require_saved(presets: PresetStore, slug: str, preset_id: str) -> None:
    """403 for a preset the template ships; 404 for a `template-*` id it does not have."""
    if not preset_id.startswith(TEMPLATE_ID_PREFIX):
        return
    try:
        presets.find(slug, preset_id)
    except PresetNotFoundError:
        raise _missing(preset_id) from None
    raise ApiError(
        status.HTTP_403_FORBIDDEN,
        "This preset ships with the template and is read-only; duplicate it to change it.",
        preset_id=preset_id,
    )


def linked(presets: list[ParamPreset], slug: str, public_url: str | None) -> list[ParamPreset]:
    """``presets`` with their links (#1022): the app's path, and the absolute URL under
    ``public_url`` when one is set."""
    return [
        preset.model_copy(
            update={
                "path": preset_path(slug, preset.id),
                "url": preset_url(public_url, slug, preset.id),
            }
        )
        for preset in presets
    ]


async def _linked(preset: ParamPreset, slug: str, state: AppState) -> ParamPreset:
    public_url = await asyncio.to_thread(state.settings_store.get, PUBLIC_URL)
    return linked([preset], slug, public_url)[0]


def _changed(events: EventBus, slug: str) -> None:
    """Tells another tab, or the assistant's page, to read the presets again (#357)."""
    emit(events, PresetsChanged(slug=slug))


@router.get(
    "/models/{slug}/presets",
    response_model=list[ParamPreset],
    summary="A template's presets",
    description=(
        "The presets the template ships with (`origin: template`, read-only), then the "
        "ones saved on it (`origin: mine`). A preset holds only the values it sets: "
        "apply it over the template's defaults. A value for a parameter the template "
        "no longer has is kept here and is the client's to skip."
    ),
)
def list_presets(
    slug: SlugPath, catalogue: CatalogueDep, presets: PresetsDep, store: SettingsStoreDep
) -> list[ParamPreset]:
    require_model_exists(catalogue, slug)
    return linked(presets.presets(slug), slug, store.get(PUBLIC_URL))


@router.post(
    "/models/{slug}/presets",
    response_model=ParamPreset,
    status_code=status.HTTP_201_CREATED,
    summary="Save a preset",
    description=(
        "Saves a named set of parameter values on any template, built-in or mine. The "
        "values are checked as a render checks them (422 naming an unknown parameter "
        f"or a wrong type). Names are at most {MAX_PRESET_NAME} characters and unique "
        "per template, ignoring case (409). An optional `description` (short Markdown, "
        f"at most {MAX_PRESET_DESCRIPTION} characters) and `tags` (at most "
        f"{MAX_PRESET_TAGS}, each at most {MAX_PRESET_TAG} characters; trimmed, and "
        "each kept once ignoring case) describe it (422 past a limit)."
    ),
    responses=OPERATION_RESPONSES,
)
async def create_preset(
    slug: SlugPath,
    body: ParamPresetCreate,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ParamPreset | JSONResponse:
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["preset_create"],
        subject=slug,
        request={"slug": slug, "body": body.model_dump(mode="json")},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ParamPreset)


async def _validated(
    slug: str, params: dict[str, ParamValue], state: AppState, *, attachments: bool = True
) -> dict[str, ParamValue]:
    """The params to keep. With ``attachments``, a `file` value that names an entity
    attachment becomes an asset id first (`api/attachment_files.py`)."""
    return await _require_valid(
        slug,
        params,
        paths=state.paths,
        history=state.history,
        config=state.config,
        assets=state.assets,
        fetcher=CheckoutFetcher(state.libraries, state.installs, state.checkouts),
        fonts=state.fonts,
        files=AttachmentFiles(state) if attachments else None,
    )


def _with_params[B: (ParamPresetCreate, ParamPresetUpdate)](
    body: B, params: dict[str, ParamValue]
) -> B:
    """``body`` with ``params`` as its values, in its inputs too."""
    if params == body.params:
        return body
    update: dict[str, Any] = {"params": params}
    if body.inputs is not None and "params" in body.inputs:
        update["inputs"] = {**body.inputs, "params": params}
    return body.model_copy(update=update)


async def create_run(slug: str, body: ParamPresetCreate, state: AppState) -> ParamPreset:
    """The ``preset_create`` operation's run (#1054)."""
    body = _with_params(body, await _validated(slug, body.params, state))
    try:
        created = await asyncio.to_thread(state.presets.create, slug, body)
    except PresetExistsError as error:
        raise _taken(error) from None
    except TooManyPresetsError as error:
        raise ApiError(status.HTTP_409_CONFLICT, str(error)) from None
    _changed(state.events, slug)
    return await _linked(created, slug, state)


@router.post(
    "/models/{slug}/presets/{preset_id}/duplicate",
    response_model=ParamPreset,
    status_code=status.HTTP_201_CREATED,
    summary="Duplicate a preset",
    description=(
        "Copies any preset of the template, shipped or saved, to a new saved preset "
        "under `name`, with the original's values: the way to change a shipped preset, "
        "which is read-only. The values are checked as a save checks them (422), so a "
        "shipped preset naming a parameter the template has since dropped cannot be "
        "copied as it is. Names are unique per template, ignoring case (409)."
    ),
    responses=OPERATION_RESPONSES,
)
async def duplicate_preset(
    slug: SlugPath,
    preset_id: PresetIdPath,
    body: ParamPresetDuplicate,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ParamPreset | JSONResponse:
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["preset_duplicate"],
        subject=slug,
        request={"slug": slug, "preset_id": preset_id, "body": body.model_dump(mode="json")},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ParamPreset)


async def duplicate_run(
    slug: str, preset_id: str, body: ParamPresetDuplicate, state: AppState
) -> ParamPreset:
    """The ``preset_duplicate`` operation's run (#1054)."""
    try:
        source = await asyncio.to_thread(state.presets.find, slug, preset_id)
    except PresetNotFoundError:
        raise _missing(preset_id) from None
    # A kept preset holds asset ids only: it names no attachment to turn into one.
    await _validated(slug, source.params, state, attachments=False)
    # The original's details come along too (#327): only the name is the copy's own.
    # Every write path checks inputs before storing them, so this should not fail; a
    # stored value that slipped past those checks is a 422 here, never a 500.
    try:
        copy = ParamPresetCreate(
            name=body.name,
            inputs=source.inputs or legacy_inputs(source.params),
            description=source.description,
            tags=source.tags,
        )
    except (InputsError, ValidationError) as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, invalid_copy_detail(error)) from None
    try:
        created = await asyncio.to_thread(state.presets.create, slug, copy)
    except PresetExistsError as error:
        raise _taken(error) from None
    except TooManyPresetsError as error:
        raise ApiError(status.HTTP_409_CONFLICT, str(error)) from None
    _changed(state.events, slug)
    return await _linked(created, slug, state)


@router.patch(
    "/models/{slug}/presets/{preset_id}",
    response_model=ParamPreset,
    summary="Change a preset's name, values or details",
    description=(
        "Each field given replaces the old one whole: `params` its values, "
        "`description` and `tags` its details (an empty string or list clears them). "
        "A template's own presets are read-only (403)."
    ),
    responses=OPERATION_RESPONSES,
)
async def update_preset(
    slug: SlugPath,
    preset_id: PresetIdPath,
    body: ParamPresetUpdate,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ParamPreset | JSONResponse:
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["preset_update"],
        subject=slug,
        # Only the fields given: a field left out is kept, and None is never a value.
        request={
            "slug": slug,
            "preset_id": preset_id,
            "body": body.model_dump(mode="json", exclude_none=True),
        },
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ParamPreset)


async def update_run(
    slug: str, preset_id: str, body: ParamPresetUpdate, state: AppState
) -> ParamPreset:
    """The ``preset_update`` operation's run (#1054); without ``params`` nothing is
    validated against the template, as before."""
    if body.params is not None:
        body = _with_params(body, await _validated(slug, body.params, state))
    try:
        updated = await asyncio.to_thread(state.presets.update, slug, preset_id, body)
    except InputsError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    except PresetNotFoundError:
        raise _missing(preset_id) from None
    except PresetExistsError as error:
        raise _taken(error) from None
    _changed(state.events, slug)
    return await _linked(updated, slug, state)


@router.delete(
    "/models/{slug}/presets/{preset_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a preset",
    description="A template's own presets are read-only (403).",
)
def delete_preset(
    slug: SlugPath,
    preset_id: PresetIdPath,
    catalogue: CatalogueDep,
    presets: PresetsDep,
    events: EventsDep,
    store: SettingsStoreDep,
) -> Response:
    require_model_exists(catalogue, slug)
    require_saved(presets, slug, preset_id)
    try:
        presets.delete(slug, preset_id)
    except PresetNotFoundError:
        raise _missing(preset_id) from None
    # What it was filed into goes with it (#1660), or Settings keeps listing its id.
    # Best effort, like a deleted model's cleanup: the preset is gone, so a failure
    # here must not answer 500 for a delete that happened (a retry would then 404).
    # Settings prunes an entry left behind the next time it reads them.
    try:
        store.forget_model_projects(slug, preset_id)
    except psycopg.Error:
        logger.exception(
            "could not forget a deleted preset's project", extra={"slug": slug, "id": preset_id}
        )
    _changed(events, slug)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
