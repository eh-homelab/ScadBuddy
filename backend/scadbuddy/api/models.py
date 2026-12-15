from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import unicodedata
from collections.abc import Callable, Sequence
from dataclasses import replace
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Annotated, Any, Literal, Protocol
from urllib.parse import urlsplit

import psycopg
from fastapi import (
    APIRouter,
    FastAPI,
    File,
    Form,
    Header,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, ValidationError, model_validator

from scadbuddy.api.attachment_files import AttachmentFiles
from scadbuddy.api.deps import (
    IMPORT_CONCURRENCY,
    AppState,
    CatalogueDep,
    ChecksDep,
    ConfigDep,
    FetcherDep,
    HistoryDep,
    ImportPermits,
    ImportsDep,
    LibrariesDep,
    PathsDep,
    Permits,
    SlugPath,
)
from scadbuddy.api.library_pins import pin_fixer, require_library_names, with_pin_fixes
from scadbuddy.api.limits import MAX_TEXT_BODY_BYTES, ClientGoneError, unless_the_client_leaves
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    Claimed,
    IdempotencyKey,
    operation_answer,
    recorded,
    run_operation,
)
from scadbuddy.api.params import require_valid_presets
from scadbuddy.core.config import Config
from scadbuddy.core.events import EventBus, ModelEvent, SourceChanged, emit
from scadbuddy.core.paths import DataPaths, is_builtin
from scadbuddy.core.problems import ApiError, problem_response
from scadbuddy.library.assets import with_samples
from scadbuddy.library.catalogue import (
    MAX_DESCRIPTION_CHARS,
    MAX_TAG_CHARS,
    MAX_TAGS,
    Catalogue,
    Description,
    InvalidModelMetaError,
    ModelExistsError,
    ModelMeta,
    ModelNameTakenError,
    ModelNotFoundError,
    ModelPatch,
    ModelRecord,
    SidecarNotFoundError,
    StaleVersionError,
    Tags,
    meta_from_raw,
)
from scadbuddy.library.history import (
    COMMIT_ID_PATTERN,
    MAX_SUBJECT,
    GitError,
    GitUnavailableError,
)
from scadbuddy.library.includes import PinFixer, missing_target
from scadbuddy.library.libraries import (
    NAME_PATTERN,
    CheckoutFetcher,
    LibraryDeclarationError,
    LibraryStore,
    ModelLibrary,
    model_search_path,
    parse_declaration,
    resolve_search_path,
    search_path,
)
from scadbuddy.library.outputs import OutputStore, release_parts
from scadbuddy.library.patch import (
    MAX_EDITS,
    PatchError,
    SearchReplace,
    apply_edits,
    apply_unified_diff,
)
from scadbuddy.library.presets import PresetExistsError, with_keys
from scadbuddy.library.scad import (
    CheckedSource,
    NotOpenSCADError,
    SourceCheck,
    check_source,
    decode_source,
    inspect_source,
    parse_diagnostics,
)
from scadbuddy.library.slugs import (
    MAX_MODEL_ID_LENGTH,
    MODEL_ID_PATTERN,
    InvalidSlugError,
    slug_from_filename,
    slugify,
)
from scadbuddy.library.upstream import (
    InvalidMergeBaseError,
    NoUpstreamError,
    has_conflict_markers,
)
from scadbuddy.library.url_import import (
    IMPORT_TIMEOUT,
    RESOLVE_TIMEOUT,
    ImportRefusedError,
    ResolverBusyError,
    fetch_model,
    parse_import_url,
    resolver_busy,
    shown_url,
)
from scadbuddy.operations.claims import ClaimStore, Held
from scadbuddy.operations.component import OperationCommands, OperationsDep
from scadbuddy.operations.store import Operation
from scadbuddy.print_library.component import PRINT_LIBRARY
from scadbuddy.print_library.copies import (
    open_runs_on_copies,
    open_runs_on_outputs_copies,
    trash_copies,
)
from scadbuddy.print_library.filing import trash_filed
from scadbuddy.render.diagnostics import Diagnostic
from scadbuddy.render.jobs import resolve_source
from scadbuddy.render.runner import OpenSCADError, cached_schema
from scadbuddy.render.schema import CustomizerSchema, store_cached_schema
from scadbuddy.render.submit import RenderService

logger = logging.getLogger(__name__)

router = APIRouter(tags=["models"])

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

#: The largest thumbnail a model takes (#179). Every set is a commit in the models
#: repository, which keeps each one for good, so this is what stops that history
#: growing without bound -- the multipart cap (32 MiB) alone would not. 10 MiB leaves
#: room for a high-fidelity image of the user's own: on a self-hosted volume, space
#: and bandwidth are not the constraint, only an unbounded history is. (The bundled
#: thumbnails are 30 KB at most, and a plate image this server renders is 512x512.)
MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024


def _mib(size: int) -> str:
    """``size`` bytes in MiB, for a message: `2 MiB`, `1.5 MiB`."""
    return f"{size / (1024 * 1024):g} MiB"


#: The thumbnail limit as people read it, derived so no message can drift from it.
MAX_THUMBNAIL_SIZE = _mib(MAX_THUMBNAIL_BYTES)

#: The cap on a multipart create's `meta` part, the model's model.json. It is small
#: metadata -- name, description, tags, libraries, attribution -- and the largest
#: bundled one is about 1 KiB, so 64 KiB leaves room for a long description while
#: refusing a part large enough to make decoding and parsing it cost real time.
MAX_META_BYTES = 64 * 1024


def _kib(size: int) -> str:
    """``size`` bytes in KiB, for a message: `64 KiB`."""
    return f"{size / 1024:g} KiB"


#: The model.json limit as people read it, derived like the thumbnail's.
MAX_META_SIZE = _kib(MAX_META_BYTES)

#: What the multipart branch will read a body from. `text/*` at large is NOT accepted:
#: the route documents `text/plain`, and silently treating `text/html` as OpenSCAD
#: source is a wider contract than anything here promises.
FORM_CONTENT_TYPES = frozenset({"multipart/form-data", "application/x-www-form-urlencoded"})

#: The longest source any of the paste routes will look at. A check spends the one
#: `SCADBUDDY_CHECK_CONCURRENCY` permit for as long as OpenSCAD takes to read what it
#: is given, so an unbounded body is a way to hold that permit against everyone else.
#: 1M characters is far past anything hand-written or generated for this tool, so the
#: cap only ever refuses something that was not going to be a model.
MAX_SOURCE_CHARS = 1_000_000


def require_model(catalogue: Catalogue, slug: str) -> ModelRecord:
    try:
        return catalogue.record(slug)
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None


def require_model_exists(catalogue: Catalogue, slug: str) -> None:
    """Existence without building a record -- which costs a `git log` for the
    model's revision. The render path runs on every debounced keystroke and only
    needs the 404."""
    if not catalogue.exists(slug):
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}")


def require_mine(slug: str) -> None:
    """A built-in is the image's, and only the boot sync writes it (#155)."""
    if is_builtin(slug):
        raise ApiError(
            status.HTTP_403_FORBIDDEN, f"{slug!r} is a built-in template and is read-only"
        )


#: What a hand-parsed client JSON can raise. `RecursionError` too: `json.loads`
#: recurses per level of nesting, so `[` * 100000 is a stack overflow rather than
#: a decode error -- a bare 500 unless it is caught like any other bad JSON.
_BAD_JSON = (UnicodeDecodeError, ValueError, RecursionError)


def _client_json(text: str | bytes, refusal: str) -> Any:
    """JSON a client sent in a form field or part, or a 422 saying ``refusal``.

    `ValueError` covers `json.JSONDecodeError`, which subclasses it.
    """
    try:
        return json.loads(text)
    except _BAD_JSON:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, refusal) from None


def _parse_tags(raw: str | None) -> list[str] | None:
    """Tags arrive as a JSON array or a comma-separated list, whichever the form sends.

    None when the field is missing or blank, so it falls through to the model.json
    (#179); an explicit `[]` is still an empty list.
    """
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    if text.startswith("["):
        decoded = _client_json(text, "tags is not valid JSON")
        if not isinstance(decoded, list):
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "tags must be a list")
        parsed = [str(tag) for tag in decoded]
    else:
        parsed = [tag.strip() for tag in text.split(",") if tag.strip()]
    # The caps `PastedSource` and `ModelPatch` hold them to (review #1126 1.4).
    if len(parsed) > MAX_TAGS or any(len(tag) > MAX_TAG_CHARS for tag in parsed):
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"tags may be at most {MAX_TAGS}, each at most {MAX_TAG_CHARS} characters",
        )
    return parsed


#: Paging a list route in the backend (#843): `limit` and `after` (the key of the last
#: item of the page before) pick a window of the route's own order, and only that
#: window is built. Without either the route answers the whole list, as before. The
#: whole list's length is in `X-Total-Count`. An `after` that is no longer listed is a
#: 409: the item went away, and guessing where it stood could skip or repeat items.
MAX_PAGE_LIMIT = 500
TOTAL_COUNT_HEADER = "X-Total-Count"
PageLimit = Annotated[
    int | None,
    Query(ge=1, le=MAX_PAGE_LIMIT, description="At most this many items; all when omitted"),
]
PageAfter = Annotated[
    str | None,
    Query(
        min_length=1,
        max_length=256,
        description="Start after the item with this key (the last key of the page before)",
    ),
]
PAGED_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {
        "headers": {
            TOTAL_COUNT_HEADER: {
                "description": "How many items the whole list holds",
                "schema": {"type": "integer"},
            }
        }
    },
    409: {"description": "`after` names an item that is no longer listed"},
}


def page_window(keys: list[str], after: str | None, limit: int | None, what: str) -> slice:
    """The slice of a listing whose keys are ``keys`` that `limit`/`after` ask for."""
    start = 0
    if after is not None:
        try:
            start = keys.index(after) + 1
        except ValueError:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"no {what} {after!r} is listed any more to page after; list again without `after`",
            ) from None
    return slice(start, None if limit is None else start + limit)


