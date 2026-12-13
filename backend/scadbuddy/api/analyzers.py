"""``/api/v1/analyzers/…`` — print analyzers, their fixes, and decisions (#284).

Run the bundled analyzers over an output or a configuration, preview a fix, apply
one, and record or remove a decision at a scope. The print dialog's analyzer panel
(``frontend/src/components/print/AnalyzerPanel.tsx``) is their UI; the agent's tools
are ``agent/src/tools/analyzers.ts`` (#4966).

**Applying records a decision; it sends nothing.** Apply stores an ``accept`` row in
ScadBuddy's own database, which is the ``write`` tier (AI spec §8.1): reversible by
deleting it. A print applies an accepted fix only when it names it
(``PrintRunRequest.accepted_fixes``, by the decision id), and the print is the outward
action §8.2 approves (the dialog's Print, the agent's approval); ``confirm`` here is not
that approval. ``analyzers/apply.py`` checks each named fix again against that print and
lays only the verified targets over what it sends. What apply
does guarantee is that it lands exactly what was previewed: the preview returns a
fingerprint of the diff, the scope it will be stored at, the subject (output or
configuration) and the base it was judged against, and the apply must carry that
fingerprint back. A target still on the AI spec's §3.2 "to verify" list cannot be
applied at all; the problem names the item it waits on.
"""

from __future__ import annotations

import asyncio
import functools
import logging
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Path, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from scadbuddy.analyzers import builtin
from scadbuddy.analyzers.apply import STALE_PROBLEM, UNVERIFIED_PROBLEM
from scadbuddy.analyzers.builtin import lay_out_for_plate_fit
from scadbuddy.analyzers.component import DecisionsDep
from scadbuddy.analyzers.context import AnalysisContext, AnalysisRequest
from scadbuddy.analyzers.decisions import DecisionStore, new_decision_id, valid_scope
from scadbuddy.analyzers.gather import gather_context, plate_fit_wait
from scadbuddy.analyzers.model import (
    SCOPE_ORDER,
    AnalyzerDiagnostic,
    Decision,
    Fix,
    ScopeKind,
    ScopeRef,
    diff_digest,
    fingerprint,
)
from scadbuddy.analyzers.repaired import LibraryRead, judge_repaired
from scadbuddy.analyzers.runner import (
    AnalysisReport,
    AnalyzerInfo,
    Detail,
    build_report,
    describe,
    run_checks,
)
from scadbuddy.api.deps import (
    CatalogueDep,
    ConfigDep,
    EventsDep,
    FetcherDep,
    HistoryDep,
    OutputsDep,
    PathsDep,
    SettingsStoreDep,
    StateDep,
    UploadsDep,
    downloads_of,
)
from scadbuddy.api.library_print import choices_file, native_library_source
from scadbuddy.api.models import require_model_exists
from scadbuddy.api.params import require_valid_params, schema_of
from scadbuddy.api.printing import native_filaments
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.filaments import (
    FilamentOptions,
    library_choices_key,
    output_choices_key,
)
from scadbuddy.bambuddy.options import library_options_scope
from scadbuddy.bambuddy.output_reader import LocalOutputs
from scadbuddy.bambuddy.print_run import RunRoute, refuse_other_source, run_route
from scadbuddy.bambuddy.print_source import LibrarySource, OutputSource, PrintSource
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.events import AnalyzerDecisionEvent, EventBus, emit
from scadbuddy.core.gitrepo import COMMIT_ID_PATTERN
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import DATABASE_ERRORS, DATABASE_UNAVAILABLE_PROBLEM, ApiError
from scadbuddy.filament.component import FilamentDep
from scadbuddy.filament.inventory import FilamentInventory, SbSpoolReads
from scadbuddy.library.catalogue import Catalogue, declares_pipeline
from scadbuddy.library.outputs import OUTPUT_ID_PATTERN, OutputMeta, OutputStore, require_output
from scadbuddy.library.settings_store import ModelPrintChoices, SettingsStore, StoredSettings
from scadbuddy.library.slugs import MAX_MODEL_ID_LENGTH, MODEL_ID_PATTERN
from scadbuddy.print_library.component import PrintLibraryDep
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.print_library.reads import served_reads
from scadbuddy.printers.component import Printers, PrintersDep
from scadbuddy.printers.hot_path import native_backends
from scadbuddy.render.provenance import source_version
from scadbuddy.render.read_budget import ReadBudget, budget_of
from scadbuddy.render.runner import OpenSCADError, with_defaults
from scadbuddy.render.schema import CustomizerSchema, ParamValue
from scadbuddy.store.download_cache import DownloadCache

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/analyzers", tags=["analyzers"])

