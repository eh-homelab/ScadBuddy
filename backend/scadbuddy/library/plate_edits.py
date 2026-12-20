"""A plate edit saved as a new output (#6276, spec 2026-11-14 §4.5).

The activity :data:`PLATE_EDIT_ACTIVITY` reads the source's plate document (an output's
model or a native library file, made first when it is not kept,
`library/plate_documents.py` `make_document`), replays the operation list on a copy
(`render/plate_ops.py` `apply_ops`), writes the edited document as a 3MF and saves it as
a new output under the id the caller names. The source never changes, and two saves of
one source are two outputs. The checks are warnings, never a refusal: Bambu Studio's
by-object rules for the printer named (`render/plate_rules.py` `check_plate`), and each
setting key an operation sets that Bambu Studio does not define (`slicing/option_types.py`
`OPTION_TYPES`), which is saved all the same (spec §7.3).

With ``order_item_id`` the item gets a new revision that names the new output
(`orders/lifecycle.py` `add_revision` with ``from_output``), only when the edit starts from
the output the item names (spec 2026-11-14 §4.5): the revision keeps the item's design and
colours, which describe that output, and only the plate changes. Any other source is
:data:`ORDER_REFUSED` with the slug :data:`NOT_ITEM_OUTPUT`, checked before anything is
saved and again under the order's lock; so is every other refusal of the revision
(`OrdersLifecycle.check_revision`). Without ``order_item_id`` no order changes.

A save sent again with the same output id answers that output and writes nothing, and adds
no revision to an item that already names it (checked under the order's lock). Every
failure is a non-retryable `ApplicationError` whose ``type`` is one of `make_document`'s,
:data:`SLUG_REQUIRED`, :data:`MODEL_NOT_FOUND`, :data:`OP_REFUSED`, :data:`ITEM_NOT_FOUND`,
:data:`ORDER_REFUSED`, :data:`DOCUMENT_PENDING` or :data:`INVALID_INPUT`.

:data:`PLATE_CHECK_ACTIVITY` runs the same steps up to the warnings and writes nothing.
"""

from __future__ import annotations

import asyncio
import io
import tempfile
import uuid
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any, Final, Literal, Protocol

import numpy as np
import trimesh
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.core.paths import RESULT_BLOBS
from scadbuddy.library.outputs import OutputStore
from scadbuddy.library.plate_documents import MakeInput, make_document
from scadbuddy.orders.component import OrdersComponent
from scadbuddy.orders.lifecycle import LifecycleError
from scadbuddy.orders.models import Actor
from scadbuddy.payments.component import PaymentsComponent
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.render.glb import bounding_box, write_glb
from scadbuddy.render.job_models import Job, JobResult, PartInfo, PlateInfo, now
from scadbuddy.render.objects3mf import read_plates_parts
from scadbuddy.render.plate import plate_for
from scadbuddy.render.plate_document import PlateDocument, ProjectSettings, read_mesh, write_3mf
from scadbuddy.render.plate_ops import MAX_OPS, PlateOp, PlateOpError, SetSettings, apply_ops
from scadbuddy.render.plate_ops import matrix44 as _matrix
from scadbuddy.render.plate_rules import PrintSequence, RuleObject, check_plate, clearances_for
from scadbuddy.render.split import ColourPart
from scadbuddy.slicing.option_types import OPTION_TYPES
from scadbuddy.store.content import ContentStore

PLATE_EDIT_ACTIVITY: Final = "plate_edit_save"
PLATE_CHECK_ACTIVITY: Final = "plate_edit_check"

#: A library file's edit is filed under a template, and the body named none.
SLUG_REQUIRED: Final = "slug_required"
#: The template the body names does not exist.
MODEL_NOT_FOUND: Final = "model_not_found"
#: An operation of the list cannot apply; the message names its index.
OP_REFUSED: Final = "op_refused"
#: No order item has the ``order_item_id`` the body names.
ITEM_NOT_FOUND: Final = "order_item_not_found"
#: The order refused the revision; the detail is the refusal's slug
#: (`LifecycleError.slug`).
ORDER_REFUSED: Final = "order_refused"
#: :data:`ORDER_REFUSED`'s slug for an edit whose source is not the output the item names
#: (`orders/lifecycle.py` `add_revision` ``from_output``).
NOT_ITEM_OUTPUT: Final = "item_output_moved"
#: The input is not an edit; the detail lists each fault's ``loc`` and ``msg``.
INVALID_INPUT: Final = "invalid_input"
#: The source's plate document, or a mesh it names, was gone when the edit read it, after
#: `make_document` found or made it: an edit sent again makes it again.
DOCUMENT_PENDING: Final = "document_pending"

