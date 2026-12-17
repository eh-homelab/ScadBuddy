"""The housekeeping sweep that gives Bambu Lab spool types Bambu Studio's system presets
(#10431): `filament/system_presets.py` `sweep_system_presets` over a fake store, and
`SpoolTypeStore.offer_system_presets` on Postgres."""

from __future__ import annotations

from collections.abc import Sequence
from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID, uuid4

import pytest
from temporalio.testing import ActivityEnvironment

from scadbuddy import main
from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.filament.bambu_system import TypeIdentity
from scadbuddy.filament.models import SpoolTypeCreate, TypePreset
from scadbuddy.filament.system_presets import SYSTEM_ACTOR, sweep_system_presets
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.profile_fetch.wire import ExportTarget
from scadbuddy.slicing.catalogue import native_catalogue
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.workflows.housekeeping import SYSTEM_PRESETS_SWEEP
from tests.conftest import PgPool
from tests.slicing.conftest import PROFILES

H2C = "Bambu Lab H2C"
PLA_H2C = "Bambu PLA Basic @BBL H2C"
TARGETS = [ExportTarget(printer_model=H2C, nozzles=["0.2", "0.4"])]


@pytest.fixture
def catalogue() -> Catalogue:
    """The test tree's image catalogue: ``GFA00`` has a 0.4 H2C preset and no 0.2 one."""
    return native_catalogue(Profiles(PROFILES))


def _preset(type_id: UUID, nozzle: str = "0.4", name: str = PLA_H2C) -> TypePreset:
    return TypePreset(
        type_id=type_id,
        printer_model=H2C,
        nozzle_diameter=nozzle,
        slicer_filament=name,
        slicer_filament_name=name,
    )


class FakeTypes:
    """The sweep's reads and writes, as `SpoolTypeStore` makes them."""

    def __init__(self, names: dict[UUID, TypeIdentity]) -> None:
        self.names = names
        self.offered: dict[tuple[UUID, str, str], str | None] = {}
        self.rows: dict[UUID, list[TypePreset]] = {}
        self.writes: list[tuple[UUID, str]] = []

    def identities(self, type_ids: Sequence[UUID] | None) -> dict[UUID, TypeIdentity]:
        assert type_ids is None
        return dict(self.names)

    def system_offers(self, type_ids: Sequence[UUID]) -> dict[tuple[UUID, str, str], str | None]:
        return {key: fila for key, fila in self.offered.items() if key[0] in type_ids}

    def offer_system_presets(
        self, type_id: UUID, fila_id: str, rows: list[TypePreset], *, actor: str
    ) -> int | None:
        self.writes.append((type_id, actor))
        for row in rows:
            self.offered[(type_id, row.printer_model, row.nozzle_diameter)] = fila_id
        self.rows.setdefault(type_id, []).extend(rows)
        return len(rows)


def test_the_sweep_offers_each_bambu_lab_type_its_system_presets_once(
    catalogue: Catalogue,
) -> None:
    bambu, dual, other = uuid4(), uuid4(), uuid4()
    types = FakeTypes(
        {
            bambu: TypeIdentity("Bambu Lab", "PLA", "Basic"),
            dual: TypeIdentity("Bambu Lab", "PLA", "Dual-Color"),
            other: TypeIdentity("Polymaker", "PLA", "Basic"),
        }
    )

    assert sweep_system_presets(types, TARGETS, catalogue) == 1
    assert types.rows == {bambu: [_preset(bambu)]}
    assert types.writes == [(bambu, SYSTEM_ACTOR)]

    assert sweep_system_presets(types, TARGETS, catalogue) == 0
    assert types.writes == [(bambu, SYSTEM_ACTOR)]


def test_a_failed_write_is_logged_and_the_rest_go_on(catalogue: Catalogue) -> None:
    bad, good = uuid4(), uuid4()
    pla = TypeIdentity("Bambu Lab", "PLA", "Basic")

    class Refusing(FakeTypes):
        def offer_system_presets(
            self, type_id: UUID, fila_id: str, rows: list[TypePreset], *, actor: str
        ) -> int | None:
            if type_id == bad:
                raise RuntimeError("refused")
            return super().offer_system_presets(type_id, fila_id, rows, actor=actor)

    types = Refusing({bad: pla, good: pla})

    assert sweep_system_presets(types, TARGETS, catalogue) == 1
    assert list(types.rows) == [good]


@pytest.mark.parametrize(("offered", "again"), [("GFG02", True), (None, False)])
def test_a_key_offered_for_another_filament_is_offered_again(
    catalogue: Catalogue, offered: str | None, again: bool
) -> None:
    """#10641: the type's material or subtype changed since the offer. An offer made before
    offers named their filament counts for every one."""
    bambu = uuid4()
    types = FakeTypes({bambu: TypeIdentity("Bambu Lab", "PLA", "Basic")})
    types.offered[(bambu, H2C, "0.4")] = offered

    assert sweep_system_presets(types, TARGETS, catalogue) == (1 if again else 0)
    assert types.offered[(bambu, H2C, "0.4")] == ("GFA00" if again else None)