#: Problem ``type`` URIs, as ``bambuddy/errors.py`` spells its own.
CONFIRMATION_PROBLEM = "https://scadbuddy.dev/problems/confirmation-required"
SCOPE_PROBLEM = "https://scadbuddy.dev/problems/analyzer-scope"
UNKNOWN_RULE_PROBLEM = "https://scadbuddy.dev/problems/analyzer-unknown-rule"

DIAGNOSTIC_ID_PATTERN = r"^SB[0-9]{4}$"
#: Where an applied diff would land, and what applying does today.
ROUTE_NOTE = (
    "Applying records this diff as a decision at its scope; it sends nothing. A print "
    "that names the accepted fix is checked against it again and slices and queues with "
    "the diff; that print is the outward action AI spec §8.2 approves."
)


class AnalysisTarget(BaseModel):
    """An output, a configuration (a template and one parameter set), or a file in
    Bambuddy's library (#1753).

    A configuration is judged on the newest output rendered with exactly those
    parameters when there is one; without one, the analyzers that need a render are
    skipped and say so. A library file is judged as any print is: its mesh read from
    the 3MF the print path fetches, its slots off the file itself.
    """

    model_config = ConfigDict(extra="forbid")

    output_id: str | None = Field(default=None, pattern=OUTPUT_ID_PATTERN)
    slug: str | None = Field(default=None, pattern=MODEL_ID_PATTERN, max_length=MAX_MODEL_ID_LENGTH)
    params: dict[str, ParamValue] | None = None
    library_file_id: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def _one_subject(self) -> AnalysisTarget:
        named = [self.output_id, self.slug, self.library_file_id]
        if sum(value is not None for value in named) != 1:
            raise ValueError(
                "name one of an output_id, a slug (with its params) or a library_file_id"
            )
        if self.output_id is not None and self.params is not None:
            raise ValueError("an output's parameters are its own; params go with a slug")
        return self


class AnalysisRun(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target: AnalysisTarget
    request: AnalysisRequest = Field(default_factory=AnalysisRequest)
    detail: Detail = "simple"


def _refuse_other_target(target: AnalysisTarget, choices_for: str | None) -> None:
    """Refuse a request whose choices were made for another output or library file than
    ``target`` (#10312, `print_run.refuse_other_source`). A configuration target is not
    checked: the dialog has no key for one."""
    if target.output_id is not None:
        refuse_other_source(choices_for, output_choices_key(target.output_id))
    elif target.library_file_id is not None:
        refuse_other_source(choices_for, library_choices_key(target.library_file_id))


class FixRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target: AnalysisTarget
    request: AnalysisRequest = Field(default_factory=AnalysisRequest)
    #: A diagnostic's ``key`` from the run (``SB2001``, ``SB3002:slot-2``).
    diagnostic_key: str = Field(max_length=100)
    fix_id: str = Field(max_length=100)
    #: Where the acceptance would be stored: one of the diagnostic's scopes. Omitted
    #: means the narrowest, this print (or this configuration, when it has no render
    #: yet), which is simple mode's default in #284. It is part of the fingerprint.
    scope: ScopeRef | None = None


class FixPreview(BaseModel):
    diagnostic_id: str
    diagnostic_key: str
    fix: Fix
    #: The scope this preview was made for; the apply must name the same one.
    scope: ScopeRef
    #: Binds the diff, the scope, the subject and the base; the apply carries it back.
    fingerprint: str
    #: Some change reaches the printer (through Bambuddy or the LAN) on a print that
    #: names the accepted fix.
    outward: bool
    #: False while any change waits on an AI spec §3.2 item; ``blockers`` names them.
    applicable: bool
    blockers: list[str]
    #: A human-readable account of the diff, for the confirmation card.
    summary: str
    route_note: str = ROUTE_NOTE


class FixApply(FixRequest):
    fingerprint: str = Field(min_length=64, max_length=64)
    #: The caller confirms the previewed diff. Strict: only JSON ``true`` confirms.
    confirm: StrictBool = False
    reason: str | None = Field(default=None, max_length=500)


class DecisionCreate(BaseModel):
    """Ignore or suppress a diagnostic at a scope. Accepting goes through a fix's
    apply, which is where its diff is confirmed."""

    model_config = ConfigDict(extra="forbid")

    diagnostic_id: str = Field(pattern=DIAGNOSTIC_ID_PATTERN)
    #: One instance (a diagnostic ``key``: the rule id, or the rule id, a colon and what
    #: tells its findings apart), or ``null`` for every instance of the rule.
    instance: str | None = Field(default=None, min_length=1, max_length=100)
    kind: Literal["ignore", "suppress"]
    scope: ScopeRef
    reason: str | None = Field(default=None, max_length=500)
    enforced: StrictBool = False
    #: Needed to enforce a suppression of an ``error`` rule over every narrower scope.
    confirm: StrictBool = False

    @model_validator(mode="after")
    def _well_formed(self) -> DecisionCreate:
        if self.kind == "suppress" and not (self.reason and self.reason.strip()):
            raise ValueError("a suppression needs a reason, as #pragma warning disable does")
        if self.instance is not None and not (
            self.instance == self.diagnostic_id
            or self.instance.startswith(f"{self.diagnostic_id}:")
        ):
            raise ValueError(
                f"an instance of {self.diagnostic_id} is {self.diagnostic_id!r} or starts "
                f"with {self.diagnostic_id + ':'!r}"
            )
        return self


def _require_scope(scope: ScopeRef) -> None:
    if not valid_scope(scope):
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{scope.key!r} is not a {scope.kind} scope key",
            type_=SCOPE_PROBLEM,
        )