#: The job id an edit's output records: it was written by no render job.
JOB_PREFIX: Final = "plate-edit-"
_MODEL: Final = f"{RESULT_BLOBS}/edit/model.3mf"
_PREVIEW: Final = f"{RESULT_BLOBS}/edit/preview.glb"


class EditInput(BaseModel):
    """What the save takes. ``output_id`` is the new output's id, which the caller
    chooses so that a save sent again finds the output it wrote."""

    model_config = ConfigDict(extra="forbid")

    output_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    source: MakeInput
    ops: list[PlateOp] = Field(max_length=MAX_OPS)
    #: The template a library file's edit is filed under; an output's edit takes the
    #: output's own.
    slug: str | None = Field(default=None, min_length=1, max_length=200)
    name: str | None = Field(default=None, max_length=200)
    #: The printer the plate is for: its plate (`plate.plate_for`) packs an ``arrange``
    #: and its clearances judge the rules. None is the default plate and no rule check.
    printer_model: str | None = Field(default=None, max_length=200)
    #: The order item that gets a revision naming the new output.
    order_item_id: str | None = Field(default=None, min_length=1, max_length=200)
    #: Who saves it: `libraryrun.Actor`'s principal, which the revision records.
    actor: str = Field(default="anonymous", min_length=1, max_length=200)


class EditWarning(BaseModel):
    """A check the edited plate does not pass: a rule of Bambu Studio's (``rule``), a
    setting key Bambu Studio does not define (``unknown_setting``, the key in
    ``detail``), or copies a ``duplicate`` placed past the plate's bed (``off_plate``)."""

    kind: Literal["rule", "unknown_setting", "off_plate"]
    #: The plate a rule warning is on.
    plate: str | None = None
    #: The rule broken, `plate_rules.Rule`.
    rule: str | None = None
    #: The object ids the warning names: a rule's, or the object or part a setting is on.
    objects: list[str] = Field(default_factory=list)
    detail: str
    #: The rule's lines in Bambu Studio's source.
    source: str | None = None


class EditOutput(BaseModel):
    output_id: str
    warnings: list[EditWarning]


class CheckInput(BaseModel):
    """What the check takes: an edit's source, operations and printer, and nothing to save."""

    model_config = ConfigDict(extra="forbid")

    source: MakeInput
    ops: list[PlateOp] = Field(max_length=MAX_OPS)
    printer_model: str | None = Field(default=None, max_length=200)


class CheckOutput(BaseModel):
    warnings: list[EditWarning]


class Revisions(Protocol):
    """An order item's revisions, for an edit saved with ``order_item_id``."""

    async def check(self, item_id: str, source: str | None, output_id: str) -> None:
        """Refuse, before the edit saves anything, an item that does not exist, whose
        output is not ``source`` (unless it names ``output_id`` already), or that its order
        would not give a revision (`OrdersLifecycle.check_revision`)."""

    async def add(self, item_id: str, source: str, output_id: str, actor: str) -> None:
        """Give the item a revision that names ``output_id``, unless it names it already;
        both checked again under the order's lock."""


def _refused(type_: str, message: str, *details: Any) -> ApplicationError:
    return ApplicationError(message, *details, type=type_, non_retryable=True)


def _parsed[Input: BaseModel](model: type[Input], raw: Any) -> Input:
    """``raw`` as ``model``, else :data:`INVALID_INPUT` with each fault's ``loc`` and ``msg``
    as the detail. The failure holds no input value: it goes to Temporal's history, the logs
    and the Go problem."""
    if not isinstance(raw, dict):
        msg = "the input is not a JSON object"
        raise _refused(INVALID_INPUT, msg, [{"loc": [], "msg": msg}])
    try:
        return model.model_validate(raw)
    except ValidationError as error:
        faults = error.errors(include_url=False, include_input=False)
        listed = [{"loc": list(f["loc"]), "msg": f["msg"]} for f in faults]
        message = "; ".join(f"{'.'.join(map(str, f['loc']))}: {f['msg']}" for f in listed)
        raise _refused(INVALID_INPUT, message, listed) from None


