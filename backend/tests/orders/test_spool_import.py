"""The price book's import takes each group's cost from Go (#9301, costing design §5):
`import_spools` uses `costs[i]` for `groups[i]`, keeps a row's cost when the answer is nil,
and never changes the cost of a row a person priced (``cost_source`` ``manual``). Its type
pass links every unarchived spool type to the row of its identity, and adds or prices a row
that only priced types hold at Go's answer for those types."""

from __future__ import annotations

from collections.abc import Callable
from decimal import Decimal
from typing import Any

import pytest

from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.models import SpoolType, SpoolTypeCreate
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.inventory.core_client import CostAnswer
from scadbuddy.orders.integrations import SpoolGroup
from scadbuddy.orders.models import FilamentPatch, SpoolImport, SpoolImportRow
from scadbuddy.orders.spool_import import (
    TypeQuery,
    book_costs,
    import_spools,
    spool_groups,
)
from scadbuddy.orders.store import OrderStore, SpoolLink
from tests.conftest import PgPool
from tests.orders.test_spools import book_row, priced

pytestmark = pytest.mark.requires_postgres


def answer(cost: str | None, method: str = "average", source: str = "spools") -> CostAnswer:
    return CostAnswer(
        cost_per_kg=None if cost is None else Decimal(cost),
        currency="USD",
        method=method,
        source=source if cost is not None else "none",
        priced=0 if cost is None else 1,
    )


def white(*costs: str | None) -> list[SpoolGroup]:
    """One group of white Bambu PLA Basic, spool #41 onwards at ``costs``."""
    return spool_groups([priced(41 + i, "#FFFFFFFF", c) for i, c in enumerate(costs)])


def _run(store: OrderStore, groups: list[SpoolGroup], *costs: str | None) -> SpoolImport:
    return import_spools(store, groups, [answer(c) for c in costs])


def test_import_takes_each_groups_cost_from_go(rows: OrderStore) -> None:
    groups = spool_groups(
        [
            priced(41, "#FFFFFFFF", "20"),
            priced(42, "#FFFFFFFF", "30"),
            priced(51, "#00AE42FF", "24"),
        ]
    )
    by_colour = [g.colour for g in groups]

    done = _run(rows, groups, *("25.5" if c == "#FFFFFF" else "31.25" for c in by_colour))

    assert done.method == "average"
    made = {r.colour: r for r in done.rows}
    assert (made["#FFFFFF"].action, made["#FFFFFF"].cost_per_kg) == ("created", "25.5")
    # The spread of the spools' own costs is still shown.
    assert (made["#FFFFFF"].min_cost_per_kg, made["#FFFFFF"].max_cost_per_kg) == ("20", "30")
    assert (made["#00AE42"].action, made["#00AE42"].cost_per_kg) == ("created", "31.25")
    for row in done.rows:
        assert row.filament_id is not None
        record = rows.filament(row.filament_id)
        assert record is not None
        assert (record.cost_per_kg, record.cost_source) == (row.cost_per_kg, "import")


def test_book_costs_gives_each_matched_records_cost(rows: OrderStore) -> None:
    """#9301: the ``keep`` each group's query sends Go."""
    [made] = _run(rows, white("20"), "20.5").rows
    assert made.filament_id is not None
    groups = spool_groups([priced(41, "#FFFFFFFF", "20"), priced(51, "#00AE42FF", "24")])
    by_colour = {g.colour: i for i, g in enumerate(groups)}

    keeps = book_costs(rows, groups).groups

    assert keeps[by_colour["#FFFFFF"]] == Decimal("20.5")
    assert keeps[by_colour["#00AE42"]] is None


def test_a_nil_answer_keeps_the_rows_cost(rows: OrderStore) -> None:
    groups = white("20")
    [made] = _run(rows, groups, "20").rows
    assert made.filament_id is not None

    [kept] = _run(rows, groups, None).rows

    assert (kept.action, kept.cost_per_kg, kept.cost_kept) == ("unchanged", "20", "no_answer")
    record = rows.filament(made.filament_id)
    assert record is not None and record.cost_per_kg == "20"