#: The Models page's search, filters and sort (#2290), run here so the page can page.
#: Matching folds case and accents, as the page's own `fold` did: "Crème" finds "creme".
CatalogueOrigin = Literal["builtin", "mine"]
CatalogueSort = Literal["updated", "name"]
SearchWords = Annotated[
    str | None,
    Query(
        max_length=256,
        description="Search words; each must appear in the name, the description or a tag",
    ),
]
#: How many `tag`s, and how long each, the route takes: bounds on the request only.
#: Past a model's own caps (`MAX_TAGS` distinct tags as folded, `MAX_TAG_CHARS` each) no
#: model can match, and the answer is empty rather than 422 (#5305 review): a browser
#: cannot fold as `fold` does, so it sends the tags as typed and leaves that to here.
MAX_TAG_FILTERS = 4 * MAX_TAGS
MAX_TAG_FILTER_CHARS = 4 * MAX_TAG_CHARS
TagFilter = Annotated[
    list[Annotated[str, Field(min_length=1, max_length=MAX_TAG_FILTER_CHARS)]] | None,
    Query(max_length=MAX_TAG_FILTERS, description="Only models carrying every one of these tags"),
]
OriginFilter = Annotated[CatalogueOrigin | None, Query(description="Only built-ins, or mine")]
SortOrder = Annotated[
    CatalogueSort | None,
    Query(description="`updated`: newest first; `name`. The catalogue's own order when omitted"),
]


def fold(text: str) -> str:
    """``text`` without case or accents, for matching."""
    decomposed = unicodedata.normalize("NFD", text)
    return "".join(c for c in decomposed if not unicodedata.combining(c)).casefold()


class Selectable(Protocol):
    """What the search and filters read of a model: a `ModelRecord`, or a
    `ModelSummary` (#7317 Task 8)."""

    @property
    def slug(self) -> str: ...
    @property
    def origin(self) -> str: ...
    @property
    def name(self) -> str: ...
    @property
    def description(self) -> str: ...
    @property
    def tags(self) -> list[str]: ...


def _selects(
    record: Selectable, words: list[str], tags: list[str], origin: CatalogueOrigin | None
) -> bool:
    if origin is not None and record.origin != origin:
        return False
    own = {fold(tag) for tag in record.tags}
    if not all(tag in own for tag in tags):
        return False
    text = fold("\n".join([record.name, record.description, *record.tags]))
    return all(word in text for word in words)


def select_models[T: Selectable](
    records: list[T],
    q: str | None,
    tags: list[str] | None,
    origin: CatalogueOrigin | None,
) -> list[T]:
    """The records the search and filters select, in the catalogue's order."""
    words = fold(q or "").split()
    wanted = [fold(tag) for tag in tags or []]
    return [record for record in records if _selects(record, words, wanted, origin)]


def sort_models(records: list[ModelRecord], sort: CatalogueSort | None) -> list[ModelRecord]:
    if sort == "name":
        return sorted(records, key=lambda record: fold(record.name))
    if sort == "updated":
        return sorted(
            records, key=lambda record: (-record.updated_at.timestamp(), fold(record.name))
        )
    return records


@router.get(
    "/models",
    response_model=list[ModelRecord],
    summary="List models",
    responses=PAGED_RESPONSES,
)
def list_models(
    catalogue: CatalogueDep,
    response: Response,
    limit: PageLimit = None,
    after: PageAfter = None,
    q: SearchWords = None,
    tag: TagFilter = None,
    origin: OriginFilter = None,
    sort: SortOrder = None,
) -> list[ModelRecord]:
    """Mine, then the built-ins. `X-Total-Count` counts every template, one whose
    ``model.json`` cannot be read (and so is left out of the list) too.

    A page holds `limit` records whenever the list goes on past it: a model left out
    of a window does not shorten the page, because the agent reads a short page as
    the end of the list and would never list the models after it.

    With `q`, `tag`, `origin` or `sort` (#2290) every record is read, selected and
    sorted, and the page is a window of that order; `X-Total-Count` is then how many
    the filters select."""
    if q is None and not tag and origin is None and sort is None:
        return _catalogue_page(catalogue, response, limit, after)
    selected = sort_models(select_models(catalogue.list_models(), q, tag, origin), sort)
    response.headers[TOTAL_COUNT_HEADER] = str(len(selected))
    return selected[page_window([record.slug for record in selected], after, limit, "model")]


def _catalogue_page(
    catalogue: Catalogue, response: Response, limit: int | None, after: str | None
) -> list[ModelRecord]:
    slugs = catalogue.slugs()
    response.headers[TOTAL_COUNT_HEADER] = str(len(slugs))
    if limit is None and after is None:
        return catalogue.list_models(slugs)
    window = page_window(slugs, after, limit, "model")
    if limit is None:
        return catalogue.list_models(slugs[window])
    records: list[ModelRecord] = []
    start = window.start
    while len(records) < limit and start < len(slugs):
        chunk = slugs[start : start + limit - len(records)]
        records.extend(catalogue.list_models(chunk))
        start += len(chunk)
    return records


class TagCount(BaseModel):
    tag: str
    count: int = Field(description="How many of the selected models carry it")


class ModelFacets(BaseModel):
    """What the Models page's filters show beside a page of the list (#2290)."""

    total: int = Field(
        description="Every listed model, whatever the filters. Only models whose "
        "`model.json` can be read: unlike an unfiltered `GET /models`'s `X-Total-Count`, "
        "which counts every template"
    )
    matched: int = Field(description="How many models the search and filters select")
    tags: list[TagCount] = Field(
        description="Each tag of the selected models, most used first, then by name; "
        "a wanted tag none of them carry is listed at 0"
    )


def tag_counts(records: list[ModelRecord], wanted: list[str]) -> list[TagCount]:
    """Tags counted folded, each spelled as the first record that carries it spells it."""
    spelling: dict[str, str] = {}
    counts: dict[str, int] = {}
    for record in records:
        for tag in record.tags:
            spelling.setdefault(fold(tag), tag)
        for key in {fold(tag) for tag in record.tags}:
            counts[key] = counts.get(key, 0) + 1
    for tag in wanted:
        spelling.setdefault(fold(tag), tag)
        counts.setdefault(fold(tag), 0)
    rows = [TagCount(tag=spelling[key], count=count) for key, count in counts.items()]
    return sorted(rows, key=lambda row: (-row.count, fold(row.tag)))


@router.get("/model-facets", response_model=ModelFacets, summary="Model list facets")
def model_facets(
    catalogue: CatalogueDep,
    q: SearchWords = None,
    tag: TagFilter = None,
    origin: OriginFilter = None,
) -> ModelFacets:
    """How many models the search and filters of `GET /models` select, of how many,
    and the tags of the selected ones with their counts (#2290), so a page of the list
    can show the filters the whole list would."""
    records = catalogue.list_models()
    selected = select_models(records, q, tag, origin)
    return ModelFacets(
        total=len(records), matched=len(selected), tags=tag_counts(selected, tag or [])
    )


class TemplateCopyStatus(BaseModel):
    """The last run of the copy of the templates' files to rows (#7317): at an API start,
    or in a housekeeping sweep (`library/template_copy.py` `copy_templates`)."""

    started_at: datetime
    #: ``None`` while the run goes on, when it stopped before its end, or when it is
    #: ``incomplete``.
    finished_at: datetime | None
    #: The run walked to its end but may have missed templates (a listing, a stat or a
    #: batch's read failed, git failed in a batch or in the walk of the history,
    #: ``models/`` was missing, or the walk saw no template while rows exist). It
    #: dropped no row; the next run tries again.
    incomplete: bool
    added: int
    refreshed: int
    dropped: int
    #: ``{template_id, error}`` for each template the run walked whose row has a
    #: ``meta_error``: its ``model.json`` is not JSON, cannot be stored, or does not
    #: validate.
    unreadable: list[dict[str, str]]


@router.get(
    "/model-records/copy-status",
    response_model=TemplateCopyStatus,
    summary="The last copy of the templates' files to rows",
)
async def template_copy_status(catalogue: CatalogueDep) -> TemplateCopyStatus:
    """The last run of the copy of the templates' files to rows (#7317), at an API start
    or in a housekeeping sweep: when it started and finished, what it added, refreshed and
    dropped, and each walked template whose row has a ``meta_error`` (its ``model.json``
    is not JSON, cannot be stored, or does not validate). 404 before any run."""
    refresh = catalogue.refresh
    last = None if refresh is None else await asyncio.to_thread(refresh.rows.last_run)
    if last is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "no copy of the templates to rows has run")
    return TemplateCopyStatus.model_validate(last)


class PastedSource(BaseModel):
    """A model pasted as source rather than uploaded as a file."""

    name: str = Field(description="Display name; its slug is derived from it")
    source: str = Field(max_length=MAX_SOURCE_CHARS, description="The OpenSCAD source")
    description: Description = ""
    tags: Tags = Field(default_factory=list)
    force: bool = Field(default=False, description="Save even when the parse check fails")
    libraries: list[Annotated[str, Field(pattern=NAME_PATTERN)]] = Field(
        default_factory=list,
        description="Curated libraries to pin at the catalogue's ref, in the model's first "
        "revision and before the parse check",
    )


class SourceUpdate(BaseModel):
    source: str = Field(max_length=MAX_SOURCE_CHARS, description="The replacement OpenSCAD source")
    force: bool = Field(default=False, description="Save even when the parse check fails")
    # What the revision is called in the history. Flattened to one printable line
    # before it reaches git -- see `history.subject_line`.
    message: str | None = Field(
        default=None,
        max_length=MAX_SUBJECT,
        description="What the revision is called in the history; a default when omitted",
    )
    base: str | None = Field(
        default=None,
        pattern=COMMIT_ID_PATTERN,
        description=(
            "The revision this replacement was made from (the model's `version` when its "
            "source was read). When given and the model has moved on since, 409 with the "
            "`current` revision, writing nothing"
        ),
    )


