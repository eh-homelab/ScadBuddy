import json
import os
from decimal import Decimal as Dec
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.filament.invoice_money import (
    RECONCILE_TOLERANCE,
    InvoiceMathError,
    MixedLineTaxError,
    allocate,
    difference,
    price_per_kg,
    price_per_pack,
    spool_cost_per_kg,
    spread,
    tax_per_line,
)


def test_spread_adds_up_exactly() -> None:
    shares = spread(Dec("5.00"), [Dec("10"), Dec("10"), Dec("10")])
    assert sum(shares) == Dec("5.0000")
    assert shares == [Dec("1.6667"), Dec("1.6667"), Dec("1.6666")]
    assert sum(spread(Dec("0.01"), [Dec(1), Dec(1), Dec(1)])) == Dec("0.0100")


def test_a_single_line_takes_all_of_it() -> None:
    assert spread(Dec("4.50"), [Dec("9")]) == [Dec("4.5000")]


def test_a_free_line_takes_no_share() -> None:
    assert spread(Dec("3"), [Dec("0"), Dec("30")]) == [Dec("0.0000"), Dec("3.0000")]
    assert spread(Dec("3"), [Dec("0"), Dec("0")]) == [Dec("1.5000"), Dec("1.5000")]


def test_receipt_wide_tax_names_its_rate() -> None:
    assert tax_per_line([Dec("40"), Dec("60")], [None, None], Dec("7")) == (
        [Dec("2.8000"), Dec("4.2000")],
        "receipt-wide 7.0%",
    )


def test_line_tax_is_kept_as_given() -> None:
    assert tax_per_line([Dec("20"), Dec("30")], [Dec("1.40"), Dec("2.10")], Dec("0")) == (
        [Dec("1.4000"), Dec("2.1000")],
        "line",
    )


def test_mixed_line_tax_is_refused() -> None:
    with pytest.raises(MixedLineTaxError):
        tax_per_line([Dec("20"), Dec("30")], [Dec("1"), None], Dec("0"))


def test_no_tax_has_basis_none() -> None:
    assert tax_per_line([Dec("20"), Dec("30")], [None, None], Dec("0")) == (
        [Dec("0.0000"), Dec("0.0000")],
        "none",
    )


def test_allocation_adds_shipping_by_value() -> None:
    assert allocate([Dec("30"), Dec("70")], Dec("10")) == [Dec("33.0000"), Dec("77.0000")]


def test_spool_cost_per_kg() -> None:
    assert spool_cost_per_kg(Dec("21.4000"), 1, 1000) == Dec("21.4000")
    assert spool_cost_per_kg(Dec("30"), 2, 500) == Dec("30.0000")


def test_price_per_pack_and_kg() -> None:
    assert price_per_pack(Dec("60"), 3, 2) == Dec("40.0000")
    assert price_per_kg(Dec("40"), 2, 1000) == Dec("20.0000")


def test_difference() -> None:
    lines = [Dec("30"), Dec("70")]
    assert difference(Dec("110"), lines, Dec("10")) == Dec("0.0000")
    assert difference(Dec("110.04"), lines, Dec("10")) == Dec("0.0400")


def test_tax_on_free_lines_is_refused() -> None:
    with pytest.raises(InvoiceMathError, match="cost nothing"):
        tax_per_line([Dec("0"), Dec("0")], [None, None], Dec("1"))


def test_a_fractional_rate_rounds_half_up() -> None:
    _, basis = tax_per_line([Dec("40")], [None], Dec("2.90"))
    assert basis == "receipt-wide 7.3%"
    _, basis = tax_per_line([Dec("400")], [None], Dec("29"))
    assert basis == "receipt-wide 7.3%"


def test_a_negative_total_is_refused() -> None:
    with pytest.raises(InvoiceMathError):
        spread(Dec("-1"), [Dec(1)])


def test_leftover_goes_by_remainder_not_index() -> None:
    assert spread(Dec("0.0002"), [Dec(1), Dec(2)]) == [Dec("0.0001"), Dec("0.0001")]
    assert spread(Dec("0.0001"), [Dec(1), Dec(2)]) == [Dec("0.0000"), Dec("0.0001")]


def test_reconcile_tolerance_is_five_cents() -> None:
    assert Dec("0.05") == RECONCILE_TOLERANCE


# Go core's copy of these rules (`tools/go/core/internal/inventory/money`, #9006) reads
# these cases with the answers that `invoice_money.py` gives. With
# `UPDATE_GO_MONEY_CASES=1`, `test_write_go_cases` writes the file again; without it, the
# test checks that the file holds what these functions give.
GO_CASES = (
    Path(__file__).resolve().parents[3]
    / "tools/go/core/internal/inventory/money/testdata/cases.json"
)