def test_a_group_without_a_cost_of_its_own_takes_the_default_from_go(rows: OrderStore) -> None:
    groups = white(None)

    [row] = import_spools(rows, groups, [answer("18.0000", source="default")]).rows

    assert (row.action, row.reason, row.cost_per_kg) == ("created", None, "18")
    assert row.filament_id is not None
    record = rows.filament(row.filament_id)
    assert record is not None and (record.cost_per_kg, record.cost_source) == ("18", "import")


def test_a_matched_row_of_a_group_without_a_cost_moves_to_the_default(rows: OrderStore) -> None:
    [made] = _run(rows, white("20"), "20").rows
    assert made.filament_id is not None

    [moved] = import_spools(rows, white(None), [answer("18.0000", source="default")]).rows

    assert (moved.filament_id, moved.action, moved.cost_per_kg) == (
        made.filament_id,
        "updated",
        "18",
    )
    assert moved.previous_cost_per_kg == "20"
    record = rows.filament(made.filament_id)
    assert record is not None and record.cost_per_kg == "18"


def test_a_nil_answer_makes_no_new_row(rows: OrderStore) -> None:
    [row] = _run(rows, white("20"), None).rows

    assert (row.action, row.reason, row.filament_id) == ("skipped", "no_price", None)
    assert rows.filaments() == []


def test_a_manual_row_keeps_its_cost(rows: OrderStore) -> None:
    hand = book_row(rows, 0xFF)
    before = rows.filament(hand)
    assert before is not None and before.cost_source == "manual"

    [row] = _run(rows, white("30"), "30").rows

    assert (row.filament_id, row.action, row.cost_per_kg) == (hand, "unchanged", "10")
    assert (row.cost_kept, row.cost_source) == ("kept_manual", "manual")
    after = rows.filament(hand)
    assert after is not None and after.cost_per_kg == "10"


def test_a_book_edit_of_the_cost_marks_it_manual(rows: OrderStore) -> None:
    groups = white("20")
    [made] = _run(rows, groups, "20").rows
    assert made.filament_id is not None

    # The editor's save sends the cost back unchanged: still the import's.
    same = rows.update_filament(made.filament_id, FilamentPatch(cost_per_kg="20"))
    assert same is not None and same.cost_source == "import"
    edited = rows.update_filament(made.filament_id, FilamentPatch(cost_per_kg="40"))
    assert edited is not None and edited.cost_source == "manual"

    [again] = _run(rows, groups, "22").rows
    assert (again.action, again.cost_per_kg, again.cost_kept) == ("unchanged", "40", "kept_manual")


def test_an_edit_can_hand_the_row_back(rows: OrderStore) -> None:
    hand = book_row(rows, 0xFF)

    back = rows.update_filament(hand, FilamentPatch(cost_source="import"))
    assert back is not None and back.cost_source == "import"

    [row] = _run(rows, white("30"), "30").rows
    assert (row.filament_id, row.action, row.cost_per_kg, row.cost_kept) == (
        hand,
        "updated",
        "30",
        None,
    )
    record = rows.filament(hand)
    assert record is not None and (record.cost_per_kg, record.cost_source) == ("30", "import")


# -- the type pass ---------------------------------------------------------------------


def spool_type(pool: PgPool, code: str, cost: str | None = "20", **over: Any) -> SpoolType:
    """A white Bambu PLA Basic spool type, as `white`'s spools are."""
    body = {
        "code": code,
        "material_name": "PLA",
        "subtype_name": "Basic",
        "brand_name": "Bambu",
        "rgba": "#FFFFFF",
        "label_weight_g": 1000,
        "cost_per_kg": cost,
    }
    return SpoolTypeStore(pool).create(SpoolTypeCreate.model_validate(body | over))


def _linked(pool: PgPool, made: SpoolType) -> str | None:
    found = SpoolTypeStore(pool).get(made.id)
    assert found is not None
    return found.filament_id


def _with_types(
    store: OrderStore,
    groups: list[SpoolGroup],
    costs: list[str | None],
    type_cost: Callable[[TypeQuery], str | None],
) -> tuple[list[SpoolImportRow], list[TypeQuery]]:
    """The import's rows with Go's answer for each type query by ``type_cost``, as
    `run_price_book_import` asks it; and the type queries it asked."""
    book = book_costs(store, groups)
    types = {q.key: answer(type_cost(q), source="type") for q in book.types}
    done = import_spools(store, groups, [answer(c) for c in costs], type_costs=types)
    return done.rows, book.types


