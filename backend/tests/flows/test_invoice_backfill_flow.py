"""The built-in `invoice-backfill` flow (#9868): its registration at start, and its script's
steps with the host functions faked, as `test_invoice_import_flow.py` fakes the import's. A
tool's answer comes in the agent's untrusted-data envelope, and its failure as the harness
hands it to a script, `Exception("<type>: <text>")`. The amounts are made up."""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from scadbuddy.auth.component import AUTH
from scadbuddy.flows.builtin import BuiltinFlow, ensure_builtin
from scadbuddy.flows.component import FLOWS
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.repository import FlowHistory
from scadbuddy.flows.states import FlowStates
from scadbuddy.flows.store import FlowStore
from scadbuddy.inventory import component
from scadbuddy.inventory.invoice_backfill_flow import (
    INPUTS_SCHEMA,
    INVOICE_BACKFILL_FLOW,
    NAME,
    SCRIPT,
)
from scadbuddy.inventory.invoice_import_flow import INVOICE_IMPORT_FLOW
from scadbuddy.render.projection import JobProjection
from scadbuddy.rows.component import ROWS

FIXTURES = Path(__file__).parent.parent / "fixtures" / "invoice_import"
SUPPLIER = "5e0a1c2d-0000-4000-8000-0000000000b1"
FIRST = "5e0a1c2d-0000-4000-8000-0000000000c1"
SECOND = "5e0a1c2d-0000-4000-8000-0000000000c2"


def _proposal() -> dict[str, Any]:
    """The PDF of each invoice: six lines, the last a $0 gift."""
    return cast(dict[str, Any], json.loads((FIXTURES / "proposal-coloured.json").read_text()))


def _stored(count: int) -> list[dict[str, Any]]:
    """The confirmed lines: the proposal's first `count` lines as Go stores them."""
    return [
        {
            "id": f"line-{at}",
            "position": at,
            "description": entry["line"]["description"],
            "sku": entry["line"]["sku"],
            "quantity": entry["line"]["quantity"],
            "line_subtotal": entry["line"]["line_subtotal"] + "00",
            "line_tax": entry["line"]["line_tax"] + "00",
        }
        for at, entry in enumerate(_proposal()["lines"][:count], 1)
    ]


def _invoice(invoice_id: str, stored: int) -> dict[str, Any]:
    return {
        "id": invoice_id,
        "supplier_id": SUPPLIER,
        "status": "confirmed",
        "number": "N-" + invoice_id[-2:],
        "currency": "USD",
        "minor_exponent": 2,
        "note": "Not filament: the refills",
        "lines": _stored(stored),
    }


@pytest.fixture
def definitions(tmp_path: Path, jobs: JobProjection) -> FlowDefinitions:
    store = FlowStore(jobs.pool)
    return FlowDefinitions(FlowHistory(tmp_path / "flows"), store, FlowStates(jobs.pool))


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_it_is_registered_once_at_start(definitions: FlowDefinitions) -> None:
    await definitions.start()
    assert await ensure_builtin(definitions, INVOICE_BACKFILL_FLOW) is True
    [first] = definitions.history.versions(NAME)
    assert definitions.history.script_at(NAME, first.commit) == SCRIPT
    assert definitions.history.inputs_at(NAME, first.commit) == INPUTS_SCHEMA
    assert first.builtin == NAME
    assert await ensure_builtin(definitions, INVOICE_BACKFILL_FLOW) is False
    assert len(definitions.history.versions(NAME)) == 1


@pytest.mark.parametrize(
    "builtins", [(INVOICE_IMPORT_FLOW, INVOICE_BACKFILL_FLOW), (INVOICE_BACKFILL_FLOW,), ()]
)
async def test_the_inventory_component_registers_each_builtin_beside_the_start(
    monkeypatch: pytest.MonkeyPatch, builtins: tuple[BuiltinFlow, ...]
) -> None:
    calls: list[str] = []

    async def ensure(
        definitions: object, flow: BuiltinFlow, *args: object, **kwargs: object
    ) -> bool:
        calls.append(flow.name)
        return True

    async def aclose() -> None:
        return None

    monkeypatch.setattr(component, "ensure_builtin", ensure)
    inventory = SimpleNamespace(
        app=None,
        flows="defs" if builtins else None,
        builtins=builtins,
        core=SimpleNamespace(aclose=aclose),
    )
    async with component._run(cast(component.InventoryComponent, inventory)):
        for _ in range(3):
            await asyncio.sleep(0)
    assert calls == [flow.name for flow in builtins]