def _unavailable(error: Exception) -> ApiError:
    logger.warning("the analyzer decision store is unavailable", exc_info=error)
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        f"the analyzer decision store cannot be reached ({type(error).__name__})",
        type_=DATABASE_UNAVAILABLE_PROBLEM,
    )


def _stored[T](call: Callable[[], T]) -> T:
    """Run a store call, answering 503 rather than 500 when the database is down."""
    try:
        return call()
    except DATABASE_ERRORS as error:
        raise _unavailable(error) from None


@dataclass(frozen=True)
class ParamsCheck:
    """Refuses a configuration's params the way the render route does (#995): a
    configuration a render would 422 is not one the analyzers can judge, and judging it
    anyway answers "Nothing to report" for input that is wrong."""

    catalogue: CatalogueDep
    paths: PathsDep
    history: HistoryDep
    config: ConfigDep
    fetcher: FetcherDep

    async def __call__(self, target: AnalysisTarget) -> SchemaAt | None:
        """The schemas `_newest_render` matches at, for a target that names a template;
        None for one that does not."""
        if target.slug is None:
            return None
        require_model_exists(self.catalogue, target.slug)
        if target.params:
            _, schema = await schema_of(
                target.slug,
                None,
                paths=self.paths,
                history=self.history,
                config=self.config,
                fetcher=self.fetcher,
            )
            require_valid_params(schema, target.params)
        return SchemaAt(self, target.slug)


@dataclass
class SchemaAt:
    """The schema of ``slug`` at each revision an output was rendered at, read once
    each, and only when `_newest_render` needs it (#4774)."""

    check: ParamsCheck
    slug: str
    read: dict[str | None, CustomizerSchema | None] = field(default_factory=dict)

    async def __call__(self, version: str | None) -> CustomizerSchema | None:
        """None for a pipeline template, whose params need not be `model.scad`'s, or
        for a revision with no schema to read: then the params are matched as sent."""
        if version not in self.read:
            check = self.check
            # A version that is no commit (a content hash, where there is no history)
            # can only be read as the live source, and only while that is still it.
            commit = version is not None and re.fullmatch(COMMIT_ID_PATTERN, version)
            try:
                source, schema = await schema_of(
                    self.slug,
                    version if commit else None,
                    paths=check.paths,
                    history=check.history,
                    config=check.config,
                    fetcher=check.fetcher,
                )
                pipeline = await asyncio.to_thread(declares_pipeline, source.scad.parent, self.slug)
                current = commit or version in (
                    source.version,
                    await asyncio.to_thread(source_version, source.scad.parent),
                )
                self.read[version] = None if pipeline or not current else schema
            except (ApiError, OpenSCADError):
                self.read[version] = None
        return self.read[version]


ParamsCheckDep = Annotated[ParamsCheck, Depends()]


async def _analysis_files() -> AsyncIterator[AsyncExitStack]:
    """What a route's analysis holds open while its analyzers run: the output's 3MF
    from the blob store as a temporary file (#7256), removed when the route ends."""
    async with AsyncExitStack() as stack:
        yield stack