class SourcePatch(BaseModel):
    """`POST /models/{slug}/source/patch` (#252): a unified diff or search/replace edits
    against the revision named by `base`."""

    base: str = Field(
        pattern=COMMIT_ID_PATTERN,
        description=(
            "The revision the patch was made against: the model's `version` when its "
            "source was read. 409 with the `current` revision when the model has moved on"
        ),
    )
    patch: str | None = Field(
        default=None,
        max_length=MAX_SOURCE_CHARS,
        description="A unified diff of the model's source (`git diff` or `diff -u` output)",
    )
    edits: list[SearchReplace] | None = Field(
        default=None,
        max_length=MAX_EDITS,
        description="Search/replace edits, applied in order; each search must occur once",
    )
    message: str | None = Field(
        default=None,
        max_length=MAX_SUBJECT,
        description="What the revision is called in the history; a default when omitted",
    )
    force: bool = Field(default=False, description="Save even when the parse check fails")

    @model_validator(mode="after")
    def _one_kind(self) -> SourcePatch:
        if (self.patch is None) == (self.edits is None):
            raise ValueError("give exactly one of `patch` and `edits`")
        return self


class ReadmeUpdate(BaseModel):
    content: str = Field(max_length=MAX_SOURCE_CHARS, description="The README, as Markdown text")
    message: str | None = Field(
        default=None,
        max_length=MAX_SUBJECT,
        description="What the revision is called in the history; a default when omitted",
    )
    base: str | None = Field(
        default=None,
        pattern=COMMIT_ID_PATTERN,
        description=(
            "The model's revision this README was made from (its `version` when it was "
            "read). When given and the model has moved on since, 409 with the `current` "
            "revision, writing nothing (#1067)"
        ),
    )


class CheckRequest(BaseModel):
    source: str = Field(
        max_length=MAX_SOURCE_CHARS, description="The OpenSCAD source to parse-check"
    )
    slug: str | None = Field(
        default=None,
        pattern=MODEL_ID_PATTERN,
        max_length=MAX_MODEL_ID_LENGTH,
        description=(
            "An existing model whose directory the source is checked against, so its "
            "`include`/`use` of sibling files resolve as they will on render"
        ),
    )


def _malformed_body(error: Exception) -> ApiError:
    """What FastAPI would have produced had this body gone through a typed parameter.

    The three content types share one route, so the JSON body is parsed by hand — which
    also opts out of `RequestValidationError`, and with it the 422 problem document
    every other body on this API answers with. This puts that back.
    """
    if isinstance(error, ValidationError):
        return ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "the request did not match the expected shape",
            errors=[
                {"loc": ["body", *(str(part) for part in detail["loc"])], "msg": detail["msg"]}
                for detail in error.errors()
            ],
        )
    return ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "the request body is not valid JSON")


def _rejected(error: NotOpenSCADError, check: SourceCheck | None = None) -> ApiError:
    return ApiError(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        str(error),
        log_tail=error.log_tail,
        diagnostics=[d.model_dump() for d in check.diagnostics] if check else [],
        # Round-tripped so a refusal reads the same as the live check did: a timeout
        # says the source may be slow, not that its syntax is wrong.
        timed_out=check.timed_out if check else False,
    )


def _refuse_binary(source: str) -> None:
    if "\x00" in source:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "the source contains a NUL byte, so it is binary, not OpenSCAD text",
        )


def _require_new(catalogue: Catalogue, slug: str) -> None:
    """A 409 when ``slug`` is taken. Checked by `_create`, and by a create that names
    libraries before it clones them (#436): a create bound to fail spends no clone."""
    if catalogue.exists(slug):
        raise ApiError(status.HTTP_409_CONFLICT, f"a model named {slug!r} already exists")


async def _guard_source(
    source: str,
    *,
    config: Config,
    force: bool,
    limit: Permits,
    context: Path | None = None,
    fixer: Callable[[], PinFixer] | None = None,
) -> CheckedSource | None:
    """Parse-check the source, unless the caller insisted on saving it regardless.

    Returns what the check derived, so the caller can store the schema instead of
    running OpenSCAD a second time to rebuild it.

    A NUL is refused first, and `force` does not bypass it: the multipart branch's
    `decode_source` already rejects binary, and pasted text must not be the way a
    binary blob gets into the models repository, where it breaks the diff route.
    """
    _refuse_binary(source)
    if force:
        return None
    checked = await inspect_source(source, config=config, limit=limit, context=context)
    if not checked.check.ok:
        why = (
            "the parse check timed out"
            if checked.check.timed_out
            else "OpenSCAD could not parse the source"
        )
        check = checked.check
        if fixer is not None and check.diagnostics:
            # A missing library file says which library to pin (#8638).
            check = check.model_copy(
                update={
                    "diagnostics": await asyncio.to_thread(
                        with_pin_fixes, check.diagnostics, missing_of, fixer
                    )
                }
            )
        raise _rejected(NotOpenSCADError(why, check.log_tail), check)
    return checked


def missing_of(diagnostic: Diagnostic) -> str | None:
    """The file an OpenSCAD diagnostic says is missing, for its pin fix (#8638)."""
    return missing_target(diagnostic.message)


@router.post(
    "/models",
    response_model=ModelRecord,
    status_code=status.HTTP_201_CREATED,
    responses=OPERATION_RESPONSES,
    summary="Add a model",
    description=(
        "Three request bodies, one code path. `multipart/form-data` uploads a `.scad` "
        "file (plus an optional thumbnail, README and `model.json`, the layout of a "
        "bundled model's directory); `application/json` posts "
        "`{name, source}` pasted straight in; `text/plain` posts the bare source and "
        "takes its name from the `X-Model-Name` header. All three derive the slug, "
        "parse-check the source and build the customizer schema identically. The JSON "
        "and multipart bodies may name curated `libraries`: each is pinned at the "
        "catalogue's ref, as `PUT /models/{slug}/libraries/{name}` would, recorded in "
        "the model's first revision and on the parse check's library path."
    ),
    openapi_extra={
        "requestBody": {
            "content": {
                # Named in `components` by `create_app`, so the client gets a type for it.
                "application/json": {"schema": {"$ref": "#/components/schemas/PastedSource"}},
                "text/plain": {"schema": {"type": "string"}},
            }
        }
    },
)
async def create_model(
    request: Request,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    catalogue: CatalogueDep,
    file: Annotated[
        UploadFile | None,
        File(description=f"The .scad source, at most {MAX_SOURCE_CHARS:,} characters"),
    ] = None,
    thumbnail: Annotated[
        UploadFile | None, File(description=f"Optional PNG, at most {MAX_THUMBNAIL_SIZE}")
    ] = None,
    readme: Annotated[UploadFile | None, File(description="Optional README.md")] = None,
    meta: Annotated[
        UploadFile | None,
        File(
            description=(
                f"Optional model.json, at most {MAX_META_SIZE}. A non-blank name, "
                "description or tags form field wins over it; a missing or blank one "
                "falls through to it"
            )
        ),
    ] = None,
    name: Annotated[str | None, Form()] = None,
    description: Annotated[str | None, Form(max_length=MAX_DESCRIPTION_CHARS)] = None,
    tags: Annotated[str | None, Form(description="JSON array or comma-separated")] = None,
    library_names: Annotated[
        list[str] | None,
        Form(
            alias="libraries",
            description="Curated libraries to pin at the catalogue's ref, one per field; "
            "a pin the model.json carries wins",
        ),
    ] = None,
    model_name: Annotated[
        str | None, Header(alias="X-Model-Name", description="Name for a text/plain paste")
    ] = None,
    force: Annotated[bool, Query(description="Save even when the parse check fails")] = False,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    create = partial(_create_command, ops, response, paths, catalogue, idempotency_key)
    content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()

    if content_type == "application/json":
        try:
            pasted = PastedSource.model_validate(await request.json())
        except ValidationError as error:
            details = error.errors()
            bad_names = [
                str(detail["input"])
                for detail in details
                if detail["loc"][:1] == ("libraries",)
                and detail["type"] == "string_pattern_mismatch"
            ]
            if len(bad_names) == len(details):
                # A malformed library name reads as the multipart form's does (#437).
                require_library_names(bad_names)
            problem = _malformed_body(error)
            if bad_names:
                # Other errors too: all of them, with the names listed as #437 lists them.
                problem.extensions["libraries"] = list(dict.fromkeys(bad_names))
            raise problem from None
        except _BAD_JSON as error:
            raise _malformed_body(error) from None
        # Everything that can fail without the network, before any library is cloned:
        # here, and the taken slug in the operation's check.
        _refuse_binary(pasted.source)
        return await create(
            slug=_slug_from_name(pasted.name),
            source=pasted.source,
            meta=ModelMeta(
                name=pasted.name, description=pasted.description, tags=list(pasted.tags)
            ),
            libraries=pasted.libraries,
            # Either spelling forces, as the design and the OpenAPI both promise.
            force=force or pasted.force,
        )

    if content_type == "text/plain":
        if not model_name:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "a text/plain paste needs an X-Model-Name header",
            )
        try:
            pasted_text = decode_source(await request.body())
        except NotOpenSCADError as error:
            raise _rejected(error) from None
        # This branch never reaches `PastedSource`, so the cap the other two get from
        # pydantic has to be applied here by hand.
        _require_within_cap(pasted_text, "the paste")
        return await create(
            slug=_slug_from_name(model_name),
            source=pasted_text,
            meta=ModelMeta(name=model_name),
            libraries=[],
            force=force,
        )

    if content_type not in FORM_CONTENT_TYPES:
        raise ApiError(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            f"{content_type or 'an empty content type'} is not one this route accepts: "
            "multipart/form-data, application/json or text/plain",
        )
    if file is None:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "the upload needs a file part")
    try:
        slug = slug_from_filename(file.filename or "")
    except InvalidSlugError as exc:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"the upload needs a filename that yields a slug: {exc}",
        ) from None
    # Before the parts are read, and so before any library is cloned (#436). The
    # operation's check makes it again: this one spares a taken slug the reads. Not
    # for a keyed re-send whose slug its own first send may have taken (review 3c I1):
    # its key needs the parts, and `_create_command` refuses it before they are
    # claimed. The browser keys every upload, so only a key a create of this slug is
    # on record for counts as a re-send (review #1126 1.3).
    if catalogue.exists(slug) and (
        idempotency_key is None
        or not await ops.store.keyed(ops.kinds["model_create"].name, slug, idempotency_key)
    ):
        _require_new(catalogue, slug)

    try:
        source = decode_source(await file.read())
    except NotOpenSCADError as error:
        raise _rejected(error) from None
    # The cap the JSON and text/plain branches hold a source to, before the parse
    # check spends an openscad run -- and a check permit -- on it.
    _require_within_cap(source, "the source")

    thumbnail_bytes: bytes | None = None
    if thumbnail is not None:
        thumbnail_bytes = _require_png(await thumbnail.read())

    readme_text: str | None = None
    if readme is not None:
        readme_text = _readme_text(await readme.read())
        # The cap `PUT /readme` holds it to, so what is created can be saved again.
        _require_within_cap(readme_text, "the README")

    # What a bundled model's `model.json` says, so a dropped `models/<slug>/`
    # directory lands with the same metadata its bundled built-in has.
    base = await _read_meta_part(meta, slug) if meta is not None else ModelMeta(name=slug)
    parsed_tags = _parse_tags(tags)

    # The model.json's `source` attribution carries over. Its `origin_url` never
    # does: that is set only by `POST /models/import`, which fetched the URL over
    # https itself, and the catalogue renders it as a link -- taken from an
    # uploaded file it would be a stored `javascript:` link waiting for a click.
    uploaded = base.model_copy(
        update={
            "name": _first_name(name, base.name, slug),
            # Blank is absent, as for the name; a non-blank one is kept as given.
            "description": description
            if description is not None and description.strip()
            else base.description,
            "tags": parsed_tags if parsed_tags is not None else base.tags,
            "origin_url": None,
            # Nor `upstream` (#156): only `POST /models/{slug}/duplicate` records
            # which template this one came from.
            "upstream": None,
        }
    )
    return await create(
        slug=slug,
        source=source,
        meta=uploaded,
        libraries=library_names or [],
        force=force,
        thumbnail=thumbnail_bytes,
        readme=readme_text,
        fetch=True,
    )


