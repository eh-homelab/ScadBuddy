"""A quote's arithmetic (#4250, spec 2026-10-18 §3.6, §5.2 step 4; plan Ruling 5):
on ``Decimal``, each line rounded half up to the currency's minor unit once, the totals
the sum of rounded lines, and ``to_major``'s difference a line of its own. Literal
plates, no slice, no Postgres."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

import pytest
from pydantic import ValidationError

from scadbuddy.orders.models import Filament, PricingPolicy, QuoteLine
from scadbuddy.orders.past_prints import _per_unit
from scadbuddy.orders.pricing import (
    ArchivePlate,
    Plate,
    PlateFilament,
    PricingError,
    estimate_grams,
    price,
    to_minor,
)
from scadbuddy.orders.quote import ARCHIVE_UNITS_MAX, ArchiveQuoteRequest

NOW = datetime(2026, 10, 22, tzinfo=UTC)


def filament(material: str, cost: str, *, subtype: str | None = None) -> Filament:
    return Filament(
        id=f"f-{material}-{cost}",
        material=material,
        subtype=subtype,
        brand=None,
        colour_name=None,
        colour="#FFFFFF",
        cost_per_kg=cost,
        density_g_cm3=None,
        archived_at=None,
        created_at=NOW,
        updated_at=NOW,
    )


def plates() -> list[Plate]:
    """Two plates: slot 1 on both, slot 2 on the first only."""
    return [
        Plate(
            index=1,
            print_seconds=3600,
            filaments=[
                PlateFilament(slot=1, used_g=Decimal("12.345")),
                PlateFilament(slot=2, used_g=Decimal("3.0")),
            ],
        ),
        Plate(index=2, print_seconds=1800, filaments=[PlateFilament(slot=1, used_g=Decimal("10"))]),
    ]


POLICY = PricingPolicy(
    machine_rate_per_hour="1.50",
    setup_fee="0.75",
    labour_per_item="2",
    markup_percent="15",
)
USD_BOOK = {1: filament("PLA", "25.50", subtype="Basic"), 2: filament("PETG", "19.99")}


def test_each_line_rounds_once_and_totals_add_lines() -> None:
    priced = price(plates(), USD_BOOK, POLICY, currency="USD", quantity=3)
    amounts = [(line.kind, line.amount_minor) for line in priced.lines]
    assert amounts == [
        # 22.345 g x 25.50 / 1000 = 0.5697975 -> 0.57
        ("filament", 57),
        # 3.0 g x 19.99 / 1000 = 0.05997 -> 0.06
        ("filament", 6),
        # 5400 s = 1.5 h x 1.50 = 2.25
        ("machine_time", 225),
        # One per plate the item prints (Ruling 2).
        ("setup", 75),
        ("setup", 75),
        ("labour", 200),
        # 15 % of the rounded lines above (638) = 95.7 -> 96
        ("markup", 96),
    ]
    assert priced.unit_cost_minor == 57 + 6 + 225
    assert priced.unit_price_minor == sum(amount for _, amount in amounts) == 734
    assert priced.total_minor == 734 * 3

    # Two lines of half a cent each: each rounds up on its own, so the lines say 2 where
    # the unrounded sum (0.010) would say 1. The totals are the lines'.
    halves = price(
        [
            Plate(
                index=1,
                print_seconds=60,
                filaments=[
                    PlateFilament(slot=1, used_g=Decimal("5")),
                    PlateFilament(slot=2, used_g=Decimal("5")),
                ],
            )
        ],
        {1: filament("PLA", "1"), 2: filament("PETG", "1")},
        PricingPolicy(),
        currency="USD",
        quantity=1,
    )
    assert [line.amount_minor for line in halves.lines] == [1, 1]
    assert halves.unit_price_minor == 2


def test_to_major_rounds_the_unit_price_up_as_a_rounding_line() -> None:
    up = POLICY.model_copy(update={"rounding": "to_major"})
    priced = price(plates(), USD_BOOK, up, currency="USD", quantity=2)
    assert priced.lines[-1].kind == "rounding"
    # 7.34 up to 8.00: the difference is its own line, so the lines still add up.
    assert priced.lines[-1].amount_minor == 66
    assert priced.unit_price_minor == 800 == sum(line.amount_minor for line in priced.lines)
    assert priced.total_minor == 1600
    # The cost is the filament and the machine's time, whatever the rounding.
    assert priced.unit_cost_minor == 288

    # A unit price that is whole already gets a rounding line of 0.
    whole = price(
        [Plate(index=1, print_seconds=3600, filaments=[])],
        {},
        PricingPolicy(machine_rate_per_hour="3", rounding="to_major"),
        currency="USD",
        quantity=1,
    )
    assert [(line.kind, line.amount_minor) for line in whole.lines] == [
        ("machine_time", 300),
        ("rounding", 0),
    ]


def test_zero_decimal_and_three_decimal_currencies() -> None:
    yen = price(
        plates(),
        {1: filament("PLA", "3000"), 2: filament("PETG", "2500")},
        PricingPolicy(machine_rate_per_hour="200", setup_fee="100", markup_percent="10"),
        currency="JPY",
        quantity=1,
    )
    assert [(line.kind, line.amount_minor) for line in yen.lines] == [
        # 67.035 yen -> 67; 7.5 yen -> 8 (half up, to whole yen)
        ("filament", 67),
        ("filament", 8),
        ("machine_time", 300),
        ("setup", 100),
        ("setup", 100),
        # 10 % of 575 = 57.5 -> 58
        ("markup", 58),
    ]
    assert yen.unit_price_minor == 633

    dinar = price(
        plates(),
        {1: filament("PLA", "7.5"), 2: filament("PETG", "6")},
        PricingPolicy(machine_rate_per_hour="0.5"),
        currency="KWD",
        quantity=1,
    )
    # In fils, thousandths: 0.1675875 -> 0.168, 0.018, 0.75.
    assert [line.amount_minor for line in dinar.lines] == [168, 18, 750]
    assert dinar.unit_price_minor == 936


def test_a_slot_with_no_filament_is_an_error() -> None:
    with pytest.raises(PricingError) as raised:
        price(plates(), {1: USD_BOOK[1]}, POLICY, currency="USD", quantity=1)
    assert raised.value.slot == 2
    assert "slot 2" in str(raised.value)


def test_the_machine_time_label_shows_the_hours_to_two_places() -> None:
    """#8573: hours are slice seconds over 3600, so a repeating fraction filled the label
    with every digit of the division. The label rounds them; the amount does not."""
    odd = [Plate(index=1, print_seconds=2021, filaments=[])]
    priced = price(odd, USD_BOOK, POLICY, currency="USD", quantity=1)
    [line] = [line for line in priced.lines if line.kind == "machine_time"]
    assert line.label == "Machine time, 0.56 h at 1.50 per hour"
    # 2021 s at 1.50 per hour is 0.842 dollars: 84 cents, from the hours unrounded.
    assert line.amount_minor == 84


def test_a_run_under_the_shown_hours_is_not_labelled_zero_hours() -> None:
    """#10563: 10 s is 0.0028 h, which rounds to 0.00; the label says it is under 0.01 h,
    since the amount, from the hours unrounded, is not zero at a high rate."""
    short = [Plate(index=1, print_seconds=10, filaments=[])]
    policy = POLICY.model_copy(update={"machine_rate_per_hour": "90.00"})
    priced = price(short, USD_BOOK, policy, currency="USD", quantity=1)
    [line] = [line for line in priced.lines if line.kind == "machine_time"]
    assert line.label == "Machine time, < 0.01 h at 90.00 per hour"
    # 10 s at 90.00 per hour is 0.25 dollars.
    assert line.amount_minor == 25


def test_a_plate_with_no_seconds_is_an_error() -> None:
    unknown = [*plates(), Plate(index=3, print_seconds=0, filaments=[])]
    with pytest.raises(PricingError) as raised:
        price(unknown, USD_BOOK, POLICY, currency="USD", quantity=1)
    assert raised.value.plate == 3
    assert "plate 3" in str(raised.value)


def test_the_lines_carry_the_rates_they_were_priced_at() -> None:
    """§5.1: the book is copied into each line, so a later edit never moves a quote."""
    priced = price(plates(), USD_BOOK, POLICY, currency="USD", quantity=1)
    lines = {(line.kind, line.label): line for line in priced.lines}
    shown = [(line.kind, line.label, line.quantity, line.unit_minor) for line in priced.lines]
    assert shown == [
        ("filament", "PLA Basic, 22.345 g at 25.50 per kg", 1, 57),
        ("filament", "PETG, 3 g at 19.99 per kg", 1, 6),
        ("machine_time", "Machine time, 1.5 h at 1.50 per hour", 1, 225),
        ("setup", "Setup, plate 1", 1, 75),
        ("setup", "Setup, plate 2", 1, 75),
        ("labour", "Labour", 1, 200),
        ("markup", "Markup, 15 %", 1, 96),
    ]
    assert all(line.unit_minor * line.quantity == line.amount_minor for line in lines.values())


def test_a_filament_line_carries_its_filament_grams_and_cost() -> None:
    """#9301: a filament line names the book row, its grams and the cost per kg it was
    priced at; no other line names any of them."""
    priced = price(plates(), USD_BOOK, POLICY, currency="USD", quantity=1)
    facts = [(line.kind, line.filament_id, line.grams, line.cost_per_kg) for line in priced.lines]
    assert facts[:3] == [
        ("filament", "f-PLA-25.50", "22.345", "25.50"),
        ("filament", "f-PETG-19.99", "3", "19.99"),
        ("machine_time", None, None, None),
    ]
    assert all(fact[1:] == (None, None, None) for fact in facts[2:])


def test_a_line_stored_without_the_filament_facts_still_parses() -> None:
    stored = {
        "kind": "filament",
        "label": "PLA, 3 g at 20 per kg",
        "quantity": 1,
        "unit_minor": 6,
        "amount_minor": 6,
    }
    line = QuoteLine.model_validate(stored)
    assert (line.filament_id, line.grams, line.cost_per_kg) == (None, None, None)


def test_a_line_a_newer_build_stored_parses_without_its_unknown_key() -> None:
    """#9436: a rolling deploy or a rollback reads lines a newer build wrote."""
    stored = {
        "kind": "filament",
        "label": "PLA, 3 g at 20 per kg",
        "quantity": 1,
        "unit_minor": 6,
        "amount_minor": 6,
        "spool_ids": [3],
    }
    line = QuoteLine.model_validate(stored)
    assert line.amount_minor == 6
    assert "spool_ids" not in line.model_dump()