def _type(store: SpoolTypeStore, code: str, **names: str) -> UUID:
    body = {"code": code, "rgba": "#00AE42", "label_weight_g": 1000} | names
    return store.create(SpoolTypeCreate.model_validate(body)).id


@pytest.mark.requires_postgres
def test_an_offer_writes_only_keys_with_no_preset_and_never_again(pg_pool: PgPool) -> None:
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    own = _preset(type_id, "0.6", "Generic PLA @BBL H2C 0.6 nozzle")
    store.set_presets(type_id, [own], actor="ann")

    offered = [_preset(type_id, "0.4"), _preset(type_id, "0.6")]
    assert store.offer_system_presets(type_id, "GFA00", offered, actor=SYSTEM_ACTOR) == 1
    assert store.presets(type_id) == [_preset(type_id, "0.4"), own]
    assert store.system_offers([type_id]) == {
        (type_id, H2C, "0.4"): "GFA00",
        (type_id, H2C, "0.6"): "GFA00",
    }

    # A person deletes the system preset: a later offer leaves the key empty.
    store.set_presets(type_id, [own], actor="ann")
    assert store.offer_system_presets(type_id, "GFA00", offered, actor=SYSTEM_ACTOR) == 0
    assert store.presets(type_id) == [own]
    assert store.offer_system_presets(uuid4(), "GFA00", offered, actor=SYSTEM_ACTOR) is None


PETG_H2C = "Bambu PETG HF @BBL H2C"


@pytest.mark.requires_postgres
def test_another_filament_replaces_only_the_presets_the_sweep_wrote(pg_pool: PgPool) -> None:
    """#10641: the type's material or subtype changed to name another system filament."""
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    keys = ["0.2", "0.4", "0.6"]
    assert (
        store.offer_system_presets(
            type_id, "GFA00", [_preset(type_id, n) for n in keys], actor=SYSTEM_ACTOR
        )
        == 3
    )
    # A person sets their own preset at 0.4 and deletes the one at 0.6.
    mine = _preset(type_id, "0.4", "Mine")
    store.set_presets(type_id, [_preset(type_id, "0.2"), mine], actor="ann")

    petg = [_preset(type_id, n, PETG_H2C) for n in keys]
    assert store.offer_system_presets(type_id, "GFG02", petg, actor=SYSTEM_ACTOR) == 2
    assert store.presets(type_id) == [_preset(type_id, "0.2", PETG_H2C), mine, petg[2]]
    assert set(store.system_offers([type_id]).values()) == {"GFG02"}

    # Back to the first filament: the keys the sweep wrote take it again.
    first = [_preset(type_id, n) for n in keys]
    assert store.offer_system_presets(type_id, "GFA00", first, actor=SYSTEM_ACTOR) == 2
    assert store.presets(type_id) == [first[0], mine, first[2]]


@pytest.mark.requires_postgres
def test_a_profile_fetch_import_after_an_offer_stands(pg_pool: PgPool) -> None:
    """#10641: a 3DFP import replaces an offered key's preset (`merge_presets`); no later
    offer writes over it, for the same filament or another."""
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    assert store.offer_system_presets(type_id, "GFA00", [_preset(type_id)], actor=SYSTEM_ACTOR)
    imported = _preset(type_id, "0.4", "Imported PLA @BBL H2C")
    with pg_pool.connection() as conn:
        SpoolTypeStore.merge_presets(conn, type_id, [imported])

    for fila, name in (("GFA00", PLA_H2C), ("GFG02", PETG_H2C)):
        offered = [_preset(type_id, "0.4", name)]
        assert store.offer_system_presets(type_id, fila, offered, actor=SYSTEM_ACTOR) == 0
        assert store.presets(type_id) == [imported]


@pytest.mark.requires_postgres
def test_an_offer_from_before_the_filament_was_recorded_counts_for_every_one(
    pg_pool: PgPool,
) -> None:
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_system_preset_offers (type_id, printer_model, nozzle_diameter)"
            " VALUES (%s, %s, '0.4')",
            (type_id, H2C),
        )

    assert store.system_offers([type_id]) == {(type_id, H2C, "0.4"): None}
    petg = [_preset(type_id, "0.4", PETG_H2C)]
    assert store.offer_system_presets(type_id, "GFG02", petg, actor=SYSTEM_ACTOR) == 0
    assert store.presets(type_id) == []


