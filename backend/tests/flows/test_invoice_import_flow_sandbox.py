"""The built-in `invoice-import` flow's pure functions (#8774) in the sandbox a flow script
really runs in: Monty, not CPython (as `test_builtin_flow_sandbox.py` runs the order flow's
`send_refusal`). Each test defines the script's constants and its functions that make no
host call, then runs one expression with the fixtures. The amounts are made up."""

from __future__ import annotations

import ast
import copy
import json
import re
from pathlib import Path
from typing import Any

import pydantic_monty

from scadbuddy.flows.builtin import stored_script
from scadbuddy.flows.typecheck import MAX_SCRIPT_BYTES, check_script
from scadbuddy.inventory.invoice_import_flow import INPUTS_SCHEMA, SCRIPT, SOURCE

FIXTURES = Path(__file__).parent.parent / "fixtures" / "invoice_import"


def _fixture(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text())


def _pure_source() -> str:
    """The script's imports, constants and plain functions, as it defines them: every
    top-level statement but an `async def` and the closing `asyncio.run(main())`."""
    tree = ast.parse(SCRIPT)
    kept = [
        ast.get_source_segment(SCRIPT, node) or ""
        for node in tree.body
        if isinstance(node, ast.Import | ast.Assign | ast.FunctionDef)
    ]
    return "\n\n".join(kept) + "\n"


def _in_monty(expression: str, **values: Any) -> Any:
    """``expression`` run in Monty after the script's pure source, with each of ``values``
    bound to its name. The flows harness runs a script in the same sandbox
    (`pydantic_monty.Monty`, `MontySession`)."""
    bound = "".join(
        f"{name} = json.loads({json.dumps(value)!r})\n" for name, value in values.items()
    )
    with pydantic_monty.Monty() as pool, pool.checkout() as session:
        return session.feed_run(_pure_source() + bound + expression + "\n")


def _line(
    position: int,
    *,
    quantity: int = 1,
    proposed: dict[str, Any] | None = None,
    description: str = "PLA Basic / Jade White (10100) / Refill / 1kg",
) -> dict[str, Any]:
    """A proposal's line."""
    return {
        "position": position,
        "sku": "A00-W1-1.75-1000-SPLFREE",
        "description": description,
        "quantity": quantity,
        "filament": True,
        "variant_id": "A00-W1",
        "refill": True,
        "colour": None,
        "line": {
            "description": description,
            "sku": "A00-W1-1.75-1000-SPLFREE",
            "quantity": quantity,
            "unit_price": "13.99",
            "line_subtotal": "13.99",
            "line_tax": "0.91",
            "colour_code": "10100",
            "kind": "stock",
            "pack_size": "1",
            "proposed_item": proposed,
        },
    }


SPOOL_TYPE = {
    "kind": "filament",
    "spool_type": {"code": "BAMBU-LAB-PLA-BASIC-JADE-WHITE", "label_weight_g": 1000},
}


def _spool(spool_id: str, *, costed: bool = False, archived: bool = False) -> dict[str, Any]:
    return {
        "unit_id": None,
        "lot_id": None,
        "item_id": None,
        "spool_id": spool_id,
        "costed": costed,
        "archived": archived,
        "invoice_line_id": None,
    }


async def test_the_script_type_checks_against_its_inputs() -> None:
    assert await check_script(SCRIPT, INPUTS_SCHEMA) == []
    assert await check_script(SCRIPT, INPUTS_SCHEMA, stored=True) == []


def test_adoption_never_passes_the_quantity() -> None:
    """Review focus 5: quantity 1, one uncosted unarchived spool and one costed spool. The
    uncosted one is adopted, and the line is full, so the costed one is not asked."""
    candidates = [
        {"position": 1, "items": [], "adopt": [_spool("s-free"), _spool("s-costed", costed=True)]}
    ]
    lines, asks = _in_monty(
        "decide(lines, candidates)", lines=[_line(1, proposed=SPOOL_TYPE)], candidates=candidates
    )
    assert lines[0]["adopt_ids"] == ["s-free"]
    assert asks == []


def test_uncosted_spools_are_adopted_in_the_candidates_order() -> None:
    """Ruling R8: oldest first (the candidates' own order), up to the quantity, never an
    archived one or one another invoice line costed."""
    taken = {**_spool("s-taken"), "invoice_line_id": "l-other"}
    adopt = [taken, _spool("s-old", archived=True), _spool("s-1"), _spool("s-2"), _spool("s-3")]
    lines, asks = _in_monty(
        "decide(lines, candidates)",
        lines=[_line(1, quantity=2, proposed=SPOOL_TYPE)],
        candidates=[{"position": 1, "items": [], "adopt": adopt}],
    )
    assert lines[0]["adopt_ids"] == ["s-1", "s-2"]
    assert asks == []


def test_a_costed_candidate_is_asked_when_the_line_has_room() -> None:
    candidates = [
        {"position": 1, "items": [], "adopt": [_spool("s-free"), _spool("s-costed", costed=True)]}
    ]
    lines, asks = _in_monty(
        "decide(lines, candidates)",
        lines=[_line(1, quantity=2, proposed=SPOOL_TYPE)],
        candidates=candidates,
    )
    assert lines[0]["adopt_ids"] == ["s-free"]
    assert asks == [{"kind": "costed", "position": 1, "spools": ["s-costed"]}]
    # The question: a switch per spool, each shown by an entity block.
    title, schema, context = _in_monty(
        "costed_question(ask, line, {'s-costed': 'spool'})", ask=asks[0], line=lines[0]
    )
    assert title == "Line 1: take stock you have?"
    assert schema["properties"] == {
        "s1": {"type": "boolean", "title": "Take spool 1", "default": False}
    }
    assert context[1:] == [{"entity": "spool:s-costed"}]
    # A yes adopts it while the line has room.
    taken = _in_monty(
        "apply_costed(line, ask, {'s1': True})\nline['adopt_ids']", line=lines[0], ask=asks[0]
    )
    assert taken == ["s-free", "s-costed"]