async def _read_document(content: ContentStore, key: str) -> tuple[PlateDocument, dict[str, bytes]]:
    """The kept document ``key`` and the bytes of every mesh it names."""
    stat = await content.stat(key)
    if stat is None:
        raise _refused(DOCUMENT_PENDING, "the source's plate document is gone; send the edit again")
    doc = PlateDocument.model_validate_json(await content.read(stat.ref))
    meshes: dict[str, bytes] = {}
    for name in {part.mesh.name for part in doc.parts.values()}:
        found = await content.stat(name)
        if found is None:
            raise _refused(
                DOCUMENT_PENDING, f"the source's mesh {name} is gone; send the edit again"
            )
        meshes[name] = await content.read(found.ref)
    return doc, meshes


def off_plate(objects: list[str]) -> list[EditWarning]:
    """One warning naming the copies past the bed, which Arrange or a move brings back."""
    if not objects:
        return []
    return [
        EditWarning(
            kind="off_plate",
            objects=objects,
            detail="these copies do not fit on the plate; arrange or move them",
        )
    ]


def unknown_settings(ops: list[PlateOp]) -> list[EditWarning]:
    """A warning for each key a ``set_settings`` sets that Bambu Studio does not
    define, once per key and target."""
    seen: set[tuple[str, str]] = set()
    warnings: list[EditWarning] = []
    for op in ops:
        if not isinstance(op, SetSettings):
            continue
        for key in op.values:
            if key in OPTION_TYPES or (op.id, key) in seen:
                continue
            seen.add((op.id, key))
            warnings.append(
                EditWarning(
                    kind="unknown_setting",
                    objects=[op.id],
                    detail=f"{key} is not a Bambu Studio setting; it is saved all the same",
                )
            )
    return warnings


def rule_warnings(
    doc: PlateDocument,
    meshes: Mapping[str, bytes],
    printer_model: str | None,
    *,
    profiles: Path,
) -> list[EditWarning]:
    """Bambu Studio's rules for each plate of ``doc`` on ``printer_model``'s plate, with
    its clearances read from the profile tree ``profiles`` (`Settings.slicer_profiles_dir`);
    none when the printer is not named or its clearances are not known."""
    clearances = clearances_for(printer_model, root=profiles) if printer_model else None
    if clearances is None:
        return []
    sequence: PrintSequence = (
        "by object" if doc.process_overrides.get("print_sequence") == "by object" else "by layer"
    )
    read: dict[str, trimesh.Trimesh] = {}

    def vertices(name: str) -> np.ndarray:
        if name not in read:
            read[name] = read_mesh(meshes[name])[0]
        return np.asarray(read[name].vertices)

    warnings: list[EditWarning] = []
    for plate in doc.plates:
        objects: list[RuleObject] = []
        for object_id in plate.objects:
            obj = doc.objects[object_id]
            placed = _matrix(obj.transform)
            points = [
                trimesh.transform_points(
                    vertices(doc.parts[part_id].mesh.name),
                    placed @ _matrix(doc.parts[part_id].transform),
                )
                for part_id in obj.parts
                if doc.parts[part_id].volume_type == "part"
            ]
            if not points:
                continue
            every = np.concatenate(points)
            # The hull is of the outline only: the rules take its convex hull.
            outline = np.unique(np.round(every[:, :2], 3), axis=0)
            objects.append(
                RuleObject(
                    id=object_id,
                    hull=tuple((float(x), float(y)) for x, y in outline),
                    height=float(every[:, 2].max()),
                )
            )
        for found in check_plate(objects, sequence=sequence, clearances=clearances):
            warnings.append(
                EditWarning(
                    kind="rule",
                    plate=plate.id,
                    rule=found.rule,
                    objects=list(found.objects),
                    detail=found.detail,
                    source=found.source,
                )
            )
    return warnings


def _written(doc: PlateDocument, meshes: Mapping[str, bytes], printer_model: str | None) -> bytes:
    out = io.BytesIO()
    write_3mf(doc, out, meshes=meshes, project=ProjectSettings(plate=plate_for(printer_model)))
    return out.getvalue()