AnalysisFilesDep = Annotated[AsyncExitStack, Depends(_analysis_files)]


def _subject(
    target: AnalysisTarget, outputs: OutputStore, catalogue: Catalogue
) -> tuple[str | None, dict[str, ParamValue], OutputMeta | None]:
    """The subject's template, params and output; a configuration's output is found
    after, by `_newest_render`."""
    if target.library_file_id is not None:
        return None, {}, None
    if target.output_id is not None:
        output = require_output(outputs, target.output_id)
        return output.slug, outputs.params(output.id), output
    assert target.slug is not None
    require_model_exists(catalogue, target.slug)
    return target.slug, target.params or {}, None


async def _newest_render(
    slug: str,
    params: dict[str, ParamValue],
    outputs: OutputStore,
    schema_at: Callable[[str | None], Awaitable[CustomizerSchema | None]] | None,
) -> OutputMeta | None:
    """The newest output of ``slug`` rendered with ``params``. A render fills the params
    a request omits at their defaults, so an output records them whole, and one saved
    before that records them as sent (#4774). One whose params differ is compared again
    with both sides filled at the defaults of the revision it was rendered at, so a
    default that changed since never makes an output match what it did not render."""
    for row in await asyncio.to_thread(outputs.list_for, slug):
        recorded = await asyncio.to_thread(outputs.params, row.id)
        if recorded == params:
            return row
        schema = await schema_at(row.model_version) if schema_at is not None else None
        if schema is not None and with_defaults(schema, recorded) == with_defaults(schema, params):
            return row
    return None


def _remembered(
    library_file: int | None, slug: str | None, settings: StoredSettings
) -> ModelPrintChoices | None:
    """What the dialog reopens with for this subject: a library file's (#313; a per-print
    copy's are its source's, `choices_file`), else the template's, both in the one store
    under the subject's options scope (#1754)."""
    scope = library_options_scope(library_file) if library_file is not None else slug
    return settings.model_print_choices.get(scope) if scope is not None else None