def _meta_request(meta: ModelMeta) -> dict[str, Any]:
    """``meta`` as JSON that reads back as itself: a ``ui`` that could not be read goes
    as written, so the run's read reports it again rather than dropping it."""
    dumped: dict[str, Any] = meta.model_dump(mode="json")
    if meta.unread_ui is not None:
        dumped["ui"] = meta.unread_ui
    return dumped


async def _create_command(
    ops: OperationCommands,
    response: Response,
    paths: DataPaths,
    catalogue: Catalogue,
    idempotency_key: str | None,
    *,
    slug: str,
    source: str,
    meta: ModelMeta,
    libraries: list[str],
    force: bool,
    thumbnail: bytes | None = None,
    readme: str | None = None,
    fetch: bool = False,
) -> ModelRecord | JSONResponse:
    """A create as the ``model_create`` operation (#1054). The source, thumbnail and
    README go by claim check: together they may be far past a workflow payload's
    limit, and the claim's name is their digest, so a re-send reaches the same key.
    Nothing is claimed for a request refused for a taken slug, or answered from its
    record (review 3c 1.2, 1.3)."""
    parts = {
        "source": source.encode(),
        "thumbnail": thumbnail,
        "readme": None if readme is None else readme.encode(),
    }
    named = {
        part: None if data is None else hashlib.sha256(data).hexdigest()
        for part, data in parts.items()
    }
    request = {
        "slug": slug,
        **named,
        "meta": _meta_request(meta),
        "libraries": libraries,
        "force": force,
        "fetch": fetch,
    }
    kind = ops.kinds["model_create"]
    claims = ClaimStore(paths.claims)
    held: list[Held] = []
    if (
        await recorded(
            ops, kind=kind, subject=slug, request=request, idempotency_key=idempotency_key
        )
        is None
    ):
        _require_new(catalogue, slug)
        for data in parts.values():
            if data is not None:
                held.append(await asyncio.to_thread(claims.hold, data))
    result = await run_operation(
        ops,
        response,
        kind=kind,
        subject=slug,
        request=request,
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, held),
    )
    return operation_answer(result, ModelRecord)


def _first_name(*candidates: str | None) -> str:
    """The first candidate that is not blank, stripped. The last one is the slug,
    which never is, so a blank form field or model.json name can never name a model."""
    for candidate in candidates:
        if candidate is not None and candidate.strip():
            return candidate.strip()
    raise ValueError("every name candidate is blank")


def _require_pins(libraries: Any) -> None:
    """A dropped model.json's ``libraries`` (#93, #179): pins, as ScadBuddy writes
    them, or nothing. Checked here because the metadata itself reads them leniently
    -- a model on disk must still list -- and an upload must not lose one quietly:
    OpenSCAD only WARNs on a missing ``use``."""
    try:
        parse_declaration({"libraries": libraries})
    except LibraryDeclarationError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None


def _require_png(payload: bytes) -> bytes:
    """A model thumbnail, on create and on PUT alike: a PNG, and no larger than
    `MAX_THUMBNAIL_BYTES`. Checked before anything is written."""
    if not payload.startswith(PNG_MAGIC):
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "the thumbnail is not a PNG")
    if len(payload) > MAX_THUMBNAIL_BYTES:
        # A 422 with the limit, as the source and README caps answer.
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"the thumbnail is too large: {len(payload)} bytes, "
            f"and a thumbnail is at most {MAX_THUMBNAIL_BYTES} bytes ({MAX_THUMBNAIL_SIZE})",
        )
    return payload


def _readme_text(payload: bytes) -> str:
    try:
        return decode_source(payload)
    except NotOpenSCADError:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "the README is not UTF-8 text"
        ) from None


async def _read_meta_part(meta: UploadFile, slug: str) -> ModelMeta:
    """A ``model.json`` part, held to `MAX_META_BYTES` before any of it is decoded.

    Reads at most one byte past the cap, so an oversized part is never pulled into
    memory whole; the decode and parse then run off the event loop, as JSON of any
    size is CPU work this handler must not stall every other request behind.
    """
    payload = await meta.read(MAX_META_BYTES + 1)
    if len(payload) > MAX_META_BYTES:
        size = meta.size if meta.size is not None else len(payload)
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"the model.json is too large: {size} bytes, "
            f"and a model.json is at most {MAX_META_BYTES} bytes ({MAX_META_SIZE})",
        )
    return await asyncio.to_thread(_read_meta_file, payload, slug)


def _read_meta_file(payload: bytes, slug: str) -> ModelMeta:
    """A ``model.json`` part, read the way the catalogue reads one from disk."""
    refusal = "the model.json is not valid JSON"
    try:
        text = payload.decode("utf-8")
    except UnicodeDecodeError:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, refusal) from None
    raw = _client_json(text, refusal)
    if not isinstance(raw, dict):
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "the model.json is not an object")
    if raw.get("libraries") is not None:
        _require_pins(raw["libraries"])
    # Read as the catalogue reads one on disk: a `null` for a defaulted field is
    # the field left out, so the name falls through to the slug.
    try:
        return meta_from_raw(raw, slug)
    except ValidationError as error:
        raise _malformed_body(error) from None
    except RecursionError:
        # Nesting shallow enough to parse can still be too deep to validate.
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, refusal) from None


def _require_within_cap(source: str, what: str) -> None:
    if len(source) > MAX_SOURCE_CHARS:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{what} is too large: {len(source)} characters, "
            f"and this route reads at most {MAX_SOURCE_CHARS}",
        )


def _slug_from_name(name: str) -> str:
    try:
        return slugify(name)
    except InvalidSlugError as exc:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from None


async def _create(
    catalogue: Catalogue,
    config: Config,
    limit: Permits,
    events: EventBus,
    *,
    slug: str,
    source: str,
    meta: ModelMeta,
    force: bool,
    thumbnail: bytes | None = None,
    readme: str | None = None,
    fetcher: CheckoutFetcher | None = None,
) -> ModelRecord:
    """The one path every create takes, whatever carried the source in."""
    _require_new(catalogue, slug)
    # The pins a dropped model.json carries (#93) are on the parse check's
    # OPENSCADPATH, as they will be on every render; none for any other create. A
    # pin whose checkout is not on this volume is fetched again (#169), and one
    # that cannot be is the 409 every render would be.
    # One entry per name: the first, as `use <NAME/...>` can only mean one.
    pins: list[ModelLibrary] = []
    for library in meta.libraries:
        if all(pin.name != library.name for pin in pins):
            pins.append(library)
    meta = meta.model_copy(update={"libraries": pins})
    library_path: tuple[Path, ...] = ()
    if pins:
        # A directory check per pin: off the event loop.
        library_path = await resolve_search_path(
            fetcher, partial(search_path, catalogue.paths, pins)
        )
    checked = await _guard_source(
        source, config=replace(config, library_path=library_path), force=force, limit=limit
    )
    try:
        # `to_thread`, because a create is a `git add` + `git commit` against the
        # PVC and this handler is `async def` -- FastAPI only offloads plain `def`
        # ones. On the event loop it would stall every render poll and /healthz
        # for the length of the commit. Same at every git-touching call below.
        record = await asyncio.to_thread(
            catalogue.create, slug, source, meta, thumbnail=thumbnail, readme=readme
        )
    except ModelExistsError:
        raise ApiError(status.HTTP_409_CONFLICT, f"a model named {slug!r} already exists") from None
    except GitError:
        # The create was undone (`Catalogue.create`): nothing holds the slug, so the
        # same request can simply be sent again (#2385).
        logger.exception("could not record a new model", extra={"slug": slug})
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"{slug!r} was not created: its first revision could not be recorded."
            " Nothing was kept; try again.",
        ) from None
    if checked is not None and checked.schema is not None:
        # The check already derived it; storing it here is what stops the first
        # customizer open paying for the same subprocess again.
        store_cached_schema(
            catalogue.paths.model_schema_cache(slug), checked.schema, library_path=library_path
        )
    emit(events, ModelEvent(kind="model.created", slug=slug))
    return record


#: What a 503 for busy resolver threads says to wait: as long as an import gives a
#: lookup (#631). A full import budget says instead when its oldest fetch must end
#: (`ImportPermits.retry_after`).
RESOLVER_RETRY_AFTER = math.ceil(RESOLVE_TIMEOUT)
#: How often an import's run looks again for a free resolver thread.
RESOLVER_POLL = 0.5


def fetch_busy(why: str, retry_after: int) -> ApiError:
    """A fetch refused for a full budget or busy resolver threads: a 503 with
    Retry-After. Shared with `POST /models/{slug}/assets/fetch` (`api/assets.py`)."""
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        f"{why}; try again in {retry_after} s",
        headers={"Retry-After": str(retry_after)},
        retry_after=retry_after,
    )


