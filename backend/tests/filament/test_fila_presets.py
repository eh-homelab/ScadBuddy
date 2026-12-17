"""A confirm sets a new Bambu spool type's slicer presets from its ``bambu_fila_id``
(#8774): `filament/fila_presets.py` `presets_for` over the image's catalogue, the activity
body `set_fila_presets` over fakes of its reads and writes, and `start_fila_presets`."""

from __future__ import annotations

import hashlib
import logging
from collections.abc import Mapping, Sequence
from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID, uuid4

import pytest
from pydantic import ValidationError
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.exceptions import ApplicationError, WorkflowAlreadyStartedError

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.filament.bambu_system import SystemMatch, TypeIdentity, system_fila_id
from scadbuddy.filament.fila_presets import (
    FilaPresetDeps,
    image_catalogue,
    presets_for,
    set_fila_presets,
    start_fila_presets,
)
from scadbuddy.filament.models import SpoolTypeCreate, TypePreset, TypePresetCreate
from scadbuddy.filament.profile_fetch import with_no_system_id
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


@pytest.mark.requires_postgres
def test_set_presets_if_none_writes_only_a_type_with_no_presets(pg_pool: PgPool) -> None:
    """The check and the write are one transaction under the type's row lock: a type that
    has presets keeps them, and one with none takes the rows."""
    store = SpoolTypeStore(pg_pool)
    bare = store.create(SpoolTypeCreate.model_validate(_type_body(code="PLA-BARE")))
    held = store.create(SpoolTypeCreate.model_validate(_type_body(code="PLA-HELD")))

    def rows(type_id: UUID, name: str) -> list[TypePreset]:
        return [
            TypePreset(
                type_id=type_id,
                printer_model=H2C,
                nozzle_diameter="0.4",
                slicer_filament=name,
                slicer_filament_name=name,
            )
        ]

    assert store.set_presets(held.id, rows(held.id, "Mine"), actor="ann") is not None

    assert store.set_presets_if_none(bare.id, rows(bare.id, PLA_H2C), actor="bot") is True
    assert store.set_presets_if_none(held.id, rows(held.id, PLA_H2C), actor="bot") is False
    assert store.set_presets_if_none(uuid4(), [], actor="bot") is None
    assert [p.slicer_filament for p in store.presets(bare.id)] == [PLA_H2C]
    assert [p.slicer_filament for p in store.presets(held.id)] == ["Mine"]
    # A retry that finds its own rows there (a worker died before the fill) counts as set.
    assert store.set_presets_if_none(bare.id, rows(bare.id, PLA_H2C), actor="bot") is True
    assert store.set_presets_if_none(held.id, rows(held.id, "Mine"), actor="bot") is True
    assert [p.slicer_filament for p in store.presets(held.id)] == ["Mine"]


# -- the activity body --------------------------------------------------------------------


class FakeTypes:
    """The type store's presets, in memory; ``refuse`` names types whose write raises. Its
    check and write are one step, as `SpoolTypeStore.set_presets_if_none` makes them."""

    def __init__(
        self,
        held: Mapping[UUID, list[TypePreset]] | None = None,
        names: Mapping[UUID, TypeIdentity] | None = None,
    ) -> None:
        self.rows: dict[UUID, list[TypePreset]] = dict(held or {})
        self.names: dict[UUID, TypeIdentity] = dict(names or {})
        self.refuse: set[UUID] = set()
        self.actors: list[str] = []

    def identities(self, type_ids: Sequence[UUID]) -> dict[UUID, TypeIdentity]:
        return {t: self.names[t] for t in type_ids if t in self.names}

    def set_presets_if_none(
        self, type_id: UUID, rows: list[TypePreset], *, actor: str
    ) -> bool | None:
        if type_id in self.refuse:
            raise RuntimeError("refused")
        if self.rows.get(type_id):
            return self.rows[type_id] == list(rows)
        self.rows[type_id] = list(rows)
        self.actors.append(actor)
        return True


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
    assert done.set == [] and done.failed == []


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


