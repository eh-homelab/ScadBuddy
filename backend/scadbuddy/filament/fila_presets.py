"""A new Bambu spool type's slicer presets from its Bambu filament id (#8774, Ruling C1).

An invoice line's proposed spool type can carry ``bambu_fila_id`` (`models.py`
`SpoolTypeCreate`), the ``filament_id`` of Bambu's own presets. The type stores nothing
of it. A new type whose line carries none, and whose brand is Bambu Lab, takes the id its
material and subtype name (`bambu_system.py` `system_fila_id`, #10431); a Bambu Lab type no
system filament fits is a gap with its reason (`FilaPresetsDone.gaps`), and is logged.

After a confirm or an amend, the API starts the workflow ``FilaPresets``
(`workflows/fila_presets.py`) with `start_fila_presets`, beside the profile fetches
(`api/filament_purchasing.py` `confirm_with_go`, `inventory/confirm_fetches.py`
`after_operation`); that start is all the API code does. The workflow's one activity,
``invoice_fila_presets``, runs `set_fila_presets` on the ``library`` worker: it reads the
invoice from Go once, and for each new type that has no presets it sets the image's preset
of its id for each printer model and nozzle a profile fetch would export for
(`presets_for`), then fills the type from them (`profile_fill.py` `fill_quietly`). A type
it cannot set is logged and the rest go on. A start that fails is logged and never fails
the confirm. The confirm starts no 3DFP fetch for a type whose system filament id has an
image preset for a printer model and nozzle to fetch for (`profile_fetch.py`
`with_no_system_id`), so no such fetch writes its presets over these; a type whose id has
none keeps its fetch.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final, Protocol
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from temporalio import activity
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.exceptions import ApplicationError, WorkflowAlreadyStartedError

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.bambuddy.filaments3mf import model_key
from scadbuddy.bambuddy.resolver import by_filament_id
from scadbuddy.filament import models as m
from scadbuddy.filament.bambu_system import TypeIdentity, system_fila_id
from scadbuddy.profile_fetch.wire import ExportTarget
from scadbuddy.workflows.fila_presets import (
    EXECUTION_TIMEOUT,
    FILA_PRESETS_ACTIVITY,
    FILA_PRESETS_WORKFLOW,
    workflow_id,
)

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState

logger = logging.getLogger(__name__)

#: The input's refusal: a value that is not the input object (`preset_writes.py`'s code).
INVALID_INPUT: Final = "invalid_input"
#: Seconds the API waits on Temporal for a start before it gives up and logs it.
START_TIMEOUT: Final = 5.0


def _printers(catalogue: Catalogue, model: str, nozzle: str) -> list[str]:
    """The image's printer presets of ``model`` with a ``nozzle`` nozzle (``Bambu Lab H2C
    0.4 nozzle`` for ``H2C`` or ``Bambu Lab H2C``), by `model_key`."""
    suffix = f" {nozzle} nozzle"
    key = model_key(model)
    return [
        row.name
        for row in catalogue.printer
        if row.name.endswith(suffix) and model_key(row.name.removesuffix(suffix)) == key
    ]


def presets_for(
    fila_id: str, targets: Sequence[ExportTarget], catalogue: Catalogue
) -> list[m.TypePresetCreate]:
    """The image's preset of ``fila_id`` for each printer model and nozzle of ``targets``,
    by `resolver.by_filament_id`. A target with no such preset is left out."""
    found: list[m.TypePresetCreate] = []
    for target in targets:
        for nozzle in target.nozzles:
            ref = next(
                (
                    hit
                    for printer in _printers(catalogue, target.printer_model, nozzle)
                    if (hit := by_filament_id(catalogue.filament, fila_id, printer)) is not None
                ),
                None,
            )
            if ref is None:
                continue
            name = next((row.name for row in catalogue.filament if row.ref == ref), None)
            found.append(
                m.TypePresetCreate(
                    printer_model=target.printer_model,
                    nozzle_diameter=nozzle,
                    slicer_filament=ref.id,
                    slicer_filament_name=name,
                )
            )
    return found


class FilaPresetsInput(BaseModel):
    """The activity's input: the invoice, the types its confirm made, and who confirmed."""

    model_config = ConfigDict(extra="forbid")

    invoice_id: UUID
    new_type_ids: list[UUID]
    actor: str = Field(min_length=1)


class FilaPresetsDone(BaseModel):
    """The types whose presets the activity set, those it could not set, and the Bambu Lab
    types it found no system preset for, each with the reason."""

    set: list[UUID] = Field(default_factory=list)
    failed: list[UUID] = Field(default_factory=list)
    gaps: dict[UUID, str] = Field(default_factory=dict)


