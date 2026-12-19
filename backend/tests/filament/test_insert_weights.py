"""An insert's empty weight from a new spool's weighing (#7280) or an empty one's (#7300)."""

from __future__ import annotations

import itertools
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest

from scadbuddy.filament import models as m
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.insert_weights import (
    InsertWeightChangedError,
    InsertWeightStore,
    NoInsertWeightOfferError,
    below_label,
    checked_by_default,
    full,
    is_placeholder,
    mean_weight,
    offer_reason,
    unused,
)
from scadbuddy.filament.spools import FilamentSpoolStore
from tests.conftest import PgPool

pg = pytest.mark.requires_postgres

T0 = datetime(2026, 11, 23, 12, tzinfo=UTC)
_SEQ = itertools.count(1)


def _event(minute: int, kind: str, source: str | None, **over: Any) -> m.SpoolEvent:
    values: dict[str, Any] = {
        "id": uuid4(),
        "seq": next(_SEQ),
        "spool_id": UUID(int=1),
        "at": T0 + timedelta(minutes=minute),
        "kind": kind,
        "source": source,
        "printer_id": None,
        "ams_id": None,
        "tray_id": None,
        "grams_before": None,
        "grams_after": None,
        "delta_g": None,
        "ref_kind": None,
        "ref_id": None,
        "actor": None,
        "data": {},
    }
    return m.SpoolEvent.model_validate(values | over)


# -- the pure rules ------------------------------------------------------------------


def test_a_placeholder_is_its_basis_or_its_note() -> None:
    assert is_placeholder("placeholder", None) is True
    assert is_placeholder("catalog", "Placeholder weight: weigh an empty spool") is True
    assert is_placeholder("catalog", "  placeholder WEIGHT, weigh it") is True
    assert is_placeholder("catalog", "real") is False
    assert is_placeholder("person", None) is False


def test_a_spool_is_unused_only_with_no_consumption_and_full_grams() -> None:
    full = [_event(0, "created", "person", grams_after=1000)]
    weighed = [*full, _event(1, "weighed", "scale", grams_after=1000)]
    assert unused(weighed, grams_left=1000.0, label=1000) is True
    printed = [*weighed, _event(2, "print_ended", "print_actual", delta_g=-12)]
    assert unused(printed, grams_left=1000.0, label=1000) is False
    lower = [
        *full,
        _event(1, "weighed", "scale", grams_after=950),
        _event(2, "weighed", "scale", grams_after=1000),
    ]
    assert unused(lower, grams_left=1000.0, label=1000) is False
    assert unused(weighed, grams_left=990.0, label=1000) is False
    # #7449-1: no grams left and no use is full, the label weight.
    assert unused(weighed, grams_left=None, label=1000) is True
    assert unused(printed, grams_left=None, label=1000) is False


def test_full_takes_the_tolerance_itself() -> None:
    # #7449-3: a spool booked at `reading - round(derived)` can sit 0.5 g off its label.
    assert full(1000.5, 1000) is True
    assert full(999.5, 1000) is True
    assert full(1000.51, 1000) is False
    assert full(None, 1000) is True


def test_an_offer_needs_a_reading_above_the_label_and_a_derived_weight_at_most_it() -> None:
    assert offer_reason(1200, 1000) is None
    assert offer_reason(1000, 1000) == "not_above_label"
    assert offer_reason(2600, 1000) == "derived_too_heavy"
    assert offer_reason(2000, 1000) is None


def test_below_label_lists_the_three_with_their_numbers() -> None:
    shortfall, found, default = below_label(900, 1000, 200)
    assert shortfall == 100 and default == "tared"
    assert [(r.kind, r.filament_g, r.new_label_weight_g) for r in found] == [
        ("tared", 900, None),
        ("short", 700, None),
        ("label_wrong", 700, 700),
    ]


def test_a_large_shortfall_defaults_to_short() -> None:
    assert below_label(800, 1000, 200)[2] == "short"


def test_under_the_empty_weight_offers_only_tared() -> None:
    _, found, default = below_label(150, 1000, 200)
    assert [r.kind for r in found] == ["tared"] and default == "tared"


def test_the_new_label_is_the_filament_rounded_half_up_at_least_one() -> None:
    assert below_label(700.5, 1000, 200)[1][2].new_label_weight_g == 501
    assert below_label(200.2, 1000, 200)[1][2].new_label_weight_g == 1


