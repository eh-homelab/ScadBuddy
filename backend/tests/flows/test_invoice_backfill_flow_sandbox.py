"""The built-in `invoice-backfill` flow's pure functions (#9868) in the sandbox a flow script
really runs in: Monty, not CPython (as `test_invoice_import_flow_sandbox.py` runs the
import's). Each test defines the script's constants and its functions that make no host
call, then runs one expression. The amounts are made up."""

from __future__ import annotations

import ast
import json
from typing import Any

import pydantic_monty
import pytest

from scadbuddy.flows.builtin import stored_script
from scadbuddy.flows.typecheck import MAX_SCRIPT_BYTES, check_script
from scadbuddy.inventory import invoice_import_flow
from scadbuddy.inventory.invoice_backfill_flow import (
    INPUTS_SCHEMA,
    SCRIPT,
    SHARED,
    SOURCE,
    excerpt,
)


def _pure_source() -> str:
    """The script's imports, constants and plain functions: every top-level statement but an
    `async def` and the closing `asyncio.run(main())`."""
    tree = ast.parse(SCRIPT)
    kept = [
        ast.get_source_segment(SCRIPT, node) or ""
        for node in tree.body
        if isinstance(node, ast.Import | ast.Assign | ast.FunctionDef)
    ]
    return "\n\n".join(kept) + "\n"


def _in_monty(expression: str, **values: Any) -> Any:
    """``expression`` run in Monty after the script's pure source, with each of ``values``
    bound to its name (`pydantic_monty.Monty`, as the flows harness runs a script)."""
    bound = "".join(
        f"{name} = json.loads({json.dumps(value)!r})\n" for name, value in values.items()
    )
    with pydantic_monty.Monty() as pool, pool.checkout() as session:
        return session.feed_run(_pure_source() + bound + expression + "\n")


def _stored(position: int, sku: str | None, subtotal: str, description: str = "") -> Any:
    return {
        "position": position,
        "sku": sku,
        "description": description or f"Line {position}",
        "line_subtotal": subtotal,
    }


def _proposed(sku: str | None, subtotal: str, description: str = "") -> Any:
    return {
        "position": 0,
        "line": {"sku": sku, "description": description or str(sku), "line_subtotal": subtotal},
    }


async def test_the_script_type_checks_against_its_inputs() -> None:
    assert await check_script(SCRIPT, INPUTS_SCHEMA) == []
    assert await check_script(SCRIPT, INPUTS_SCHEMA, stored=True) == []


def test_the_stored_script_drops_only_docstrings_and_comments() -> None:
    """The flow registers `SCRIPT`: `SOURCE` without its docstrings and comment lines, within
    the size a script may have (`flows/typecheck.py` `MAX_SCRIPT_BYTES`)."""
    assert len(SCRIPT.encode()) <= MAX_SCRIPT_BYTES
    assert '"""' not in SCRIPT
    assert stored_script(SCRIPT) == SCRIPT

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


def _defined(source: str) -> list[tuple[str, str]]:
    """Each top-level function and one-name assignment of ``source``: its name and text."""
    out = []
    for node in ast.parse(source).body:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            name = node.name
        elif isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
        else:
            continue
        out.append((name, ast.get_source_segment(source, node) or ""))
    return out


def test_the_shared_part_is_the_imports_own_text() -> None:
    """Each name of `SHARED` is in the script once, as the import's script writes it."""
    for name, text in _defined(invoice_import_flow.SOURCE):
        if name in SHARED:
            assert text in SOURCE
    names = [name for name, _ in _defined(SOURCE)]
    assert len(names) == len(set(names))
    assert set(SHARED) <= set(names)


def test_excerpt_refuses_a_name_the_source_does_not_define() -> None:
    with pytest.raises(ValueError, match="defines no gone"):
        excerpt("def kept():\n    return 1\n", ["kept", "gone"])
    assert excerpt("A = 1\n\ndef f():\n    return A\n\nB = 2\n", ["f", "A"]) == (
        "A = 1\n\n\ndef f():\n    return A"
    )