class UrlImport(BaseModel):
    url: str = Field(max_length=2048, description="An https URL to the model's source")
    name: str | None = Field(
        default=None, description="Display name; taken from the URL's file name when omitted"
    )
    force: bool = Field(default=False, description="Save even when the parse check fails")


@router.post(
    "/models/import",
    response_model=ModelRecord,
    status_code=status.HTTP_201_CREATED,
    summary="Import a model from a URL",
    description=(
        "Fetches the source on the server -- https only, from public internet addresses "
        f"only, at most {MAX_TEXT_BODY_BYTES} bytes, within {IMPORT_TIMEOUT:.0f} seconds "
        "-- then creates the model exactly as a paste does, recording the URL as "
        "`origin_url` (its scheme, host, port and path; never a query, fragment or "
        "userinfo). A direct link to the file works; a MakerWorld model page is "
        "refused, because MakerWorld only serves files to a signed-in account. Every "
        "refusal is a 422, and an address that is not public reads the same as one that "
        "did not answer."
    ),
    responses={
        **OPERATION_RESPONSES,
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "description": (
                f"{IMPORT_CONCURRENCY} imports are already fetching on this replica, or "
                "its resolver threads are all busy (library installs share them); retry "
                "after `Retry-After` seconds"
            )
        },
    },
)
async def import_model(
    body: UrlImport,
    response: Response,
    ops: OperationsDep,
    imports: ImportsDep,
    paths: PathsDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    # Here, so a full budget or busy resolver threads answer with Retry-After and start
    # no operation; the run waits for either on its own replica.
    _require_import_permit(imports)
    if resolver_busy():
        # Library installs vet clone URLs on the same resolver threads. None free says
        # nothing about the host: the same retry as a full import budget.
        raise fetch_busy("every resolver thread on this replica is busy", RESOLVER_RETRY_AFTER)
    try:
        # Refusals that quote the URL whole: here, so no operation records them.
        parse_import_url(body.url)
    except ImportRefusedError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    # The URL by claim, so its query, which may carry a token, is in neither the
    # operation's record nor its history; they hold it without (review 3c 1.5).
    claims = ClaimStore(paths.claims)
    url = await asyncio.to_thread(claims.hold, body.url.encode())
    parts = urlsplit(body.url)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_import"],
        # The host, never the URL: the subject is a search attribute (review 3c M6).
        subject=parts.hostname or "url",
        request={
            **body.model_dump(mode="json"),
            "url": url.name,
            "shown": shown_url(body.url),
        },
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, [url]),
    )
    return operation_answer(result, ModelRecord)


def _require_import_permit(imports: ImportPermits) -> None:
    # No await between the check and the acquire, so nothing can take the permit in
    # between (as in `api/lsp.py`). Refused rather than queued: a queued fetch would
    # spend its wait against the client's patience, not the import's deadline.
    if imports.full():
        raise fetch_busy(
            f"{IMPORT_CONCURRENCY} imports are already fetching on this replica",
            imports.retry_after(),
        )


async def import_url(body: UrlImport, state: AppState) -> ModelRecord:
    """The ``model_import`` operation's run (#1054): the fetch, then the create.

    The route refused a full budget or busy resolver threads on its own replica; here,
    on whichever replica's worker runs it, they are waited out instead (review #1126
    1.1): a 503 recorded as the operation's answer would be replayed to every re-send
    of its key. The run's own timeout bounds the wait."""
    imports = state.imports
    await imports.wait()
    with imports.hold():
        while True:
            try:
                imported = await fetch_model(body.url, limit=MAX_TEXT_BODY_BYTES)
                break
            except ImportRefusedError as error:
                raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
            except ResolverBusyError:
                # Library installs vet clone URLs on the same resolver threads, and
                # give no signal when one is free.
                await asyncio.sleep(RESOLVER_POLL)
    _require_within_cap(imported.source, "the imported file")
    name = body.name or imported.name
    return await _create(
        state.catalogue,
        state.config,
        state.checks,
        state.events,
        slug=_slug_from_name(name),
        source=imported.source,
        # Never the URL as given: its query may carry a token (review 3c 1.5).
        meta=ModelMeta(name=name, origin_url=shown_url(imported.origin_url)),
        force=body.force,
    )


@router.post(
    "/models/check",
    response_model=SourceCheck,
    summary="Parse-check OpenSCAD source",
    description=(
        "Runs OpenSCAD's customizer-parameter export — the same one the schema is "
        "built from, so a source that passes here is one the customizer can open — "
        "and returns its diagnostics with line numbers. No geometry is rendered and "
        "nothing is saved. `checked` is false when no openscad binary is available, "
        "in which case `ok` says nothing."
    ),
)
async def check_model_source(
    request: Request,
    body: CheckRequest,
    config: ConfigDep,
    checks: ChecksDep,
    catalogue: CatalogueDep,
    paths: PathsDep,
    fetcher: FetcherDep,
    libraries: LibrariesDep,
) -> SourceCheck:
    context = paths.model_dir(body.slug) if body.slug and catalogue.exists(body.slug) else None
    if body.slug and context is not None:
        # The model's own libraries, as its render will see them (#93).
        # Off the loop, like every other read of the PVC from an `async def`.
        library_path = await resolve_search_path(
            fetcher, partial(model_search_path, paths, body.slug)
        )
        config = replace(config, library_path=library_path)
    try:
        checked = await unless_the_client_leaves(
            request, check_source(body.source, config=config, limit=checks, context=context)
        )
    except ClientGoneError as error:
        # 499, as nginx writes it: the request was not answered because there was no
        # longer anyone to answer. Nothing reads this body; what matters is that the
        # check was cancelled and gave its permit back.
        raise ApiError(499, str(error)) from None
    if body.slug and context is not None and checked.diagnostics:
        # A missing library file says which library to pin (#8638).
        checked.diagnostics = await asyncio.to_thread(
            with_pin_fixes,
            checked.diagnostics,
            missing_of,
            partial(pin_fixer, body.slug, catalogue, paths, libraries),
        )
    return checked


@router.get("/models/{slug}", response_model=ModelRecord, summary="Model metadata")
def get_model(slug: SlugPath, catalogue: CatalogueDep) -> ModelRecord:
    return require_model(catalogue, slug)


@router.patch(
    "/models/{slug}",
    response_model=ModelRecord,
    summary="Edit model metadata",
    description=(
        "`presets` replaces the template's own presets (#326) whole. Each preset's values "
        "are checked against the template's current schema as a saved preset's are (422), "
        "a name a saved preset of the template already has is refused (409), "
        "and every preset is written with its key as `id`, so reordering or renaming it "
        "later keeps it the same preset."
    ),
    responses=OPERATION_RESPONSES,
)
async def patch_model(
    slug: SlugPath,
    patch: ModelPatch,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    # Unset is not null: a field left out is left alone.
    fields = patch.model_dump(mode="json", exclude_unset=True)
    # The presets by claim: a full list of them is past the inline cap (review 3c 1.1).
    claims = ClaimStore(paths.claims)
    presets = fields.pop("presets", None)
    held = (
        None
        if presets is None
        else await asyncio.to_thread(claims.hold, json.dumps(presets).encode())
    )
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_patch"],
        subject=slug,
        request={"slug": slug, "patch": fields, "presets": None if held is None else held.name},
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, [] if held is None else [held]),
    )
    return operation_answer(result, ModelRecord)


async def patch_template(slug: str, patch: ModelPatch, state: AppState) -> ModelRecord:
    """The ``model_patch`` operation's run (#1054)."""
    catalogue = state.catalogue
    # The record, not only existence: a model.json that no longer reads as metadata is
    # refused (409) before anything is written into it. Off the loop: a `git log`.
    await asyncio.to_thread(require_model, catalogue, slug)
    if patch.presets is not None:
        checked = await require_valid_presets(
            slug,
            [preset.params for preset in patch.presets],
            paths=state.paths,
            history=state.history,
            config=state.config,
            assets=state.assets,
            fetcher=CheckoutFetcher(state.libraries, state.installs, state.checkouts),
            fonts=state.fonts,
            files=AttachmentFiles(state),
        )
        patch.presets = with_keys(
            [
                preset
                if params == preset.params
                else preset.model_copy(
                    update={
                        "params": params,
                        "inputs": {**(preset.inputs or {}), "params": params},
                    }
                )
                for preset, params in zip(patch.presets, checked, strict=True)
            ]
        )
    update = partial(catalogue.update, slug, patch)
    try:
        # `to_thread`: a git commit, from an `async def` handler. See `_create`.
        if patch.presets is None:
            record = await asyncio.to_thread(update)
        else:
            # A name is one preset's in the picker: saving refuses a template's name, so
            # the template's list refuses a saved one's -- checked and written under the
            # preset store's lock, as a save is.
            names = [preset.name for preset in patch.presets]
            record = await asyncio.to_thread(state.presets.with_names_free, slug, names, update)
    except ModelNotFoundError:
        # A concurrent delete of the same slug got there first.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    except PresetExistsError as error:
        (name,) = error.args
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"{slug!r} already has a saved preset named {name!r}",
            name=name,
        ) from None
    except ModelNameTakenError as error:
        other, name = error.args
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"another model ({other!r}) is already named {name!r}",
            name=name,
        ) from None
    emit(state.events, ModelEvent(kind="model.updated", slug=slug))
    return record


class DuplicateRequest(BaseModel):
    name: str = Field(description="Display name of the duplicate; its slug is derived from it")


@router.post(
    "/models/{slug}/duplicate",
    response_model=ModelRecord,
    status_code=status.HTTP_201_CREATED,
    summary="Duplicate a template",
    description=(
        "Copies any template, built-in or mine, to a new template of mine whose slug is "
        "derived from `name` as `POST /models` derives it, and records the template it "
        "came from as `upstream`, with `base` the upstream's current revision. One "
        "revision: `Duplicate <id> as <new slug>`. Derived files (schema cache, "
        "outputs, revisions) are not copied; the presets saved on it are."
    ),
    responses=OPERATION_RESPONSES,
)
async def duplicate_model(
    slug: SlugPath,
    body: DuplicateRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_duplicate"],
        subject=slug,
        request={"slug": slug, "name": body.name},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ModelRecord)