def test_the_weight_is_the_mean_rounded_half_up() -> None:
    assert mean_weight([150.0, 151.0]) == 151
    assert mean_weight([200.0]) == 200


def test_only_a_placeholder_or_a_derived_weight_is_checked_by_default() -> None:
    assert checked_by_default("derived", False, "new_spool") is True
    assert checked_by_default("catalog", True, "new_spool") is True
    assert checked_by_default("person", False, "new_spool") is False
    assert checked_by_default("weighed_empty", False, "new_spool") is False


def test_an_empty_spool_is_checked_over_a_derived_or_weighed_weight() -> None:
    """#7300: an empty spool's weighing is the better number than a new one's."""
    assert checked_by_default("derived", False, "empty_spool") is True
    assert checked_by_default("weighed_empty", False, "empty_spool") is True
    assert checked_by_default("catalog", True, "empty_spool") is True
    assert checked_by_default("catalog", False, "empty_spool") is False
    assert checked_by_default("person", False, "empty_spool") is False


# -- the store -----------------------------------------------------------------------


def _material(pool: PgPool) -> UUID:
    rows = CatalogStore(pool).list("materials")
    return next(r.id for r in rows if isinstance(r, m.Material) and r.name == "PLA")


def _insert(pool: PgPool, name: str = "Cardboard", note: str | None = None) -> UUID:
    """An insert as the Bambuddy pull makes one: basis `catalog` by the column default."""
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO filament_insert_types (name, empty_weight_g, note)"
            " VALUES (%s, 200, %s) RETURNING id",
            (name, note),
        ).fetchone()
    assert row is not None
    made: UUID = row["id"]
    return made


def _spool(pool: PgPool, insert: UUID | None, **over: Any) -> UUID:
    body = {
        "material_id": _material(pool),
        "label_weight_g": 1000,
        "insert_type_id": insert,
        "grams_left": 1000,
    } | over
    spools = FilamentSpoolStore(pool)
    return spools.create(m.SpoolCreate.model_validate(body), actor="ann").id


def _store(pool: PgPool) -> InsertWeightStore:
    return InsertWeightStore(FilamentSpoolStore(pool))


def _insert_row(pool: PgPool, insert: UUID) -> m.InsertType:
    row = CatalogStore(pool).get("insert-types", insert)
    assert isinstance(row, m.InsertType)
    return row


@pg
def test_a_new_spool_offers_its_derived_weight_unchecked_for_a_catalog_weight(
    pg_pool: PgPool,
) -> None:
    insert = _insert(pg_pool)
    spool = _spool(pg_pool, insert)
    check = _store(pg_pool).check(spool, 1150)
    assert check is not None
    assert check.reason is None
    assert (check.insert_type_id, check.empty_weight_g, check.filament_g) == (insert, 200, 950)
    offer = check.offer
    assert offer is not None
    assert (offer.derived_g, offer.new_empty_weight_g, offer.sample_count) == (150, 150, 1)
    assert (offer.current_empty_weight_g, offer.current_basis) == (200, "catalog")
    assert (offer.label_weight_g, offer.reading_g, offer.spool_id) == (1000, 1150, spool)
    assert offer.insert_name == "Cardboard"
    assert offer.placeholder is False
    assert offer.checked_by_default is False


@pg
def test_a_placeholder_note_offers_it_checked(pg_pool: PgPool) -> None:
    insert = _insert(pg_pool, note="Placeholder weight, weigh an empty spool")
    check = _store(pg_pool).check(_spool(pg_pool, insert), 1150)
    assert check is not None and check.offer is not None
    assert check.offer.placeholder is True
    assert check.offer.checked_by_default is True