def test_a_priced_type_with_no_spools_gets_a_row_at_gos_answer(
    rows: OrderStore, pool: PgPool
) -> None:
    effects = [r.model_dump() for r in CatalogStore(pool).list("effects")]
    dual = next(r["id"] for r in effects if r["name"] == "Dual Color")
    made = spool_type(
        pool,
        "PLA-CLR",
        rgba="#C0C0C080",
        colour_name="Clear Silver",
        extra_colours=["#111111", "#222222"],
        effect_id=dual,
    )
    assert made.filament_id is None

    done, asked = _with_types(rows, [], [], lambda q: "20.5")

    assert [(q.type_ids, q.keep) for q in asked] == [([made.id], None)]
    [row] = done
    assert (row.action, row.spool_ids, row.type_ids, row.cost_per_kg) == (
        "created",
        [],
        [made.id],
        "20.5",
    )
    assert row.filament_id is not None and _linked(pool, made) == row.filament_id
    record = rows.filament(row.filament_id)
    assert record is not None
    assert (record.material, record.subtype, record.brand, record.colour_name) == (
        "PLA",
        "Basic",
        "Bambu",
        "Clear Silver",
    )
    assert (record.colour, record.alpha, record.extra_colours, record.effect) == (
        "#C0C0C0",
        0x80,
        ["#111111FF", "#222222FF"],
        "dual-color",
    )
    assert (record.cost_per_kg, record.cost_source, record.colour_source) == (
        "20.5",
        "import",
        "manual",
    )
    assert rows.spool_links([record.id])[record.id] == SpoolLink(None, frozenset())


def test_a_type_only_row_follows_its_types_cost(rows: OrderStore, pool: PgPool) -> None:
    made = spool_type(pool, "PLA-WHT")
    [first], _ = _with_types(rows, [], [], lambda q: "20")
    assert first.filament_id is not None

    [moved], asked = _with_types(rows, [], [], lambda q: "25")

    assert [q.keep for q in asked] == [Decimal("20")]
    assert (moved.action, moved.cost_per_kg, moved.previous_cost_per_kg) == ("updated", "25", "20")
    assert moved.filament_id == first.filament_id == _linked(pool, made)
    record = rows.filament(first.filament_id)
    assert record is not None and (record.cost_per_kg, record.cost_source) == ("25", "import")


def test_a_manual_type_only_row_keeps_its_cost_and_is_linked(
    rows: OrderStore, pool: PgPool
) -> None:
    hand = book_row(rows, 0xFF)
    made = spool_type(pool, "PLA-WHT")
    with pool.connection() as conn:
        conn.execute("UPDATE filament_spool_types SET filament_id = NULL WHERE id = %s", (made.id,))

    [row], _ = _with_types(rows, [], [], lambda q: "30")

    assert (row.filament_id, row.action, row.cost_per_kg, row.cost_kept) == (
        hand,
        "unchanged",
        "10",
        "kept_manual",
    )
    assert _linked(pool, made) == hand
    record = rows.filament(hand)
    assert record is not None and (record.cost_per_kg, record.cost_source) == ("10", "manual")


def test_a_type_whose_spools_made_a_groups_row_is_linked_to_it(
    rows: OrderStore, pool: PgPool
) -> None:
    made = spool_type(pool, "PLA-WHT")

    done, _ = _with_types(rows, white("24"), ["24"], lambda q: "20")

    [row] = done
    assert (row.action, row.cost_per_kg, row.type_ids) == ("created", "24", [])
    assert _linked(pool, made) == row.filament_id
    assert [f.id for f in rows.filaments()] == [row.filament_id]


def test_a_type_with_no_cost_gets_no_row_but_is_linked_to_one(
    rows: OrderStore, pool: PgPool
) -> None:
    made = spool_type(pool, "PLA-WHT", cost=None)

    done, asked = _with_types(rows, [], [], lambda q: "20")

    assert (done, asked, rows.filaments()) == ([], [], [])
    hand = book_row(rows, 0xFF)
    assert _linked(pool, made) is None

    done, _ = _with_types(rows, [], [], lambda q: "20")

    assert done == []
    assert _linked(pool, made) == hand