def duplicate_template(slug: str, name: str, state: AppState) -> ModelRecord:
    """The ``model_duplicate`` operation's run (#1054)."""
    catalogue = state.catalogue
    require_model_exists(catalogue, slug)
    new_slug = _slug_from_name(name)
    try:
        record = catalogue.duplicate(slug, new_slug, name)
    except ModelExistsError:
        raise ApiError(
            status.HTTP_409_CONFLICT, f"a model named {new_slug!r} already exists"
        ) from None
    except ModelNotFoundError as error:
        # A concurrent delete got there first: of the upstream, or of the new copy
        # between its commit and its record (#215). The error names which.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {error.slug!r}") from None
    except GitError as error:
        # Reading the upstream at `base` failed; as every other route that reads
        # the history maps it. Nothing of the duplicate is left behind.
        raise ApiError(status.HTTP_500_INTERNAL_SERVER_ERROR, str(error)) from None
    emit(state.events, ModelEvent(kind="model.created", slug=new_slug))
    # The presets saved on the upstream come along. Best effort: the duplicate
    # exists by now, and failing it over its presets would report a copy that was
    # made as one that was not.
    try:
        state.presets.copy(slug, new_slug)
    except (OSError, ValueError):
        logger.exception("could not copy presets to a duplicate", extra={"slug": new_slug})
    return record


@router.delete(
    "/models/{slug}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a model",
    description=(
        "409 while templates of mine are duplicates of it, with how many as "
        "`duplicates` (and which, as `slugs`); `?force=true` deletes it anyway, and "
        "they report their upstream as `gone`."
    ),
    responses=OPERATION_RESPONSES,
)
async def delete_model(
    slug: SlugPath,
    response: Response,
    ops: OperationsDep,
    force: Annotated[
        bool, Query(description="Delete even when duplicates track this template")
    ] = False,
    delete_inbox_copies: Annotated[
        bool,
        Query(
            description=(
                "On ScadBuddy's own library, also trash each output's copy still filed "
                "under the template's folder and its per-print copies with their slices, "
                "as an output delete with this flag does; refused with 409 while one of "
                "their print runs is open. Unlike an output delete, it never deletes "
                "copies in Bambuddy's inbox"
            )
        ),
    ] = False,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    require_mine(slug)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_delete"],
        subject=slug,
        request={"slug": slug, "force": force, "delete_inbox_copies": delete_inbox_copies},
        idempotency_key=idempotency_key,
    )
    if isinstance(result, Operation):
        return JSONResponse(result.model_dump(mode="json"), status_code=status.HTTP_202_ACCEPTED)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


async def delete_template(
    slug: str,
    force: bool,
    state: AppState,
    *,
    delete_inbox_copies: bool = False,
    deleted: Callable[[list[str]], None] | None = None,
) -> None:
    """The ``model_delete`` operation's run (#1054). The model's unfinished renders are
    cancelled first (#2387); one that has not settled after the wait still refuses. A
    delete the run refuses for another reason (a duplicate made since the check, the
    model no longer the caller's) cancels nothing: that half is asked first.
    ``delete_inbox_copies`` does to each output's native filed copy what an output
    delete with it does (#5117). ``deleted`` is given the outputs' ids once the model is
    deleted, before they are forgotten (#8734)."""
    await asyncio.to_thread(
        refuse_delete, slug, state.catalogue, state.render, force, renders=False
    )
    await state.render.cancel_renders_of(slug)
    output_ids = await asyncio.to_thread(
        _delete_model, slug, state.catalogue, state.render, state.outputs, force
    )
    if deleted is not None:
        deleted(output_ids)
    await forget_deleted_template(slug, output_ids, state, delete_inbox_copies=delete_inbox_copies)


async def forget_deleted_template(
    slug: str, output_ids: Sequence[str], state: AppState, *, delete_inbox_copies: bool
) -> None:
    """What goes after a model's delete (:func:`delete_template`): the records of its
    outputs ``output_ids`` and of the model, then the announcement. Each step forgets
    only what is still there, so the steps may run again: a ``model_delete`` attempt
    after an earlier one deleted the model runs them with the outputs its check read
    (#8473)."""
    output_ids = list(output_ids)
    # Its outputs went with it; so do their Bambuddy upload records (#455) and print
    # links (#306). Bambuddy's own files and archives are left alone, as a single
    # output's delete leaves them unless asked. Best effort, like the rest of the
    # cleanup after a delete: the model is gone.
    # Each on its own, so a failed upload cleanup cannot leave links serving archives.
    if output_ids:
        # Before the upload rows go: they are all that leads to the per-print copies.
        await _forget_native_copies(slug, output_ids, state, trash=delete_inbox_copies)
        try:
            await state.uploads.delete_outputs(output_ids)
        except psycopg.Error:
            logger.exception(
                "could not forget a deleted model's Bambuddy uploads", extra={"slug": slug}
            )
        try:
            await state.print_links.delete_outputs(output_ids)
        except psycopg.Error:
            logger.exception("could not forget a deleted model's print links", extra={"slug": slug})
        # Their Parts go with them, or no sweep ever removes them (blob_refs, spec §7).
        # Best effort, like the records above: the model is gone either way. Each output
        # on its own, so one failed release does not leave the rest held (#1782).
        for output_id in output_ids:
            try:
                await asyncio.to_thread(release_parts, state.refs, output_id)
            except psycopg.Error:
                logger.exception(
                    "could not release a deleted model's output Parts",
                    extra={"slug": slug, "id": output_id},
                )
    # The prints imported onto it (#4698) go with it, as its outputs' prints do.
    try:
        await state.print_links.delete_models([slug])
    except psycopg.Error:
        logger.exception("could not forget a deleted model's imported prints", extra={"slug": slug})
    # And the library files associated with it (#6395).
    try:
        await asyncio.to_thread(state.components.get(PRINT_LIBRARY).associations.forget_model, slug)
    except psycopg.Error:
        logger.exception(
            "could not forget a deleted model's library associations", extra={"slug": slug}
        )
    # And the projects it was filed into (#1660), or Settings keeps listing its id.
    try:
        await asyncio.to_thread(state.settings_store.forget_model_projects, slug)
    except psycopg.Error:
        logger.exception("could not forget a deleted model's projects", extra={"slug": slug})
    emit(state.events, ModelEvent(kind="model.deleted", slug=slug))


async def model_open_runs(slug: str, state: AppState) -> list[str]:
    """The open print runs of the model's outputs that a delete with
    ``delete_inbox_copies`` would trash native per-print copies and slices under, as an
    output delete's check asks (#5117, #4312 re-review I-a). None on Bambuddy's library."""
    if await state.components.get(PRINT_LIBRARY).serving_native() is None:
        return []
    output_ids = await asyncio.to_thread(state.outputs.ids_for, slug)
    running = await open_runs_on_outputs_copies(state.uploads, state.print_runs.store, output_ids)
    return [run_id for output_id in output_ids for run_id in running[output_id]]


async def _forget_native_copies(
    slug: str, output_ids: list[str], state: AppState, *, trash: bool
) -> None:
    """Each deleted output's copies in the native library, as an output delete leaves
    them (`library/output_operations.py`, #5117). With ``trash``, the copies still
    ``filed`` go to the trash (`trash_filed`), and so do the per-print copies with their
    slices (`trash_copies`; a run opened since the check keeps its slices). In every case
    no row names the output any more (`forget_output`). After the model's own delete, so
    a refusal trashes nothing; best effort, as the rest of the cleanup: a failure is
    logged and the delete goes on. Bambuddy's library has none."""
    try:
        native = await state.components.get(PRINT_LIBRARY).serving_native()
    except psycopg.Error:
        logger.exception(
            "could not tell which library a deleted model's copies are in", extra={"slug": slug}
        )
        return
    if native is None:
        return
    for output_id in output_ids:
        if trash:
            try:
                await trash_filed(native, output_id)
                open_runs = await open_runs_on_copies(
                    state.uploads, state.print_runs.store, output_id
                )
                await trash_copies(native, state.uploads, output_id, keep_slices=bool(open_runs))
            except psycopg.Error:
                logger.exception(
                    "could not trash a deleted model's library copies",
                    extra={"slug": slug, "id": output_id},
                )
        # On its own, so a failed trash still leaves no row naming the output (#5403).
        try:
            await asyncio.to_thread(native.rows.forget_output, output_id)
        except psycopg.Error:
            logger.exception(
                "could not forget a deleted model's library copies",
                extra={"slug": slug, "id": output_id},
            )


def refuse_delete(
    slug: str,
    catalogue: Catalogue,
    render: RenderService,
    force: bool,
    *,
    renders: bool = True,
) -> None:
    """Why ``slug`` may not be deleted now: the operation's check, and its run again
    just before the delete. The check leaves ``renders`` out: the run cancels them
    (#2387), and only one still unfinished after that refuses."""
    require_mine(slug)
    require_model_exists(catalogue, slug)
    if not force:
        duplicates = catalogue.duplicates_of(slug)
        if duplicates:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"{len(duplicates)} template(s) are duplicates of {slug!r} and would lose "
                "their upstream; delete with ?force=true to go ahead",
                duplicates=len(duplicates),
                slugs=duplicates,
            )
    # Best effort, not a lock: a render submitted after this check reads a model
    # that is gone and fails as an ordinary job error, which is harmless.
    if renders and render.store.has_unfinished(slug):
        # A render the delete cancelled that did not settle in time (#2387).
        # `render_in_progress` lets the delete dialog wait for it and retry.
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"{slug!r} has a render in progress; try again when it ends",
            render_in_progress=True,
        )


def _delete_model(
    slug: str, catalogue: Catalogue, render: RenderService, outputs: OutputStore, force: bool
) -> list[str]:
    """The blocking part of :func:`delete_template`; returns the ids of the outputs it
    removed, read before the delete drops their rows."""
    refuse_delete(slug, catalogue, render, force)
    output_ids = outputs.ids_for(slug)
    try:
        catalogue.delete(slug)
    except ModelNotFoundError:
        # A concurrent delete of the same slug got there first.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    return output_ids