@pg
def test_accepting_sets_the_mean_of_the_readings_and_books_no_event(pg_pool: PgPool) -> None:
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    insert = _insert(pg_pool)
    first = _spool(pg_pool, insert)
    before = [e.id for e in spools.events(first)]
    accepted = store.accept(first, 1150)
    assert accepted is not None
    assert (accepted.empty_weight_g, accepted.sample_count, accepted.filament_g) == (150, 1, 1000)
    assert accepted.insert_type.empty_weight_basis == "derived"
    assert accepted.insert_type.derived_count == 1
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.derived_count) == (150, "derived", 1)
    assert [e.id for e in spools.events(first)] == before

    second = _spool(pg_pool, insert)
    check = store.check(second, 1151)
    assert check is not None and check.offer is not None
    assert (check.offer.new_empty_weight_g, check.offer.sample_count) == (151, 2)
    assert check.offer.checked_by_default is True
    done = store.accept(second, 1151)
    assert done is not None and done.empty_weight_g == 151

    again = store.accept(first, 1149)
    assert again is not None
    assert (again.sample_count, again.empty_weight_g) == (2, 150)
    assert _insert_row(pg_pool, insert).derived_count == 2


@pg
def test_a_spool_with_no_offer_says_why(pg_pool: PgPool) -> None:
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    insert = _insert(pg_pool)

    bare = store.check(_spool(pg_pool, None), 1150)
    assert bare is not None
    assert (bare.reason, bare.offer, bare.filament_g, bare.empty_weight_g) == (
        "no_insert",
        None,
        None,
        None,
    )

    unlabelled = store.check(_spool(pg_pool, insert, label_weight_g=None), 1150)
    assert unlabelled is not None and unlabelled.reason == "no_label_weight"
    assert unlabelled.filament_g == 950

    used = _spool(pg_pool, insert)
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_spool_events (spool_id, kind, source, delta_g)"
            " VALUES (%s, 'print_ended', 'print_actual', -12)",
            (used,),
        )
    spools.add_event(used, m.SpoolEventAdd(kind="weighed", grams=1000), actor="ann")
    printed = store.check(used, 1150)
    assert printed is not None and printed.reason == "used"

    fresh = _spool(pg_pool, insert)
    heavy = store.check(fresh, 2600)
    assert heavy is not None and heavy.reason == "derived_too_heavy"
    light = store.check(fresh, 1000)
    assert light is not None and light.reason == "not_above_label"
    # 0.3 g over the label rounds to a 0 g weight, which the table refuses (#7449-2).
    sliver = store.check(fresh, 1000.3)
    assert sliver is not None and (sliver.reason, sliver.offer) == ("mean_below_1g", None)
    with pytest.raises(NoInsertWeightOfferError) as slivered:
        store.accept(fresh, 1000.3)
    assert slivered.value.reason == "mean_below_1g"

    # 900 g left is a reading below the label: use. 1100 g left is no use, but not full.
    part = store.check(_spool(pg_pool, insert, grams_left=900), 1150)
    assert part is not None and part.reason == "used"
    over = store.check(_spool(pg_pool, insert, grams_left=1100), 1150)
    assert over is not None and over.reason == "not_full"

    gone = _spool(pg_pool, insert)
    spools.archive(gone, True, actor="ann")
    archived = store.check(gone, 1150)
    assert archived is not None and archived.reason == "archived"

    assert store.check(uuid4(), 1150) is None
    assert store.accept(uuid4(), 1150) is None
    with pytest.raises(NoInsertWeightOfferError) as refused:
        store.accept(used, 1150)
    assert refused.value.reason == "used"
    assert _insert_row(pg_pool, insert).empty_weight_g == 200


@pg
def test_at_the_label_is_not_below_it(pg_pool: PgPool) -> None:
    store = _store(pg_pool)
    spool = _spool(pg_pool, _insert(pg_pool))
    for reading in (1000, 999.8):
        check = store.check(spool, reading)
        assert check is not None
        assert (check.reason, check.shortfall_g, check.resolutions, check.default) == (
            "not_above_label",
            None,
            [],
            None,
        )


@pg
def test_a_new_spool_under_its_label_answers_below_label(pg_pool: PgPool) -> None:
    check = _store(pg_pool).check(_spool(pg_pool, _insert(pg_pool)), 900)
    assert check is not None
    assert (check.reason, check.offer, check.shortfall_g, check.default) == (
        "below_label",
        None,
        100,
        "tared",
    )
    assert [r.kind for r in check.resolutions] == ["tared", "short", "label_wrong"]
    assert (check.empty_weight_g, check.filament_g) == (200, 700)


