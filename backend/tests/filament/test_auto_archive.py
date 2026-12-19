"""A scale reading that leaves a spool finished archives it (#9437).

The archive is a person's archive with reason ``finished``: the reading is its final
weighing, the grams left are non-print waste, the tag binding closes, and the ``archived``
event says it was automatic and which weighing made it."""

from __future__ import annotations

from typing import Any
from uuid import UUID

import pytest

from scadbuddy.filament import models as m
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.spools import AUTO_ARCHIVE_ACTOR, AUTO_ARCHIVE_SETTING, FilamentSpoolStore
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

#: The insert's empty weight, grams.
EMPTY = 200


def _spool(pool: PgPool, **over: Any) -> UUID:
    with pool.connection() as conn:
        insert = conn.execute(
            "INSERT INTO filament_insert_types (name, empty_weight_g) VALUES ('Plastic', %s)"
            " RETURNING id",
            (EMPTY,),
        ).fetchone()
    assert insert is not None
    material = next(
        r.id
        for r in CatalogStore(pool).list("materials")
        if isinstance(r, m.Material) and r.name == "PLA"
    )
    body = {
        "material_id": material,
        "label_weight_g": 1000,
        "added_full": True,
        "insert_type_id": insert["id"],
    }
    return (
        FilamentSpoolStore(pool).create(m.SpoolCreate.model_validate(body | over), actor="ann").id
    )


def _weigh(pool: PgPool, spool: UUID, **body: Any) -> m.SpoolEvent:
    event = FilamentSpoolStore(pool).add_event(
        spool, m.SpoolEventAdd.model_validate({"kind": "weighed", **body}), actor="ann"
    )
    assert event is not None
    return event


def _events(pool: PgPool, spool: UUID, kind: str) -> list[m.SpoolEvent]:
    return [e for e in FilamentSpoolStore(pool).events(spool) if e.kind == kind]


def _archived(pool: PgPool, spool: UUID) -> bool:
    got = FilamentSpoolStore(pool).get(spool)
    assert got is not None
    return got.archived_at is not None


def test_a_reading_at_the_empty_weight_archives_the_spool_as_finished(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    FilamentSpoolStore(pg_pool).bind_tag(spool, tag_uid="0A0B0C0D", kind="other", actor="ann")
    weighed = _weigh(pg_pool, spool, reading_g=EMPTY, source="scale")
    assert weighed.grams_after == 0
    assert _archived(pg_pool, spool)
    [archived] = _events(pg_pool, spool, "archived")
    assert archived.actor == AUTO_ARCHIVE_ACTOR
    assert archived.data["reason"] == "finished"
    assert archived.data["auto"] is True
    assert archived.data["trigger"] == {"kind": "weighed", "event_id": str(weighed.id)}
    assert archived.data["final_filament_g"] == 0
    assert archived.data["non_print_waste_g"] is None
    # The closing starts from the label, not from the reading that closed it.
    assert (archived.data["started_g"], archived.data["started_from"]) == (1000, "label")
    [unbound] = _events(pg_pool, spool, "tag_unbound")
    assert unbound.data["reason"] == "archived"
    detail = FilamentSpoolStore(pg_pool).detail(spool)
    assert detail is not None and detail.closing is not None
    assert detail.closing.reason == "finished"


def test_grams_within_the_finished_setting_are_booked_as_waste(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    _weigh(pg_pool, spool, reading_g=EMPTY + 4)
    assert _archived(pg_pool, spool)
    [waste] = _events(pg_pool, spool, "non_print_waste")
    assert waste.data["waste_g"] == 4
    [archived] = _events(pg_pool, spool, "archived")
    assert archived.data["non_print_waste_g"] == 4


def test_a_reading_over_the_finished_setting_keeps_the_spool_open(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    _weigh(pg_pool, spool, reading_g=EMPTY + 6)
    assert not _archived(pg_pool, spool)


def test_grams_entered_without_a_reading_keep_the_spool_open(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    _weigh(pg_pool, spool, grams=0)
    assert not _archived(pg_pool, spool)


def test_the_setting_off_keeps_the_spool_open(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO settings (name, value) VALUES (%s, 'false'::jsonb)",
            (AUTO_ARCHIVE_SETTING,),
        )
    spool = _spool(pg_pool)
    _weigh(pg_pool, spool, reading_g=EMPTY)
    assert not _archived(pg_pool, spool)


def test_a_restored_spool_stays_open_until_it_is_weighed_again(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    store = FilamentSpoolStore(pg_pool)
    _weigh(pg_pool, spool, reading_g=EMPTY)
    store.archive(spool, False, actor="ann")
    assert not _archived(pg_pool, spool)
    _weigh(pg_pool, spool, reading_g=EMPTY)
    assert _archived(pg_pool, spool)
    assert len(_events(pg_pool, spool, "archived")) == 2