def test_one_matched_item_replaces_the_proposed_type() -> None:
    candidates = [
        {
            "position": 1,
            "items": [{"item_id": "i-1", "offer_id": None, "by": "colour"}],
            "adopt": [],
        }
    ]
    lines, asks = _in_monty(
        "decide(lines, candidates)", lines=[_line(1, proposed=SPOOL_TYPE)], candidates=candidates
    )
    assert lines[0]["item_id"] == "i-1"
    assert lines[0]["proposed_item"] is None
    assert asks == []


def test_two_matched_items_are_asked() -> None:
    matches = [
        {"item_id": "i-1", "offer_id": None, "by": "colour"},
        {"item_id": "i-2", "offer_id": None, "by": "name"},
        {"item_id": "i-1", "offer_id": "o-1", "by": "sku"},
    ]
    lines, asks = _in_monty(
        "decide(lines, candidates)",
        lines=[_line(1, proposed=SPOOL_TYPE)],
        candidates=[{"position": 1, "items": matches, "adopt": []}],
    )
    assert asks == [{"kind": "item", "position": 1, "items": ["i-1", "i-2"]}]
    title, schema, _, labels = _in_monty(
        "item_question(ask, ['Jade White', 'Jade White'], line)", ask=asks[0], line=lines[0]
    )
    assert title == "Line 1: which item is it?"
    assert labels == ["Jade White", "Jade White (2)"]
    assert schema["properties"]["item"]["enum"] == ["Jade White", "Jade White (2)", "New type"]
    # A pick takes that item; "New type" keeps the proposed one.
    picked = _in_monty(
        "apply_item(line, ask, labels, {'item': 'Jade White (2)'}, [])\nline",
        line=lines[0],
        ask=asks[0],
        labels=labels,
    )
    assert picked["item_id"] == "i-2" and picked["proposed_item"] is None
    kept = _in_monty(
        "apply_item(line, ask, labels, {'item': 'New type'}, [])\nline",
        line=lines[0],
        ask=asks[0],
        labels=labels,
    )
    assert "item_id" not in kept and kept["proposed_item"] == SPOOL_TYPE


def test_a_part_line_with_no_match_is_asked() -> None:
    part = _line(1, description="AMS Hub")
    lines, asks = _in_monty(
        "decide(lines, candidates)",
        lines=[part],
        candidates=[{"position": 1, "items": [], "adopt": []}],
    )
    assert asks == [{"kind": "part", "position": 1, "description": "AMS Hub"}]
    kinds = [
        {"id": "k-filament", "name": "Filament", "tracking": "filament", "archived_at": None},
        {"id": "k-part", "name": "AMS part", "tracking": "lot", "archived_at": None},
        {"id": "k-old", "name": "Old", "tracking": "lot", "archived_at": "2026-01-01T00:00:00Z"},
    ]
    shown = _in_monty("part_kinds(kinds)", kinds=kinds)
    assert [kind["id"] for kind in shown] == ["k-part"]
    title, schema, _, labels = _in_monty("part_question(ask, kinds)", ask=asks[0], kinds=shown)
    assert title == "Line 1 matches no item: what is it?"
    properties = schema["properties"]
    assert properties["line_kind"]["enum"] == ["stock", "expense", "asset", "personal"]
    assert properties["item_kind"]["enum"] == ["AMS part"]
    assert properties["name"]["default"] == "AMS Hub"
    answered = _in_monty(
        "apply_part(line, kinds, labels, answer)\nline",
        answer={"line_kind": "stock", "item_kind": "AMS part", "name": "AMS Hub v2"},
        line=lines[0],
        kinds=shown,
        labels=labels,
    )
    assert answered["kind"] == "stock"
    assert answered["proposed_item"] == {"kind": "k-part", "name": "AMS Hub v2"}
    expense = _in_monty(
        "apply_part(line, kinds, labels, answer)\nline",
        answer={"line_kind": "expense", "item_kind": "AMS part", "name": "x"},
        line=lines[0],
        kinds=shown,
        labels=labels,
    )
    assert expense["kind"] == "expense" and expense["proposed_item"] is None
    personal = _in_monty(
        "apply_part(line, kinds, labels, answer)\nline",
        answer={"line_kind": "personal", "item_kind": "AMS part", "name": "x"},
        line=lines[0],
        kinds=shown,
        labels=labels,
    )
    assert personal["kind"] == "personal" and personal["proposed_item"] is None


def _zero(**changes: Any) -> dict[str, Any]:
    """A line as written, at $0."""
    line = {
        "description": "PLA Basic / Gift",
        "sku": "A00-W1-1.75-1000-SPL",
        "quantity": 1,
        "unit_price": "20.00",
        "line_subtotal": "0.00",
        "line_tax": "0.00",
        "kind": "stock",
        "proposed_item": None,
    }
    line.update(changes)
    return line


def test_zero_cost_values_default_to_the_list_price() -> None:
    paid = _zero(line_subtotal="13.99", line_tax="0.91", proposed_item=SPOOL_TYPE)
    gift = _zero(
        proposed_item={"kind": "filament", "spool_type": {"code": "X", "label_weight_g": 1000}}
    )
    assert _in_monty("zero_cost_defaults(lines, 2)", lines=[paid, gift]) == [
        {"position": 2, "offer_value_minor": 2000, "type_cost_per_kg": "20.00"}
    ]
    # A 750 g spool: the price over 0.75 kg, at most 4 places.
    small = _zero(
        proposed_item={"kind": "filament", "spool_type": {"code": "X", "label_weight_g": 750}}
    )
    assert _in_monty("zero_cost_defaults(lines, 2)", lines=[small]) == [
        {"position": 1, "offer_value_minor": 2000, "type_cost_per_kg": "26.6667"}
    ]
    # An existing spool type's item: the label weight from the SKU.
    named = _zero(item_id="i-1", unit_price="15.99")
    assert _in_monty("zero_cost_defaults(lines, 2)", lines=[named]) == [
        {"position": 1, "offer_value_minor": 1599, "type_cost_per_kg": "15.99"}
    ]