@pg
def test_a_used_spool_under_its_label_is_used(pg_pool: PgPool) -> None:
    store = _store(pg_pool)
    used = _spool(pg_pool, _insert(pg_pool))
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_spool_events (spool_id, kind, source, delta_g)"
            " VALUES (%s, 'print_ended', 'print_actual', -12)",
            (used,),
        )
    check = store.check(used, 900)
    assert check is not None
    assert (check.reason, check.resolutions, check.default) == ("used", [], None)


@pg
def test_a_spool_whose_insert_changed_moves_its_reading(pg_pool: PgPool) -> None:
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    old, new = _insert(pg_pool, "Old"), _insert(pg_pool, "New")
    spool = _spool(pg_pool, old)
    assert store.accept(spool, 1150) is not None
    spools.update(spool, m.SpoolPatch(insert_type_id=new), actor="ann")
    moved = store.accept(spool, 1160)
    assert moved is not None and moved.insert_type.id == new
    assert (moved.empty_weight_g, moved.sample_count) == (160, 1)
    kept = _insert_row(pg_pool, old)
    assert (kept.empty_weight_g, kept.derived_count) == (150, 0)


@pg
def test_a_person_write_sets_the_basis(pg_pool: PgPool) -> None:
    catalog = CatalogStore(pg_pool)
    made = catalog.create("insert-types", m.InsertTypeCreate(name="Plastic", empty_weight_g=210))
    assert isinstance(made, m.InsertType) and made.empty_weight_basis == "person"
    insert = _insert(pg_pool)
    catalog.update("insert-types", insert, m.InsertTypePatch(note="kept"))
    assert _insert_row(pg_pool, insert).empty_weight_basis == "catalog"
    catalog.update("insert-types", insert, m.InsertTypePatch(empty_weight_g=190))
    assert _insert_row(pg_pool, insert).empty_weight_basis == "person"
    catalog.update(
        "insert-types",
        insert,
        m.InsertTypePatch(empty_weight_g=180, empty_weight_basis="placeholder"),
    )
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.placeholder) == (
        180,
        "placeholder",
        True,
    )


@pg
def test_a_spool_with_no_grams_left_and_no_use_is_offered(pg_pool: PgPool) -> None:
    """#7449-1: a spool made without grams left and never weighed counts as full."""
    insert = _insert(pg_pool)
    check = _store(pg_pool).check(_spool(pg_pool, insert, grams_left=None), 1150)
    assert check is not None and check.offer is not None
    assert check.offer.new_empty_weight_g == 150


@pg
def test_a_spool_half_a_gram_off_its_label_is_still_full(pg_pool: PgPool) -> None:
    """#7449-3: the 0.5 g tolerance holds at its edge."""
    insert = _insert(pg_pool)
    check = _store(pg_pool).check(_spool(pg_pool, insert, grams_left=1000.5), 1150)
    assert check is not None and check.reason is None


@pg
def test_an_archived_insert_gets_no_offer(pg_pool: PgPool) -> None:
    """#7449-4: in the check and in the accept's check under the locks."""
    store = _store(pg_pool)
    insert = _insert(pg_pool)
    spool = _spool(pg_pool, insert)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_insert_types SET archived_at = now() WHERE id = %s", (insert,)
        )
    check = store.check(spool, 1150)
    assert check is not None and (check.reason, check.offer) == ("no_insert", None)
    assert check.filament_g == 950
    with pytest.raises(NoInsertWeightOfferError) as refused:
        store.accept(spool, 1150)
    assert refused.value.reason == "no_insert"
    assert _insert_row(pg_pool, insert).empty_weight_g == 200
    # A reading under the label still asks what is up (#7683): a resolution writes nothing
    # to the insert, so an archived one does not hide it.
    under = store.check(spool, 950)
    assert under is not None and (under.reason, under.default) == ("below_label", "tared")
    assert [r.kind for r in under.resolutions] == ["tared", "short", "label_wrong"]


@pg
def test_deleting_a_spool_recomputes_a_derived_weight(pg_pool: PgPool) -> None:
    """#7450-1: the delete takes the spool's row out of the mean in its transaction."""
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    insert = _insert(pg_pool)
    first, second = _spool(pg_pool, insert), _spool(pg_pool, insert)
    assert store.accept(first, 1150) is not None
    assert store.accept(second, 1160) is not None
    assert _insert_row(pg_pool, insert).empty_weight_g == 155
    assert spools.delete(second) is True
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.derived_count) == (150, "derived", 1)
    # The last reading gone: the weight stays as it was, and nothing new is set.
    assert spools.delete(first) is True
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.derived_count) == (150, "derived", 0)