@router.get(
    "/models/{slug}/source",
    response_class=FileResponse,
    responses={200: {"content": {"text/plain": {}}}},
    summary="Raw OpenSCAD source",
)
def get_source(slug: SlugPath, catalogue: CatalogueDep, paths: PathsDep) -> FileResponse:
    require_model(catalogue, slug)
    return FileResponse(paths.model_source(slug), media_type="text/plain; charset=utf-8")


@router.put(
    "/models/{slug}/source",
    response_model=ModelRecord,
    summary="Replace a model's source as one revision",
    description=(
        "Parse-checks the replacement against the model's own directory (skipped with "
        "`force`), then writes it as one revision in the model's history, named by "
        "`message` when given, and re-derives the customizer schema so the next "
        "customizer open does not pay for it. `merge_base` saves the resolution of a "
        "conflicted upstream merge: the source must carry no conflict markers (`force` "
        "does not skip that), `merge_base` must be a revision of the upstream (422 "
        "otherwise, writing nothing), and the duplicate's `base` becomes it in the same "
        "commit, `Merge <upstream id> into <slug>` unless `message` names it."
    ),
    responses=OPERATION_RESPONSES,
)
async def put_source(
    slug: SlugPath,
    body: SourceUpdate,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    catalogue: CatalogueDep,
    force: Annotated[bool, Query(description="Save even when the parse check fails")] = False,
    merge_base: Annotated[
        str | None,
        Query(
            pattern=COMMIT_ID_PATTERN,
            description="The upstream revision this resolves a merge of: the 409's `merge_base`",
        ),
    ] = None,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    require_model_exists(catalogue, slug)
    # Here, before the claim: the run refuses it too, but only after recording it.
    _refuse_binary(body.source)
    if merge_base is not None and has_conflict_markers(body.source):
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "the source still has conflict markers; resolve every conflict first",
        )
    if merge_base is not None and body.base is not None:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "`base` and `merge_base` cannot be combined: a merge is checked against its upstream",
        )
    # By claim: a source may be 1M characters, past a workflow payload's limit (#1054).
    claims = ClaimStore(paths.claims)
    source = await asyncio.to_thread(claims.hold, body.source.encode())
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_source_put"],
        subject=slug,
        request={
            "slug": slug,
            "source": source.name,
            "message": body.message,
            # Either spelling forces, as on `POST /models`.
            "force": force or body.force,
            "merge_base": merge_base,
            "base": body.base,
        },
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, [source]),
    )
    return operation_answer(result, ModelRecord)


async def save_source_run(
    slug: str,
    source: str,
    *,
    message: str | None,
    force: bool,
    merge_base: str | None,
    expected_version: str | None,
    state: AppState,
) -> ModelRecord:
    """The ``model_source_put`` operation's run (#1054)."""
    return await _save_source(
        slug,
        source,
        message=message,
        force=force,
        merge_base=merge_base,
        expected_version=expected_version,
        catalogue=state.catalogue,
        paths=state.paths,
        config=state.config,
        checks=state.checks,
        events=state.events,
        fetcher=CheckoutFetcher(state.libraries, state.installs, state.checkouts),
        libraries=state.libraries,
    )


def stale_edit(slug: str, base: str, current: str | None) -> ApiError:
    """The 409 of an edit made against a revision the model has moved past (#252).
    ``current`` is an extension member (RFC 9457 §3.2), so a client can read the new
    source and rebuild its edit without another round trip to find the revision."""
    return ApiError(
        status.HTTP_409_CONFLICT,
        f"{slug!r} has moved on: it is at {current[:7] if current else 'no revision'}, "
        f"and this edit was made against {base[:7]}. Read the source again and rebuild the edit",
        base=base,
        current=current,
    )


def require_base(slug: str, base: str, current: str | None) -> None:
    """A cheap early refusal, before the parse check; `write_source` checks again under
    the history's write lock."""
    if current is None:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "model history is unavailable, so the edit's base cannot be checked",
        )
    if not current.startswith(base):
        raise stale_edit(slug, base, current)


async def _save_source(
    slug: str,
    source: str,
    *,
    message: str | None,
    force: bool,
    merge_base: str | None,
    expected_version: str | None,
    catalogue: Catalogue,
    paths: DataPaths,
    config: Config,
    checks: Permits,
    events: EventBus,
    fetcher: CheckoutFetcher,
    libraries: LibraryStore,
) -> ModelRecord:
    """Parse-check ``source`` against the model's directory, write it as one revision
    and store the schema the check derived: `PUT /source` and `POST /source/patch`."""
    library_path = await resolve_search_path(fetcher, partial(model_search_path, paths, slug))
    checked = await _guard_source(
        source,
        config=replace(config, library_path=library_path),
        force=force,
        limit=checks,
        # The model's own directory, so a replacement that includes a sibling file is
        # checked — and has its schema derived — against the files it will really see.
        context=paths.model_dir(slug),
        fixer=partial(pin_fixer, slug, catalogue, paths, libraries),
    )
    try:
        record = await asyncio.to_thread(
            catalogue.write_source,
            slug,
            source,
            message=message,
            merge_base=merge_base,
            expected_version=expected_version,
        )
    except StaleVersionError as error:
        raise stale_edit(slug, error.expected, error.current) from None
    except ModelNotFoundError:
        # A concurrent delete of the same slug got there first.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    except NoUpstreamError:
        raise ApiError(
            status.HTTP_409_CONFLICT, f"{slug!r} is not a duplicate, so it has no merge to resolve"
        ) from None
    except InvalidMergeBaseError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    except GitUnavailableError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "model history is unavailable: no git repository under the models directory",
        ) from None
    except GitError as error:
        raise ApiError(status.HTTP_500_INTERNAL_SERVER_ERROR, str(error)) from None
    if checked is not None and checked.schema is not None:
        # After the write: `write_source` drops the old cache entry.
        store_cached_schema(
            paths.model_schema_cache(slug), checked.schema, library_path=library_path
        )
    else:
        # A forced save, or no openscad at all: nothing was derived to store. GET
        # /schema is where the failure surfaces.
        logger.warning("stored source without a schema", extra={"slug": slug})
    announce_source_change(events, slug)
    return record


def announce_source_change(events: EventBus, slug: str) -> None:
    emit(events, SourceChanged(slug=slug))
    emit(events, ModelEvent(kind="model.updated", slug=slug))


@router.post(
    "/models/{slug}/source/patch",
    response_model=ModelRecord,
    summary="Patch a model's source as one revision",
    description=(
        "Applies a unified diff (`patch`) or search/replace `edits` to the model's source "
        "as it stands, then saves the result as `PUT /models/{slug}/source` does: parse "
        "check (skipped with `force`), one revision named by `message`, schema re-derived. "
        "`base` is the revision the patch was made against; when the model has moved on "
        "since, 409 with the `current` revision and nothing written, checked again under "
        "the history's write lock. A hunk or edit that does not apply is a 422 naming it, "
        "with nothing written (#252)."
    ),
    responses={
        **OPERATION_RESPONSES,
        409: {"description": "The model is no longer at `base`; `current` names it"},
    },
)
async def patch_source(
    slug: SlugPath,
    body: SourcePatch,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    catalogue: CatalogueDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    require_model_exists(catalogue, slug)
    # The whole body by claim: up to MAX_EDITS edits of a source's size each (#1054).
    claims = ClaimStore(paths.claims)
    claimed = await asyncio.to_thread(claims.hold, body.model_dump_json().encode())
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_source_patch"],
        subject=slug,
        request={"slug": slug, "base": body.base, "body": claimed.name},
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, [claimed]),
    )
    return operation_answer(result, ModelRecord)


async def patch_source_run(slug: str, body: SourcePatch, state: AppState) -> ModelRecord:
    """The ``model_source_patch`` operation's run (#1054): the patch applied to the
    source as it stands, then saved as `PUT /source` saves."""
    catalogue = state.catalogue
    current = await asyncio.to_thread(catalogue.version, slug)
    require_base(slug, body.base, current)
    try:
        source = await asyncio.to_thread(state.paths.model_source(slug).read_text, encoding="utf-8")
    except FileNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    except UnicodeDecodeError:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, f"the source of {slug!r} is not UTF-8 text"
        ) from None
    try:
        # `to_thread`: a diff whose hunks miss their lines scans the source per hunk,
        # CPU the event loop should not wait on (review of #741).
        if body.patch is not None:
            patched = await asyncio.to_thread(apply_unified_diff, source, body.patch)
        else:
            assert body.edits is not None  # the model validator's guarantee
            patched = await asyncio.to_thread(apply_edits, source, body.edits)
    except PatchError as error:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, f"the patch does not apply: {error}"
        ) from None
    _require_within_cap(patched, "the patched source")
    return await save_source_run(
        slug,
        patched,
        message=body.message,
        force=body.force,
        merge_base=None,
        # The full id the base matched, so the check under the lock is exact.
        expected_version=current,
        state=state,
    )


@router.get("/models/{slug}/schema", response_model=CustomizerSchema, summary="Customizer schema")
async def get_schema(
    slug: SlugPath,
    catalogue: CatalogueDep,
    history: HistoryDep,
    paths: PathsDep,
    config: ConfigDep,
    fetcher: FetcherDep,
) -> CustomizerSchema:
    require_model_exists(catalogue, slug)
    source = await resolve_source(slug, None, paths=paths, history=history, fetcher=fetcher)
    try:
        schema = await cached_schema(
            source.scad, source.schema_cache, config=source.configure(config)
        )
    except FileNotFoundError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE, "openscad is not available to build the schema"
        ) from None
    except OpenSCADError as error:
        # Reachable since `force`: a saved-anyway model has source OpenSCAD cannot get
        # through, and the customizer opens straight onto this route. It is the model's
        # problem, not the server's, so it reads like every other rejection here.
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "OpenSCAD could not build a customizer schema from this model's source",
            log_tail=error.log_tail,
            diagnostics=[d.model_dump() for d in parse_diagnostics(error.log_tail)],
        ) from None
    # Listed on every read, not cached with the schema: a sample file can come and
    # go without the source changing (#204).
    return await asyncio.to_thread(with_samples, schema, source.scad.parent)