@pytest.mark.parametrize(
    ("import_on", "backfill_on"), [(True, True), (True, False), (False, True), (False, False)]
)
def test_build_hands_over_each_flow_only_with_its_setting(
    monkeypatch: pytest.MonkeyPatch, import_on: bool, backfill_on: bool
) -> None:
    monkeypatch.setattr(component, "InventoryCore", lambda **kwargs: "inventory core")
    settings = SimpleNamespace(
        core_crud_url="http://core.invalid",
        temporal_task_queue_inventory="inventory",
        invoice_import_flow=import_on,
        invoice_backfill_flow=backfill_on,
    )
    core = SimpleNamespace(settings=settings, render=SimpleNamespace(client=None))
    definitions = object()
    parts: dict[object, object] = {
        AUTH: SimpleNamespace(credentials=None),
        ROWS: SimpleNamespace(pool="pool"),
        FLOWS: SimpleNamespace(definitions=definitions),
    }
    built = component._build(cast(Any, core), cast(Any, SimpleNamespace(get=parts.__getitem__)))
    wanted = [INVOICE_IMPORT_FLOW] * import_on + [INVOICE_BACKFILL_FLOW] * backfill_on
    assert list(built.builtins) == wanted
    assert built.flows is (definitions if wanted else None)


def _wrapped(tool: str, value: Any) -> str:
    """An answer as the agent hands a flow its tool's text: the untrusted-data envelope,
    the content parsed (`agent/src/safety/untrusted.ts` `wrapUntrustedText`)."""
    return json.dumps({"untrusted_data": {"tool": tool, "source": "ScadBuddy", "content": value}})


def _failure(text: str) -> Exception:
    """A tool's failure as a script sees it (the harness's `_script_outcome`)."""
    return Exception("ToolFailedError: " + text)


class _Host:
    """The script's host functions, faked. ``answers`` answers each prompt in turn; a tool's
    answer is taken from ``replies[name]`` in turn when it is a list (an `Exception` raised,
    None the default), else built from ``invoices``."""

    def __init__(
        self,
        invoices: list[dict[str, Any]],
        answers: list[dict[str, Any]] | None = None,
        **replies: Any,
    ) -> None:
        self.invoices = {invoice["id"]: invoice for invoice in invoices}
        self.order = [invoice["id"] for invoice in invoices]
        self.answers = list(answers or [])
        self.replies = replies
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.prompts: list[tuple[str, dict[str, Any], list[dict[str, Any]] | None]] = []
        self.people_only: list[bool] = []

    def args(self, name: str) -> list[dict[str, Any]]:
        return [args for called, args in self.calls if called == name]

    async def tool(self, name: str, args: dict[str, Any]) -> str:
        self.calls.append((name, copy.deepcopy(args)))
        value = None
        given = self.replies.get(name)
        if isinstance(given, list) and given:
            value = given.pop(0)
            if isinstance(value, Exception):
                raise value
        if value is None:
            value = self._default(name, args)
        return _wrapped(name, value)

    def _default(self, name: str, args: dict[str, Any]) -> Any:
        if name == "invoice_review":
            return {"invoices": [{"id": i, "status": "confirmed"} for i in self.order]}
        if name == "invoice_get":
            return self.invoices[args["invoice_id"]]
        if name == "invoice_proposal":
            return _proposal()
        if name == "supplier_list":
            return {"id": SUPPLIER, "name": "Bambu Lab"}
        if name == "invoice_candidates":
            return {"candidates": []}
        if name == "invoice_amend":
            return {**self.invoices[args["invoice_id"]], "changed": [], "new_type_ids": []}
        if name == "invoice_upsert":
            return {**self.invoices[args["invoice_id"]], **args["fields"]}
        raise AssertionError(f"unexpected tool {name}")

    async def prompt(
        self,
        title: str,
        schema: dict[str, Any],
        context: list[dict[str, Any]] | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        self.prompts.append((title, schema, context))
        self.people_only.append(kwargs.get("people_only", False))
        return self.answers.pop(0)

    async def sleep(self, seconds: float) -> None:
        return None

    def run(self) -> Any:
        scope: dict[str, Any] = {"tool": self.tool, "prompt": self.prompt, "sleep": self.sleep}
        exec(SCRIPT.replace("asyncio.run(main())", "RESULT = asyncio.run(main())"), scope)
        return scope["RESULT"]


#: The $0 gift line's values (its defaults), and yes on the confirm task.
GIFT = {"worth": "15.99", "cost_per_kg": "15.99"}
YES = {"confirm": True}


def _outcomes(result: Any) -> list[tuple[str, str | None]]:
    return [(entry["outcome"], entry["reason"]) for entry in result["invoices"]]


def test_an_invoice_is_amended_with_the_lines_it_lacks_and_its_full_header() -> None:
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES])
    result = host.run()
    assert result["invoices"] == [
        {
            "invoice_id": FIRST,
            "number": "N-c1",
            "outcome": "amended",
            "reason": None,
            "added": [5, 6],
        }
    ]
    [amend] = host.args("invoice_amend")
    lines = _proposal()["lines"]
    assert amend == {
        "invoice_id": FIRST,
        "subtotal": "97.18",
        "tax": "6.31",
        "shipping": "0.00",
        "total": "103.49",
        "lines": [{**lines[4]["line"], "adopt_ids": []}, {**lines[5]["line"], "adopt_ids": []}],
        "zero_cost": [{"position": 6, "offer_value_minor": 1599, "type_cost_per_kg": "15.99"}],
    }
    # The candidates are read for the new lines, at the positions the amend gives them.
    [candidates] = host.args("invoice_candidates")
    assert [line["sku"] for line in candidates["new_lines"]] == [
        lines[4]["line"]["sku"],
        lines[5]["line"]["sku"],
    ]
    # The $0 line's question names its amend position; every question is a person's only.
    assert host.prompts[0][0] == "Line 6 cost 0: what is it worth?"
    assert host.prompts[1][0] == "Amend invoice N-c1"
    assert host.people_only == [True, True]
    rows = host.prompts[1][2][1]["table"]["rows"]  # type: ignore[index]
    assert [row[0] for row in rows] == [5, 6]