@pg
def test_deleting_a_spool_leaves_a_person_weight(pg_pool: PgPool) -> None:
    """#7450-1: only a `derived` weight is the mean of its rows."""
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    insert = _insert(pg_pool)
    first, second = _spool(pg_pool, insert), _spool(pg_pool, insert)
    assert store.accept(first, 1150) is not None
    assert store.accept(second, 1160) is not None
    CatalogStore(pg_pool).update("insert-types", insert, m.InsertTypePatch(empty_weight_g=170))
    assert spools.delete(second) is True
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.derived_count) == (170, "person", 1)


@pg
def test_an_accept_naming_another_weight_is_refused(pg_pool: PgPool) -> None:
    """#7450-2: the weight the person saw must be the weight saved."""
    store = _store(pg_pool)
    insert = _insert(pg_pool)
    first, second = _spool(pg_pool, insert), _spool(pg_pool, insert)
    seen = store.check(second, 1160)
    assert seen is not None and seen.offer is not None and seen.offer.new_empty_weight_g == 160
    assert store.accept(first, 1150) is not None
    with pytest.raises(InsertWeightChangedError) as changed:
        store.accept(second, 1160, expected_g=160)
    assert changed.value.new_empty_weight_g == 155
    assert _insert_row(pg_pool, insert).derived_count == 1
    done = store.accept(second, 1160, expected_g=155)
    assert done is not None and done.empty_weight_g == 155


# -- an empty spool's weighing (#7300) -------------------------------------------------


@pg
def test_an_empty_spool_offers_its_reading_as_the_weight(pg_pool: PgPool) -> None:
    insert = _insert(pg_pool)
    spool = _spool(pg_pool, insert, grams_left=0)
    check = _store(pg_pool).check(spool, 182, empty=True)
    assert check is not None and check.reason is None
    offer = check.offer
    assert offer is not None
    assert (offer.kind, offer.derived_g, offer.new_empty_weight_g) == ("empty_spool", 182, 182)
    assert (offer.sample_count, offer.label_weight_g) == (1, 1000)
    assert offer.checked_by_default is False  # over a catalog weight


@pg
def test_an_empty_spool_needs_no_label_and_no_unused_ledger(pg_pool: PgPool) -> None:
    insert = _insert(pg_pool)
    spool = _spool(pg_pool, insert, label_weight_g=None, grams_left=None)
    FilamentSpoolStore(pg_pool).add_event(
        spool, m.SpoolEventAdd(kind="weighed", grams=3), actor="ann"
    )
    check = _store(pg_pool).check(spool, 175.4, empty=True)
    assert check is not None and check.offer is not None
    assert check.offer.label_weight_g is None
    assert check.offer.new_empty_weight_g == 175
    # With no label weight, a full spool marked empty still sets no insert weight.
    heavy = _store(pg_pool).check(spool, 1200, empty=True)
    assert heavy is not None and (heavy.offer, heavy.reason) == (None, "derived_too_heavy")


@pg
def test_an_empty_reading_above_the_label_is_too_heavy(pg_pool: PgPool) -> None:
    store = _store(pg_pool)
    insert = _insert(pg_pool)
    check = store.check(_spool(pg_pool, insert), 1150, empty=True)
    assert check is not None and (check.offer, check.reason) == (None, "derived_too_heavy")
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_insert_types SET archived_at = now() WHERE id = %s", (insert,)
        )
    check = store.check(_spool(pg_pool, insert), 180, empty=True)
    assert check is not None and check.reason == "no_insert"