def test_zero_cost_values_follow_gos_rule() -> None:
    """Ruling I10: only a line whose total is 0 and that names or proposes an item gets an
    entry, and only a spool type's line a type cost (Go answers 422 for any other)."""
    part = _zero(sku="AMS-HUB", item_id="i-part", unit_price="9.50")
    nothing = _zero(sku="AMS-HUB")
    assert _in_monty("zero_cost_defaults(lines, 2)", lines=[part, nothing]) == [
        {"position": 1, "offer_value_minor": 950}
    ]
    # The question asks the cost per kg only of a spool type's line.
    _, schema, _ = _in_monty(
        "zero_cost_question(entry, line, 2)",
        entry={"position": 1, "offer_value_minor": 950},
        line=part,
    )
    assert set(schema["properties"]) == {"worth"}
    assert schema["properties"]["worth"]["default"] == "9.50"
    value = _in_monty(
        "zero_cost_value(entry, line, {'worth': '12.5'}, 2)", entry={"position": 1}, line=part
    )
    assert value == {"position": 1, "offer_value_minor": 1250}


def test_the_summary_is_one_table_and_one_confirm_field() -> None:
    proposal = _fixture("proposal-coloured.json")
    lines = [line["line"] for line in proposal["lines"]]
    lines[0]["adopt_ids"] = ["s-1"]
    zero = [{"position": 6, "offer_value_minor": 1599, "type_cost_per_kg": "15.99"}]
    schema, context = _in_monty(
        "summary('BBLUS0000FIXTURE1', lines, proposed, {}, zero)",
        lines=lines,
        proposed=proposal["lines"],
        zero=zero,
    )
    assert schema == {
        "type": "object",
        "properties": {
            "confirm": {"type": "boolean", "title": "Confirm", "x-sb-widget": "confirm"}
        },
        "additionalProperties": False,
    }
    assert [list(block) for block in context] == [["text"], ["table"]]
    table = context[1]["table"]
    assert table["columns"] == ["Line", "SKU", "Qty", "Colour", "Item", "Adopts", "Cost"]
    assert table["rows"][0] == [
        1,
        "A02-B2-1.75-1000-SPL",
        1,
        "Cobalt Blue Metallic",
        "new: BAMBU-LAB-PLA-METAL-COBALT-BLUE-METALLIC",
        1,
        "16.60",
    ]
    assert table["rows"][5][3] == "Avocado Green"
    assert table["rows"][5][6] == "0.00"
    assert "Lines that cost 0: 6." in context[0]["text"]


def test_the_result_carries_each_lines_variant_and_quantity() -> None:
    proposal = _fixture("proposal.json")
    lines = [copy.deepcopy(line["line"]) for line in proposal["lines"]]
    lines[2]["item_id"] = "i-3"
    out = _in_monty("proposed_lines(lines, proposed)", lines=lines, proposed=proposal["lines"])
    assert out[2] == {
        "position": 3,
        "sku": "A06-R0-1.75-1000-SPL",
        "variant_id": "A06-R0",
        "refill": False,
        "quantity": 1,
        "item_id": "i-3",
    }
    assert [(line["variant_id"], line["refill"], line["quantity"]) for line in out] == [
        ("A02-B2", False, 1),
        ("A00-W1", True, 2),
        ("A06-R0", False, 1),
        ("A06-Y1", True, 1),
        ("A00-B1", True, 3),
        ("G03-G01", False, 1),
    ]
    stored = [
        {
            "position": 1,
            "sku": "A00-W1-1.75-1000-SPLFREE",
            "variant_id": "A00-W1",
            "quantity": 2,
            "item_id": "i-9",
        }
    ]
    assert _in_monty("invoice_lines(stored)", stored=stored) == [
        {
            "position": 1,
            "sku": "A00-W1-1.75-1000-SPLFREE",
            "variant_id": "A00-W1",
            "refill": True,
            "quantity": 2,
            "item_id": "i-9",
        }
    ]


def test_the_header_moves_the_tax_on_shipping_into_the_shipping() -> None:
    """Ruling T4-1: shipping 7.49 and its tax 0.49 write shipping 7.98 and the printed tax
    less 0.49, summed exactly, so the tax on shipping is counted once. The amounts are the
    synthetic `bambulab-parts` fixture's (`tools/go/core/internal/invoiceparse/testdata`),
    whose lines' taxes add up to 21.98."""
    header = {
        "number": "BBLUS0000FIXTURE2",
        "invoice_date": "2026-10-05",
        "currency": "USD",
        "subtotal": "338.00",
        "shipping": "7.49",
        "shipping_tax": "0.49",
        "tax": "22.47",
        "total": "367.96",
    }
    fields = _in_monty("header_fields(header, None)", header=header)
    assert fields["shipping"] == "7.98"
    assert fields["tax"] == "21.98"
    # The confirmed invoice reconciles: subtotal + shipping + tax is the total, and the tax is
    # the lines' taxes, so `store/amend.go` `InvoicesReview` does not list it.
    total = _in_monty("add_money(add_money(f['subtotal'], f['shipping']), f['tax'])", f=fields)
    assert total == fields["total"]
    assert _in_monty("sub_money('22.47', '0.49')") == "21.98"
    assert _in_monty("sub_money('0.1', '0.2')") == "-0.1"
    assert "supplier_id" not in fields
    assert _in_monty("header_fields(header, 's-2')['supplier_id']", header=header) == "s-2"
    # Exact in whole units, whatever the float of the two would be.
    assert _in_monty("add_money('0.1', '0.2')") == "0.3"
    assert _in_monty("add_money('19.99', '0.0100')") == "20.0000"