def test_the_cleared_note_drops_the_mark_at_its_start_only() -> None:
    notes = [
        "Not filament: the refills",
        "Not filament:",
        "Not filament:   ",
        "not filament: lower case",
        "Paid. Not filament: later",
        None,
    ]
    assert _in_monty("[cleared_note(note) for note in notes]", notes=notes) == [
        "the refills",
        None,
        None,
        "not filament: lower case",
        "Paid. Not filament: later",
        None,
    ]


def test_a_line_is_matched_by_its_sku_else_its_description() -> None:
    keys = _in_monty(
        "[line_key(line) for line in lines]",
        lines=[
            {"sku": " a00-w1 ", "description": "x"},
            {"sku": None, "description": "  Nozzle   Kit 0.4 "},
            {"sku": "", "description": "Nozzle kit 0.4"},
        ],
    )
    assert keys == ["sku:A00-W1", "text:nozzle kit 0.4", "text:nozzle kit 0.4"]


def test_the_missing_lines_are_those_no_stored_line_takes() -> None:
    stored = [_stored(1, "A", "10.0000"), _stored(2, None, "3.00", "Nozzle")]
    proposed = [
        _proposed("A", "10.00"),
        _proposed("B", "5.00"),
        _proposed(None, "3.00", "nozzle"),
        _proposed("A", "10.00"),
    ]
    missing = _in_monty("missing_lines(stored, proposed)", stored=stored, proposed=proposed)
    # One stored A takes one proposed A: the second is missing.
    assert [line["line"]["sku"] for line in missing] == ["B", "A"]


def test_a_stored_line_takes_the_proposal_line_of_its_subtotal_first() -> None:
    stored = [_stored(1, "A", "7.00")]
    proposed = [_proposed("A", "10.00"), _proposed("A", "7.00")]
    missing = _in_monty("missing_lines(stored, proposed)", stored=stored, proposed=proposed)
    assert [line["line"]["line_subtotal"] for line in missing] == ["10.00"]
    # With no line of its subtotal, it takes the first of its key.
    stored = [_stored(1, "A", "1.00")]
    missing = _in_monty("missing_lines(stored, proposed)", stored=stored, proposed=proposed)
    assert [line["line"]["line_subtotal"] for line in missing] == ["7.00"]


def test_the_new_lines_go_after_the_last_line() -> None:
    first = _in_monty("next_position(lines)", lines=[{"position": 7}, {"position": 3}])
    assert first == 8
    assert _in_monty("next_position([])") == 1
    moved = _in_monty("placed(entries, 8)", entries=[_proposed("A", "1"), _proposed("B", "2")])
    assert [entry["position"] for entry in moved] == [8, 9]


@pytest.mark.parametrize(
    ("currency", "first_subtotal", "why"),
    [
        ("USD", "10.00", None),
        ("usd", "10.04", None),
        ("USD", "10.06", "lines_do_not_match"),
        ("EUR", "10.00", "currency_mismatch"),
    ],
)
def test_an_amend_that_does_not_fit_the_invoice_says_why(
    currency: str, first_subtotal: str, why: str | None
) -> None:
    """Within the reconcile's tolerance (`money.Tolerance`, 0.05) the lines fit."""
    got = _in_monty(
        "mismatch(invoice, header, stored, new)",
        invoice={"currency": currency},
        header={"currency": "USD", "subtotal": "15.00"},
        stored=[_stored(1, "A", first_subtotal)],
        new=[_proposed("B", "5.00")],
    )
    assert got == why


def test_a_candidate_line_keeps_only_what_the_candidates_take() -> None:
    line = {
        "description": "x" * 600,
        "sku": "A",
        "colour_code": None,
        "quantity": 2,
        "proposed_item": {"kind": "k"},
    }
    got = _in_monty("candidate_line(line)", line=line)
    assert got == {"description": "x" * 500, "sku": "A", "proposed_item": {"kind": "k"}}


