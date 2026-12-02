"""A confirm sets a new Bambu spool type's slicer presets from its ``bambu_fila_id``
(#8774): `filament/fila_presets.py` `presets_for` over the image's catalogue, the activity
body `set_fila_presets` over fakes of its reads and writes, and `start_fila_presets`."""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from pydantic import ValidationError
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.exceptions import ApplicationError

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.filament.fila_presets import (
    FilaPresetDeps,
    presets_for,
    set_fila_presets,
    start_fila_presets,
)
from scadbuddy.filament.models import SpoolTypeCreate, TypePreset, TypePresetCreate
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.profile_fetch.wire import ExportTarget
from scadbuddy.slicing.catalogue import native_catalogue
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.workflows.fila_presets import FILA_PRESETS_WORKFLOW, workflow_id
from tests.conftest import PgPool
from tests.slicing.conftest import PROFILES

H2C = "Bambu Lab H2C"
PLA_H2C = "Bambu PLA Basic @BBL H2C"
#: The types `fill` was asked for, and by whom.
Filled = list[tuple[list[UUID], str]]


@pytest.fixture
def catalogue() -> Catalogue:
    """The test tree's image catalogue: ``GFA00`` is a 0.4 H2C preset and an X1C one."""
    return native_catalogue(Profiles(PROFILES))


def target(model: str, nozzles: list[str]) -> ExportTarget:
    return ExportTarget(printer_model=model, nozzles=nozzles)


def test_presets_for_names_the_image_preset_per_target(catalogue: Catalogue) -> None:
    assert presets_for("GFA00", [target(H2C, ["0.4"])], catalogue) == [
        TypePresetCreate(
            printer_model=H2C,
            nozzle_diameter="0.4",
            slicer_filament=PLA_H2C,
            slicer_filament_name=PLA_H2C,
        )
    ]


def test_an_id_with_no_preset_for_a_target_skips_that_target(catalogue: Catalogue) -> None:
    """No H2C 0.2 preset has ``GFA00``, and no preset at all has ``GFZZ99``."""
    found = presets_for("GFA00", [target(H2C, ["0.2", "0.4"])], catalogue)
    assert [(p.printer_model, p.nozzle_diameter) for p in found] == [(H2C, "0.4")]
    assert presets_for("GFZZ99", [target(H2C, ["0.4"])], catalogue) == []


def _type_body(**over: object) -> dict[str, object]:
    return {
        "code": "PLA-BAMBU",
        "material_name": "PLA",
        "rgba": "#00AE42",
        "label_weight_g": 1000,
    } | over


def test_a_spool_type_create_takes_a_bambu_fila_id() -> None:
    assert SpoolTypeCreate.model_validate(_type_body(bambu_fila_id="GFA06")).bambu_fila_id == (
        "GFA06"
    )
    for bad in ("x;drop", "gfa00", "GF", "GFA0000000"):
        with pytest.raises(ValidationError):
            SpoolTypeCreate.model_validate(_type_body(bambu_fila_id=bad))


@pytest.mark.requires_postgres
def test_a_type_create_stores_nothing_from_its_bambu_fila_id(pg_pool: PgPool) -> None:
    store = SpoolTypeStore(pg_pool)
    made = store.create(SpoolTypeCreate.model_validate(_type_body(bambu_fila_id="GFA06")))
    plain = store.create(SpoolTypeCreate.model_validate(_type_body(code="PLA-PLAIN")))
    same = {"id", "number", "code", "item_id", "filament_id", "created_at", "updated_at"}
    assert made.model_dump(exclude=same) == plain.model_dump(exclude=same)


# -- the activity body --------------------------------------------------------------------


class FakeTypes:
    """The type store's presets, in memory; ``refuse`` names types whose write raises."""

    def __init__(self, held: Mapping[UUID, list[TypePreset]] | None = None) -> None:
        self.rows: dict[UUID, list[TypePreset]] = dict(held or {})
        self.refuse: set[UUID] = set()
        self.actors: list[str] = []

    def presets(self, type_id: UUID) -> list[TypePreset]:
        return list(self.rows.get(type_id, []))

    def set_presets(
        self, type_id: UUID, rows: Sequence[TypePreset], *, actor: str
    ) -> list[TypePreset] | None:
        if type_id in self.refuse:
            raise RuntimeError("refused")
        self.rows[type_id] = list(rows)
        self.actors.append(actor)
        return list(rows)


def _line(item_id: UUID | None, fila: str | None, kind: str = "filament") -> dict[str, Any]:
    spool_type = _type_body() | ({} if fila is None else {"bambu_fila_id": fila})
    return {
        "item_id": None if item_id is None else str(item_id),
        "proposed_item": {"kind": kind, "spool_type": spool_type},
    }


def _deps(
    lines: list[dict[str, Any]],
    types: FakeTypes,
    catalogue: Catalogue,
    filled: list[tuple[list[UUID], str]],
    *,
    reads: list[UUID] | None = None,
) -> FilaPresetDeps:
    async def read_invoice(invoice_id: UUID) -> Mapping[str, Any]:
        if reads is not None:
            reads.append(invoice_id)
        return {"id": str(invoice_id), "lines": lines}

    async def fill(type_ids: Sequence[UUID], actor: str) -> None:
        filled.append((list(type_ids), actor))

    return FilaPresetDeps(
        read_invoice=read_invoice,
        types=types,
        targets=lambda: [target(H2C, ["0.4"])],
        catalogue=lambda: catalogue,
        fill=fill,
    )


def _input(invoice: UUID, *types: UUID) -> dict[str, Any]:
    return {"invoice_id": str(invoice), "new_type_ids": [str(t) for t in types], "actor": "ann"}