def test_a_missing_colour_is_asked_with_the_printed_name() -> None:
    proposal = _fixture("proposal.json")
    missing = _in_monty("missing_colours(lines)", lines=proposal["lines"])
    assert missing == [{"code": "35501", "description": proposal["lines"][5]["description"]}]
    _, schema, _ = _in_monty(
        "colour_question('35501', description)", description=missing[0]["description"]
    )
    assert schema["properties"]["name"]["default"] == "Avocado Green"
    assert schema["required"] == ["name", "hex"]


def test_a_failure_names_its_status_and_code() -> None:
    """A tool's failure as a script sees it (`Exception("<type>: <text>")`): the status the
    agent's `ok` names, and the code the proposal tool names."""
    assert (
        _in_monty(
            "failure_status(Exception('ToolFailedError: edit invoice x failed (HTTP 409): {}'))"
        )
        == 409
    )
    assert (
        _in_monty(
            "failure_code(Exception('ToolFailedError: read the proposal of invoice x failed"
            " (HTTP 503, proposal_pending): {}'))"
        )
        == "proposal_pending"
    )
    assert _in_monty("failure_code(Exception('ToolFailedError: no status'))") is None
    assert (
        _in_monty(
            "problem_code({'type': 'https://scadbuddy.dev/problems/inventory/invoice_exists'})"
        )
        == "invoice_exists"
    )


def test_data_unwraps_an_envelope_of_either_form() -> None:
    parsed = json.dumps({"untrusted_data": {"tool": "t", "source": "s", "content": {"a": 1}}})
    text = json.dumps(
        {"untrusted_data": {"tool": "t", "source": "s", "content": json.dumps({"a": 1})}}
    )
    assert _in_monty(f"[data({parsed!r}), data({text!r}), data('[1]')]") == [
        {"a": 1},
        {"a": 1},
        [1],
    ]


def _stock(ident: str, item: str | None, *, costed: bool = False) -> dict[str, Any]:
    """A candidate unit of ``item``, or a spool with no item when ``item`` is None."""
    if item is None:
        return _spool(ident, costed=costed)
    return {**_spool("", costed=costed), "spool_id": None, "unit_id": ident, "item_id": item}


TWO_ITEMS = [
    {"item_id": "i-a", "offer_id": None, "by": "colour"},
    {"item_id": "i-b", "offer_id": None, "by": "name"},
]
STOCK = [
    _stock("u-a", "i-a"),
    _stock("u-b", "i-b"),
    _stock("s-free", None),
    _stock("u-b2", "i-b", costed=True),
]


def _two_items_decided() -> tuple[dict[str, Any], dict[str, Any]]:
    lines, asks = _in_monty(
        "decide(lines, candidates)",
        lines=[_line(1, quantity=3, proposed=SPOOL_TYPE)],
        candidates=[{"position": 1, "items": TWO_ITEMS, "adopt": STOCK}],
    )
    # Before the pick, the line takes only stock of no item, and asks no costed question.
    assert asks == [{"kind": "item", "position": 1, "items": ["i-a", "i-b"]}]
    assert lines[0]["adopt_ids"] == ["s-free"]
    return lines[0], asks[0]


def _pick(line: dict[str, Any], ask: dict[str, Any], picked: str) -> Any:
    return _in_monty(
        f"follow = apply_item(line, ask, ['A', 'B'], {{'item': {picked!r}}}, rows)\n[line, follow]",
        line=line,
        ask=ask,
        rows=STOCK,
    )


def test_a_picked_item_keeps_only_its_own_stock() -> None:
    """Review Important 1: Go refuses a line that adopts another item's stock."""
    line, ask = _two_items_decided()
    picked, follow = _pick(line, ask, "A")
    assert picked["item_id"] == "i-a"
    assert picked["adopt_ids"] == ["u-a", "s-free"]
    assert follow is None
    # The other pick takes its own units, and its costed one is asked while the line has room.
    picked, follow = _pick(line, ask, "B")
    assert picked["adopt_ids"] == ["u-b", "s-free"]
    assert follow == {"kind": "costed", "position": 1, "spools": ["u-b2"]}


def test_a_new_type_keeps_no_matched_items_stock() -> None:
    line, ask = _two_items_decided()
    picked, follow = _pick(line, ask, "New type")
    assert "item_id" not in picked and picked["proposed_item"] == SPOOL_TYPE
    assert picked["adopt_ids"] == ["s-free"]
    assert follow is None


def test_one_matched_item_never_adopts_another_items_stock() -> None:
    lines, asks = _in_monty(
        "decide(lines, candidates)",
        lines=[_line(1, quantity=3, proposed=SPOOL_TYPE)],
        candidates=[{"position": 1, "items": TWO_ITEMS[1:], "adopt": STOCK}],
    )
    assert lines[0]["adopt_ids"] == ["u-b", "s-free"]
    assert asks == [{"kind": "costed", "position": 1, "spools": ["u-b2"]}]


def test_a_worth_of_zero_is_refused_at_the_prompt() -> None:
    """Review minor (b): Go needs an offer value above 0, and a type cost above 0."""
    spool = _zero(proposed_item=SPOOL_TYPE)
    schema: dict[str, Any] = {}
    for exponent, good, bad in [
        (2, ["0.01", "12.5", "15.99", "007"], ["0", "0.00", "0.001", "00.0", "1.234", ""]),
        (0, ["1", "250"], ["0", "000", "1.5"]),
    ]:
        _, schema, _ = _in_monty(
            f"zero_cost_question(entry, line, {exponent})", entry={"position": 1}, line=spool
        )
        pattern = re.compile(schema["properties"]["worth"]["pattern"])
        assert [value for value in good if not pattern.search(value)] == []
        assert [value for value in bad if pattern.search(value)] == []
    cost = re.compile(schema["properties"]["cost_per_kg"]["pattern"])
    assert cost.search("0.0001") and cost.search("20")
    assert not cost.search("0") and not cost.search("0.0000") and not cost.search("1.23456")