@pytest.mark.parametrize("read", ["targets", "catalogue"])
async def test_a_targets_or_catalogue_read_that_fails_raises_for_a_retry(
    catalogue: Catalogue, read: str
) -> None:
    """The final review's Task 5 follow-up: a transient failure of a read every type needs
    is the activity's, which Temporal tries again, before any write; never one type's."""
    new = uuid4()
    types = FakeTypes()
    deps = _deps([_line(new, "GFA00")], types, catalogue, [])

    def broken() -> Any:
        raise OSError("not now")

    setattr(deps, read, broken)
    with pytest.raises(OSError, match="not now"):
        await set_fila_presets(deps, _input(uuid4(), new))
    assert types.rows == {}


async def test_a_retry_after_a_lost_fill_fills_the_type(catalogue: Catalogue) -> None:
    """The final review's Task 5 follow-up: a worker that died after the presets write and
    before the fill left the type with this run's rows; the retry fills it."""
    new = uuid4()
    types, filled = FakeTypes(), Filled()
    deps = _deps([_line(new, "GFA00")], types, catalogue, filled)
    await set_fila_presets(deps, _input(uuid4(), new))
    filled.clear()

    done = await set_fila_presets(deps, _input(uuid4(), new))

    assert done.set == [new] and filled == [([new], "ann")]


def test_no_image_profiles_is_a_non_retryable_failure() -> None:
    state = SimpleNamespace(
        components=SimpleNamespace(get=lambda _key: SimpleNamespace(profiles=None))
    )
    with pytest.raises(ApplicationError) as failed:
        image_catalogue(cast(Any, state))
    assert failed.value.non_retryable and failed.value.type == "no_slicer_profiles"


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
        self.error: Exception | None = RuntimeError("Temporal is down") if fail else None
        self.starts: list[tuple[str, Any, dict[str, Any]]] = []

    async def start_workflow(self, workflow: str, arg: Any, **options: Any) -> None:
        self.starts.append((workflow, arg, options))
        if self.error is not None:
            raise self.error


def _state(client: FakeClient) -> Any:
    ops = SimpleNamespace(client=client)
    return SimpleNamespace(
        components=SimpleNamespace(get=lambda _key: ops),
        settings=SimpleNamespace(temporal_task_queue_library="library-q"),
    )


def test_the_workflow_id_names_the_invoice_and_its_set_of_new_types() -> None:
    """Ruling T5-1: ``fila-presets:<invoice>:<h>``, ``<h>`` the first 8 hex characters of
    sha256 over the sorted type ids joined by ``,``. The order does not count; the set does."""
    invoice, a, b, c = uuid4(), uuid4(), uuid4(), uuid4()
    digest = hashlib.sha256(",".join(sorted([str(a), str(b)])).encode()).hexdigest()[:8]

    assert workflow_id(invoice, [a, b]) == f"fila-presets:{invoice}:{digest}"
    assert workflow_id(invoice, [b, a]) == workflow_id(invoice, [a, b])
    assert workflow_id(invoice, [a, c]) != workflow_id(invoice, [a, b])
    assert workflow_id(invoice, [a]) != workflow_id(invoice, [a, b])


async def test_a_start_is_one_workflow_per_invoice_and_types_on_the_library_queue() -> None:
    client, invoice, new = FakeClient(), uuid4(), uuid4()

    await start_fila_presets(_state(client), invoice, [new], actor="ann")

    [(name, arg, options)] = client.starts
    assert name == FILA_PRESETS_WORKFLOW
    assert arg == {"invoice_id": str(invoice), "new_type_ids": [str(new)], "actor": "ann"}
    assert options["id"] == workflow_id(invoice, [new])
    assert options["task_queue"] == "library-q"
    assert options["id_conflict_policy"] == WorkflowIDConflictPolicy.USE_EXISTING
    # A run that completed is never started again, so a late start (another replica's
    # notice) cannot refill presets a person cleared since; a failed one may be.
    assert options["id_reuse_policy"] == WorkflowIDReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY


async def test_a_start_after_a_completed_run_is_refused_quietly(
    caplog: pytest.LogCaptureFixture,
) -> None:
    client, invoice = FakeClient(), uuid4()
    client.error = WorkflowAlreadyStartedError(workflow_id(invoice, []), FILA_PRESETS_WORKFLOW)
    with caplog.at_level(logging.WARNING, logger="scadbuddy.filament.fila_presets"):
        await start_fila_presets(_state(client), invoice, [uuid4()], actor="ann")
    assert len(client.starts) == 1
    assert caplog.records == []


async def test_no_new_type_starts_nothing() -> None:
    client = FakeClient()
    await start_fila_presets(_state(client), uuid4(), [], actor="ann")
    assert client.starts == []


async def test_a_failed_start_is_logged_never_raised(caplog: pytest.LogCaptureFixture) -> None:
    client, invoice = FakeClient(fail=True), uuid4()
    with caplog.at_level(logging.WARNING, logger="scadbuddy.filament.fila_presets"):
        await start_fila_presets(_state(client), invoice, [uuid4()], actor="ann")
    assert any(str(invoice) in record.getMessage() for record in caplog.records)


# -- a Bambu Lab type's system filament id (#10431) ----------------------------------------


@pytest.mark.parametrize(
    ("brand", "material", "subtype", "fila_id"),
    [
        ("Bambu Lab", "PLA", "Basic", "GFA00"),
        ("bambu  lab", "pla", "basic", "GFA00"),
        ("Bambu", "PETG", "HF", "GFG02"),
        ("BambuLab", "PLA", "Palette", "GFA20"),
        ("Bambu Lab", "ABS", None, "GFB00"),
        ("Bambu Lab", "PLA", "CF", "GFA50"),
        ("Bambu Lab", "PLA", "Silk+", "GFA06"),
    ],
)
def test_a_bambu_lab_type_maps_to_its_system_filament(
    brand: str, material: str, subtype: str | None, fila_id: str
) -> None:
    assert system_fila_id(TypeIdentity(brand, material, subtype)) == SystemMatch(fila_id)


def test_a_bambu_lab_type_no_system_filament_fits_is_a_gap_with_its_reason() -> None:
    match = system_fila_id(TypeIdentity("Bambu Lab", "PLA", "Dual-Color"))
    assert match is not None and match.fila_id is None
    assert match.reason == "Bambu Studio has no system filament named 'Bambu PLA Dual-Color'"


@pytest.mark.parametrize("brand", [None, "Polymaker", "Generic"])
def test_another_brand_has_no_system_filament(brand: str | None) -> None:
    assert system_fila_id(TypeIdentity(brand, "PLA", "Basic")) is None


async def test_a_new_bambu_lab_type_with_no_fila_id_takes_its_system_presets(
    catalogue: Catalogue,
) -> None:
    bambu, dual, other, named = uuid4(), uuid4(), uuid4(), uuid4()
    types = FakeTypes(
        names={
            bambu: TypeIdentity("Bambu Lab", "PLA", "Basic"),
            dual: TypeIdentity("Bambu Lab", "PLA", "Dual-Color"),
            other: TypeIdentity("Polymaker", "PLA", "Basic"),
            named: TypeIdentity("Bambu Lab", "PLA", "Dual-Color"),
        }
    )
    filled = Filled()
    lines = [_line(bambu, None), _line(dual, None), _line(other, None), _line(named, "GFA00")]

    done = await set_fila_presets(
        _deps(lines, types, catalogue, filled), _input(uuid4(), bambu, dual, other, named)
    )

    assert [(p.printer_model, p.slicer_filament) for p in types.rows[bambu]] == [(H2C, PLA_H2C)]
    assert [(p.printer_model, p.slicer_filament) for p in types.rows[named]] == [(H2C, PLA_H2C)]
    assert dual not in types.rows and other not in types.rows
    assert sorted(done.set) == sorted([bambu, named])
    assert done.gaps == {dual: "Bambu Studio has no system filament named 'Bambu PLA Dual-Color'"}