class TypePresets(Protocol):
    """What the activity writes of the type store (`types.py` `SpoolTypeStore`)."""

    def set_presets_if_none(
        self, type_id: UUID, rows: list[m.TypePreset], *, actor: str
    ) -> bool | None: ...

    def identities(self, type_ids: Sequence[UUID]) -> dict[UUID, TypeIdentity]: ...


@dataclass
class FilaPresetDeps:
    """What `set_fila_presets` reads and writes (`app_deps`; a test's fakes). ``targets``
    and ``catalogue`` block: they run in a thread."""

    read_invoice: Callable[[UUID], Awaitable[Mapping[str, Any]]]
    types: TypePresets
    targets: Callable[[], list[ExportTarget]]
    catalogue: Callable[[], Catalogue]
    fill: Callable[[Sequence[UUID], str], Awaitable[None]]


def _parsed(raw: Any) -> FilaPresetsInput:
    """``raw`` as the input, checked as `preset_writes.py` `_parsed` checks its inputs: a
    fault is a non-retryable ``invalid_input`` that holds no input value."""
    if not isinstance(raw, dict):
        msg = "the input is not a JSON object"
        raise ApplicationError(
            msg, [{"loc": [], "msg": msg}], type=INVALID_INPUT, non_retryable=True
        )
    try:
        return FilaPresetsInput.model_validate(raw)
    except ValidationError as error:
        listed = [
            {"loc": list(f["loc"]), "msg": f["msg"]}
            for f in error.errors(include_url=False, include_input=False)
        ]
        message = "; ".join(f"{'.'.join(map(str, f['loc']))}: {f['msg']}" for f in listed)
        raise ApplicationError(message, listed, type=INVALID_INPUT, non_retryable=True) from None


#: A ``bambu_fila_id`` as `models.py` `SpoolTypeCreate` takes it.
_FILA_ID: Final = TypeAdapter(m.BambuFilaId)


def _fila_ids(detail: Mapping[str, Any], new: Sequence[UUID]) -> dict[UUID, str]:
    """Each new type's ``bambu_fila_id``, from the invoice line that proposed it. A line
    whose id is not a Bambu filament id is logged and left out."""
    wanted = {str(type_id) for type_id in new}
    found: dict[UUID, str] = {}
    for line in detail.get("lines", []):
        proposed = line.get("proposed_item") or {}
        spool_type = proposed.get("spool_type") if proposed.get("kind") == "filament" else None
        fila = None if spool_type is None else spool_type.get("bambu_fila_id")
        item = line.get("item_id")
        if fila is None or str(item) not in wanted:
            continue
        try:
            found[UUID(str(item))] = _FILA_ID.validate_python(fila)
        except ValidationError:
            logger.warning("the proposed type of spool type %s has a bad bambu_fila_id", item)
    return found


async def set_fila_presets(deps: FilaPresetDeps, raw: Any) -> FilaPresetsDone:
    """The activity's body (the module's docstring). A failed read of the invoice, the
    targets or the catalogue raises, before any write, so Temporal tries again; a type that
    cannot be set is logged and the rest go on. A type that has other presets when the
    write takes its row lock keeps them, and one that has this run's rows already (a try
    whose worker died before the fill) is filled again
    (`SpoolTypeStore.set_presets_if_none`)."""
    body = _parsed(raw)
    if not body.new_type_ids:
        return FilaPresetsDone()
    detail = await deps.read_invoice(body.invoice_id)
    done = FilaPresetsDone()
    ids = _fila_ids(detail, body.new_type_ids)
    rest = [type_id for type_id in body.new_type_ids if type_id not in ids]
    if rest:
        named = await asyncio.to_thread(deps.types.identities, rest)
        for type_id, identity in named.items():
            match = system_fila_id(identity)
            if match is None:
                continue
            if match.fila_id is None:
                logger.info("spool type %s has no system preset: %s", type_id, match.reason)
                done.gaps[type_id] = match.reason or ""
            else:
                ids[type_id] = match.fila_id
    if not ids:
        return done
    # Every type needs both reads, so a failed one is the activity's, tried again by
    # Temporal before any write, never one type's.
    targets = await asyncio.to_thread(deps.targets)
    catalogue = await asyncio.to_thread(deps.catalogue)
    for type_id, fila in ids.items():
        try:
            rows = [
                m.TypePreset(type_id=type_id, **one.model_dump())
                for one in presets_for(fila, targets, catalogue)
            ]
            if not rows:
                logger.info("no image preset has filament id %s for spool type %s", fila, type_id)
                done.gaps[type_id] = (
                    f"no system preset of {fila} fits a printer model and nozzle to fetch for"
                )
                continue
            wrote = await asyncio.to_thread(
                deps.types.set_presets_if_none, type_id, rows, actor=body.actor
            )
            if wrote is None:
                raise LookupError(f"no spool type {type_id}")
            if wrote:
                done.set.append(type_id)
        except Exception:
            logger.warning(
                "could not set the presets of spool type %s from filament id %s",
                type_id,
                fila,
                exc_info=True,
            )
            done.failed.append(type_id)
    if done.set:
        await deps.fill(done.set, body.actor)
    return done