def _result(model: bytes, plates: int, root: Path, source_version: str) -> JobResult:
    """The result a job would have given for ``model``, its files under ``root``: the
    preview is plate 1, as an arranged output's is."""
    parts_by_plate = read_plates_parts(model, list(range(1, plates + 1)))
    first: list[ColourPart] = parts_by_plate[1]
    (root / "edit").mkdir(parents=True, exist_ok=True)
    (root / "edit" / "model.3mf").write_bytes(model)
    box = write_glb(first, root / "edit" / "preview.glb")
    printed = [part for part in first if not part.negative]
    return JobResult(
        model_3mf=_MODEL,
        preview_glb=_PREVIEW,
        source_version=source_version,
        parts=[
            PartInfo(
                name=part.name,
                colour=part.colour,
                extruder=part.material_index + 1,
                watertight=bool(part.mesh.is_watertight),
            )
            for part in printed
        ],
        bbox_mm=box,
        colors=list(dict.fromkeys(part.colour for part in printed)),
        plates=(
            [
                PlateInfo(
                    index=index,
                    bbox_mm=bounding_box(parts),
                    colors=list(dict.fromkeys(p.colour for p in parts if not p.negative)),
                )
                for index, parts in sorted(parts_by_plate.items())
                if parts
            ]
            if plates > 1
            else []
        ),
    )


@dataclass(frozen=True)
class _Edited:
    """A source's document with the operations applied, every mesh it names, and the
    checks' warnings."""

    document: PlateDocument
    meshes: dict[str, bytes]
    warnings: list[EditWarning]


async def _edited(
    source: MakeInput,
    ops: list[PlateOp],
    printer_model: str | None,
    outputs: OutputStore,
    native: Callable[[], Awaitable[NativeLibrary | None]],
    profiles: Path,
) -> _Edited:
    # Refuses a source it cannot find or read, before anything else is read.
    made = await make_document(source, outputs, native)
    if source.output_id is not None:
        assert outputs.bytes is not None  # make_document refuses an output with no store
        content = outputs.bytes.content
    else:
        library = await native()
        assert library is not None  # make_document refuses a file it cannot find
        content = library.content
    doc, meshes = await _read_document(content, made.key)
    try:
        applied = await asyncio.to_thread(
            apply_ops, doc, ops, meshes=meshes, plate=plate_for(printer_model)
        )
    except PlateOpError as error:
        raise _refused(OP_REFUSED, str(error)) from None
    every = {**meshes, **applied.meshes}
    warnings = [
        *unknown_settings(ops),
        *off_plate(applied.off_plate),
        *await asyncio.to_thread(
            partial(rule_warnings, profiles=profiles), applied.document, every, printer_model
        ),
    ]
    return _Edited(applied.document, every, warnings)


async def check_edit(
    body: CheckInput,
    outputs: OutputStore,
    native: Callable[[], Awaitable[NativeLibrary | None]],
    profiles: Path,
) -> CheckOutput:
    """The warnings ``body``'s operations would save with; nothing is written."""
    edited = await _edited(body.source, body.ops, body.printer_model, outputs, native, profiles)
    return CheckOutput(warnings=edited.warnings)


async def save_edit(
    body: EditInput,
    outputs: OutputStore,
    native: Callable[[], Awaitable[NativeLibrary | None]],
    model_exists: Callable[[str], bool],
    revisions: Revisions,
    profiles: Path,
) -> EditOutput:
    """Apply ``body``'s operations to its source's plate document and save the result
    as the output ``body.output_id`` (the module docstring)."""
    source = body.source
    if source.output_id is None:
        if body.slug is None:
            raise _refused(
                SLUG_REQUIRED, "a library file's edit names the template it is filed under"
            )
        if not await asyncio.to_thread(model_exists, body.slug):
            raise _refused(MODEL_NOT_FOUND, f"no model named {body.slug!r}")
    if body.order_item_id is not None:
        await revisions.check(body.order_item_id, source.output_id, body.output_id)
    edited = await _edited(source, body.ops, body.printer_model, outputs, native, profiles)
    if source.output_id is not None:
        meta = await asyncio.to_thread(outputs.get, source.output_id)
        slug, source_version = meta.slug, meta.model_version or ""
    else:
        assert body.slug is not None
        slug, source_version = body.slug, ""
    if body.output_id not in await asyncio.to_thread(outputs.existing, [body.output_id]):
        await _save(body, outputs, edited.document, edited.meshes, slug, source_version)
    if body.order_item_id is not None:
        assert source.output_id is not None  # revisions.check refuses a library file
        await revisions.add(body.order_item_id, source.output_id, body.output_id, body.actor)
    return EditOutput(output_id=body.output_id, warnings=edited.warnings)