def test_a_spool_types_cost_per_kg_is_asked_once() -> None:
    """Review minor (c): Go refuses two $0 lines of one spool type with different costs."""
    new = _zero(
        proposed_item={
            "kind": "filament",
            "spool_type": {"code": " bambu-x ", "label_weight_g": 1000},
        }
    )
    same = _zero(
        proposed_item={
            "kind": "filament",
            "spool_type": {"code": "BAMBU-X", "label_weight_g": 1000},
        }
    )
    named = _zero(item_id="i-1")
    keys = _in_monty("[spool_type_key(line) for line in lines]", lines=[new, same, named, _zero()])
    assert keys == ["new:BAMBU-X", "new:BAMBU-X", "item:i-1", None]
    _, schema, context = _in_monty(
        "zero_cost_question(entry, line, 2, '18.50')",
        entry={"position": 2, "offer_value_minor": 2000, "type_cost_per_kg": "20.00"},
        line=same,
    )
    assert set(schema["properties"]) == {"worth"}
    assert "18.50" in context[0]["text"]
    value = _in_monty(
        "zero_cost_value(entry, line, {'worth': '20'}, 2, '18.50')",
        entry={"position": 2},
        line=same,
    )
    assert value == {"position": 2, "offer_value_minor": 2000, "type_cost_per_kg": "18.50"}


# Receive mode (#8778). The draft's stored lines are `receive_draft.json`: line 1 a spool and
# line 2 a refill of one variant, line 3 another variant, line 4 a part with no variant, line 5
# an expense. The reads are `receive_scan.json`'s.
E = "5e0a1c2d-0000-4000-8000-0000000000e"
HELD = "5e0a1c2d-0000-4000-8000-000000000201"


def _draft_lines() -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = _fixture("receive_draft.json")["lines"]
    return lines


def _reads(*seqs: int) -> list[dict[str, Any]]:
    reads: list[dict[str, Any]] = _fixture("receive_scan.json")["reads"]
    return [read for read in reads if read["seq"] in seqs]


def _assign(lines: Any, reads: Any, mode: str = "draft", then: str = "") -> Any:
    """`assign`, then ``then`` in the same run, answering `[assigned, asks, lines]`."""
    return _in_monty(
        f"assigned, asks = assign(lines, reads, {mode!r})\n{then}\n[assigned, asks, lines]",
        lines=lines,
        reads=reads,
    )


def test_reads_fill_their_lines_and_count_to_each_room() -> None:
    """A read on one line goes to it; a read whose spool a line received before is left out.
    Each line's room is its billed units, an expense line none."""
    assigned, asks, _ = _assign(_draft_lines(), _reads(1, 4, 7))
    assert asks == []
    assert assigned["lines"]["1"]["new"] == [E + "1"]
    assert assigned["lines"]["3"]["new"] == [E + "4"]
    assert assigned["left"] == [
        {"read": E + "7", "tray_uid": "AA000000000000000000000000000007", "why": "received_before"}
    ]
    rooms = _in_monty("[room(line, 'draft') for line in lines]", lines=_draft_lines())
    assert rooms == [2, 1, 3, 1, 0]
    assert _in_monty("rfid_positions(lines, 'draft')", lines=_draft_lines()) == [1, 2, 3]


def test_a_variant_on_no_line_is_asked_once_per_variant() -> None:
    other = {**_reads(6)[0], "id": E + "8", "tray_uid": "AA00000000000000000000000000000B"}
    third = {**_reads(6)[0], "id": E + "9", "variant_id": "A09-Z08"}
    _, asks, _ = _assign(_draft_lines(), [*_reads(6), other, third])
    assert [(ask["kind"], ask["reads"]) for ask in asks] == [
        ("no_line", [E + "6", E + "8"]),
        ("no_line", [E + "9"]),
    ]
    title, schema, _ = _in_monty(
        "no_line_question(ask, lines, 'draft')", ask=asks[0], lines=_draft_lines()
    )
    assert title == "2 tag(s) of variant A09-Z09 match no line"
    # Only the lines a tag can go on: line 4 has no variant, line 5 is an expense.
    assert schema["properties"]["line"]["enum"] == [
        "Leave them out",
        "Line 1",
        "Line 2",
        "Line 3",
    ]
    # A line picked takes the reads; "Leave them out" leaves them out.
    picked, _, _ = _assign(
        _draft_lines(),
        [*_reads(6), other],
        then="apply_no_line(assigned, asks[0], {'line': 'Line 3'})",
    )
    assert picked["lines"]["3"]["new"] == [E + "6", E + "8"]
    left, _, _ = _assign(
        _draft_lines(),
        _reads(6),
        then="apply_no_line(assigned, asks[0], {'line': 'Leave them out'})",
    )
    assert [gone["why"] for gone in left["left"]] == ["no_line"]


def test_a_spool_and_refill_variant_without_a_choice_is_asked_as_a_count() -> None:
    """Ruling D5: the first taps go to the refill line, the rest to the spool line."""
    _, asks, _ = _assign(_draft_lines(), _reads(2, 3))
    [ask] = asks
    assert (ask["kind"], ask["positions"], ask["refill"], ask["reads"]) == (
        "refill_count",
        [1, 2],
        [False, True],
        [E + "2", E + "3"],
    )
    _, schema, _ = _in_monty("refill_question(ask, lines)", ask=ask, lines=_draft_lines())
    assert schema["properties"]["refills"] == {
        "type": "integer",
        "title": "How many are refills",
        "minimum": 0,
        "maximum": 2,
        "default": 1,
    }
    assigned, _, _ = _assign(
        _draft_lines(), _reads(2, 3), then="apply_refill_count(assigned, asks[0], {'refills': 1})"
    )
    assert assigned["lines"]["2"]["new"] == [E + "2"]
    assert assigned["lines"]["1"]["new"] == [E + "3"]