def app_deps(state: AppState) -> FilaPresetDeps:
    """The app's reads and writes: Go's invoice detail, the type store, the profile
    fetch's targets, the image's catalogue (no Bambuddy read) and `fill_quietly`."""
    from scadbuddy.filament.component import FILAMENT
    from scadbuddy.filament.profile_fetch import fetches
    from scadbuddy.filament.profile_fill import fill_quietly
    from scadbuddy.inventory.component import INVENTORY

    filament = state.components.get(FILAMENT)

    async def read_invoice(invoice_id: UUID) -> Mapping[str, Any]:
        found: Mapping[str, Any] = await state.components.get(INVENTORY).core.read(
            f"/invoices/{invoice_id}"
        )
        return found

    async def fill(type_ids: Sequence[UUID], actor: str) -> None:
        await fill_quietly(
            lambda: filament.filler, state.settings_store.load, type_ids, actor=actor
        )

    return FilaPresetDeps(
        read_invoice=read_invoice,
        types=filament.types,
        targets=fetches(state).targets,
        catalogue=lambda: image_catalogue(state),
        fill=fill,
    )


def image_catalogue(state: AppState) -> Catalogue:
    """The image's catalogue; an image with no slicer profiles is a non-retryable
    ``no_slicer_profiles``, which no try of the activity fixes."""
    from scadbuddy.slicing.catalogue import native_catalogue
    from scadbuddy.slicing.component import SLICING

    profiles = state.components.get(SLICING).profiles
    if profiles is None:
        raise ApplicationError(
            "this image has no slicer profiles", type="no_slicer_profiles", non_retryable=True
        )
    return native_catalogue(profiles)


def fila_presets_activity(deps: Callable[[], FilaPresetDeps]) -> Callable[..., Any]:
    """``invoice_fila_presets`` for the ``library`` worker (`main._library_activities`). Its
    parameter is ``Any``, so Temporal's converter hands any value to the body, which
    checks it."""

    @activity.defn(name=FILA_PRESETS_ACTIVITY)
    async def invoice_fila_presets(raw: Any) -> FilaPresetsDone:
        return await set_fila_presets(deps(), raw)

    return invoice_fila_presets


async def start_fila_presets(
    state: AppState, invoice_id: UUID, new_type_ids: Sequence[UUID], *, actor: str
) -> None:
    """Start the invoice's ``FilaPresets`` on the ``library`` queue, one per invoice and set
    of new types (`workflow_id`): a run of the same set still going is joined, and a run
    that failed is started again. A run that completed is not, so a late start (another
    API replica's operation notice) never refills presets a person cleared since; that
    refusal is logged at debug. No new type starts nothing. Any other failure, or a start
    slower than `START_TIMEOUT`, is logged, never raised."""
    if not new_type_ids:
        return
    from scadbuddy.operations.component import OPERATIONS

    start = FilaPresetsInput(invoice_id=invoice_id, new_type_ids=list(new_type_ids), actor=actor)
    try:
        client = state.components.get(OPERATIONS).client
        await asyncio.wait_for(
            client.start_workflow(
                FILA_PRESETS_WORKFLOW,
                start.model_dump(mode="json"),
                id=workflow_id(invoice_id, new_type_ids),
                task_queue=state.settings.temporal_task_queue_library,
                execution_timeout=EXECUTION_TIMEOUT,
                id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
                id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
            ),
            START_TIMEOUT,
        )
    except WorkflowAlreadyStartedError:
        logger.debug("the presets of invoice %s's new spool types ran already", invoice_id)
    except Exception:
        logger.warning(
            "could not start the presets of invoice %s's new spool types",
            invoice_id,
            exc_info=True,
        )
