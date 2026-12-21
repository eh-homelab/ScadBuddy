"""Reading activity (spec 2026-10-09 §6, §7): the list, its facets and one row.

Every request reads everything, as the browser does: a non-browser principal is held
to its own rows by the agent's activity tools. Unknown query parameters answer 400:
FastAPI would ignore them, and a misspelt filter would then list everything.

No ``from __future__ import annotations``: FastAPI reads the dependency annotations at
runtime (``api/components.py``).
"""

import asyncio
import contextlib
import logging
import math
import re
from collections.abc import Mapping
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel

from scadbuddy.activity.component import ACTIVITY, ActivityComponent
from scadbuddy.activity.index import (
    DEFAULT_LIMIT,
    MAX_LIMIT,
    MAX_SUBJECTS,
    ActivityFilter,
    Count,
    decode_cursor,
)
from scadbuddy.activity.kinds import KindRegistry
from scadbuddy.activity.models import STATUSES, ActivityRow, ActivityStatus, Facet, FacetType
from scadbuddy.activity.subject_labels import SubjectLabels
from scadbuddy.api.components import component_dep
from scadbuddy.api.deps import CatalogueDep, OutputsDep
from scadbuddy.core.paths import is_builtin
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import Catalogue
from scadbuddy.library.outputs import OUTPUT_ID_PATTERN, OutputNotFoundError, OutputStore
from scadbuddy.operations.activity import TITLE_NAME_CHARS
from scadbuddy.printers.component import Printers, PrintersDep

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/activity", tags=["activity"])

ActivityDep = Annotated[ActivityComponent, component_dep(ACTIVITY)]

UNKNOWN_PARAMETER = "https://scadbuddy.dev/problems/unknown-parameter"
BAD_CURSOR = "https://scadbuddy.dev/problems/bad-cursor"
BAD_VALUE = "https://scadbuddy.dev/problems/bad-parameter-value"
FACET_PREFIX = "facet."
LIST_PARAMS = frozenset(
    {
        "kind",
        "status",
        "principal",
        "session",
        "via_tool",
        "subject",
        "since",
        "until",
        "parent",
        "q",
        "cursor",
        "limit",
        "advanced",
    }
)
#: The row's fields an answer carries only with ``?advanced=1``.
ADVANCED_FIELDS = frozenset({"workflow_id", "run_id", "traceparent", "source"})
#: The raw keys of a row's ``detail`` an answer leaves out without ``?advanced=1``.
ADVANCED_DETAIL = frozenset({"request", "result", "error"})


class ActivityItem(BaseModel):
    """An activity row as answered: the fields in ``ADVANCED_FIELDS`` are left out, and
    ``detail`` has no raw ``request``/``result``/``error``, unless ``?advanced=1``.
    ``source_id`` and ``facets`` are in every answer: the Activity page's renderers read
    the row's record and facets in Simple mode."""

    id: str
    kind: str
    principal: str | None
    session: str | None
    via_tool: str | None
    #: The flow run whose host call made the row (#11073), or None.
    flow_run: str | None = None
    subject: str
    status: ActivityStatus
    title: str
    parent_id: str | None
    detail: dict[str, Any]
    created_at: datetime | None
    updated_at: datetime | None
    finished_at: datetime | None
    facets: dict[str, Any] | None = None
    source: str | None = None
    source_id: str | None = None
    workflow_id: str | None = None
    run_id: str | None = None
    traceparent: str | None = None


def _item(row: ActivityRow, advanced: bool) -> ActivityItem:
    fields = row.model_dump()
    if not advanced:
        fields = {k: v for k, v in fields.items() if k not in ADVANCED_FIELDS}
        fields["detail"] = _plain(row.detail)
    return ActivityItem(**fields)