def test_the_amend_takes_the_full_header_and_no_respread() -> None:
    fields = {"subtotal": "1", "tax": "2", "shipping": "3", "total": "6", "currency": "USD"}
    got = _in_monty("amend_args('inv', fields, [], [])", fields=fields)
    assert got == {
        "invoice_id": "inv",
        "subtotal": "1",
        "tax": "2",
        "shipping": "3",
        "total": "6",
        "lines": [],
        "zero_cost": [],
    }


def test_the_summary_is_one_table_of_the_new_lines_and_one_confirm_field() -> None:
    lines = [
        {"sku": "A", "quantity": 1, "line_subtotal": "10.00", "line_tax": "0.65"},
        {"sku": "B", "quantity": 2, "line_subtotal": "0", "item_id": "i1", "adopt_ids": ["s1"]},
    ]
    fields = {"subtotal": "20.00", "tax": "1.30", "shipping": "5.00", "total": "26.30"}
    schema, context = _in_monty(
        "amend_summary('N-1', 4, lines, proposed, names, zero, fields)",
        lines=lines,
        proposed=[{"colour": {"name": "Jade White"}}, {}],
        names={"i1": "Nozzle"},
        zero=[{"position": 5}],
        fields=fields,
    )
    assert list(schema["properties"]) == ["confirm"]
    text = context[0]["text"]
    assert text.startswith("Amend invoice N-1: add 2 lines from its PDF.")
    assert "subtotal 20.00, tax 1.30, shipping 5.00 and total 26.30" in text
    assert "Lines that cost 0: 5." in text
    assert context[1]["table"]["rows"] == [
        [4, "A", 1, "Jade White", "none", 0, "10.65"],
        [5, "B", 2, "", "Nozzle", 1, "0"],
    ]


def test_an_amend_landed_only_when_its_lines_hold_its_positions() -> None:
    lines = [_stored(0, "A", "1.00"), _stored(0, None, "2.00", "Gift")]
    held = [_stored(4, "OLD", "1.00"), _stored(5, "a ", "1.00"), _stored(6, None, "2.00", "gift")]
    assert _in_monty("amend_landed(stored, lines, 5)", stored=held, lines=lines) is True
    others = [_stored(5, "B", "1.00"), _stored(6, None, "2.00", "Gift")]
    assert _in_monty("amend_landed(stored, lines, 5)", stored=others, lines=lines) is False
    short = [_stored(5, "A", "1.00")]
    assert _in_monty("amend_landed(stored, lines, 5)", stored=short, lines=lines) is False
    # The same items at another amount are another amend's, and a stored amount's four places
    # match the amend's two.
    priced = [_stored(5, "A", "1.0000"), _stored(6, None, "3.00", "Gift")]
    assert _in_monty("amend_landed(stored, lines, 5)", stored=priced, lines=lines) is False
    held4 = [_stored(5, "A", "1.0000"), _stored(6, None, "2.0000", "Gift")]
    assert _in_monty("amend_landed(stored, lines, 5)", stored=held4, lines=lines) is True


def test_an_entry_keeps_a_short_reason() -> None:
    got = _in_monty("entry({'id': 'i', 'number': None}, 'refused', reason)", reason="r" * 400)
    assert got == {
        "invoice_id": "i",
        "number": None,
        "outcome": "refused",
        "reason": "r" * 300,
        "added": [],
    }


@pytest.mark.parametrize(
    ("text", "known"),
    [
        ("ToolApprovalDenied: timed out", ["denied", "ToolApprovalDenied: timed out"]),
        (
            "ToolFailedError: amend failed (HTTP 409, invoice_not_reconciled)",
            ["refused", "ToolFailedError: amend failed (HTTP 409, invoice_not_reconciled)"],
        ),
        (
            "ToolFailedError: invoice_amend was not run: no approval",
            ["failed", "ToolFailedError: invoice_amend was not run: no approval"],
        ),
        ("ToolFailedError: invoice_amend may have run: no heartbeat", None),
    ],
)
def test_an_amend_failure_says_whether_it_may_have_landed(text: str, known: Any) -> None:
    got = _in_monty("amend_failure(Exception(text))", text=text)
    assert (list(got) if got is not None else None) == known