async def analysis_context(
    target: AnalysisTarget,
    request: AnalysisRequest,
    outputs: OutputStore,
    catalogue: Catalogue,
    store: SettingsStore,
    uploads: BambuddyUploadStore,
    paths: DataPaths,
    budget: ReadBudget,
    downloads: DownloadCache | None = None,
    native: NativeLibrary | None = None,
    printers: Printers | None = None,
    inventory: FilamentInventory | None = None,
    schema: SchemaAt | None = None,
    reads: SbSpoolReads | None = None,
    *,
    stack: AsyncExitStack,
    repair_wait: bool = False,
    geometry_wait: float | None = None,
) -> AnalysisContext:
    """``inventory`` reads the SB spool in a native route's trays; ``reads`` the SB
    spools Bambuddy's path offers (#6262 Task 7). ``stack`` holds the output's 3MF
    while the caller runs the analyzers on the context (#7256): the caller closes it
    after the run.

    A request with ``repair_mesh`` on is judged on the repaired copy the print slices
    (#10191, `analyzers/repaired.py` `judge_repaired`), by every caller alike: the
    run route, the fix routes and a print's accepted fixes. ``repair_wait`` waits for a
    repair that still runs (a print's accepted fixes, which must be judged); without
    it the context says the repair is pending. ``geometry_wait`` is how long the mesh's
    analysis is waited for, in seconds (#10194): past it the context is
    `geometry_pending`. ``None`` (the fix routes, a print's accepted fixes) waits at
    most `analyzers/gather.py` `GEOMETRY_WAIT_END_S`."""
    began = asyncio.get_running_loop().time()
    slug, params, meta = await asyncio.to_thread(_subject, target, outputs, catalogue)
    if meta is None and target.output_id is None and slug is not None:
        meta = await _newest_render(slug, params, outputs, schema)
    settings = store.load()
    library_file = (
        await choices_file(target.library_file_id, uploads, store)
        if target.library_file_id is not None
        else None
    )
    remembered = _remembered(library_file, slug, settings)
    # The template's slicer defaults as the print run reads them (`LocalOutputs`, the
    # run's `OutputSource.print_settings`), so plate fit judges the tower the send lays
    # out. A model.json that refuses them is the run's 409, which the print check says;
    # plate fit then reads none.
    print_settings = (
        (await LocalOutputs(outputs, catalogue).print_settings(meta))[0] if meta is not None else {}
    )
    # What both paths below judge, built once so they cannot drift apart (#4685).
    gather = functools.partial(
        gather_context,
        outputs=outputs,
        settings=settings,
        slug=slug,
        params=params,
        request=request,
        meta=meta,
        remembered=remembered,
        library_subject=target.library_file_id,
        cache=paths.cache,
        budget=budget,
        downloads=downloads,
        native=native,
        reads=reads,
        print_settings=print_settings,
        geometry_wait=geometry_wait,
        stack=stack,
    )

    async def repaired(context: AnalysisContext, *, on_native: bool) -> AnalysisContext:
        """``context`` on the mesh the print slices (#10191)."""
        if request.repair_mesh is not True:
            return context
        if target.library_file_id is None:
            if meta is not None:
                await judge_repaired(
                    context,
                    None,
                    OutputSource(store=outputs, meta=meta, uploads=uploads, settings=settings),
                    warnings=meta.warnings,
                    wait=repair_wait,
                    geometry_wait=geometry_wait,
                    stack=stack,
                )
                # The repaired copy is another file: plate fit's layout is its own (#10249).
                await lay_out_for_plate_fit(context, plate_fit_wait(began, geometry_wait))
            return context
        async with AsyncExitStack() as held:
            try:
                # As the library file's own check reads it (`check_for_library`).
                client = (
                    await held.enter_async_context(client_for(settings))
                    if settings.bambuddy_url and not on_native
                    else None
                )
                source = await LibrarySource.load(
                    client,
                    target.library_file_id,
                    uploads=uploads,
                    settings=settings,
                    files=served_reads(target.library_file_id, client, native),
                )
                await judge_repaired(
                    context,
                    client,
                    source,
                    library=LibraryRead(budget),
                    wait=repair_wait,
                    stack=stack,
                )
            except ApiError as error:
                # The file's own read says why in `inputs`; the repair adds nothing.
                logger.info("no mesh repair was read for the analyzers: %s", error.detail)
        return context

    route: RunRoute | None = None
    #: Why the named registry printer cannot be judged (gone, a disagreeing pair): the
    #: analysis goes on without it, as `dialog_route` would, and says so.
    refused: str | None = None
    if (
        request.printer is not None
        and printers is not None
        and inventory is not None
        and native_backends(settings)
    ):
        # `dialog_route`'s own resolution, with the refusal kept for the report.
        try:
            resolved = await run_route(
                settings,
                printers.store,
                printers.reports,
                printer=request.printer,
                printer_id=request.printer_id,
                asked=request.path,
            )
        except ApiError as error:
            refused = error.detail
        else:
            route = resolved if resolved.native else None
    if route is not None:
        assert inventory is not None
        # The dialog's own native reads (#4629): the trays from the LAN report, the SB
        # spool in each (#6262), the file from the native library; no Bambuddy call.
        on_route, trays_held = route, inventory

        async def trays() -> FilamentOptions | None:
            source: PrintSource
            if target.library_file_id is not None:
                source = await native_library_source(
                    target.library_file_id,
                    native,
                    store,
                    uploads,
                    paths,
                    budget=budget,
                    downloads=downloads,
                )
            elif meta is not None:
                source = OutputSource(store=outputs, meta=meta, uploads=uploads, settings=settings)
            else:
                return None
            return await native_filaments(
                source,
                on_route,
                trays_held,
                plate_id=request.plate_id,
                all_plates=request.all_plates,
                plate_ids=request.plate_ids,
            )

        return await repaired(await gather(route=route, trays=trays), on_native=True)
    library_file_id: int | None = None
    if meta is not None:
        # Any copy will do: every one is this output's 3MF, and the filament read only
        # needs the plate's slots.
        copies = await uploads.for_output(meta.id)
        library_file_id = copies[-1].id if copies else None
    return await repaired(
        await gather(library_file_id=library_file_id, refused=refused), on_native=False
    )


def _find_fix(context: AnalysisContext, body: FixRequest) -> tuple[AnalyzerDiagnostic, Fix]:
    diagnostics, _ = run_checks(context)
    diagnostic = next((row for row in diagnostics if row.key == body.diagnostic_key), None)
    if diagnostic is None:
        if context.geometry_pending:
            # #10194: the mesh checks did not run, so a mesh finding is not "not reported
            # any more". The measurement runs on; the same request sent again reads it.
            raise ApiError(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "the mesh of this file is still being measured, so this fix cannot be "
                "checked yet. Try again in a minute.",
            )
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"{body.diagnostic_key} is not reported for this print (any more)",
        )
    fix = next((row for row in diagnostic.fixes if row.id == body.fix_id), None)
    if fix is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"{body.diagnostic_key} offers no fix {body.fix_id!r}",
        )
    return diagnostic, fix