def _plain(detail: Mapping[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in detail.items() if k not in ADVANCED_DETAIL}


class ActivityPage(BaseModel):
    items: list[ActivityItem]
    next_cursor: str | None
    #: #5596 — with several ``subject``: by subject as sent, the ``cursor`` of its next
    #: page for a list of that one subject; a subject with no more rows is not named.
    subject_cursors: dict[str, str] | None = None


class FacetOption(BaseModel):
    #: What the filter sends (`facet.<name>=<value>`).
    value: str
    #: How it reads.
    label: str


class FacetOut(BaseModel):
    name: str
    type: FacetType
    label: str
    filterable: bool
    #: The values the filter offers, named (#4442 review: a printer's uuid by its name);
    #: none for a free-text filter, or when they could not be read.
    options: list[FacetOption] | None = None


class KindOut(BaseModel):
    key: str
    label: str
    facets: list[FacetOut]


class CountOut(BaseModel):
    value: str
    count: int
    #: How a subject reads, where ScadBuddy knows it (#3856): the model's name for a
    #: slug, the output's for ``output:<id>``. The value stays the filter.
    label: str | None = None


class ActivityFacets(BaseModel):
    kinds: list[KindOut]
    statuses: list[ActivityStatus]
    principals: list[CountOut]
    tools: list[CountOut]
    subjects: list[CountOut]
    #: How much of a project's name (``project-name:<name>``) a subject's completion label shows,
    #: as much as an operation's title does (#4003).
    subject_name_chars: int


class LinkOut(BaseModel):
    rel: str
    label: str
    href: str


class ActivityDetail(BaseModel):
    #: The row; its advanced fields only with ``?advanced=1``.
    row: ActivityItem
    children: list[ActivityItem]
    links: list[LinkOut]
    detail: dict[str, Any]


def _no_nul(request: Request, *values: str) -> None:
    """A NUL byte in any query parameter or path value is 400, before it reaches
    Postgres (whose text cannot hold one)."""
    texts = [*values, *(t for item in request.query_params.multi_items() for t in item)]
    if any("\x00" in text for text in texts):
        raise ApiError(400, "a query parameter or path holds a NUL byte")


def _unknown(request: Request, allowed: frozenset[str]) -> None:
    for name in request.query_params:
        if name not in allowed:
            raise ApiError(400, f"unknown query parameter {name!r}", type_=UNKNOWN_PARAMETER)


def _facet_filters(request: Request, kinds: KindRegistry, selected: list[str]) -> dict[str, Any]:
    """The ``facet.<name>`` parameters, each a filterable facet of a selected kind, as
    the JSON value the row's facets hold; anything else not in ``LIST_PARAMS`` is 400."""
    facets: dict[str, Any] = {}
    for name, value in request.query_params.multi_items():
        if name in LIST_PARAMS:
            continue
        if not name.startswith(FACET_PREFIX):
            raise ApiError(400, f"unknown query parameter {name!r}", type_=UNKNOWN_PARAMETER)
        facet_name = name.removeprefix(FACET_PREFIX)
        declared = [kinds.facet(k, facet_name) for k in selected]
        facet = next((f for f in declared if f is not None and f.filterable), None)
        if facet is None:
            raise ApiError(
                400,
                f"no selected kind declares a filterable facet {facet_name!r}",
                type_=UNKNOWN_PARAMETER,
            )
        facets[facet_name] = _facet_value(facet, value)
    return facets


def _facet_value(facet: Facet, value: str) -> Any:
    if facet.type == "number":
        with contextlib.suppress(ValueError):
            return int(value)
        try:
            number = float(value)
        except ValueError:
            number = math.nan
        if not math.isfinite(number):
            raise ApiError(400, f"facet {facet.name!r} is a number", type_=BAD_VALUE)
        return number
    if facet.type == "bool":
        if value not in ("true", "false"):
            raise ApiError(400, f"facet {facet.name!r} is true or false", type_=BAD_VALUE)
        return value == "true"
    return value


@router.get("", response_model=ActivityPage, response_model_exclude_unset=True)
async def list_activity(
    request: Request,
    activity: ActivityDep,
    kind: Annotated[list[str] | None, Query()] = None,
    status: Annotated[list[ActivityStatus] | None, Query()] = None,
    principal: str | None = None,
    session: str | None = None,
    via_tool: str | None = None,
    subject: Annotated[list[str] | None, Query()] = None,
    since: datetime | None = None,
    until: datetime | None = None,
    parent: str | None = None,
    q: str | None = None,
    cursor: str | None = None,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    advanced: bool = False,
) -> ActivityPage:
    """Newest first, a page at a time: pass ``next_cursor`` back as ``cursor``. Filter
    by any field, and by ``facet.<name>=<value>`` for a filterable facet of a selected
    ``kind``. #5596 — ``subject`` repeated (up to 200) reads each subject's newest
    ``limit`` rows in one request, newest first over all, with no ``cursor`` and
    ``next_cursor`` null; ``subject_cursors`` pages each subject on its own."""
    _no_nul(request)
    subjects = subject or []
    if len(subjects) > MAX_SUBJECTS:
        raise ApiError(422, f"at most {MAX_SUBJECTS} subjects", type_=BAD_VALUE)
    if len(subjects) > 1 and cursor is not None:
        raise ApiError(
            400, "a cursor pages one subject: send it with that subject alone", type_=BAD_CURSOR
        )
    kinds = await asyncio.to_thread(activity.kinds)
    facets = _facet_filters(request, kinds, kind or [])
    position = None
    if cursor is not None:
        try:
            position = decode_cursor(cursor)
        except ValueError:
            raise ApiError(400, "cursor is not a next_cursor", type_=BAD_CURSOR) from None
    filters = ActivityFilter(
        kinds=tuple(kind or ()),
        statuses=tuple(status or ()),
        principal=principal,
        session=session,
        via_tool=via_tool,
        subject=subjects[0] if len(subjects) == 1 else None,
        parent=parent,
        q=q,
        since=since,
        until=until,
        facets=facets,
    )
    if len(subjects) > 1:
        found, cursors = await activity.index.list_per_subject(filters, subjects, limit=limit)
        return ActivityPage(
            items=[_item(r, advanced) for r in found],
            next_cursor=None,
            subject_cursors=cursors,
        )
    rows, next_cursor = await activity.index.list(filters, cursor=position, limit=limit)
    return ActivityPage(items=[_item(r, advanced) for r in rows], next_cursor=next_cursor)


def _counts(counts: list[Count], labels: Mapping[str, str] | None = None) -> list[CountOut]:
    return [
        CountOut(value=c.value, count=c.count, label=(labels or {}).get(c.value)) for c in counts
    ]


#: How many subjects (the most frequent) the facets look up a name for (#3856).
LABELLED_SUBJECTS = 100


def _subject_labels(
    subjects: list[Count], catalogue: Catalogue, outputs: OutputStore, kept: SubjectLabels
) -> dict[str, str]:
    """The names ScadBuddy holds for the subjects: a model's, and an output's (its own
    name, else its model's). A library file or project is Bambuddy's, so it has none.
    Each is looked up once per `LABELS_TTL` (#4002)."""
    # The most frequent first: past them a completion label shows its reference, and the facets
    # stay one catalogue read and a bounded number of output reads.
    labels, missing = kept.known(c.value for c in subjects[:LABELLED_SUBJECTS])
    if missing:
        found, settled = _look_up(missing, catalogue, outputs)
        kept.keep(settled, found)
        labels |= found
    return labels


def _look_up(
    values: set[str], catalogue: Catalogue, outputs: OutputStore
) -> tuple[dict[str, str], set[str]]:
    """`_subject_labels`'s names for ``values``, and the values settled: all but those a
    failed read left unknown, which the next facets read asks about again."""
    settled = set(values)
    metas: dict[str, tuple[str | None, str]] = {}
    for value in values:
        if not value.startswith("output:"):
            continue
        output_id = value.removeprefix("output:")
        if not re.fullmatch(OUTPUT_ID_PATTERN, output_id):
            continue  # not an id at all: never let it near the store's paths
        try:
            metas[value] = outputs.name_and_slug(output_id)
        except OutputNotFoundError:
            continue  # deleted (even mid-read): the label keeps its id
        except (OSError, ValueError):
            settled.discard(value)  # its meta unreadable for now: the label keeps its id
    wanted = values | {slug for _, slug in metas.values()}
    names: dict[str, str] = {}
    # A model's id is a bare slug or a built-in's `builtin:<slug>`; every other subject
    # holds a ':' of its own. With no model among them there is nothing to ask the
    # catalogue, and the page refetches facets often.
    models = {value for value in wanted if ":" not in value or is_builtin(value)}
    if models:
        try:
            slugs = [slug for slug in catalogue.slugs() if slug in wanted]
            names = {model.slug: model.name for model in catalogue.list_summaries(slugs)}
        except Exception:  # the facets are the activity index's; a name is only a nicety
            logger.warning("activity facets: no model names from the catalogue", exc_info=True)
            # Every model, and every output named by its model's name, is asked again.
            settled -= models | {v for v, (own, _) in metas.items() if own is None}
    # An output's model is looked up only to name the output; it is no completion of its own.
    labels = {value: name for value, name in names.items() if value in values}
    return labels | _output_labels(metas, names), settled


def _output_labels(
    metas: Mapping[str, tuple[str | None, str]], names: Mapping[str, str]
) -> dict[str, str]:
    """Each output's own name, else its model's."""
    labels: dict[str, str] = {}
    for value, (own, slug) in metas.items():
        name = own or names.get(slug)
        if name:
            labels[value] = name
    return labels


def _printer_options(printers: Printers) -> list[FacetOption] | None:
    """The registry's printers, by name; none when the registry cannot be read."""
    try:
        return [FacetOption(value=row.id, label=row.name) for row in printers.store.list()]
    except Exception:  # the facets are the activity index's; a name is only a nicety
        logger.warning("activity facets: no printer names from the registry", exc_info=True)
        return None


def _facet_out(facet: Facet, options: Mapping[str, list[FacetOption] | None]) -> FacetOut:
    return FacetOut(
        name=facet.name,
        type=facet.type,
        label=facet.label,
        filterable=facet.filterable,
        options=None if facet.options is None else options.get(facet.options),
    )


@router.get("/facets", response_model=ActivityFacets)
async def activity_facets(
    request: Request,
    activity: ActivityDep,
    catalogue: CatalogueDep,
    outputs: OutputsDep,
    printers: PrintersDep,
    since: datetime | None = None,
    until: datetime | None = None,
) -> ActivityFacets:
    """What the query box completes: every kind with its facets, the statuses, and the
    principals, tools and subjects present since ``since`` (default the last 7 days) and
    before ``until`` when given."""
    _no_nul(request)
    _unknown(request, frozenset({"since", "until"}))
    kinds = await asyncio.to_thread(activity.kinds)
    counts = await activity.index.counts(since=since, until=until)
    # Read only when a kind's facet is named by the registry.
    wanted = {f.options for k in kinds.all() for f in k.facets if f.options is not None}
    options: dict[str, list[FacetOption] | None] = {}
    if "printers" in wanted:
        options["printers"] = await asyncio.to_thread(_printer_options, printers)
    return ActivityFacets(
        kinds=[
            KindOut(key=k.key, label=k.label, facets=[_facet_out(f, options) for f in k.facets])
            for k in kinds.all()
        ],
        statuses=list(STATUSES),
        principals=_counts(counts.principals),
        tools=_counts(counts.tools),
        subjects=_counts(
            counts.subjects,
            await asyncio.to_thread(
                _subject_labels, counts.subjects, catalogue, outputs, activity.subject_labels
            ),
        ),
        subject_name_chars=TITLE_NAME_CHARS,
    )


@router.get("/{activity_id}", response_model=ActivityDetail, response_model_exclude_unset=True)
async def get_activity(
    request: Request, activity_id: str, activity: ActivityDep, advanced: bool = False
) -> ActivityDetail:
    """One row with its children, its links and its kind's detail."""
    _no_nul(request, activity_id)
    _unknown(request, frozenset({"advanced"}))
    row = await activity.index.get(activity_id)
    if row is None:
        raise ApiError(404, f"no activity {activity_id!r}")
    children = await activity.index.children(activity_id)
    kinds = await asyncio.to_thread(activity.kinds)
    kind = kinds.get(row.kind)
    links = [] if kind is None else kind.links(row)
    detail = dict(row.detail if kind is None or kind.detail is None else kind.detail(row))
    return ActivityDetail(
        row=_item(row, advanced),
        children=[_item(c, advanced) for c in children],
        links=[LinkOut(rel=link.rel, label=link.label, href=link.href) for link in links],
        detail=detail if advanced else _plain(detail),
    )