def test_a_choice_at_the_tap_needs_no_question() -> None:
    refill = {**_reads(2)[0], "choice": 2}
    assigned, asks, _ = _assign(_draft_lines(), [*_reads(1), refill])
    assert asks == []
    assert assigned["lines"]["1"]["new"] == [E + "1"]
    assert assigned["lines"]["2"]["new"] == [E + "2"]


def test_more_new_tags_than_the_quantity_are_asked_as_extras() -> None:
    """Line 2 bills 1 refill and two are read: yes makes the other a free unit."""
    reads = [{**read, "choice": 2} for read in _reads(2, 3)]
    _, asks, _ = _assign(_draft_lines(), reads)
    assert asks == [{"kind": "over", "position": 2, "room": 1}]
    _, schema, _ = _in_monty("over_question(ask, line, 1)", ask=asks[0], line=_draft_lines()[1])
    assert set(schema["properties"]) == {"take"}
    taken = _assign(
        _draft_lines(),
        reads,
        then="apply_over(assigned, asks[0], {'take': True})\n"
        "apply_came(lines[1], assigned, {}, 'draft')",
    )[2][1]
    assert (taken["received_units"], taken["owed_units"]) == ("2", "0")
    assigned, _, lines = _assign(
        _draft_lines(),
        reads,
        then="apply_over(assigned, asks[0], {'take': False})\n"
        "apply_came(lines[1], assigned, {}, 'draft')",
    )
    assert assigned["lines"]["2"]["new"] == [E + "2"]
    assert [(gone["read"], gone["why"]) for gone in assigned["left"]] == [(E + "3", "over")]
    assert lines[1]["received_units"] == "1"


def test_an_uncosted_holder_is_adopted_with_no_question() -> None:
    assigned, asks, _ = _assign(_draft_lines(), _reads(4, 5))
    assert asks == []
    assert assigned["lines"]["3"] == {"new": [E + "4"], "adopt": [HELD], "extra": 0}


def test_a_costed_or_archived_holder_is_asked() -> None:
    costed = _reads(5)[0]
    costed["holder"]["costed"] = True
    archived = {
        **_reads(4)[0],
        "holder": {**costed["holder"], "spool_id": "s-old", "costed": False, "archived": True},
    }
    _, asks, _ = _assign(_draft_lines(), [costed, archived])
    assert [(ask["kind"], ask["spool_id"], ask["costed"]) for ask in asks] == [
        ("holder", HELD, True),
        ("holder", "s-old", False),
    ]
    title, schema, context = _in_monty(
        "holder_question(ask, line)", ask=asks[0], line=_draft_lines()[2]
    )
    assert title == "Line 3: take a spool you have?"
    assert set(schema["properties"]) == {"take"}
    assert context[1] == {"entity": "spool:" + HELD}
    # Take adopts it; no keeps the read, whose tag goes on the line's new spool.
    assigned, _, _ = _assign(
        _draft_lines(),
        [costed, archived],
        then="apply_holder(assigned, asks[0], {'take': True})\n"
        "apply_holder(assigned, asks[1], {'take': False})",
    )
    assert assigned["lines"]["3"]["adopt"] == [HELD]
    assert assigned["lines"]["3"]["new"] == [E + "4"]


def test_a_holder_of_another_item_is_left_out() -> None:
    """Ruling 13: Go's confirm refuses stock of another item; the summary names the tag."""
    read = {**_reads(1)[0], "holder": {**_reads(5)[0]["holder"], "item_id": "i-other"}}
    assigned, asks, lines = _assign(_draft_lines(), [read])
    assert asks == []
    assert assigned["lines"]["1"]["new"] == []
    assert [gone["why"] for gone in assigned["left"]] == ["other_item"]
    _, context = _in_monty(
        "receive_summary('BBLUS0000FIXTURE3', lines, assigned, [], 'draft')",
        lines=lines,
        assigned=assigned,
    )
    assert [list(block) for block in context] == [["text"], ["table"]]
    assert (
        "Left out: tag AA000000 (its spool is another item: bind it by hand)."
        in (context[0]["text"])
    )


def test_a_line_that_only_proposes_takes_the_holders_item() -> None:
    read = {**_reads(5)[0], "holder": {**_reads(5)[0]["holder"], "item_id": "i-red"}}
    assigned, _, lines = _assign(_draft_lines(), [read])
    assert lines[2]["item_id"] == "i-red" and lines[2]["proposed_item"] is None
    assert assigned["lines"]["3"]["adopt"] == [HELD]


def test_an_rfid_line_adopts_by_tag_only() -> None:
    """Ruling 12: a tagless uncosted candidate of an RFID line is not adopted, and a costed
    one is not asked; a line no tag can match adopts as the import does."""
    candidates = [
        {"position": 1, "items": [], "adopt": [_spool("s-1"), _spool("s-c", costed=True)]},
        {"position": 2, "items": [], "adopt": [_spool("s-2")]},
    ]
    lines, asks = _in_monty(
        "decide(lines, candidates, [1])",
        lines=[_line(1, quantity=2, proposed=SPOOL_TYPE), _line(2, proposed=SPOOL_TYPE)],
        candidates=candidates,
    )
    assert lines[0]["adopt_ids"] == [] and lines[1]["adopt_ids"] == ["s-2"]
    assert asks == []