def test_the_amend_moves_the_tax_on_shipping_into_the_shipping() -> None:
    """Ruling T4-1, as the import's header write: the printed shipping plus its tax, and the
    printed tax less it."""
    proposal = _proposal()
    proposal["header"].update(
        {"shipping": "5.00", "shipping_tax": "0.33", "tax": "6.64", "total": "108.82"}
    )
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES], invoice_proposal=[proposal])
    host.run()
    [amend] = host.args("invoice_amend")
    assert (amend["shipping"], amend["tax"], amend["total"]) == ("5.33", "6.31", "108.82")
    assert "respread" not in amend


def test_an_invoice_whose_pdf_adds_no_line_is_skipped_and_the_next_goes_on() -> None:
    host = _Host([_invoice(FIRST, 6), _invoice(SECOND, 5)], [GIFT, YES])
    result = host.run()
    assert _outcomes(result) == [("skipped", "nothing_to_add"), ("amended", None)]
    assert [amend["invoice_id"] for amend in host.args("invoice_amend")] == [SECOND]
    assert result["invoices"][1]["added"] == [6]


def test_an_unread_proposal_is_skipped_with_its_reason() -> None:
    unread = {"outcome": "unread", "reason": "no_parser", "detail": "no parser reads it"}
    host = _Host([_invoice(FIRST, 4), _invoice(SECOND, 4)], [GIFT, YES], invoice_proposal=[unread])
    result = host.run()
    assert _outcomes(result) == [("skipped", "no_parser"), ("amended", None)]


def test_a_refused_proposal_is_skipped_with_its_code() -> None:
    refused = _failure("read the proposal of invoice x failed (HTTP 404, proposal_unserved)")
    host = _Host([_invoice(FIRST, 4)], invoice_proposal=[refused])
    assert _outcomes(host.run()) == [("skipped", "proposal_unserved")]


def test_a_pdf_of_another_supplier_is_skipped() -> None:
    host = _Host([_invoice(FIRST, 4)], supplier_list=[{"id": SUPPLIER, "name": "Prusa"}])
    assert _outcomes(host.run()) == [("skipped", "supplier_mismatch")]
    assert host.args("invoice_amend") == []


def test_lines_that_do_not_add_up_to_the_pdf_are_skipped_before_any_question() -> None:
    invoice = _invoice(FIRST, 4)
    invoice["lines"][0]["line_subtotal"] = "1.00"
    host = _Host([invoice])
    assert _outcomes(host.run()) == [("skipped", "lines_do_not_match")]
    assert host.args("invoice_candidates") == [] and host.prompts == []