def _fix_scope(
    context: AnalysisContext, diagnostic: AnalyzerDiagnostic, asked: ScopeRef | None
) -> ScopeRef:
    """The scope a fix is previewed and applied at: one this finding falls in."""
    if asked is not None:
        _require_scope(asked)
    scopes = context.scopes_for(diagnostic.slots)
    scope = asked or scopes[-1]
    if scope not in scopes:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{diagnostic.key} on this print is not in the {scope.kind} scope {scope.key!r}",
            type_=SCOPE_PROBLEM,
        )
    return scope


def _fingerprint(
    context: AnalysisContext, diagnostic: AnalyzerDiagnostic, fix: Fix, scope: ScopeRef
) -> str:
    return fingerprint(
        diagnostic.key,
        fix,
        scope=scope,
        subject=context.subject,
        base=context.base.identity(),
    )


def _describe_change(fix: Fix) -> str:
    lines = []
    for item in fix.changes:
        slot = f" (slot {item.slot_id})" if item.slot_id is not None else ""
        base = repr(item.base) if item.base_known else "unknown"
        unit = f" {item.unit}" if item.unit else ""
        lines.append(f"{item.setting}{slot}: {base} \u2192 {item.proposed!r}{unit} [{item.target}]")
    return "; ".join(lines)


def _publish(events: EventBus, decision: Decision, action: Literal["recorded", "removed"]) -> None:
    emit(
        events,
        AnalyzerDecisionEvent(
            decision_id=decision.id,
            diagnostic_id=decision.diagnostic_id,
            scope=decision.scope.kind,
            scope_key=decision.scope.key,
            action=action,
        ),
    )


def _record(store: DecisionStore, events: EventBus, decision: Decision) -> None:
    """Store ``decision``; the one it replaced is announced removed, then it recorded."""
    replaced = _stored(lambda: store.put(decision))
    if replaced is not None and replaced.id != decision.id:
        _publish(events, replaced, "removed")
    _publish(events, decision, "recorded")


@router.get("", response_model=list[AnalyzerInfo], summary="Every analyzer, with its sources")
def list_analyzers() -> list[AnalyzerInfo]:
    """The bundled analyzers: id, severity, category, the inputs each needs, the fixes
    it can offer, and the sources it cites (URL and quoted line)."""
    return describe()


#: How long `POST /analyzers/run` waits for the mesh's analysis (#10194), seconds. A
#: large file's takes longer (measured in `docs/features/print-dialog-and-slicing.md`,
#: "The check answers before the slow parts"): the report then says
#: ``geometry_pending``, and the analysis runs on for the next run to read.
RUN_GEOMETRY_WAIT_S = 3.0


@router.post("/run", response_model=AnalysisReport, summary="Run the analyzers")
async def post_run(
    body: AnalysisRun,
    outputs: OutputsDep,
    uploads: UploadsDep,
    catalogue: CatalogueDep,
    store: SettingsStoreDep,
    decisions: DecisionsDep,
    check: ParamsCheckDep,
    paths: PathsDep,
    state: StateDep,
    library: PrintLibraryDep,
    printers: PrintersDep,
    filament: FilamentDep,
    stack: AnalysisFilesDep,
) -> AnalysisReport:
    """Judge an output or a configuration against the print request it would go out
    with (the spool-first base, #335: printer, filament plan, nozzles, quality, plate).

    Reads only: nothing is uploaded, sliced or queued. An input that cannot be read
    (no Bambuddy, no choices yet, an output not uploaded yet, a missing API-key scope)
    is listed in ``inputs`` with the reason, and the analyzers needing it in
    ``skipped``.

    ``detail=simple`` returns the headline and the open findings with their sources and
    fixes; ``advanced`` adds evidence, locations, explanations, and the suppressed,
    ignored and ``hidden`` findings with the decision behind each.

    While a large file's mesh is still measured, ``geometry_pending`` is true and the
    mesh checks are in ``skipped``: run again.

    With a database that cannot be reached, the analyzers still run;
    ``decisions_available`` is false and ``decisions_reason`` says why.
    """
    _refuse_other_target(body.target, body.request.choices_for)
    schema = await check(body.target)
    budget = budget_of(state.settings, body.request.read_budget)
    context = await analysis_context(
        body.target,
        body.request,
        outputs,
        catalogue,
        store,
        uploads,
        paths,
        budget,
        downloads_of(state),
        await library.serving_native(),
        printers,
        filament.inventory,
        schema=schema,
        reads=filament.reads,
        stack=stack,
        geometry_wait=RUN_GEOMETRY_WAIT_S,
    )
    try:
        stored = await asyncio.to_thread(decisions.list, scopes=context.scopes())
    except DATABASE_ERRORS as error:
        logger.warning("could not read analyzer decisions", exc_info=error)
        return await asyncio.to_thread(
            build_report,
            context,
            [],
            detail=body.detail,
            decisions_unavailable=(
                f"the decision store cannot be reached ({type(error).__name__}), so no "
                "decisions were applied"
            ),
        )
    # The analyzers read the 3MF (a blob's temporary file): in a thread, off the loop.
    return await asyncio.to_thread(build_report, context, stored, detail=body.detail)