def test_the_walk_asks_each_line_without_rfid_and_each_line_under() -> None:
    lines = _draft_lines()
    lines[3]["item_id"] = None
    walk = "assigned, asks = assign(lines, reads, 'draft')\nwalk(lines, assigned, 'draft')"
    asks = _in_monty(walk, lines=lines, reads=_reads(1))
    assert asks == [
        {"kind": "scan_again"},
        {"kind": "came", "position": 1, "room": 2, "read": 1, "rfid": True},
        {"kind": "came", "position": 2, "room": 1, "read": 0, "rfid": True},
        {"kind": "came", "position": 3, "room": 3, "read": 0, "rfid": True},
        {"kind": "type", "position": 4},
        {"kind": "came", "position": 4, "room": 1, "read": 0, "rfid": False},
    ]
    title, schema, _ = _in_monty("type_question(ask, line)", ask=asks[4], line=lines[3])
    assert title == "Line 4 has no item: scan its label code"
    assert schema["properties"]["code"]["expects"] == {"kinds": ["spool_type", "item"]}
    assert schema["properties"]["other"]["enum"] == ["It is a part"]
    # A spool type's code gives its item; an item's code is the item.
    assert _in_monty("type_item({'kind': 'spool_type', 'id': 't', 'item_id': 'i'})") == "i"
    assert _in_monty("type_item({'kind': 'item', 'id': 'i'})") == "i"
    assert _in_monty("type_item({'kind': 'location', 'id': 'l'})") is None
    # A line full by its tags is not walked.
    full = [line for line in _draft_lines() if line["position"] == 2]
    assert _in_monty(walk, lines=full, reads=[{**_reads(2)[0], "choice": 2}]) == []


def test_came_and_back_ordered_set_received_and_owed() -> None:
    """Line 3 bills 3 and one is read: 1 more came and 1 is still to come."""
    came = (
        "assigned, asks = assign(lines, reads, 'draft')\n"
        "apply_came(lines[2], assigned, {}, 'draft')"
    )
    line = _in_monty(
        came.replace("{}", "{'came': 1, 'back': 1}"), lines=_draft_lines(), reads=_reads(4)
    )
    assert (line["received_units"], line["owed_units"]) == ("2", "1")
    _, schema, _ = _in_monty(
        "came_question({'position': 3, 'room': 3, 'read': 1, 'rfid': True}, line, 'draft')",
        line=line,
    )
    assert schema["properties"]["came"]["maximum"] == 2
    assert schema["properties"]["came"]["title"] == "Came with no tag read"
    assert schema["properties"]["back"]["title"] == "Still to come"
    assert schema["required"] == ["came", "back"]
    # An answer past the room is cut to it.
    capped = _in_monty(
        came.replace("{}", "{'came': 9, 'back': 9}"), lines=_draft_lines(), reads=_reads(4)
    )
    assert (capped["received_units"], capped["owed_units"]) == ("3", "0")


def test_nothing_came_and_nothing_owed_is_none() -> None:
    came = (
        "assigned, asks = assign(lines, [], 'draft')\napply_came(lines[3], assigned, {}, 'draft')"
    )
    assert _in_monty(came.replace("{}", "{'came': 0, 'back': 0}"), lines=_draft_lines()) is None
    # Nothing came, and all of it is still to come: received 0, owed 1.
    owed = _in_monty(came.replace("{}", "{'came': 0, 'back': 1}"), lines=_draft_lines())
    assert (owed["received_units"], owed["owed_units"]) == ("0", "1")


def _confirmed_lines() -> list[dict[str, Any]]:
    """The draft's lines once confirmed: line 1 made two spools, line 3 adopted the held
    spool and made two more."""
    lines = _draft_lines()
    lines[0]["made"] = [
        {"kind": "unit", "id": "u-1a", "spool_id": "s-1a"},
        {"kind": "unit", "id": "u-1b", "spool_id": "s-1b"},
    ]
    lines[2]["adopt_ids"] = [HELD]
    lines[2]["made"] = [
        {"kind": "unit", "id": "u-held", "spool_id": HELD},
        {"kind": "unit", "id": "u-3a", "spool_id": "s-3a"},
        {"kind": "unit", "id": "u-3b", "spool_id": "s-3b"},
    ]
    return lines


PLAN = "assigned, asks = assign(lines, reads, 'draft')\nplan = bind_plan(stored, assigned, reads)\n"


def test_bind_plan_puts_each_new_tag_on_a_spool_its_line_made() -> None:
    plan = _in_monty(
        PLAN + "plan", lines=_draft_lines(), reads=_reads(1, 4, 5), stored=_confirmed_lines()
    )
    assert plan == [
        {
            "spool_id": "s-1a",
            "tray_uuid": "AA000000000000000000000000000001",
            "tag_uid": "A0000001",
        },
        {
            "spool_id": "s-3a",
            "tray_uuid": "AA000000000000000000000000000004",
            "tag_uid": "A0000004",
        },
    ]
    # A read past the spools its line made has no spool to go on.
    lines = _draft_lines()
    lines[0]["quantity"] = 3
    extra = {**_reads(1)[0], "id": E + "a", "tray_uid": "AA00000000000000000000000000000A"}
    plan = _in_monty(
        PLAN + "plan",
        lines=lines,
        reads=[*_reads(1), extra, extra | {"id": E + "b"}],
        stored=_confirmed_lines(),
    )
    assert [entry["spool_id"] for entry in plan] == ["s-1a", "s-1b", None]


def test_label_spools_are_the_made_spools_with_no_tag() -> None:
    labels = _in_monty(
        PLAN + "label_spools(stored, plan)",
        lines=_draft_lines(),
        reads=_reads(1, 4, 5),
        stored=_confirmed_lines(),
    )
    assert labels == ["s-1b", "s-3b"]