@pg
def test_accepting_empty_spools_averages_them_as_weighed_empty(pg_pool: PgPool) -> None:
    store = _store(pg_pool)
    insert = _insert(pg_pool)
    new = _spool(pg_pool, insert)
    assert store.accept(new, 1150) is not None
    first, second = _spool(pg_pool, insert), _spool(pg_pool, insert)
    check = store.check(first, 180, empty=True)
    assert check is not None and check.offer is not None
    # Over a derived weight, and the new spool's reading is not in the mean.
    assert (check.offer.checked_by_default, check.offer.new_empty_weight_g) == (True, 180)
    done = store.accept(first, 180, empty=True)
    assert done is not None
    assert (done.empty_weight_g, done.insert_type.empty_weight_basis) == (180, "weighed_empty")
    done = store.accept(second, 183, empty=True, expected_g=182)
    assert done is not None and (done.empty_weight_g, done.sample_count) == (182, 2)
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.derived_count) == (
        182,
        "weighed_empty",
        2,
    )
    # A new spool's weighing does not replace a weighed-empty weight by default.
    later = store.check(_spool(pg_pool, insert), 1150)
    assert later is not None and later.offer is not None
    assert later.offer.checked_by_default is False


@pg
def test_one_spool_keeps_a_new_and_an_empty_reading(pg_pool: PgPool) -> None:
    store = _store(pg_pool)
    insert = _insert(pg_pool)
    spool = _spool(pg_pool, insert)
    assert store.accept(spool, 1150) is not None
    assert store.accept(spool, 181, empty=True) is not None
    again = store.accept(spool, 179, empty=True)
    assert again is not None and (again.empty_weight_g, again.sample_count) == (179, 1)
    with pg_pool.connection() as conn:
        kinds = conn.execute(
            "SELECT kind FROM filament_insert_weight_readings WHERE spool_id = %s ORDER BY kind",
            (spool,),
        ).fetchall()
    assert [r["kind"] for r in kinds] == ["empty_spool", "new_spool"]


@pg
def test_deleting_a_spool_recomputes_a_weighed_empty_weight(pg_pool: PgPool) -> None:
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    insert = _insert(pg_pool)
    first, second = _spool(pg_pool, insert), _spool(pg_pool, insert)
    assert store.accept(first, 1150) is not None
    assert store.accept(first, 180, empty=True) is not None
    assert store.accept(second, 190, empty=True) is not None
    assert _insert_row(pg_pool, insert).empty_weight_g == 185
    assert spools.delete(first) is True
    row = _insert_row(pg_pool, insert)
    assert (row.empty_weight_g, row.empty_weight_basis, row.derived_count) == (
        190,
        "weighed_empty",
        1,
    )


@pg
def test_an_archived_spool_is_weighed_empty_but_not_new(pg_pool: PgPool) -> None:
    """#10763: a used-up spool is often archived before its empty spool is weighed."""
    store = _store(pg_pool)
    insert = _insert(pg_pool)
    spool = _spool(pg_pool, insert)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET archived_at = now() WHERE id = %s", (spool,))
    new = store.check(spool, 1150)
    assert new is not None and (new.reason, new.offer) == ("archived", None)
    empty = store.check(spool, 180, empty=True)
    assert empty is not None and empty.offer is not None
    assert empty.offer.new_empty_weight_g == 180
    done = store.accept(spool, 180, empty=True)
    assert done is not None
    assert (done.empty_weight_g, done.insert_type.empty_weight_basis) == (180, "weighed_empty")


@pg
def test_deleting_a_spool_recomputes_both_of_its_inserts(pg_pool: PgPool) -> None:
    """#10763: a spool's new reading on one insert and its empty reading on another."""
    store, spools = _store(pg_pool), FilamentSpoolStore(pg_pool)
    first, second = _insert(pg_pool, "Cardboard"), _insert(pg_pool, "Plastic")
    spool, new_peer, empty_peer = (
        _spool(pg_pool, first),
        _spool(pg_pool, first),
        _spool(pg_pool, second),
    )
    assert store.accept(spool, 1150) is not None
    assert store.accept(new_peer, 1160) is not None
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_spools SET insert_type_id = %s WHERE id = %s", (second, spool)
        )
    assert store.accept(spool, 180, empty=True) is not None
    assert store.accept(empty_peer, 190, empty=True) is not None
    assert _insert_row(pg_pool, first).empty_weight_g == 155
    assert _insert_row(pg_pool, second).empty_weight_g == 185
    assert spools.delete(spool) is True
    one, two = _insert_row(pg_pool, first), _insert_row(pg_pool, second)
    assert (one.empty_weight_g, one.empty_weight_basis, one.derived_count) == (160, "derived", 1)
    assert (two.empty_weight_g, two.empty_weight_basis, two.derived_count) == (
        190,
        "weighed_empty",
        1,
    )