SPREAD_CASES: list[tuple[str, list[str]]] = [
    ("5.00", ["10", "10", "10"]),
    ("0.01", ["1", "1", "1"]),
    ("4.50", ["9"]),
    ("3", ["0", "30"]),
    ("3", ["0", "0"]),
    ("0.0002", ["1", "2"]),
    ("0.0001", ["1", "2"]),
    ("0.0003", ["1", "1", "1", "1"]),
    ("1", ["1", "1", "1", "1", "1", "1", "1"]),
    ("10.00005", ["2", "3"]),
    ("0", ["1", "2"]),
    ("7", []),
    ("-1", ["1"]),
]

TAX_CASES: list[tuple[list[str], list[str | None], str]] = [
    (["40", "60"], [None, None], "7"),
    (["20", "30"], ["1.40", "2.10"], "0"),
    (["20", "30"], ["1.40", "2.10"], "5"),
    (["20", "30"], ["1", None], "0"),
    (["20", "30"], [None, None], "0"),
    (["40"], [None], "2.90"),
    (["400"], [None], "29"),
    (["120"], [None], "10"),
    (["12.99", "24.50", "7.25"], [None, None, None], "3.71"),
    (["0", "0"], [None, None], "1"),
    (["0", "0"], [None, None], "0"),
]

ALLOCATE_CASES: list[tuple[list[str], str]] = [
    (["30", "70"], "10"),
    (["10", "10", "10"], "5.00"),
    (["0", "0"], "3"),
    (["19.99", "0.01"], "4.99"),
    (["12.5"], "0"),
    (["10", "20"], "-1"),
]

PACK_CASES: list[tuple[str, int, int]] = [
    ("60", 3, 2),
    ("10", 3, 1),
    ("20.00005", 1, 1),
    ("7", 6, 4),
    ("6.0005", 6, 3),
]

DIFFERENCE_CASES: list[tuple[str, list[str], str]] = [
    ("110", ["30", "70"], "10"),
    ("110.04", ["30", "70"], "10"),
    ("100", ["30", "70"], "10"),
    ("0", [], "0"),
]


def _decs(values: list[str]) -> list[Dec]:
    return [Dec(v) for v in values]


def _strs(values: list[Dec]) -> list[str]:
    return [str(v) for v in values]


def _spread_case(total: str, weights: list[str]) -> dict[str, Any]:
    case: dict[str, Any] = {"total": total, "weights": weights}
    try:
        case["shares"] = _strs(spread(Dec(total), _decs(weights)))
    except InvoiceMathError:
        case["error"] = "invoice_math"
    return case


def _tax_case(subtotals: list[str], given: list[str | None], tax: str) -> dict[str, Any]:
    case: dict[str, Any] = {"subtotals": subtotals, "given": given, "tax": tax}
    try:
        taxes, basis = tax_per_line(
            _decs(subtotals), [None if g is None else Dec(g) for g in given], Dec(tax)
        )
    except MixedLineTaxError:
        case["error"] = "mixed_line_tax"
    except InvoiceMathError:
        case["error"] = "invoice_math"
    else:
        case["taxes"] = _strs(taxes)
        case["basis"] = basis
    return case


def _allocate_case(totals: list[str], shipping: str) -> dict[str, Any]:
    case: dict[str, Any] = {"totals": totals, "shipping": shipping}
    try:
        case["allocated"] = _strs(allocate(_decs(totals), Dec(shipping)))
    except InvoiceMathError:
        case["error"] = "invoice_math"
    return case


def _go_cases() -> dict[str, Any]:
    return {
        "tolerance": str(RECONCILE_TOLERANCE),
        "spread": [_spread_case(t, w) for t, w in SPREAD_CASES],
        "tax_per_line": [_tax_case(s, g, t) for s, g, t in TAX_CASES],
        "allocate": [_allocate_case(t, s) for t, s in ALLOCATE_CASES],
        "price_per_pack": [
            {
                "line_total": t,
                "quantity": str(q),
                "pack_size": str(p),
                "price": str(price_per_pack(Dec(t), q, p)),
            }
            for t, q, p in PACK_CASES
        ],
        "difference": [
            {
                "total": t,
                "totals": lines,
                "shipping": s,
                "difference": str(difference(Dec(t), _decs(lines), Dec(s))),
            }
            for t, lines, s in DIFFERENCE_CASES
        ],
    }


def test_write_go_cases() -> None:
    text = json.dumps(_go_cases(), indent=2) + "\n"
    if os.environ.get("UPDATE_GO_MONEY_CASES"):
        GO_CASES.parent.mkdir(parents=True, exist_ok=True)
        GO_CASES.write_text(text, encoding="utf-8")
    assert GO_CASES.read_text(encoding="utf-8") == text