@pytest.mark.requires_postgres
def test_an_offer_from_before_the_filament_was_recorded_takes_the_one_its_key_holds(
    pg_pool: PgPool,
) -> None:
    """#10655: an old offer whose key holds the preset of this filament gets the filament
    and the preset, so a later filament replaces that preset."""
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    pla = _preset(type_id)
    store.set_presets(type_id, [pla], actor=SYSTEM_ACTOR)
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_system_preset_offers (type_id, printer_model, nozzle_diameter)"
            " VALUES (%s, %s, '0.4')",
            (type_id, H2C),
        )

    assert store.offer_system_presets(type_id, "GFA00", [pla], actor=SYSTEM_ACTOR) == 0
    assert store.system_offers([type_id]) == {(type_id, H2C, "0.4"): "GFA00"}
    petg = [_preset(type_id, "0.4", PETG_H2C)]
    assert store.offer_system_presets(type_id, "GFG02", petg, actor=SYSTEM_ACTOR) == 1
    assert store.presets(type_id) == petg


@pytest.mark.requires_postgres
def test_an_offer_from_before_the_filament_was_recorded_keeps_another_preset(
    pg_pool: PgPool,
) -> None:
    """#10676: an old offer whose key holds a preset other than this filament's writes
    nothing and stays without a filament, so another filament's offer keeps that preset."""
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    own = [_preset(type_id, "0.4", "My PLA @BBL H2C")]
    store.set_presets(type_id, own, actor="ann")
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_system_preset_offers (type_id, printer_model, nozzle_diameter)"
            " VALUES (%s, %s, '0.4')",
            (type_id, H2C),
        )

    pla = [_preset(type_id)]
    assert store.offer_system_presets(type_id, "GFA00", pla, actor=SYSTEM_ACTOR) == 0
    assert store.system_offers([type_id]) == {(type_id, H2C, "0.4"): None}
    petg = [_preset(type_id, "0.4", PETG_H2C)]
    assert store.offer_system_presets(type_id, "GFG02", petg, actor=SYSTEM_ACTOR) == 0
    assert store.presets(type_id) == own


@pytest.mark.requires_postgres
def test_identities_of_none_lists_each_branded_type_not_archived(pg_pool: PgPool) -> None:
    store = SpoolTypeStore(pg_pool)
    bambu = _type(store, "B-1", brand_name="Bambu Lab", material_name="PLA", subtype_name="Basic")
    _type(store, "N-1", material_name="PETG")
    gone = _type(store, "B-2", brand_name="Bambu Lab", material_name="ABS")
    store.archive(gone, True, actor="ann")

    assert store.identities(None) == {bambu: TypeIdentity("Bambu Lab", "PLA", "Basic")}


@pytest.mark.parametrize("profiles", [Profiles(PROFILES), None])
async def test_the_housekeeping_activity_runs_the_sweep(
    profiles: Profiles | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`SYSTEM_PRESETS_SWEEP` as the Schedules run it: the image's catalogue, the fetch's
    targets and the type store. An image with no slicer profiles writes nothing."""
    bambu = uuid4()
    types = FakeTypes({bambu: TypeIdentity("Bambu Lab", "PLA", "Basic")})
    component = SimpleNamespace(types=types, profiles=profiles)
    state = SimpleNamespace(components=SimpleNamespace(get=lambda key: component))
    monkeypatch.setattr(
        "scadbuddy.filament.profile_fetch.fetches",
        lambda _state: SimpleNamespace(targets=lambda: TARGETS),
    )
    sweeps = {
        fn.__temporal_activity_definition.name: fn  # type: ignore[attr-defined]
        for fn in main._housekeeping_activities(cast(Any, state))
    }

    await ActivityEnvironment().run(sweeps[SYSTEM_PRESETS_SWEEP])

    assert types.rows == ({bambu: [_preset(bambu)]} if profiles is not None else {})


@pytest.mark.requires_postgres
@pytest.mark.parametrize("fetch_first", [False, True])
def test_a_profile_fetch_and_the_system_presets_end_alike_in_either_order(
    pg_pool: PgPool, fetch_first: bool
) -> None:
    """#10658: when `with_no_system_id` cannot read and keeps a Bambu Lab type's fetch, the
    3DFP import and the system presets (the confirm's `set_presets_if_none`, then the
    sweep's offer) both run. Whichever ends first, the import's preset holds each key it
    writes, a key outside the system set included (#10674), and the system presets hold
    the other keys."""
    store = SpoolTypeStore(pg_pool)
    type_id = _type(store, "PLA-B", brand_name="Bambu Lab", material_name="PLA")
    system = [_preset(type_id, "0.2"), _preset(type_id, "0.4")]
    imported = _preset(type_id, "0.4", "Imported PLA @BBL H2C")
    beyond = _preset(type_id, "0.6", "Imported PLA @BBL H2C 0.6")

    def fetch() -> None:
        with pg_pool.connection() as conn:
            SpoolTypeStore.merge_presets(conn, type_id, [imported, beyond])

    if fetch_first:
        fetch()
        assert store.set_presets_if_none(type_id, system, actor=SYSTEM_ACTOR) is False
    else:
        assert store.set_presets_if_none(type_id, system, actor=SYSTEM_ACTOR) is True
        fetch()
    store.offer_system_presets(type_id, "GFA00", system, actor=SYSTEM_ACTOR)

    assert store.presets(type_id) == [system[0], imported, beyond]