def test_no_on_the_confirm_task_sends_no_amend() -> None:
    host = _Host([_invoice(FIRST, 4)], [GIFT, {"confirm": False}])
    assert _outcomes(host.run()) == [("declined", None)]
    assert host.args("invoice_amend") == []


def test_an_amended_invoices_note_loses_the_mark_and_keeps_the_rest() -> None:
    """#11358: the review lists an invoice whose note starts `Not filament:`, so the amend
    takes the mark off, and the rest of the note stays."""
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES])
    assert _outcomes(host.run()) == [("amended", None)]
    assert host.args("invoice_upsert") == [{"invoice_id": FIRST, "fields": {"note": "the refills"}}]
    # The note is read again after the amend, then written.
    assert [name for name, _ in host.calls][-3:] == [
        "invoice_amend",
        "invoice_get",
        "invoice_upsert",
    ]


def test_a_note_that_is_only_the_mark_becomes_null() -> None:
    invoice = {**_invoice(FIRST, 4), "note": "Not filament:  "}
    host = _Host([invoice], [GIFT, YES])
    host.run()
    assert host.args("invoice_upsert") == [{"invoice_id": FIRST, "fields": {"note": None}}]


def test_a_note_without_the_mark_is_left_alone() -> None:
    """An invoice the review lists for its header keeps its note as it is."""
    invoice = {**_invoice(FIRST, 4), "note": "paid by card; Not filament: no"}
    host = _Host([invoice, {**_invoice(SECOND, 4), "note": None}], [GIFT, YES, GIFT, YES])
    assert _outcomes(host.run()) == [("amended", None), ("amended", None)]
    assert host.args("invoice_upsert") == []


def test_an_invoice_that_is_not_amended_keeps_its_mark() -> None:
    lost = _failure("invoice_amend may have run: the agent replica sent no heartbeat for 30s")
    host = _Host(
        [_invoice(FIRST, 6), _invoice(SECOND, 4), _invoice(FIRST[:-1] + "3", 4)],
        [GIFT, {"confirm": False}, GIFT, YES],
        invoice_amend=[lost],
    )
    outcomes = [entry["outcome"] for entry in host.run()["invoices"]]
    assert outcomes == ["skipped", "declined", "unknown"]
    assert host.args("invoice_upsert") == []


def test_a_failed_note_write_leaves_the_amend_and_says_so() -> None:
    kept = _failure("edit invoice x failed (HTTP 500)")
    host = _Host(
        [_invoice(FIRST, 4), _invoice(SECOND, 4)], [GIFT, YES, GIFT, YES], invoice_upsert=[kept]
    )
    result = host.run()
    assert _outcomes(result) == [
        ("amended", "note_kept: ToolFailedError: edit invoice x failed (HTTP 500)"),
        ("amended", None),
    ]
    assert result["invoices"][0]["added"] == [5, 6]
    assert len(host.args("invoice_amend")) == 2


def test_the_mark_is_cleared_from_the_note_as_it_stands_after_the_wait() -> None:
    edited = {**_invoice(FIRST, 4), "note": "Not filament: the refills, and a hub"}
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES], invoice_get=[None, edited])
    assert _outcomes(host.run()) == [("amended", None)]
    [upsert] = host.args("invoice_upsert")
    assert upsert["fields"] == {"note": "the refills, and a hub"}


def test_a_failed_read_before_the_note_write_leaves_the_amend_and_says_so() -> None:
    lost = _failure("read invoice x failed (HTTP 500)")
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES], invoice_get=[None, lost])
    assert _outcomes(host.run()) == [
        ("amended", "note_kept: ToolFailedError: read invoice x failed (HTTP 500)")
    ]
    assert host.args("invoice_upsert") == []


def test_a_refused_amend_is_recorded_and_the_next_invoice_goes_on() -> None:
    refused = _failure("amend invoice x failed (HTTP 409, invoice_not_reconciled)")
    host = _Host(
        [_invoice(FIRST, 4), _invoice(SECOND, 4)], [GIFT, YES, GIFT, YES], invoice_amend=[refused]
    )
    result = host.run()
    assert [entry["outcome"] for entry in result["invoices"]] == ["refused", "amended"]
    assert "invoice_not_reconciled" in result["invoices"][0]["reason"]
    assert result["invoices"][0]["added"] == []
    assert len(host.args("invoice_amend")) == 2