def test_a_rate_of_zero_adds_no_line() -> None:
    priced = price(plates(), USD_BOOK, PricingPolicy(), currency="USD", quantity=1)
    assert [line.kind for line in priced.lines] == ["filament", "filament"]


def test_the_rough_estimate_in_grams() -> None:
    """§5.3: volume (mm3 / 1000 = cm3) x density x factor."""
    grams = estimate_grams([Decimal("10000"), 5000.0], Decimal("1.24"), Decimal("1.15"))
    assert grams == Decimal("21.39")
    assert to_minor(grams * Decimal("25.5") / 1000, "USD") == 55


def test_an_archive_run_of_two_units_prices_one_unit() -> None:
    """#6336: a plate that held two units prices one unit at half the run's grams and
    seconds. The setup line stays per plate, the labour line per item."""
    run = [ArchivePlate(archive_id=264, **plate.model_dump()) for plate in plates()]
    one = price([_per_unit(p, 2) for p in run], USD_BOOK, POLICY, currency="USD", quantity=2)
    assert [(line.kind, line.amount_minor) for line in one.lines] == [
        # 11.17 g (6.1725 to the hundredth, + 5) x 25.50 / 1000 = 0.284835 -> 0.28
        ("filament", 28),
        # 1.5 g x 19.99 / 1000 = 0.029985 -> 0.03
        ("filament", 3),
        # 2700 s = 0.75 h x 1.50 = 1.125 -> 1.13
        ("machine_time", 113),
        ("setup", 75),
        ("setup", 75),
        ("labour", 200),
        # 15 % of 494 = 74.1 -> 74
        ("markup", 74),
    ]
    assert (one.unit_cost_minor, one.total_minor) == (144, 2 * 568)
    # One unit is the run itself.
    assert [_per_unit(p, 1) for p in run] == run


def test_an_archive_quote_refuses_fewer_than_one_unit() -> None:
    assert ArchiveQuoteRequest().units == 1
    for units in (0, ARCHIVE_UNITS_MAX + 1):
        with pytest.raises(ValidationError) as refused:
            ArchiveQuoteRequest(units=units)
        (error,) = refused.value.errors()
        assert error["loc"] == ("units",)
        assert error["type"] in {"greater_than_equal", "less_than_equal"}
