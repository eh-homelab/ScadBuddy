"""The price book's import takes each group's cost from Go (#9301, costing design §5):
`import_spools` uses `costs[i]` for `groups[i]`, keeps a row's cost when the answer is nil,
and never changes the cost of a row a person priced (``cost_source`` ``manual``)."""

from __future__ import annotations

from decimal import Decimal

import pytest

from scadbuddy.inventory.core_client import CostAnswer
from scadbuddy.orders.integrations import SpoolGroup
from scadbuddy.orders.models import FilamentPatch, SpoolImport
from scadbuddy.orders.spool_import import book_costs, import_spools, spool_groups
from scadbuddy.orders.store import OrderStore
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

    keeps = book_costs(rows, groups)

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