#: How a model thumbnail may be cached: kept, but revalidated on every use.
#:
#: Not `immutable`, although the catalogue's URL carries a `?v=` key (the model's
#: version, the thumbnail's source and its covering output): that key is not proven
#: to change with the bytes. `version` is None wherever git is not available, so
#: there a replaced thumbnail keeps the key it had; and the model directory and the
#: outputs are plain files on a volume anyone with access can change. A strong ETag
#: saves the download instead. The tag names the image's source (#7317): the cover's
#: sha256 as its template row's last refresh took it, ``output-<id>`` or
#: ``preview-<id>``. Then a matching ``If-None-Match`` is a 304 that reads no file.
#: For a template with no row and for a row that lags its media
#: (`TemplateRow.media_newer`), the tag is the sha256 of the bytes served. So a cover
#: that someone replaces by hand on the volume, with no refresh, keeps its old tag:
#: a client that holds it gets 304 and the old image until the next refresh or copy
#: sweep repairs the row (model records spec §10).
THUMBNAIL_CACHE_CONTROL = "no-cache"


def etag_matches(if_none_match: str | None, etag: str) -> bool:
    """RFC 9110 §13.1.2: `*`, or any listed tag, compared weakly."""
    if if_none_match is None:
        return False
    candidates = [candidate.strip() for candidate in if_none_match.split(",")]
    return "*" in candidates or etag in (c.removeprefix("W/") for c in candidates)


@router.get(
    "/models/{slug}/thumbnail",
    response_class=Response,
    responses={
        200: {"content": {"image/png": {}, "image/jpeg": {}, "image/webp": {}}},
        304: {"description": "The copy named by `If-None-Match` is still current"},
    },
    summary="Model thumbnail",
    description=(
        "The model's cover -- its first media image, or the poster of its first "
        "video -- or, when it has none, the plate image of its first generated "
        "output, or else its default-render preview. 404 when there is none of the "
        "three. Carries a strong `ETag` that names the image and `Cache-Control: "
        "no-cache`; a matching `If-None-Match` is answered 304 with no body. The tag is "
        "the cover's sha256, `output-<id>` or `preview-<id>`; for a template not yet "
        "copied to its record, and while its record lags its media, it is the sha256 "
        "of the image."
    ),
)
async def get_thumbnail(
    slug: SlugPath,
    catalogue: CatalogueDep,
    if_none_match: Annotated[str | None, Header(alias="If-None-Match")] = None,
) -> Response:
    try:
        ref = await catalogue.thumbnail_ref(slug)
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    if ref is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"{slug!r} has no thumbnail")
    # The tag names the source (#7317): a match reads nothing.
    if etag_matches(if_none_match, ref.etag):
        headers = {"ETag": ref.etag, "Cache-Control": THUMBNAIL_CACHE_CONTROL}
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    try:
        found = await ref.read()
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    if found is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"{slug!r} has no thumbnail")
    image, content_type, etag = found
    # The tag of what was read, which may be newer than the ref's (plan decision 12).
    headers = {"ETag": etag, "Cache-Control": THUMBNAIL_CACHE_CONTROL}
    if etag_matches(if_none_match, etag):
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    return Response(image, media_type=content_type, headers=headers)


@router.put(
    "/models/{slug}/thumbnail",
    response_model=ModelRecord,
    summary="Set a model's thumbnail",
    description=(
        "Sets or replaces the catalogue thumbnail with an uploaded PNG, as one revision "
        "in the model's history."
    ),
    responses=OPERATION_RESPONSES,
)
async def put_thumbnail(
    slug: SlugPath,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    file: Annotated[
        UploadFile, File(description=f"The thumbnail, a PNG of at most {MAX_THUMBNAIL_SIZE}")
    ],
    catalogue: CatalogueDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    require_model_exists(catalogue, slug)
    png = _require_png(await file.read())
    # By claim: up to MAX_THUMBNAIL_SIZE, past a workflow payload's limit (#1054).
    claims = ClaimStore(paths.claims)
    claimed = await asyncio.to_thread(claims.hold, png)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_thumbnail_put"],
        subject=slug,
        request={"slug": slug, "png": claimed.name},
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, [claimed]),
    )
    return operation_answer(result, ModelRecord)


async def thumbnail_put_run(slug: str, png: bytes, state: AppState) -> ModelRecord:
    """The ``model_thumbnail_put`` operation's run (#1054)."""
    try:
        # `to_thread`: a git commit, from an `async def` handler. See `_create`.
        record = await asyncio.to_thread(state.catalogue.write_thumbnail, slug, png)
    except ModelNotFoundError:
        # A concurrent delete of the same slug got there first.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    emit(state.events, ModelEvent(kind="model.updated", slug=slug))
    return record


@router.delete(
    "/models/{slug}/thumbnail",
    response_model=ModelRecord,
    summary="Remove a model's thumbnail",
    description=(
        "Removes the thumbnail set on the model, as one revision in its history. The "
        "record that comes back can still have one: a generated model falls back to "
        "its first output's plate image (`thumbnail_source` is then `output`), and any "
        "other to its default-render preview (`preview`) once that has rendered in the "
        "background."
    ),
    responses=OPERATION_RESPONSES,
)
async def delete_thumbnail(
    slug: SlugPath,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_thumbnail_delete"],
        subject=slug,
        request={"slug": slug},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ModelRecord)


def thumbnail_delete_check(slug: str, state: AppState) -> None:
    """The ``model_thumbnail_delete`` operation's check (#1054): the model has a
    thumbnail of its own to remove."""
    try:
        own = state.catalogue.has_own_thumbnail(slug)
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    if not own:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"{slug!r} has no thumbnail of its own to remove")


async def thumbnail_delete_run(slug: str, state: AppState) -> ModelRecord:
    """The ``model_thumbnail_delete`` operation's run (#1054)."""
    try:
        record = await asyncio.to_thread(state.catalogue.delete_thumbnail, slug)
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    except SidecarNotFoundError:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, f"{slug!r} has no thumbnail of its own to remove"
        ) from None
    emit(state.events, ModelEvent(kind="model.updated", slug=slug))
    return record


@router.get(
    "/models/{slug}/readme",
    # `Response`, not `PlainTextResponse`: a response class with a media type of its
    # own adds it to the documented 200 beside `text/markdown`, which is all this
    # route ever answers.
    response_class=Response,
    responses={200: {"content": {"text/markdown": {"schema": {"type": "string"}}}}},
    summary="Model README",
)
def get_readme(slug: SlugPath, catalogue: CatalogueDep) -> Response:
    require_model_exists(catalogue, slug)
    try:
        text = catalogue.read_readme(slug)
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    except SidecarNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"{slug!r} has no README") from None
    return Response(text, media_type="text/markdown; charset=utf-8")


@router.put(
    "/models/{slug}/readme",
    response_model=ModelRecord,
    summary="Set a model's README",
    description=(
        "Sets or replaces the README, as one revision in the model's history named by "
        "`message`. With `base`, a 409 naming the `current` revision when the model has "
        "moved on since, writing nothing (#1067)."
    ),
    responses={**OPERATION_RESPONSES, 409: {"description": "The model is no longer at `base`"}},
)
async def put_readme(
    slug: SlugPath,
    body: ReadmeUpdate,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    catalogue: CatalogueDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    require_model_exists(catalogue, slug)
    if "\x00" in body.content:
        # The same line `_guard_source` draws: the models repository holds text.
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "the README contains a NUL byte, so it is binary, not text",
        )
    # By claim: a README may be as long as a source (#1054).
    claims = ClaimStore(paths.claims)
    claimed = await asyncio.to_thread(claims.hold, body.content.encode())
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_readme_put"],
        subject=slug,
        request={
            "slug": slug,
            "content": claimed.name,
            "message": body.message,
            "base": body.base,
        },
        idempotency_key=idempotency_key,
        claimed=Claimed(claims, [claimed]),
    )
    return operation_answer(result, ModelRecord)


async def readme_put_run(
    slug: str,
    content: str,
    state: AppState,
    *,
    message: str | None = None,
    base: str | None = None,
) -> ModelRecord:
    """The ``model_readme_put`` operation's run (#1054). With ``base``, the write is
    refused unless the model is still at it, checked under the history's lock (#1067)."""
    try:
        record = await asyncio.to_thread(
            partial(
                state.catalogue.write_readme,
                slug,
                content,
                message=message,
                expected_version=base,
            )
        )
    except StaleVersionError as error:
        raise stale_edit(slug, error.expected, error.current) from None
    except GitUnavailableError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "model history is unavailable, so the edit's base cannot be checked",
        ) from None
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    emit(state.events, ModelEvent(kind="model.updated", slug=slug))
    return record


@router.delete(
    "/models/{slug}/readme",
    response_model=ModelRecord,
    summary="Remove a model's README",
    description="Removes the README, as one revision in the model's history.",
    responses=OPERATION_RESPONSES,
)
async def delete_readme(
    slug: SlugPath,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ModelRecord | JSONResponse:
    require_mine(slug)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["model_readme_delete"],
        subject=slug,
        request={"slug": slug},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ModelRecord)


def readme_delete_check(slug: str, state: AppState) -> None:
    """The ``model_readme_delete`` operation's check (#1054): there is a README to remove."""
    require_model_exists(state.catalogue, slug)
    if not state.catalogue.readme_path(slug).is_file():
        raise ApiError(status.HTTP_404_NOT_FOUND, f"{slug!r} has no README to remove")


async def readme_delete_run(slug: str, state: AppState) -> ModelRecord:
    """The ``model_readme_delete`` operation's run (#1054)."""
    try:
        record = await asyncio.to_thread(state.catalogue.delete_readme, slug)
    except ModelNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no model named {slug!r}") from None
    except SidecarNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"{slug!r} has no README to remove") from None
    emit(state.events, ModelEvent(kind="model.updated", slug=slug))
    return record


def install_model_handlers(app: FastAPI) -> None:
    """A model whose model.json on disk cannot be read is a 409 from every route that
    reads it, as a hand-broken `libraries` entry is: the model is in a state only an
    edit of that file fixes, and naming the file beats the bare 500 it would be."""

    @app.exception_handler(InvalidModelMetaError)
    async def _bad_meta(request: Request, exc: InvalidModelMetaError) -> JSONResponse:
        return problem_response(
            request, status.HTTP_409_CONFLICT, str(exc), title="Invalid Model Metadata"
        )