def test_the_owed_mode_counts_only_owed_units() -> None:
    """Ruling T3-17: an owed scan's room is the owed units; a line that owes none is not
    scanned or walked, and reads past the room are left out with no question."""
    stored = _fixture("receive_owed.json")["lines"]
    assert _in_monty("rfid_positions(lines, 'owed')", lines=stored) == [1]
    assert _in_monty("[room(line, 'owed') for line in lines]", lines=stored) == [2, 1, 0]
    read = {**_reads(1)[0], "lines": [1], "choice": None}
    reads = [read, {**read, "id": E + "a"}, {**read, "id": E + "b"}]
    assigned, asks, _ = _assign(stored, reads, "owed")
    assert asks == []
    assert assigned["lines"]["1"]["new"] == [E + "1", E + "a"]
    assert [gone["why"] for gone in assigned["left"]] == ["over"]
    walked = _in_monty(
        "assigned, asks = assign(lines, reads, 'owed')\nwalk(lines, assigned, 'owed')",
        lines=stored,
        reads=reads[:1],
    )
    assert [(ask["kind"], ask.get("position")) for ask in walked] == [
        ("scan_again", None),
        ("came", 1),
        ("came", 2),
    ]
    line = _in_monty(
        "assigned, asks = assign(lines, reads, 'owed')\n"
        "apply_came(lines[0], assigned, {'came': 0, 'back': 1}, 'owed')",
        lines=stored,
        reads=reads[:1],
    )
    assert (line["receive_units"], line["receive_adopt"], line["owed_units"]) == (1, [], "2")


def test_the_stored_script_drops_only_docstrings_and_comments() -> None:
    """The flow registers `SCRIPT`: `SOURCE` without its docstrings and comment lines, so it
    stays within the size a script may have (`flows/typecheck.py` `MAX_SCRIPT_BYTES`)."""
    assert len(SCRIPT.encode()) <= MAX_SCRIPT_BYTES
    assert '"""' not in SCRIPT

    def names(script: str) -> list[str]:
        return [
            node.name
            for node in ast.parse(script).body
            if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
        ]

    assert names(SCRIPT) == names(SOURCE)
    assert stored_script(SCRIPT) == SCRIPT

    # The property itself: SOURCE without its docstrings is SCRIPT, node for node (an AST
    # holds no comment).
    def bare(script: str) -> str:
        tree = ast.parse(script)
        for node in ast.walk(tree):
            if isinstance(node, ast.Module | ast.FunctionDef | ast.AsyncFunctionDef):
                first = node.body[0] if node.body else None
                if (
                    isinstance(first, ast.Expr)
                    and isinstance(first.value, ast.Constant)
                    and isinstance(first.value.value, str)
                ):
                    node.body = node.body[1:]
        return ast.dump(tree)

    assert bare(SOURCE) == ast.dump(ast.parse(SCRIPT))


OWED = "assigned, asks = assign(lines, reads, 'owed')\n"


def _owed_lines() -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = _fixture("receive_owed.json")["lines"]
    return lines


def test_owed_mode_receives_nothing_of_a_line_where_nothing_came() -> None:
    """Ruling T5-16: a partial delivery is the normal case, so a line where nothing came
    receives 0 and the walk goes on; its owed units stay owed. The question has no `back`."""
    line = _in_monty(
        OWED + "apply_came(lines[0], assigned, {'came': 0}, 'owed')",
        lines=_owed_lines(),
        reads=[],
    )
    assert line is not None and line["receive_units"] == 0 and line["receive_adopt"] == []
    assert line["owed_units"] == "2"
    # A `back` in the answer changes nothing in mode owed.
    some = _in_monty(
        OWED + "apply_came(lines[0], assigned, {'came': 1, 'back': 1}, 'owed')",
        lines=_owed_lines(),
        reads=[],
    )
    assert some["receive_units"] == 1
    _, schema, context = _in_monty(
        "came_question({'position': 1, 'room': 2, 'read': 0, 'rfid': True}, line, 'owed')",
        line=_owed_lines()[0],
    )
    assert list(schema["properties"]) == ["came"] and schema["required"] == ["came"]
    assert context[0]["text"].endswith("What did not come stays owed.")


def test_owed_mode_counts_only_the_reads_since_its_scan() -> None:
    """Ruling T5-15: core keeps every read of the invoice; an earlier delivery's are not
    counted, at the same second either side of a fraction or none."""
    reads = [
        {"id": "old", "at": "2026-12-05T09:59:59.999999Z"},
        {"id": "same", "at": "2026-12-05T10:00:00Z"},
        {"id": "later", "at": "2026-12-05T10:00:00.000001Z"},
        {"id": "next", "at": "2026-12-05T10:00:01Z"},
    ]
    kept = _in_monty(
        "[read['id'] for read in reads_since(reads, instant('2026-12-05T10:00:00Z'))]",
        reads=reads,
    )
    assert kept == ["same", "later", "next"]
    assert _in_monty("reads_since(reads, None)", reads=reads) == []
    assert _in_monty("instant('2026-12-05T10:00:00Z') < instant('2026-12-05T10:00:00.5Z')")


def test_the_empty_scan_question_names_the_limit_an_open_scan_and_an_offline_phone() -> None:
    title, schema, context = _in_monty(
        "empty_scan_question(view, True)", view={"scan": {"state": "ended"}, "reads": []}
    )
    assert title == "The scan read no tag of this invoice."
    assert schema["properties"]["next"]["enum"] == ["Go on without the scan", "Stop"]
    assert context[0]["text"].startswith("The run scanned 5 times.")
    title, _, _ = _in_monty("empty_scan_question(view)", view={"scan": {"state": "scanning"}})
    assert title == "The scan did not end."
    title, _, _ = _in_monty(
        "empty_scan_question(view)", view={"scan": {"state": "failed", "call_error": "offline"}}
    )
    assert title == "The scan failed. Open the ScadBuddy app on the phone."


def test_the_over_question_says_the_extra_units_come_free() -> None:
    _, _, context = _in_monty(
        "over_question({'position': 1, 'room': 2}, line, 1)", line=_draft_lines()[0]
    )
    assert "Take: the 1 extra units come free." in context[0]["text"]