async def test_a_system_id_with_no_preset_for_any_target_is_a_gap(catalogue: Catalogue) -> None:
    """The test tree has no Bambu PETG HF preset for the H2C."""
    hf = uuid4()
    types = FakeTypes(names={hf: TypeIdentity("Bambu Lab", "PETG", "HF")})

    done = await set_fila_presets(
        _deps([_line(hf, None)], types, catalogue, Filled()), _input(uuid4(), hf)
    )

    assert types.rows == {}
    assert done.gaps == {
        hf: "no system preset of GFG02 fits a printer model and nozzle to fetch for"
    }


class _Components:
    def __init__(self, types: object) -> None:
        self._filament = SimpleNamespace(types=types)

    def get(self, _component: object) -> object:
        return self._filament


async def test_the_confirm_fetches_skip_a_type_that_has_a_system_filament(
    catalogue: Catalogue,
) -> None:
    bambu, dual, other = uuid4(), uuid4(), uuid4()
    types = FakeTypes(
        names={
            bambu: TypeIdentity("Bambu Lab", "PLA", "Basic"),
            dual: TypeIdentity("Bambu Lab", "PLA", "Dual-Color"),
            other: TypeIdentity("Polymaker", "PLA", "Basic"),
        }
    )
    state = cast(Any, SimpleNamespace(components=_Components(types)))

    kept = await with_no_system_id(
        state,
        [bambu, dual, other],
        targets=lambda: [target(H2C, ["0.4"])],
        catalogue=lambda: catalogue,
    )

    assert kept == [dual, other]


async def test_a_system_id_with_no_image_preset_keeps_its_fetch(catalogue: Catalogue) -> None:
    """#10634: the test tree has no Bambu PETG HF preset for the H2C, so nothing would set
    that type's presets, and it keeps its 3DFP fetch."""
    pla, hf = uuid4(), uuid4()
    types = FakeTypes(
        names={
            pla: TypeIdentity("Bambu Lab", "PLA", "Basic"),
            hf: TypeIdentity("Bambu Lab", "PETG", "HF"),
        }
    )
    state = cast(Any, SimpleNamespace(components=_Components(types)))

    kept = await with_no_system_id(
        state, [pla, hf], targets=lambda: [target(H2C, ["0.4"])], catalogue=lambda: catalogue
    )

    assert kept == [hf]


async def test_a_failed_read_of_the_catalogue_keeps_every_fetch() -> None:
    pla = uuid4()
    types = FakeTypes(names={pla: TypeIdentity("Bambu Lab", "PLA", "Basic")})
    state = cast(Any, SimpleNamespace(components=_Components(types)))

    def broken() -> Catalogue:
        raise RuntimeError("no profile tree")

    kept = await with_no_system_id(
        state, [pla], targets=lambda: [target(H2C, ["0.4"])], catalogue=broken
    )

    assert kept == [pla]


async def test_a_failed_read_of_the_types_keeps_every_fetch() -> None:
    class Broken:
        def identities(self, _ids: Sequence[UUID]) -> dict[UUID, TypeIdentity]:
            raise RuntimeError("down")

    ids = [uuid4(), uuid4()]
    state = cast(Any, SimpleNamespace(components=_Components(Broken())))

    assert await with_no_system_id(state, ids) == ids


@pytest.mark.requires_postgres
def test_identities_reads_each_types_catalog_names(pg_pool: PgPool) -> None:
    store = SpoolTypeStore(pg_pool)
    bambu = store.create(
        SpoolTypeCreate.model_validate(
            _type_body(brand_name="Bambu Lab", material_name="PLA", subtype_name="Basic")
        )
    )
    plain = store.create(
        SpoolTypeCreate.model_validate(_type_body(code="X-2", material_name="PETG"))
    )

    assert store.identities([bambu.id, plain.id, uuid4()]) == {
        bambu.id: TypeIdentity("Bambu Lab", "PLA", "Basic"),
        plain.id: TypeIdentity(None, "PETG", None),
    }
    assert store.identities([]) == {}