@router.post("/fixes/preview", response_model=FixPreview, summary="Preview a fix")
async def post_preview(
    body: FixRequest,
    outputs: OutputsDep,
    uploads: UploadsDep,
    catalogue: CatalogueDep,
    store: SettingsStoreDep,
    check: ParamsCheckDep,
    paths: PathsDep,
    state: StateDep,
    library: PrintLibraryDep,
    printers: PrintersDep,
    filament: FilamentDep,
    stack: AnalysisFilesDep,
) -> FixPreview:
    """The fix's whole diff, where each line would land, whether it can be applied yet,
    and the fingerprint an apply confirms against (diff, scope, subject and base).
    Changes nothing."""
    _refuse_other_target(body.target, body.request.choices_for)
    schema = await check(body.target)
    budget = budget_of(state.settings, body.request.read_budget)
    context = await analysis_context(
        body.target,
        body.request,
        outputs,
        catalogue,
        store,
        uploads,
        paths,
        budget,
        downloads_of(state),
        await library.serving_native(),
        printers,
        filament.inventory,
        schema=schema,
        reads=filament.reads,
        stack=stack,
    )
    # The checks read the 3MF (a blob's temporary file): in a thread, off the loop.
    diagnostic, fix = await asyncio.to_thread(_find_fix, context, body)
    scope = _fix_scope(context, diagnostic, body.scope)
    blockers = fix.blockers
    return FixPreview(
        diagnostic_id=diagnostic.id,
        diagnostic_key=diagnostic.key,
        fix=fix,
        scope=scope,
        fingerprint=_fingerprint(context, diagnostic, fix, scope),
        outward=fix.outward,
        applicable=not blockers,
        blockers=blockers,
        summary=_describe_change(fix),
    )


@router.post("/fixes/apply", response_model=Decision, summary="Apply a previewed fix")
async def post_apply(
    body: FixApply,
    outputs: OutputsDep,
    uploads: UploadsDep,
    catalogue: CatalogueDep,
    store: SettingsStoreDep,
    decisions: DecisionsDep,
    events: EventsDep,
    check: ParamsCheckDep,
    paths: PathsDep,
    state: StateDep,
    library: PrintLibraryDep,
    printers: PrintersDep,
    filament: FilamentDep,
    stack: AnalysisFilesDep,
) -> Decision:
    """Record the fix as accepted at ``scope``: its diff joins the effective diff
    (``accepted_changes``) of every later run in that scope while the diff is unchanged.

    Nothing is sent to Bambuddy: this is a ``write`` to ScadBuddy's own database,
    removable with ``DELETE /analyzers/decisions/{id}``. See the module docstring for
    what a send that consumes it must do.

    Refused, in this order: a configuration's params a render would refuse (422,
    naming them in ``parameters``); a scope this finding does not fall in (422); a fingerprint
    that differs from the one this apply computes, because the diff, the scope, the
    print or its base moved since the preview (409, ``analyzer-fix-stale``); a change
    whose target is still unverified (409, ``analyzer-fix-unverified``, naming the §3.2
    items in ``to_verify``); no ``confirm: true`` (428, ``confirmation-required``).
    """
    _refuse_other_target(body.target, body.request.choices_for)
    schema = await check(body.target)
    budget = budget_of(state.settings, body.request.read_budget)
    context = await analysis_context(
        body.target,
        body.request,
        outputs,
        catalogue,
        store,
        uploads,
        paths,
        budget,
        downloads_of(state),
        await library.serving_native(),
        printers,
        filament.inventory,
        schema=schema,
        reads=filament.reads,
        stack=stack,
    )
    # The checks read the 3MF (a blob's temporary file): in a thread, off the loop.
    diagnostic, fix = await asyncio.to_thread(_find_fix, context, body)
    scope = _fix_scope(context, diagnostic, body.scope)
    if _fingerprint(context, diagnostic, fix, scope) != body.fingerprint:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "the diff, its scope, the print or its base differ from the preview; preview it again",
            # No new fingerprint here: confirming means confirming a diff that was shown.
            type_=STALE_PROBLEM,
        )
    blockers = fix.blockers
    if blockers:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "this fix cannot be applied until where its settings land is verified",
            type_=UNVERIFIED_PROBLEM,
            to_verify=blockers,
        )
    if not body.confirm:
        raise ApiError(
            428,
            "confirm the previewed diff to record it",
            title="Precondition Required",
            type_=CONFIRMATION_PROBLEM,
            summary=_describe_change(fix),
        )
    decision = Decision(
        id=new_decision_id(),
        diagnostic_id=diagnostic.id,
        instance=diagnostic.key,
        kind="accept",
        scope=scope,
        reason=body.reason,
        fix_id=fix.id,
        fingerprint=body.fingerprint,
        diff_digest=diff_digest(fix),
        changes=fix.changes,
    )
    await asyncio.to_thread(_record, decisions, events, decision)
    return decision