async def _save(
    body: EditInput,
    outputs: OutputStore,
    edited: PlateDocument,
    every: Mapping[str, bytes],
    slug: str,
    source_version: str,
) -> None:
    source = body.source
    model = await asyncio.to_thread(_written, edited, every, body.printer_model)
    with tempfile.TemporaryDirectory(prefix="scadbuddy-plate-edit-") as scratch:
        root = Path(scratch)
        result = await asyncio.to_thread(_result, model, len(edited.plates), root, source_version)
        job = Job(
            id=f"{JOB_PREFIX}{uuid.uuid4().hex}",
            slug=slug,
            model_version=source_version or None,
            state="done",
            created_at=now(),
            kind="arrange",
            result=result,
        )
        await outputs.save(
            job,
            name=body.name,
            inputs={},
            blobs_root=root,
            arranged_from=[source.output_id] if source.output_id is not None else [],
            output_id=body.output_id,
        )


def _actor(principal: str) -> Actor:
    """Who saved the edit, as the order's audit records it: a service credential's
    caller (`libraryrun.Actor`'s ``service:<caller>``) is the agent, anyone else a person
    in the browser."""
    kind: Literal["agent", "browser"] = "agent" if principal.startswith("service:") else "browser"
    return Actor(kind=kind, principal=principal)


@dataclass(frozen=True)
class OrderRevisions:
    """The :class:`Revisions` of the API's orders: `add_revision` run as the route runs
    it, under `Payments.run_linking`."""

    orders: OrdersComponent
    payments: PaymentsComponent

    async def check(self, item_id: str, source: str | None, output_id: str) -> None:
        item = await asyncio.to_thread(self.orders.store.item, item_id)
        if item is None:
            raise _refused(ITEM_NOT_FOUND, f"no order item {item_id}")
        if source is None:
            raise _refused(
                ORDER_REFUSED,
                f"a library file's edit gives order item {item_id} no revision: edit the"
                " output the item prints",
                NOT_ITEM_OUTPUT,
            )
        if item.output_id not in (output_id, source):
            raise _refused(
                ORDER_REFUSED,
                f"order item {item_id} prints output {item.output_id}, not {source}: edit"
                " the output the item prints",
                NOT_ITEM_OUTPUT,
            )
        try:
            await asyncio.to_thread(
                partial(
                    self.orders.lifecycle.check_revision,
                    item.order_id,
                    item_id,
                    output_id=output_id,
                    from_output=source,
                )
            )
        except LifecycleError as error:
            raise _refused(ORDER_REFUSED, str(error), error.slug) from None

    async def add(self, item_id: str, source: str, output_id: str, actor: str) -> None:
        item = await asyncio.to_thread(self.orders.store.item, item_id)
        if item is None:
            raise _refused(ITEM_NOT_FOUND, f"no order item {item_id}")
        by = _actor(actor)
        try:
            await self.payments.service.run_linking(
                item.order_id,
                lambda: self.orders.lifecycle.add_revision(
                    item.order_id, item_id, by, output_id=output_id, from_output=source
                ),
            )
        except LifecycleError as error:
            raise _refused(ORDER_REFUSED, str(error), error.slug) from None


def plate_edit_activities(
    outputs: Callable[[], OutputStore],
    native: Callable[[], Awaitable[NativeLibrary | None]],
    model_exists: Callable[[str], bool],
    revisions: Callable[[], Revisions],
    profiles: Callable[[], Path],
) -> list[Callable[..., object]]:
    """``plate_edit_save`` and ``plate_edit_check`` for the ``library`` worker
    (`main._library_activities`), which core's area plate-documents starts through its
    workflow LibraryRun. Each takes one JSON object and checks it in its body, so a bad
    input is a non-retryable :data:`INVALID_INPUT`, never a decode failure. ``profiles`` reads
    the slicer profile tree the rules' clearances are read from, at each call."""

    @activity.defn(name=PLATE_EDIT_ACTIVITY)
    async def plate_edit_save(raw: Any) -> EditOutput:
        body = _parsed(EditInput, raw)
        return await save_edit(body, outputs(), native, model_exists, revisions(), profiles())

    @activity.defn(name=PLATE_CHECK_ACTIVITY)
    async def plate_edit_check(raw: Any) -> CheckOutput:
        return await check_edit(_parsed(CheckInput, raw), outputs(), native, profiles())

    return [plate_edit_save, plate_edit_check]