def test_a_denied_amend_is_recorded() -> None:
    denied = Exception("ToolApprovalDenied: timed out")
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES], invoice_amend=[denied])
    assert _outcomes(host.run()) == [("denied", "ToolApprovalDenied: timed out")]


def test_an_amend_whose_operation_failed_is_refused_with_its_code() -> None:
    running = {"still_running": True, "operation_id": "op-1"}
    failed = {
        "status": "failed",
        "error": {"type": "https://scadbuddy/problems/invoice_personal_shipping", "detail": "no"},
    }
    host = _Host(
        [_invoice(FIRST, 4)],
        [GIFT, YES],
        invoice_amend=[running],
        inventory_operation_get=[{"status": "running"}, failed],
    )
    assert _outcomes(host.run()) == [("refused", "invoice_personal_shipping: no")]


def test_an_amend_with_no_answer_that_landed_is_amended_and_not_sent_again() -> None:
    lost = _failure("invoice_amend may have run: the agent replica sent no heartbeat for 30s")
    landed = _invoice(FIRST, 6)
    host = _Host(
        [_invoice(FIRST, 4)], [GIFT, YES], invoice_amend=[lost], invoice_get=[None, landed]
    )
    result = host.run()
    assert _outcomes(result) == [("amended", None)]
    assert result["invoices"][0]["added"] == [5, 6]
    assert len(host.args("invoice_amend")) == 1


def test_an_amend_with_no_answer_is_unknown_when_other_lines_took_its_positions() -> None:
    lost = _failure("invoice_amend may have run: the agent replica sent no heartbeat for 30s")
    other = _invoice(FIRST, 6)
    for line in other["lines"][4:]:
        line["sku"] = "OTHER-" + str(line["position"])
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES], invoice_amend=[lost], invoice_get=[None, other])
    assert _outcomes(host.run())[0][0] == "unknown"
    assert len(host.args("invoice_amend")) == 1


def test_an_amend_with_no_answer_that_did_not_land_is_unknown() -> None:
    lost = _failure("invoice_amend may have run: the agent replica sent no heartbeat for 30s")
    host = _Host([_invoice(FIRST, 4)], [GIFT, YES], invoice_amend=[lost])
    assert [entry["outcome"] for entry in host.run()["invoices"]] == ["unknown"]
    assert len(host.args("invoice_amend")) == 1


def test_one_invoices_failure_ends_its_part_only() -> None:
    host = _Host(
        [_invoice(FIRST, 4), _invoice(SECOND, 4)],
        [GIFT, YES],
        invoice_get=[_failure("read invoice x failed (HTTP 500)")],
    )
    result = host.run()
    assert [entry["outcome"] for entry in result["invoices"]] == ["failed", "amended"]
    assert result["invoices"][0]["invoice_id"] == FIRST


def _part_proposal() -> dict[str, Any]:
    """The PDF with its gift line a part that proposes no item."""
    proposal = _proposal()
    proposal["lines"][5]["line"]["proposed_item"] = None
    return proposal


def test_a_part_line_is_asked_what_it_is() -> None:
    kinds = {"kinds": [{"id": "kind-hw", "name": "Hardware", "tracking": "lot"}]}
    part = {"line_kind": "stock", "item_kind": "Hardware", "name": "Nozzle"}
    host = _Host(
        [_invoice(FIRST, 5)],
        # The part costs 0, so its worth is asked once it proposes an item.
        [part, {"worth": "15.99"}, YES],
        invoice_proposal=[_part_proposal()],
        inventory_kind_list=[kinds],
    )
    assert _outcomes(host.run()) == [("amended", None)]
    assert host.prompts[0][0] == "Line 6 matches no item: what is it?"
    [amend] = host.args("invoice_amend")
    assert amend["lines"][0]["proposed_item"] == {"kind": "kind-hw", "name": "Nozzle"}
    assert amend["zero_cost"] == [{"position": 6, "offer_value_minor": 1599}]


def test_a_part_line_with_no_part_kind_is_skipped() -> None:
    host = _Host(
        [_invoice(FIRST, 5)],
        invoice_proposal=[_part_proposal()],
        inventory_kind_list=[{"kinds": []}],
    )
    assert _outcomes(host.run()) == [("skipped", "no_item_kind")]