def test_an_archived_type_is_untouched(rows: OrderStore, pool: PgPool) -> None:
    hand = book_row(rows, 0xFF)
    kept = spool_type(pool, "PLA-WHT")
    gone = spool_type(pool, "PLA-RED", rgba="#FF0000")
    assert (kept.filament_id, gone.filament_id) == (hand, None)
    store = SpoolTypeStore(pool)
    store.archive(kept.id, True, actor="ann")
    store.archive(gone.id, True, actor="ann")
    with pool.connection() as conn:
        conn.execute("UPDATE filaments SET archived_at = now() WHERE id = %s", (hand,))

    done, asked = _with_types(rows, [], [], lambda q: "20")

    assert (done, asked, rows.filaments()) == ([], [], [])
    assert (_linked(pool, kept), _linked(pool, gone)) == (hand, None)


def test_a_nil_type_answer_makes_no_row(rows: OrderStore, pool: PgPool) -> None:
    made = spool_type(pool, "PLA-WHT")

    [row], _ = _with_types(rows, [], [], lambda q: None)

    assert (row.action, row.reason, row.type_ids, row.filament_id) == (
        "skipped",
        "no_price",
        [made.id],
        None,
    )
    assert rows.filaments() == []


def test_types_of_one_identity_are_one_query_and_one_row(rows: OrderStore, pool: PgPool) -> None:
    one = spool_type(pool, "PLA-WHT")
    two = spool_type(pool, "PLA-WHT-2", cost="30")
    three = spool_type(pool, "PLA-WHT-3", cost=None)

    [row], asked = _with_types(rows, [], [], lambda q: "25")

    assert [sorted(q.type_ids) for q in asked] == [sorted([one.id, two.id])]
    assert sorted(row.type_ids) == sorted([one.id, two.id])
    assert _linked(pool, one) == _linked(pool, two) == _linked(pool, three) == row.filament_id


def test_a_type_of_a_record_a_group_matches_sends_no_type_query(
    rows: OrderStore, pool: PgPool
) -> None:
    spool_type(pool, "PLA-WHT")
    groups = white("24")
    _with_types(rows, groups, ["24"], lambda q: "20")

    _, asked = _with_types(rows, groups, ["24"], lambda q: "20")

    assert asked == []


def test_a_record_a_group_stops_holding_mid_import_is_priced_at_the_next_import(
    rows: OrderStore, pool: PgPool
) -> None:
    """A group held the record when `book_costs` ran, so its types sent no type query; the
    group is gone inside the import's transaction. The type is linked and its record keeps
    its cost; the next import asks the type query and prices it."""
    made = spool_type(pool, "PLA-WHT")
    [held], _ = _with_types(rows, white("24"), ["24"], lambda q: "20")
    book = book_costs(rows, white("24"))
    assert book.types == []

    done = import_spools(rows, [], [], type_costs={})

    assert done.rows == []
    assert _linked(pool, made) == held.filament_id
    assert held.filament_id is not None
    record = rows.filament(held.filament_id)
    assert record is not None and record.cost_per_kg == "24"

    [row], asked = _with_types(rows, [], [], lambda q: "20")

    assert [q.type_ids for q in asked] == [[made.id]]
    assert (row.filament_id, row.action, row.cost_per_kg) == (held.filament_id, "updated", "20")


def test_types_whose_names_postgres_upper_cases_apart_are_two_identities(
    rows: OrderStore, pool: PgPool
) -> None:
    """#9588: Python upper-cases ``ß`` to ``SS`` and Postgres keeps it, so the identity is
    Postgres's, as `OrderStore.existing_filament` compares it: two queries, two records,
    and each type linked to its own."""
    sharp = spool_type(pool, "PLA-SZ", brand_name="Straße")
    double = spool_type(pool, "PLA-SS", brand_name="STRASSE", cost="30")

    made, asked = _with_types(rows, [], [], lambda q: "25")

    assert sorted(q.type_ids for q in asked) == sorted([[sharp.id], [double.id]])
    assert len({r.filament_id for r in made}) == 2
    assert {_linked(pool, t) for t in (sharp, double)} == {r.filament_id for r in made}