async def test_the_activity_sets_the_presets_of_each_new_type(catalogue: Catalogue) -> None:
    invoice, new, old = uuid4(), uuid4(), uuid4()
    types, filled, reads = FakeTypes(), Filled(), list[UUID]()
    lines = [_line(new, "GFA00"), _line(old, "GFA00"), _line(None, "GFA00")]

    done = await set_fila_presets(
        _deps(lines, types, catalogue, filled, reads=reads), _input(invoice, new)
    )

    assert reads == [invoice]
    assert [
        (p.type_id, p.printer_model, p.nozzle_diameter, p.slicer_filament) for p in types.rows[new]
    ] == [(new, H2C, "0.4", PLA_H2C)]
    assert old not in types.rows
    assert types.actors == ["ann"]
    assert filled == [([new], "ann")]
    assert done.set == [new]


async def test_a_type_that_has_presets_keeps_them(catalogue: Catalogue) -> None:
    new = uuid4()
    own = TypePreset(
        type_id=new,
        printer_model=H2C,
        nozzle_diameter="0.4",
        slicer_filament="sb-7",
        slicer_filament_name="Mine",
    )
    types, filled = FakeTypes({new: [own]}), Filled()

    done = await set_fila_presets(
        _deps([_line(new, "GFA00")], types, catalogue, filled), _input(uuid4(), new)
    )

    assert types.rows[new] == [own]
    assert filled == []
    assert done.set == []


async def test_a_line_with_no_fila_id_or_not_filament_is_left(catalogue: Catalogue) -> None:
    plain, hardware = uuid4(), uuid4()
    types, filled = FakeTypes(), Filled()
    lines = [_line(plain, None), _line(hardware, "GFA00", kind="hardware")]

    done = await set_fila_presets(
        _deps(lines, types, catalogue, filled), _input(uuid4(), plain, hardware)
    )

    assert types.rows == {}
    assert done.set == [] and done.failed == []


async def test_a_failed_lookup_is_logged_and_the_rest_go_on(
    catalogue: Catalogue, caplog: pytest.LogCaptureFixture
) -> None:
    bad, good = uuid4(), uuid4()
    types, filled = FakeTypes(), Filled()
    types.refuse.add(bad)
    lines = [_line(bad, "GFA00"), _line(good, "GFA00")]

    with caplog.at_level(logging.WARNING, logger="scadbuddy.filament.fila_presets"):
        done = await set_fila_presets(
            _deps(lines, types, catalogue, filled), _input(uuid4(), bad, good)
        )

    assert done.failed == [bad] and done.set == [good]
    assert filled == [([good], "ann")]
    assert any(str(bad) in record.getMessage() for record in caplog.records)


async def test_a_catalogue_that_fails_is_logged_per_type(
    catalogue: Catalogue, caplog: pytest.LogCaptureFixture
) -> None:
    new = uuid4()
    deps = _deps([_line(new, "GFA00")], FakeTypes(), catalogue, [])

    def broken() -> Catalogue:
        raise RuntimeError("no tree")

    deps.catalogue = broken
    with caplog.at_level(logging.WARNING, logger="scadbuddy.filament.fila_presets"):
        done = await set_fila_presets(deps, _input(uuid4(), new))

    assert done.failed == [new]


@pytest.mark.parametrize(
    "raw",
    [
        "not an object",
        {"invoice_id": "x", "new_type_ids": [], "actor": "ann"},
        {"invoice_id": str(uuid4()), "new_type_ids": [], "actor": "ann", "more": 1},
    ],
)
async def test_a_bad_input_is_a_non_retryable_refusal(catalogue: Catalogue, raw: Any) -> None:
    deps = _deps([], FakeTypes(), catalogue, [])
    with pytest.raises(ApplicationError) as refused:
        await set_fila_presets(deps, raw)
    assert refused.value.type == "invalid_input" and refused.value.non_retryable


# -- the start ----------------------------------------------------------------------------


class FakeClient:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.starts: list[tuple[str, Any, dict[str, Any]]] = []

    async def start_workflow(self, workflow: str, arg: Any, **options: Any) -> None:
        self.starts.append((workflow, arg, options))
        if self.fail:
            raise RuntimeError("Temporal is down")


def _state(client: FakeClient) -> Any:
    ops = SimpleNamespace(client=client)
    return SimpleNamespace(
        components=SimpleNamespace(get=lambda _key: ops),
        settings=SimpleNamespace(temporal_task_queue_library="library-q"),
    )


async def test_a_start_is_one_workflow_per_invoice_on_the_library_queue() -> None:
    client, invoice, new = FakeClient(), uuid4(), uuid4()

    await start_fila_presets(_state(client), invoice, [new], actor="ann")

    [(name, arg, options)] = client.starts
    assert name == FILA_PRESETS_WORKFLOW
    assert arg == {"invoice_id": str(invoice), "new_type_ids": [str(new)], "actor": "ann"}
    assert options["id"] == workflow_id(invoice) == f"fila-presets:{invoice}"
    assert options["task_queue"] == "library-q"
    assert options["id_conflict_policy"] == WorkflowIDConflictPolicy.USE_EXISTING
    assert options["id_reuse_policy"] == WorkflowIDReusePolicy.ALLOW_DUPLICATE


async def test_no_new_type_starts_nothing() -> None:
    client = FakeClient()
    await start_fila_presets(_state(client), uuid4(), [], actor="ann")
    assert client.starts == []


async def test_a_failed_start_is_logged_never_raised(caplog: pytest.LogCaptureFixture) -> None:
    client, invoice = FakeClient(fail=True), uuid4()
    with caplog.at_level(logging.WARNING, logger="scadbuddy.filament.fila_presets"):
        await start_fila_presets(_state(client), invoice, [uuid4()], actor="ann")
    assert any(str(invoice) in record.getMessage() for record in caplog.records)