@router.get("/decisions", response_model=list[Decision], summary="Recorded decisions")
def list_decisions(
    decisions: DecisionsDep,
    scope: Annotated[ScopeKind | None, Query()] = None,
    scope_key: Annotated[str | None, Query(max_length=200)] = None,
    diagnostic_id: Annotated[str | None, Query(pattern=DIAGNOSTIC_ID_PATTERN)] = None,
) -> list[Decision]:
    """Every decision, or those at one scope kind (and key), or about one rule.
    Broadest scope first, then oldest first."""
    if scope_key is not None and scope is None:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "scope_key needs the scope it belongs to"
        )
    found = [
        row
        for row in _stored(lambda: decisions.list(diagnostic_id=diagnostic_id))
        if (scope is None or row.scope.kind == scope)
        and (scope_key is None or row.scope.key == scope_key)
    ]
    return sorted(found, key=lambda row: (SCOPE_ORDER.index(row.scope.kind), row.created_at))


@router.post(
    "/decisions",
    response_model=Decision,
    status_code=status.HTTP_201_CREATED,
    summary="Ignore or suppress a diagnostic at a scope",
)
def post_decision(body: DecisionCreate, decisions: DecisionsDep, events: EventsDep) -> Decision:
    """Replaces an earlier decision about the same rule and instance at the same scope
    (announced as ``removed``, then this one as ``recorded``).

    ScadBuddy's own state, reversible by deleting it (AI spec §8.1's ``write`` tier).
    ``enforced`` makes a broad decision win over narrower ones; enforcing the
    suppression of an ``error`` rule also needs ``confirm: true``, since it hides that
    problem from every print in the scope.
    """
    _require_scope(body.scope)
    rule = next((row for row in builtin.BUILTIN if row.id == body.diagnostic_id), None)
    if rule is None:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"there is no analyzer {body.diagnostic_id}",
            type_=UNKNOWN_RULE_PROBLEM,
        )
    if body.kind == "suppress" and body.enforced and rule.severity == "error" and not body.confirm:
        raise ApiError(
            428,
            f"enforcing a suppression of {rule.id} ({rule.title}, an error) hides it from "
            "every print in the scope; confirm it",
            title="Precondition Required",
            type_=CONFIRMATION_PROBLEM,
        )
    decision = Decision(
        id=new_decision_id(),
        diagnostic_id=body.diagnostic_id,
        instance=body.instance,
        kind=body.kind,
        scope=body.scope,
        reason=body.reason.strip() if body.reason else None,
        enforced=body.enforced,
    )
    _record(decisions, events, decision)
    return decision


@router.delete(
    "/decisions/{decision_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a decision",
)
def delete_decision(
    decision_id: Annotated[str, Path(pattern=r"^[0-9a-f]{32}$")],
    decisions: DecisionsDep,
    events: EventsDep,
) -> Response:
    gone = _stored(lambda: decisions.remove(decision_id))
    if gone is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no decision with id {decision_id!r}")
    _publish(events, gone, "removed")
    return Response(status_code=status.HTTP_204_NO_CONTENT)
