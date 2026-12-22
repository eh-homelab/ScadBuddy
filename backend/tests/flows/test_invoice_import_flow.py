"""The built-in `invoice-import` flow (#8774): its registration at start, and its script's
steps with the host functions faked, as `test_order_fulfilment_flow.py` fakes the order
flow's. A tool's answer comes in the agent's untrusted-data envelope, and its failure as
the harness hands it to a script, `Exception("ToolFailedError: <text>")`. The amounts are
made up."""

from __future__ import annotations

import asyncio
import copy
import json
import re
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from scadbuddy.auth.component import AUTH
from scadbuddy.flows import builtin
from scadbuddy.flows.builtin import BuiltinFlow, ensure_builtin
from scadbuddy.flows.component import FLOWS
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.repository import FlowHistory
from scadbuddy.flows.states import FlowStates
from scadbuddy.flows.store import FlowStore
from scadbuddy.flows.typecheck import check_script
from scadbuddy.inventory import component
from scadbuddy.inventory.invoice_import_flow import INPUTS_SCHEMA, INVOICE_IMPORT_FLOW, NAME, SCRIPT
from scadbuddy.orders import builtin_flow
from scadbuddy.render.projection import JobProjection
from scadbuddy.rows.component import ROWS

#: The script's own `CLAIM_TRIES`, which lives in the script's text, not the module.
CLAIM_TRIES = int(cast(re.Match[str], re.search(r"^CLAIM_TRIES = (\d+)", SCRIPT, re.M))[1])
FIXTURES = Path(__file__).parent.parent / "fixtures" / "invoice_import"
INVOICE = "5e0a1c2d-0000-4000-8000-0000000000a1"
SUPPLIER = "5e0a1c2d-0000-4000-8000-0000000000b1"
OTHER_SUPPLIER = "5e0a1c2d-0000-4000-8000-0000000000b2"
RUN = "flow-run-1"


def _fixture(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text())


@pytest.fixture
def definitions(tmp_path: Path, jobs: JobProjection) -> FlowDefinitions:
    store = FlowStore(jobs.pool)
    return FlowDefinitions(FlowHistory(tmp_path / "flows"), store, FlowStates(jobs.pool))


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_it_is_registered_once_at_start(definitions: FlowDefinitions) -> None:
    await definitions.start()
    assert await ensure_builtin(definitions, INVOICE_IMPORT_FLOW) is True
    [first] = definitions.history.versions(NAME)
    assert definitions.history.script_at(NAME, first.commit) == SCRIPT
    assert definitions.history.inputs_at(NAME, first.commit) == INPUTS_SCHEMA
    assert first.builtin == NAME
    # A second start registers nothing.
    assert await ensure_builtin(definitions, INVOICE_IMPORT_FLOW) is False
    assert len(definitions.history.versions(NAME)) == 1


async def test_the_order_flow_still_registers_through_ensure_builtin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The order flow's `ensure_builtin_flow` is a thin call of `ensure_builtin` with its
    own flow, its module's `check_script` and its trigger moves."""
    calls: list[tuple[Any, ...]] = []

    async def ensure(definitions: Any, flow: BuiltinFlow, move: Any = None, *, check: Any) -> bool:
        calls.append((definitions, flow, move, check))
        return True

    monkeypatch.setattr(builtin_flow, "ensure_builtin", ensure)
    defs = cast(FlowDefinitions, object())
    assert await builtin_flow.ensure_builtin_flow(defs) is True
    [(given, flow, move, check)] = calls
    assert given is defs and move is None and check is check_script
    assert (flow.name, flow.script, flow.inputs_schema) == (
        builtin_flow.NAME,
        builtin_flow.SCRIPT,
        builtin_flow.INPUTS_SCHEMA,
    )
    assert flow.author == {"kind": "builtin", "name": builtin_flow.NAME}
    assert flow.log is builtin_flow.logger
    # With triggers, the moves are its own.
    moved: list[object] = []

    async def move_triggers(definitions: object, triggers: object) -> int:
        moved.append(triggers)
        return 0

    monkeypatch.setattr(builtin_flow, "move_triggers", move_triggers)
    store = object()
    await builtin_flow.ensure_builtin_flow(defs, cast(Any, store))
    await calls[-1][2]()
    assert moved == [store]


async def test_a_script_that_does_not_type_check_is_never_registered() -> None:
    """`ensure_builtin` writes nothing for a script with a problem, as it never did for the
    order flow."""
    written: list[str] = []

    async def register_new(*args: object, **kwargs: object) -> None:
        written.append("registered")

    history = SimpleNamespace(available=True, versions=lambda name: [])
    defs = cast(FlowDefinitions, SimpleNamespace(history=history, register_new=register_new))
    broken = BuiltinFlow(
        name="broken",
        display_name="Broken",
        description="",
        script="x: int = 'a'",
        inputs_schema={"type": "object", "properties": {}},
        author={"kind": "builtin", "name": "broken"},
    )
    assert await ensure_builtin(defs, broken, check=check_script) is False
    assert written == []
    assert builtin.unread_tool_calls(SCRIPT) == 0


@pytest.mark.parametrize(("switch", "registered"), [(True, True), (False, False)])
async def test_the_inventory_component_registers_it_beside_the_start(
    monkeypatch: pytest.MonkeyPatch, switch: bool, registered: bool
) -> None:
    """The inventory component registers the flow in the background, and only with flows
    (`invoice_import_flow` on: `_build` hands it the definitions)."""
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
        flows="defs" if switch else None,
        builtins=(INVOICE_IMPORT_FLOW,) if switch else (),
        core=SimpleNamespace(aclose=aclose),
    )
    async with component._run(cast(component.InventoryComponent, inventory)):
        await asyncio.sleep(0)
    assert calls == ([NAME] if registered else [])


@pytest.mark.parametrize("switch", [True, False])
def test_build_hands_over_the_flows_only_with_the_setting(
    monkeypatch: pytest.MonkeyPatch, switch: bool
) -> None:
    """Review minor (e): `_build` reads `invoice_import_flow`."""
    monkeypatch.setattr(component, "InventoryCore", lambda **kwargs: "inventory core")
    settings = SimpleNamespace(
        core_crud_url="http://core.invalid",
        temporal_task_queue_inventory="inventory",
        invoice_import_flow=switch,
        invoice_backfill_flow=False,
    )
    core = SimpleNamespace(settings=settings, render=SimpleNamespace(client=None))
    definitions = object()
    parts: dict[object, object] = {
        AUTH: SimpleNamespace(credentials=None),
        ROWS: SimpleNamespace(pool="pool"),
        FLOWS: SimpleNamespace(definitions=definitions),
    }
    built = component._build(cast(Any, core), cast(Any, SimpleNamespace(get=parts.__getitem__)))
    assert built.flows is (definitions if switch else None)
    assert cast(object, built.pool) == "pool"


def _wrapped(tool: str, value: Any) -> str:
    """An answer as the agent hands a flow its tool's text: the untrusted-data envelope,
    the content parsed (`agent/src/safety/untrusted.ts` `wrapUntrustedText`)."""
    return json.dumps({"untrusted_data": {"tool": tool, "source": "ScadBuddy", "content": value}})


def _failure(text: str) -> Exception:
    """A tool's failure as a script sees it (the harness's `_script_outcome`)."""
    return Exception("ToolFailedError: " + text)


class _Host:
    """The script's host functions, faked. ``answers`` answers each prompt in turn; a
    tool's answer is taken from ``replies[name]`` in turn when it is a list (an
    `Exception` raised), else built from the fixtures."""

    def __init__(self, answers: list[dict[str, Any]] | None = None, **replies: Any) -> None:
        self.answers = list(answers or [])
        self.replies = replies
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.prompts: list[tuple[str, dict[str, Any], list[dict[str, Any]] | None]] = []
        #: Each prompt's `people_only`, in the order of `prompts`.
        self.people_only: list[bool] = []
        self.slept: list[float] = []
        self.invoice: dict[str, Any] = {
            "id": INVOICE,
            "supplier_id": SUPPLIER,
            "status": "draft",
            "number": None,
            "minor_exponent": 2,
            "lines": [],
        }

    def names(self) -> list[str]:
        return [name for name, _ in self.calls]

    def args(self, name: str) -> list[dict[str, Any]]:
        return [args for called, args in self.calls if called == name]

    def _next(self, name: str) -> Any:
        given = self.replies.get(name)
        if isinstance(given, list):
            value = given.pop(0)
            if isinstance(value, Exception):
                raise value
            return value
        return given

    async def inputs(self) -> dict[str, Any]:
        return {"invoice_id": INVOICE}

    async def tool(self, name: str, args: dict[str, Any]) -> str:
        self.calls.append((name, copy.deepcopy(args)))
        value = self._next(name)
        if value is None:
            value = self._default(name, args)
        return _wrapped(name, value)

    def _default(self, name: str, args: dict[str, Any]) -> Any:
        if name == "invoice_get":
            return self.invoice
        if name == "invoice_proposal":
            return _fixture("proposal-coloured.json" if args.get("colours") else "proposal.json")
        if name == "invoice_import_claim":
            return {"claimed": True, "run_id": RUN}
        if name == "supplier_list":
            if "supplier_id" in args:
                return {"id": SUPPLIER, "name": "Bambu Lab"}
            return {
                "suppliers": [
                    {"id": SUPPLIER, "name": "Bambu Lab"},
                    {"id": OTHER_SUPPLIER, "name": "Bambu Lab US"},
                ]
            }
        if name == "invoice_upsert":
            return {**self.invoice, "lines": args.get("lines") or []}
        if name == "invoice_candidates":
            return _fixture("candidates.json")
        if name == "invoice_list":
            return {"invoices": []}
        if name == "invoice_confirm":
            lines = self.args("invoice_upsert")[-1]["lines"]
            return {
                **self.invoice,
                "status": "confirmed",
                "lines": [
                    {
                        "position": at,
                        "sku": line["sku"],
                        "variant_id": line["sku"].split("-")[0] + "-" + line["sku"].split("-")[1],
                        "quantity": line["quantity"],
                        "item_id": line.get("item_id") or f"made-{at}",
                    }
                    for at, line in enumerate(lines, 1)
                ],
                "new_type_ids": [],
            }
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
        self.slept.append(seconds)

    def run(self) -> Any:
        names = ("inputs", "tool", "prompt", "sleep")
        scope: dict[str, Any] = {name: getattr(self, name) for name in names}
        exec(SCRIPT.replace("asyncio.run(main())", "RESULT = asyncio.run(main())"), scope)
        return scope["RESULT"]


#: The fixture's prompts in order, answered: the colour of code 35501 (no table entry), the
#: costed spool of line 2 (taken), the $0 gift line's values (the defaults), and the confirm.
COLOUR = {"name": "Avocado Green", "hex": "#6B8E23"}
TAKE = {"s1": True}
GIFT = {"worth": "15.99", "cost_per_kg": "15.99"}


def test_an_unread_proposal_ends_for_the_assistant() -> None:
    """Review focus 1: a scan with no text. Ruling T10-1: the run claims the import before
    it reads the proposal, so the draft's `import_run_id` names a run that ends `assistant`
    too, and the page explains that end after a reload."""
    unread = {"outcome": "unread", "reason": "no_text", "detail": "no page has text", "lines": []}
    host = _Host(invoice_proposal=[unread])
    out = host.run()
    assert out["outcome"] == "assistant" and out["reason"] == "no_text"
    assert out["lines"] == []
    assert host.names() == ["invoice_get", "invoice_import_claim", "invoice_proposal"]


def test_a_refused_proposal_ends_for_the_assistant_with_its_code() -> None:
    missing = _failure("read the proposal of invoice x failed (HTTP 503, colour_table_missing): {}")
    host = _Host(invoice_proposal=[missing])
    out = host.run()
    assert host.names().count("invoice_proposal") == 1
    assert out["outcome"] == "assistant" and out["reason"] == "colour_table_missing"


def test_a_proposal_this_server_does_not_serve_names_its_own_reason() -> None:
    """The final review's M1: until core serves `invoice-proposals`, the tool answers its
    404 with the code `proposal_unserved` (`agent/src/tools/purchasing.ts` `proposalOk`),
    never `proposal_failed`."""
    off = _failure(
        "read the proposal of invoice x failed (HTTP 404, proposal_unserved): this server"
        " does not serve the invoice proposal yet (core area invoice-proposals)"
    )
    out = _Host(invoice_proposal=[off]).run()
    assert out["outcome"] == "assistant" and out["reason"] == "proposal_unserved"


def test_a_read_still_running_falls_back_after_one_proposal() -> None:
    """The final review's M2: the tool's own tries already wait out a slow read, so the
    script asks once and ends `assistant` with `proposal_pending`."""
    pending = _failure("read the proposal of invoice x failed (HTTP 503, proposal_pending): {}")
    host = _Host(invoice_proposal=[pending])
    out = host.run()
    assert host.names().count("invoice_proposal") == 1
    assert out["outcome"] == "assistant" and out["reason"] == "proposal_pending"


def test_a_confirmed_invoice_ends_confirmed_with_no_write() -> None:
    host = _Host()
    host.invoice = {
        **host.invoice,
        "status": "confirmed",
        "lines": [
            {
                "position": 1,
                "sku": "A06-R0-1.75-1000-SPL",
                "variant_id": "A06-R0",
                "quantity": 1,
                "item_id": "i-1",
            }
        ],
    }
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert out["lines"] == [
        {
            "position": 1,
            "sku": "A06-R0-1.75-1000-SPL",
            "variant_id": "A06-R0",
            "refill": False,
            "quantity": 1,
            "item_id": "i-1",
        }
    ]
    assert host.names() == ["invoice_get"]


@pytest.mark.parametrize(
    ("claim", "run_id", "session_id"),
    [
        (
            {"claimed": False, "code": "import_running", "holder": "run", "run_id": "run-2"},
            "run-2",
            None,
        ),
        (
            {
                "claimed": False,
                "code": "import_running",
                "holder": "session",
                "session_id": "ses-1",
            },
            None,
            "ses-1",
        ),
    ],
)
def test_a_live_import_ends_import_running_with_the_holder(
    claim: dict[str, Any], run_id: str | None, session_id: str | None
) -> None:
    """Review focus 3."""
    host = _Host(invoice_import_claim=[claim])
    out = host.run()
    assert out["outcome"] == "import_running"
    assert (out["run_id"], out["session_id"]) == (run_id, session_id)
    assert "invoice_upsert" not in host.names() and "invoice_proposal" not in host.names()


def test_a_session_the_run_cannot_see_ends_import_running_with_no_holder_id() -> None:
    """Ruling T6-1: the claim names only `holder: "session"` for a session the run may not
    see, so the run ends with neither id."""
    host = _Host(
        invoice_import_claim=[{"claimed": False, "code": "import_running", "holder": "session"}]
    )
    out = host.run()
    assert out["outcome"] == "import_running"
    assert out["run_id"] is None and out["session_id"] is None
    assert "invoice_upsert" not in host.names()


def test_a_claim_that_answered_still_running_waits_then_claims_again() -> None:
    """Ruling I11: the claim's PATCH answered 202; the run reads the operation until it
    ends, then claims again."""
    running = {"still_running": True, "operation_id": "op-claim", "run_id": RUN}
    operations = [{"status": "running"}, {"status": "succeeded", "result": {}}]
    unread = {"outcome": "unread", "reason": "no_text", "lines": []}
    host = _Host(
        invoice_import_claim=[running, {"claimed": True, "run_id": RUN}],
        inventory_operation_get=operations,
        # Read after the claim: the run stops at the supplier, which keeps the test short.
        supplier_list=[{"id": SUPPLIER, "name": "Someone else"}],
        invoice_proposal=[_fixture("proposal.json"), unread],
    )
    host.answers = [{"confirm": False}]
    out = host.run()
    assert host.names()[:7] == [
        "invoice_get",
        "invoice_import_claim",
        "inventory_operation_get",
        "inventory_operation_get",
        "invoice_import_claim",
        "invoice_proposal",
        "supplier_list",
    ]
    assert host.args("inventory_operation_get") == [{"operation_id": "op-claim"}] * 2
    assert host.slept == [2]
    assert out["outcome"] == "assistant" and out["reason"] == "supplier_mismatch"


def _changed() -> Exception:
    return _failure(
        f"the import of invoice {INVOICE} changed while it was claimed (HTTP 409,"
        " import_run_changed); call invoice_import_claim again"
    )


def test_a_claim_that_answered_import_run_changed_claims_again() -> None:
    """The holder ended between the claim's write and its re-read: one more claim succeeds."""
    unread = {"outcome": "unread", "reason": "no_text", "lines": []}
    host = _Host(
        invoice_import_claim=[_changed(), {"claimed": True, "run_id": RUN}],
        supplier_list=[{"id": SUPPLIER, "name": "Someone else"}],
        invoice_proposal=[_fixture("proposal.json"), unread],
    )
    host.answers = [{"confirm": False}]
    out = host.run()
    assert host.names().count("invoice_import_claim") == 2
    assert out["outcome"] == "assistant" and out["reason"] == "supplier_mismatch"


def test_claims_that_all_answer_import_run_changed_end_the_run() -> None:
    host = _Host(invoice_import_claim=[_changed() for _ in range(CLAIM_TRIES)])
    with pytest.raises(Exception, match="import_run_changed"):
        host.run()
    assert host.names().count("invoice_import_claim") == CLAIM_TRIES


def test_a_known_number_ends_duplicate_and_writes_no_line() -> None:
    """Review focus 2: the header write is 409 `invoice_exists`; the run finds the invoice
    that has the number and writes no line."""
    proposal = _fixture("proposal.json")
    conflict = _failure(
        f"edit invoice {INVOICE} failed (HTTP 409): "
        + json.dumps(
            {
                "untrusted_data": {
                    "content": "Conflict: the supplier has an invoice with that number"
                }
            }
        )
    )
    listed = {
        "invoices": [
            {"id": INVOICE, "number": None},
            {"id": "inv-old", "number": "bblus0000fixture1"},
        ]
    }
    host = _Host([COLOUR], invoice_upsert=[conflict], invoice_list=[listed])
    out = host.run()
    assert out["outcome"] == "duplicate" and out["existing_invoice_id"] == "inv-old"
    [header] = host.args("invoice_upsert")
    assert "lines" not in header and header["fields"]["number"] == proposal["header"]["number"]
    assert host.args("invoice_list") == [{"supplier_id": SUPPLIER}]


def test_a_202_write_waits_for_its_operation_before_the_candidates_read() -> None:
    running = {"still_running": True, "operation_id": "op-lines"}
    host = _Host(
        [COLOUR, TAKE, GIFT, {"confirm": False}],
        invoice_upsert=[{"id": INVOICE}, running, {"id": INVOICE}],
        inventory_operation_get=[
            {"status": "running"},
            {"status": "running"},
            {"status": "succeeded", "result": {}},
        ],
    )
    out = host.run()
    names = host.names()
    lines_write = next(
        at
        for at, (name, args) in enumerate(host.calls)
        if name == "invoice_upsert" and "lines" in args
    )
    assert names[lines_write + 1 : lines_write + 4] == ["inventory_operation_get"] * 3
    assert names[lines_write + 4] == "invoice_candidates"
    assert host.slept == [2, 4]
    assert out["outcome"] == "left_as_draft"


def test_no_on_the_confirm_task_leaves_a_draft() -> None:
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": False}])
    out = host.run()
    assert out["outcome"] == "left_as_draft" and out["reason"] is None
    assert "invoice_confirm" not in host.names()
    assert [line["variant_id"] for line in out["lines"]][:2] == ["A02-B2", "A00-W1"]


def test_yes_confirms_once_with_the_zero_cost_values() -> None:
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": True}])
    out = host.run()
    assert out["outcome"] == "confirmed"
    [confirm] = host.args("invoice_confirm")
    assert confirm == {
        "invoice_id": INVOICE,
        "zero_cost": [{"position": 6, "offer_value_minor": 1599, "type_cost_per_kg": "15.99"}],
    }
    # The questions: the colour, the costed spool of line 2, the $0 line, the confirm task.
    titles = [title for title, _, _ in host.prompts]
    assert titles == [
        "Which colour is Bambu colour code 35501?",
        "Line 2: take stock you have?",
        "Line 6 cost 0: what is it worth?",
        "Confirm invoice BBLUS0000FIXTURE1",
    ]
    # The $0 line's question defaults to the list price.
    gift = host.prompts[2][1]["properties"]
    assert gift["worth"]["default"] == "15.99" and gift["cost_per_kg"]["default"] == "15.99"
    # The second proposal carries the colour the person gave.
    assert host.args("invoice_proposal")[1]["colours"] == {
        "35501": {"name": "Avocado Green", "rgba": ["#6B8E23"]}
    }
    # The lines written last: line 1 takes its one matched item and adopts its uncosted
    # spool; line 2 adopts its uncosted spool and the costed one the person took, never the
    # spool another invoice's line costed.
    written = host.args("invoice_upsert")[-1]["lines"]
    assert written[0]["item_id"] == "c0ba1700-0000-4000-8000-000000000001"
    assert written[0]["proposed_item"] is None
    assert written[0]["adopt_ids"] == ["c0ba1700-0000-4000-8000-000000000051"]
    assert written[1]["adopt_ids"] == [
        "c0ba1700-0000-4000-8000-000000000052",
        "c0ba1700-0000-4000-8000-000000000053",
    ]
    assert written[5]["proposed_item"]["spool_type"]["colour_name"] == "Avocado Green"
    # The result carries each line's variant and quantity, and the confirm's items.
    assert [(line["variant_id"], line["quantity"]) for line in out["lines"]] == [
        ("A02-B2", 1),
        ("A00-W1", 2),
        ("A06-R0", 1),
        ("A06-Y1", 1),
        ("A00-B1", 3),
        ("G03-G01", 1),
    ]
    assert out["lines"][0]["item_id"] == "c0ba1700-0000-4000-8000-000000000001"
    assert out["lines"][2]["item_id"] == "made-3"


def test_the_header_write_adds_the_tax_on_shipping() -> None:
    """Ruling T4-1: the proposal's shipping 7.49 and shipping_tax 0.49 write 7.98, and its
    tax 6.80 (the lines' 6.31 plus the 0.49) writes 6.31, so the tax on shipping is counted
    once and the header adds up to its total."""
    proposal, coloured = _fixture("proposal.json"), _fixture("proposal-coloured.json")
    for read in (proposal, coloured):
        read["header"].update(
            {"shipping": "7.49", "shipping_tax": "0.49", "tax": "6.80", "total": "111.47"}
        )
    host = _Host(
        invoice_proposal=[proposal, coloured], answers=[COLOUR, TAKE, GIFT, {"confirm": False}]
    )
    host.run()
    header = host.args("invoice_upsert")[0]["fields"]
    assert header["shipping"] == "7.98"
    assert header["tax"] == "6.31" and header["total"] == "111.47"
    line_tax = sum(Decimal(read["line"]["line_tax"]) for read in coloured["lines"])
    assert Decimal(header["tax"]) == line_tax
    parts = sum(Decimal(header[key]) for key in ("subtotal", "shipping", "tax"))
    assert parts == Decimal(header["total"])


def test_a_refused_confirm_leaves_a_draft_with_the_reason() -> None:
    """Ruling D4: the grant admits one confirm, so a refused one is never sent again."""
    refusal = _failure(
        f"confirm invoice {INVOICE} failed (HTTP 409): "
        + json.dumps({"untrusted_data": {"content": "Conflict: line 6 cost 0"}})
    )
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": True}], invoice_confirm=[refusal])
    out = host.run()
    assert out["outcome"] == "left_as_draft"
    assert "failed (HTTP 409)" in out["reason"] and "line 6 cost 0" in out["reason"]
    assert len(host.args("invoice_confirm")) == 1


def test_a_confirm_whose_operation_failed_leaves_a_draft_with_its_code() -> None:
    running = {"still_running": True, "operation_id": "op-confirm"}
    failed = {
        "status": "failed",
        "error": {
            "type": "https://scadbuddy.dev/problems/inventory/zero_cost_line_needs_value",
            "status": 409,
            "title": "Conflict",
            "detail": "line 6 costs 0",
        },
    }
    host = _Host(
        [COLOUR, TAKE, GIFT, {"confirm": True}],
        invoice_confirm=[running],
        inventory_operation_get=[failed],
    )
    out = host.run()
    assert out["outcome"] == "left_as_draft"
    assert out["reason"] == "zero_cost_line_needs_value: line 6 costs 0"
    assert len(host.args("invoice_confirm")) == 1


def test_an_unknown_colour_asks_then_proposes_again() -> None:
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": False}])
    host.run()
    title, schema, context = host.prompts[0]
    assert title == "Which colour is Bambu colour code 35501?"
    assert schema["properties"]["name"]["default"] == "Avocado Green"
    assert context is not None and "35501" in context[0]["text"]
    assert host.names()[:4] == [
        "invoice_get",
        "invoice_import_claim",
        "invoice_proposal",
        "supplier_list",
    ]
    proposals = host.args("invoice_proposal")
    assert proposals[0] == {"invoice_id": INVOICE}
    assert proposals[1]["colours"]["35501"] == {"name": "Avocado Green", "rgba": ["#6B8E23"]}
    # The first write comes after the second proposal.
    assert (
        host.names().index("invoice_upsert")
        > [at for at, n in enumerate(host.names()) if n == "invoice_proposal"][1]
    )


def test_a_supplier_mismatch_asks_before_any_write() -> None:
    host = _Host(
        [{"confirm": True}, COLOUR, TAKE, GIFT, {"confirm": False}],
        supplier_list=[{"id": SUPPLIER, "name": "Bambu Lab US"}],
    )
    host.replies["supplier_list"].append(
        {
            "suppliers": [
                {"id": OTHER_SUPPLIER, "name": "Bambu Lab US"},
                {"id": "s-bambu", "name": "bambu lab"},
            ]
        }
    )
    host.run()
    assert host.prompts[0][0].startswith(
        "The PDF is from Bambu Lab, and the draft's supplier is Bambu Lab US."
    )
    first_write = host.names().index("invoice_upsert")
    assert first_write > host.names().index("supplier_list")
    assert host.args("invoice_upsert")[0]["fields"]["supplier_id"] == "s-bambu"


def test_two_matched_items_are_asked_by_their_names() -> None:
    candidates = _fixture("candidates.json")
    candidates["candidates"][2]["items"] = [
        {"item_id": "i-a", "offer_id": None, "by": "colour"},
        {"item_id": "i-b", "offer_id": None, "by": "name"},
    ]
    # An uncosted unit of each: the line takes only the picked item's (review Important 1).
    unit = {"lot_id": None, "spool_id": None, "costed": False, "archived": False}
    candidates["candidates"][2]["adopt"] = [
        {**unit, "unit_id": "u-a", "item_id": "i-a", "invoice_line_id": None},
        {**unit, "unit_id": "u-b", "item_id": "i-b", "invoice_line_id": None},
    ]
    items = [
        {"item": {"id": "i-a", "name": "Candy Red"}},
        {"item": {"id": "i-b", "name": "Candy Red Silk"}},
    ]
    host = _Host(
        [COLOUR, TAKE, {"item": "Candy Red Silk"}, GIFT, {"confirm": False}],
        invoice_candidates=[candidates],
        inventory_item_get=items,
    )
    host.run()
    title, schema, _ = host.prompts[2]
    assert title == "Line 3: which item is it?"
    assert schema["properties"]["item"]["enum"] == ["Candy Red", "Candy Red Silk", "New type"]
    assert [args["item_id"] for args in host.args("inventory_item_get")] == ["i-a", "i-b"]
    written = host.args("invoice_upsert")[-1]["lines"][2]
    assert written["item_id"] == "i-b" and written["proposed_item"] is None
    assert written["adopt_ids"] == ["u-b"]


def test_one_spool_types_zero_cost_lines_share_one_cost_per_kg() -> None:
    """Review minor (c): line 4 is a second $0 line of line 6's spool type; the cost per kg
    is asked on the first and sent for both."""
    coloured = _fixture("proposal-coloured.json")
    gift = coloured["lines"][5]["line"]
    coloured["lines"][3]["line"].update(
        line_subtotal="0.00", line_tax="0.00", proposed_item=copy.deepcopy(gift["proposed_item"])
    )
    host = _Host(
        [
            COLOUR,
            TAKE,
            {"worth": "9.74", "cost_per_kg": "18.00"},
            {"worth": "15.99"},
            {"confirm": True},
        ],
        invoice_proposal=[_fixture("proposal.json"), coloured],
    )
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert set(host.prompts[2][1]["properties"]) == {"worth", "cost_per_kg"}
    assert set(host.prompts[3][1]["properties"]) == {"worth"}
    [confirm] = host.args("invoice_confirm")
    assert confirm["zero_cost"] == [
        {"position": 4, "offer_value_minor": 974, "type_cost_per_kg": "18.00"},
        {"position": 6, "offer_value_minor": 1599, "type_cost_per_kg": "18.00"},
    ]


def test_a_part_line_with_no_part_kind_ends_for_the_assistant() -> None:
    """Review minor (d): a part needs an item kind to be stock or an asset. With none, the
    run asks nothing about its lines, writes no decision and ends for the assistant."""
    coloured = _fixture("proposal-coloured.json")
    coloured["lines"][2]["line"]["proposed_item"] = None
    filament = {"id": "k-f", "name": "Filament", "tracking": "filament", "archived_at": None}
    host = _Host(
        [COLOUR],
        invoice_proposal=[_fixture("proposal.json"), coloured],
        inventory_kind_list=[{"kinds": [filament]}],
    )
    out = host.run()
    assert out["outcome"] == "assistant" and out["reason"] == "no_item_kind"
    assert len(host.prompts) == 1
    # The header and the proposed lines only: no decided lines, no confirm.
    assert len(host.args("invoice_upsert")) == 2
    assert "invoice_confirm" not in host.names()


def test_each_question_that_moves_money_or_adopts_stock_is_for_people_only() -> None:
    """Final review I2: the confirm task is the grant's human gate (Ruling R14), so neither
    it nor a question that sets money, adoption or the supplier may be answered by an
    assistant that `flow_answerers` admits. Only a colour's name and hex may be."""
    mismatch = _Host(
        [{"confirm": True}, COLOUR, TAKE, GIFT, {"confirm": True}],
        supplier_list=[{"id": SUPPLIER, "name": "Bambu Lab US"}],
    )
    mismatch.replies["supplier_list"].append({"suppliers": [{"id": "s-b", "name": "Bambu Lab"}]})
    candidates = _fixture("candidates.json")
    candidates["candidates"][2]["items"] = [
        {"item_id": "i-a", "offer_id": None, "by": "colour"},
        {"item_id": "i-b", "offer_id": None, "by": "name"},
    ]
    items = [{"item": {"id": "i-a", "name": "Red"}}, {"item": {"id": "i-b", "name": "Red Silk"}}]
    picked = _Host(
        [COLOUR, TAKE, {"item": "Red"}, GIFT, {"confirm": True}],
        invoice_candidates=[candidates],
        inventory_item_get=items,
    )
    coloured = _fixture("proposal-coloured.json")
    coloured["lines"][2]["line"]["proposed_item"] = None
    hardware = {"id": "k-h", "name": "Hardware", "tracking": "lot", "archived_at": None}
    part = _Host(
        [COLOUR, TAKE, {"line_kind": "expense", "name": "Nozzle"}, GIFT, {"confirm": True}],
        invoice_proposal=[_fixture("proposal.json"), coloured],
        inventory_kind_list=[{"kinds": [hardware]}],
    )
    asked: list[tuple[str, bool]] = []
    for host in (mismatch, picked, part):
        assert host.run()["outcome"] == "confirmed"
        pairs = zip(host.prompts, host.people_only, strict=True)
        asked += [(title, only) for (title, _, _), only in pairs]
    kinds = {
        "The PDF is from",
        "Line 2: take stock you have?",
        "Line 3: which item is it?",
        "Line 3 matches no item",
        "Line 6 cost 0",
        "Confirm invoice",
        "Which colour is",
    }
    assert {kind for kind in kinds if any(title.startswith(kind) for title, _ in asked)} == kinds
    for title, only in asked:
        assert only is (not title.startswith("Which colour is")), title


def _confirmed_invoice(host: _Host) -> dict[str, Any]:
    stored = [
        {
            "position": 1,
            "sku": "A02-B2-1.75-1000-SPL",
            "variant_id": "A02-B2",
            "quantity": 1,
            "item_id": "i-1",
        }
    ]
    return {**host.invoice, "status": "confirmed", "lines": stored}


def test_a_confirm_with_no_answer_that_landed_ends_confirmed() -> None:
    """Review minor (f): a failure with no HTTP status may hide a confirm that landed; the
    run reads the invoice again and never confirms twice."""
    lost = _failure(f"confirm invoice {INVOICE} failed: the agent did not answer in time")
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": True}], invoice_confirm=[lost])
    host.replies["invoice_get"] = [host.invoice, _confirmed_invoice(host)]
    out = host.run()
    assert out["outcome"] == "confirmed" and out["reason"] is None
    assert out["lines"][0]["item_id"] == "i-1"
    assert host.names().count("invoice_get") == 2
    assert len(host.args("invoice_confirm")) == 1


def test_a_confirm_with_no_answer_that_did_not_land_leaves_a_draft() -> None:
    lost = _failure(f"confirm invoice {INVOICE} failed: the agent did not answer in time")
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": True}], invoice_confirm=[lost])
    host.replies["invoice_get"] = [host.invoice, host.invoice]
    out = host.run()
    assert out["outcome"] == "left_as_draft"
    assert "did not answer" in out["reason"]
    assert host.names().count("invoice_get") == 2
    assert len(host.args("invoice_confirm")) == 1


def test_a_confirm_with_no_answer_whose_read_fails_leaves_a_draft() -> None:
    """The final review's Task 7 follow-up: the read after a confirm with no answer fails
    too; the run ends `left_as_draft` with the confirm's failure, never an error."""
    lost = _failure(f"confirm invoice {INVOICE} failed: the agent did not answer in time")
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": True}], invoice_confirm=[lost])
    host.replies["invoice_get"] = [host.invoice, _failure("read invoice failed: no answer")]
    out = host.run()
    assert out["outcome"] == "left_as_draft"
    assert "did not answer" in out["reason"]
    assert host.names().count("invoice_get") == 2
    assert len(host.args("invoice_confirm")) == 1


def test_a_supplier_mismatch_answered_no_ends_for_the_assistant() -> None:
    host = _Host([{"confirm": False}], supplier_list=[{"id": SUPPLIER, "name": "Bambu Lab US"}])
    out = host.run()
    assert out["outcome"] == "assistant" and out["reason"] == "supplier_mismatch"
    assert "invoice_upsert" not in host.names()


# Receive mode (#8778). The draft is `receive_draft.json` (line 1 a spool and line 2 a refill
# of one variant, line 3 another variant, line 4 a part, line 5 an expense) and the scan's
# reads are `receive_scan.json`'s: line 1 is chosen at the tap once, two reads are on lines 1
# and 2 with no choice, line 3 has a new tag and an uncosted held spool's, one variant is on
# no line, and one spool came on an invoice line before.
PHONE = {
    "id": "5e0a1c2d-0000-4000-8000-0000000000aa",
    "name": "Phone",
    "callable": True,
    "capabilities": ["nfc.read", "code.scan"],
}
SCAN = "5e0a1c2d-0000-4000-8000-0000000000d1"
HELD = "5e0a1c2d-0000-4000-8000-000000000201"
NO_LINE: dict[str, Any] = {"line": "Leave them out"}
ONE_REFILL: dict[str, Any] = {"refills": 1}
GO_ON: dict[str, Any] = {"next": "Go on"}
CAME_ALL: dict[str, Any] = {"came": 1, "back": 0}
YES: dict[str, Any] = {"confirm": True}
#: The receive questions of the fixtures in order: the variant on no line, the refill count,
#: "Scan again" (line 3 has 2 of 3), how many came of line 3 and of line 4, the confirm task.
ANSWERS: list[dict[str, Any]] = [NO_LINE, ONE_REFILL, GO_ON, CAME_ALL, CAME_ALL, YES]


class _Receive(_Host):
    """The host of a run with `receive` on; the tools of the receive steps answer from the
    fixtures, and a confirm makes a spool per received unit of a filament line."""

    def __init__(self, answers: list[dict[str, Any]] | None = None, **replies: Any) -> None:
        replies.setdefault("invoice_candidates", [{"candidates": []}])
        super().__init__(answers, **replies)
        self.invoice = _fixture("receive_draft.json")
        self.confirmed: dict[str, Any] | None = None

    async def inputs(self) -> dict[str, Any]:
        return {"invoice_id": INVOICE, "receive": True}

    def _default(self, name: str, args: dict[str, Any]) -> Any:
        if name == "invoice_get":
            return self.confirmed or self.invoice
        if name == "device_list":
            return {"devices": [PHONE]}
        if name == "receive_scan_start":
            return {"scan_id": SCAN, "call_id": "c-1", "mode": "draft", "expected": 6}
        if name == "receive_scan_get":
            return _fixture("receive_scan.json")
        if name == "filament_spool_bind_tag":
            return {"spool_id": args["spool_id"]}
        if name == "invoice_confirm":
            self.confirmed = self._confirmed()
            return self.confirmed
        if name == "invoice_receive_owed":
            line = next(line for line in self.invoice["lines"] if line["id"] == args["line_id"])
            made = [{"kind": "unit", "id": "u-owed", "spool_id": "s-owed-" + args["line_id"][-2:]}]
            return {**line, "made": made}
        return super()._default(name, args)

    def _confirmed(self) -> dict[str, Any]:
        written = self.args("invoice_upsert")[-1]["lines"]
        lines = []
        for at, line in enumerate(written, 1):
            adopted = list(line.get("adopt_ids") or [])
            units = int(line.get("received_units") or line["quantity"])
            filament = str(line.get("sku") or "").startswith("A0")
            made = [
                {"kind": "unit", "id": f"u-{at}-a{n}", "spool_id": s} for n, s in enumerate(adopted)
            ]
            made += [
                {
                    "kind": "unit",
                    "id": f"u-{at}-{n}",
                    "spool_id": f"s-{at}-{n}" if filament else None,
                }
                for n in range(units - len(adopted))
            ]
            lines.append({**line, "position": at, "variant_id": None, "made": made})
        return {**self.invoice, "status": "confirmed", "lines": lines, "new_type_ids": []}


def _view(state: str = "ended", reads: list[Any] | None = None, error: str | None = None) -> Any:
    view = _fixture("receive_scan.json")
    view["scan"].update(state=state, call_error=error)
    if reads is not None:
        view["reads"] = reads
    return view


def test_receive_mode_on_a_draft_with_lines_keeps_them() -> None:
    """Ruling 17: no proposal, no supplier read and no header write; the lines write is the
    draft's lines with what came."""
    host = _Receive(list(ANSWERS))
    out = host.run()
    assert out["outcome"] == "confirmed"
    names = host.names()
    assert "invoice_proposal" not in names and "supplier_list" not in names
    [write] = host.args("invoice_upsert")
    assert "fields" not in write
    written = write["lines"]
    assert [line["description"] for line in written] == [
        line["description"] for line in _fixture("receive_draft.json")["lines"]
    ]
    assert [(line["received_units"], line["owed_units"]) for line in written[:4]] == [
        ("2", "0"),
        ("1", "0"),
        ("3", "0"),
        ("1", "0"),
    ]
    assert written[2]["adopt_ids"] == [HELD]
    assert "position" not in written[0] and "variant_id" not in written[0]
    # The expense line is written as it was.
    assert written[4]["received_units"] is None
    assert out["scan"] == {"matched": 5, "expected": 6}
    assert out["owed"] == []


def test_receive_mode_asks_nothing_of_a_personal_line() -> None:
    """#9290: a personal line receives nothing, as an expense line: no "how many came"
    question, and it is written as it was."""
    host = _Receive(list(ANSWERS))
    lines = copy.deepcopy(host.invoice["lines"])
    lines[4]["kind"] = "personal"
    host.invoice = {**host.invoice, "lines": lines}
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert not any(title.startswith("Line 5") for title, _, _ in host.prompts)
    written = host.args("invoice_upsert")[-1]["lines"]
    assert (written[4]["kind"], written[4]["received_units"]) == ("personal", None)


def test_receive_mode_on_an_empty_draft_fills_it_from_the_pdf_first() -> None:
    """A draft with no line takes the import's path to its lines, then the scan."""
    host = _Receive(
        [
            COLOUR,
            {"next": "Go on without the scan"},
            *[CAME_ALL] * 4,
            {"came": 3, "back": 0},
            CAME_ALL,
            GIFT,
            YES,
        ],
        receive_scan_get=[_view(reads=[])],
    )
    host.invoice = {**host.invoice, "line_count": 0, "lines": [], "number": None}
    out = host.run()
    assert out["outcome"] == "confirmed"
    names = host.names()
    assert names.index("invoice_proposal") < names.index("device_list")
    header, proposed, decided = host.args("invoice_upsert")
    assert "fields" in header and len(proposed["lines"]) == len(decided["lines"]) == 6
    # The second line bills 2 refills and one came: the walk's answer is what was written.
    assert decided["lines"][1]["received_units"] == "1"
    assert host.prompts[-1][0] == "Confirm invoice BBLUS0000FIXTURE1"


def test_a_start_that_finds_its_scan_open_waits_on_that_scan() -> None:
    """Ruling T4-7: a retried start is 409 `scan_open` with the open scan's id."""
    other = "5e0a1c2d-0000-4000-8000-0000000000d2"
    open_scan = _failure(
        f"start a receive scan of invoice {INVOICE} failed (HTTP 409, scan_open). The invoice"
        f" has a scan open: read it with receive_scan_get, with the scan id named below. The"
        f" open scan is {other}."
    )
    host = _Receive(list(ANSWERS), receive_scan_start=[open_scan])
    assert host.run()["outcome"] == "confirmed"
    assert host.args("receive_scan_get") == [{"scan_id": other, "wait_s": 100}]


def test_another_runs_scan_ends_the_run_with_scan_held() -> None:
    """Ruling T7-7: core refuses a start while another run's scan is open (`scan_held`, no
    scan id); the run ends with that reason and receives nothing."""
    held = _failure(
        f"start a receive scan of invoice {INVOICE} failed (HTTP 409, scan_held). Another scan"
        " is open on this invoice: wait for it to end, or ask the person to stop it, then"
        " start again."
    )
    owed = _owed_host([], [], receive_scan_start=[held])
    out = owed.run()
    assert out["outcome"] == "confirmed" and out["reason"] == "scan_held"
    assert "receive_scan_get" not in owed.names()
    assert "invoice_receive_owed" not in owed.names()
    assert owed.prompts == []
    draft = _Receive([], receive_scan_start=[held])
    out = draft.run()
    assert out["outcome"] == "left_as_draft" and out["reason"] == "scan_held"
    assert "invoice_upsert" not in draft.names()


def test_one_callable_device_is_used_with_no_question() -> None:
    behind = {**PHONE, "id": "5e0a1c2d-0000-4000-8000-0000000000ab", "callable": False}
    camera = {**PHONE, "id": "5e0a1c2d-0000-4000-8000-0000000000ac", "capabilities": ["code.scan"]}
    host = _Receive(list(ANSWERS), device_list=[{"devices": [behind, camera, PHONE]}])
    host.run()
    assert host.args("receive_scan_start") == [{"invoice_id": INVOICE, "device_id": PHONE["id"]}]
    assert not [title for title, _, _ in host.prompts if "phone" in title.lower()]


def test_no_callable_device_asks_then_lists_again() -> None:
    """Ruling 18: "Open the ScadBuddy app", then the list again; after DEVICE_TRIES the run
    leaves the draft."""
    host = _Receive([YES, *ANSWERS], device_list=[{"devices": []}, {"devices": [PHONE]}])
    assert host.run()["outcome"] == "confirmed"
    assert host.prompts[0][0] == "Open the ScadBuddy app on your phone"
    assert host.people_only[0] is False
    assert host.names().count("device_list") == 2
    none = _Receive([YES] * 3, device_list=[{"devices": []}] * 4)
    out = none.run()
    assert out["outcome"] == "left_as_draft" and out["reason"] == "no_device"
    assert none.names().count("device_list") == 4
    assert "receive_scan_start" not in none.names() and "invoice_upsert" not in none.names()


def test_the_scan_waits_with_receive_scan_get_until_it_ends() -> None:
    host = _Receive(list(ANSWERS), receive_scan_get=[_view("scanning"), _view("scanning"), _view()])
    host.run()
    assert host.args("receive_scan_get") == [{"scan_id": SCAN, "wait_s": 100}] * 3


def test_an_empty_scan_asks_before_the_walk() -> None:
    """Review Focus 3: the run never goes on silently."""
    host = _Receive([{"next": "Scan again"}, *ANSWERS], receive_scan_get=[_view(reads=[]), _view()])
    assert host.run()["outcome"] == "confirmed"
    title, schema, _ = host.prompts[0]
    assert title == "The scan read no tag of this invoice."
    assert schema["properties"]["next"]["enum"] == ["Scan again", "Go on without the scan", "Stop"]
    assert len(host.args("receive_scan_start")) == 2
    stop = _Receive([{"next": "Stop"}], receive_scan_get=[_view(reads=[])])
    out = stop.run()
    assert out["outcome"] == "left_as_draft" and out["reason"] == "scan_stopped"
    assert "invoice_upsert" not in stop.names()
    # Go on without the scan: each line is walked.
    walked = _Receive(
        [{"next": "Go on without the scan"}, CAME_ALL, CAME_ALL, CAME_ALL, CAME_ALL, YES],
        receive_scan_get=[_view(state="failed", reads=[])],
    )
    assert walked.run()["outcome"] == "confirmed"
    assert [title for title, _, _ in walked.prompts[1:5]] == [
        f"Line {n}: how many came?" for n in (1, 2, 3, 4)
    ]


def test_an_old_app_says_update_the_app() -> None:
    """Ruling 16: an app that predates the stream answers `bad_args`."""
    failed = _view(state="failed", reads=[], error="bad_args: nfc.read takes no args")
    host = _Receive([{"next": "Stop"}], receive_scan_get=[failed])
    host.run()
    title, _, context = host.prompts[0]
    assert title == "The scan failed. Update the ScadBuddy app on the phone."
    assert context is not None and "bad_args" in context[0]["text"]
    # A refused start is a failed scan too, named by its code.
    offline = _failure("start a receive scan failed (HTTP 409, offline). The phone is not online")
    refused = _Receive([{"next": "Stop"}], receive_scan_start=[offline])
    refused.run()
    assert refused.prompts[0][0] == "The scan failed. Open the ScadBuddy app on the phone."
    assert "offline" in (refused.prompts[0][2] or [{}])[0]["text"]


def test_a_rescan_refused_offline_finds_the_phone_again() -> None:
    offline = _failure("start a receive scan failed (HTTP 409, offline). The phone is not online")
    host = _Receive([{"next": "Scan again"}, *ANSWERS], receive_scan_start=[offline, None])
    assert host.run()["outcome"] == "confirmed"
    assert host.names().count("device_list") == 2
    assert len(host.args("receive_scan_start")) == 2


def test_the_scan_waits_at_most_scan_waits_times_then_asks() -> None:
    """A scan still open after SCAN_WAITS waits is asked about, not taken as ended."""
    host = _Receive([{"next": "Stop"}], receive_scan_get=[_view("scanning")] * 20)
    out = host.run()
    assert len(host.args("receive_scan_get")) == 20
    assert host.prompts[0][0] == "The scan did not end."
    assert out["outcome"] == "left_as_draft" and out["reason"] == "scan_stopped"


def test_the_last_scan_offers_no_scan_again() -> None:
    """Ruling T5-10: after SCAN_TRIES scans the empty-scan question offers no scan again."""
    again = {"next": "Scan again"}
    host = _Receive([again] * 4 + [{"next": "Stop"}], receive_scan_get=[_view(reads=[])] * 5)
    out = host.run()
    assert len(host.args("receive_scan_start")) == 5
    enums = [schema["properties"]["next"]["enum"] for _, schema, _ in host.prompts]
    assert enums[3] == ["Scan again", "Go on without the scan", "Stop"]
    assert enums[4] == ["Go on without the scan", "Stop"]
    assert out["outcome"] == "left_as_draft" and out["reason"] == "scan_stopped"


def test_scan_again_on_the_walk_scans_and_assigns_every_read_again() -> None:
    """Ruling T5-10: "Scan again" on the walk's question starts a new scan, and the run
    assigns the invoice's reads from the start; line 3 is full on the second scan."""
    second = _view()
    more = {
        **second["reads"][3],
        "id": "e-more",
        "seq": 8,
        "tray_uid": "AA00000000000000000000000000000D",
        "tag_uid": "A000000D",
    }
    second["reads"].append(more)
    scan_again = {"next": "Scan again"}
    host = _Receive(
        [NO_LINE, ONE_REFILL, scan_again, NO_LINE, ONE_REFILL, CAME_ALL, YES],
        receive_scan_get=[_view(), second],
    )
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert len(host.args("receive_scan_start")) == 2
    titles = [title for title, _, _ in host.prompts]
    assert titles.count("Some lines have fewer tags read than they expect") == 1
    assert "Line 3: how many came?" not in titles
    written = host.args("invoice_upsert")[0]["lines"]
    assert written[2]["received_units"] == "3" and written[2]["adopt_ids"] == [HELD]


def test_every_receive_question_but_the_device_one_is_people_only() -> None:
    held = _fixture("receive_scan.json")
    held["reads"][4]["holder"]["costed"] = True
    over = {**held["reads"][0], "id": "e-over", "tray_uid": "AA00000000000000000000000000000C"}
    held["reads"].append(over)
    draft = _fixture("receive_draft.json")
    draft["lines"][3]["item_id"] = None
    two = {**PHONE, "id": "5e0a1c2d-0000-4000-8000-0000000000ab", "name": "Tablet"}
    host = _Receive(
        [
            YES,
            {"next": "Phone"},
            {"next": "Scan again"},
            NO_LINE,
            ONE_REFILL,
            {"take": False},
            {"take": True},
            GO_ON,
            CAME_ALL,
            {"code": "T-4"},
            CAME_ALL,
            YES,
        ],
        device_list=[{"devices": []}, {"devices": [PHONE, two]}],
        receive_scan_get=[_view(reads=[]), held],
        filament_code_resolve=[{"kind": "spool_type", "id": "t-4", "item_id": "i-4"}],
    )
    host.invoice = draft
    out = host.run()
    assert out["outcome"] == "confirmed"
    titles = [title for title, _, _ in host.prompts]
    assert titles == [
        "Open the ScadBuddy app on your phone",
        "Which phone scans the box?",
        "The scan read no tag of this invoice.",
        "1 tag(s) of variant A09-Z09 match no line",
        "2 tag(s) of variant A00-W01: how many are refills?",
        "Line 1: 1 more tag(s) than it can take",
        "Line 3: take a spool you have?",
        "Some lines have fewer tags read than they expect",
        "Line 3: how many came?",
        "Line 4 has no item: scan its label code",
        "Line 4: how many came?",
        "Confirm invoice BBLUS0000FIXTURE3",
    ]
    assert host.people_only == [title != "Open the ScadBuddy app on your phone" for title in titles]
    assert host.args("invoice_upsert")[0]["lines"][3]["item_id"] == "i-4"


def test_one_confirm_then_one_bind_per_new_tag() -> None:
    """Ruling D8: each new tag goes on a spool its line made; an adopted spool keeps its tag."""
    host = _Receive(list(ANSWERS))
    out = host.run()
    assert len(host.args("invoice_confirm")) == 1
    binds = host.args("filament_spool_bind_tag")
    assert binds == [
        {
            "spool_id": "s-1-0",
            "tray_uuid": "AA000000000000000000000000000001",
            "kind": "bambu_mifare",
            "tag_uid": "A0000001",
        },
        {
            "spool_id": "s-1-1",
            "tray_uuid": "AA000000000000000000000000000003",
            "kind": "bambu_mifare",
            "tag_uid": "A0000003",
        },
        {
            "spool_id": "s-2-0",
            "tray_uuid": "AA000000000000000000000000000002",
            "kind": "bambu_mifare",
            "tag_uid": "A0000002",
        },
        {
            "spool_id": "s-3-0",
            "tray_uuid": "AA000000000000000000000000000004",
            "kind": "bambu_mifare",
            "tag_uid": "A0000004",
        },
    ]
    assert host.names().index("invoice_confirm") < host.names().index("filament_spool_bind_tag")
    assert [entry["spool_id"] for entry in out["bound"]] == ["s-1-0", "s-1-1", "s-2-0", "s-3-0"]
    assert out["unbound"] == []
    # Line 3's third spool came with no tag read: its label marks it.
    assert out["label_spool_ids"] == ["s-3-1"]
    # The confirm task names the tags left out.
    text = host.prompts[-1][2][0]["text"]  # type: ignore[index]
    assert (
        "Left out: tag AA000000 (its spool came on an invoice line before); tag AA000000 (it is"
        " on no line)." in text
    )


def test_a_failed_bind_is_listed_and_the_confirm_is_not_sent_again() -> None:
    """Review Focus 4: a bind is tried twice, then listed; the confirm is sent once."""
    refused = _failure("put a tag on spool s-1-0 failed (HTTP 409): {}")
    host = _Receive(list(ANSWERS), filament_spool_bind_tag=[refused, refused, None, None, None])
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert len(host.args("invoice_confirm")) == 1
    assert len(host.args("filament_spool_bind_tag")) == 5
    [unbound] = out["unbound"]
    assert unbound["spool_id"] == "s-1-0"
    assert unbound["tray_uuid"] == "AA000000000000000000000000000001"
    assert "HTTP 409" in unbound["reason"]
    assert len(out["bound"]) == 3


def test_nothing_came_and_nothing_owed_leaves_the_draft() -> None:
    nothing = {"came": 0, "back": 0}
    host = _Receive([NO_LINE, ONE_REFILL, GO_ON, CAME_ALL, nothing])
    out = host.run()
    assert out["outcome"] == "left_as_draft" and out["reason"] == "line_not_received:4"
    assert "invoice_upsert" not in host.names() and "invoice_confirm" not in host.names()


def test_owed_mode_receives_each_line_and_binds() -> None:
    """Step 9: a confirmed invoice that owes units takes no claim; each line with units that
    came is received at its unit cost, and its new tag goes on the spool the receive made."""
    owed = _fixture("receive_owed.json")
    read = {**_fixture("receive_scan.json")["reads"][1], "lines": [1], "choice": None}
    final = copy.deepcopy(owed)
    final["lines"][0]["owed_units"] = "1"
    final["lines"][1]["owed_units"] = "0"
    host = _Receive(
        [GO_ON, {"came": 0, "back": 1}, CAME_ALL, YES],
        receive_scan_get=[_view(reads=[read])],
        invoice_get=[owed, final],
    )
    host.invoice = owed
    out = host.run()
    assert out["outcome"] == "received"
    assert "invoice_import_claim" not in host.names() and "invoice_confirm" not in host.names()
    assert host.args("invoice_receive_owed") == [
        {"invoice_id": INVOICE, "line_id": owed["lines"][0]["id"], "units": "1"},
        {"invoice_id": INVOICE, "line_id": owed["lines"][1]["id"], "units": "1"},
    ]
    assert host.args("filament_spool_bind_tag") == [
        {
            "spool_id": "s-owed-c1",
            "tray_uuid": read["tray_uid"],
            "kind": "bambu_mifare",
            "tag_uid": read["tag_uid"],
        }
    ]
    assert host.prompts[-1][0] == "Receive the owed units of invoice BBLUS0000FIXTURE4"
    assert host.people_only == [True] * 4
    assert out["owed"] == [{"position": 1, "owed_units": "1"}]


def _owed_host(answers: list[dict[str, Any]], reads: list[Any], **replies: Any) -> _Receive:
    owed = _fixture("receive_owed.json")
    replies.setdefault("receive_scan_get", [_view(reads=reads)])
    host = _Receive(answers, **replies)
    host.invoice = owed
    return host


def _new_read() -> dict[str, Any]:
    """A tag of line 1 read in the scan, after its `created_at`."""
    read: dict[str, Any] = {**_fixture("receive_scan.json")["reads"][1], "lines": [1]}
    return read


def test_owed_mode_goes_on_past_a_line_where_nothing_came() -> None:
    """Ruling T5-16: nothing came of line 2 (the default answer), so it receives nothing,
    and line 1 is still received; the question asks no `back`."""
    host = _owed_host([GO_ON, {"came": 0}, {"came": 0}, YES], [_new_read()])
    out = host.run()
    assert out["outcome"] == "received"
    owed = _fixture("receive_owed.json")
    assert host.args("invoice_receive_owed") == [
        {"invoice_id": INVOICE, "line_id": owed["lines"][0]["id"], "units": "1"}
    ]
    came = [schema for title, schema, _ in host.prompts if title.endswith("how many came?")]
    assert [list(schema["properties"]) for schema in came] == [["came"], ["came"]]


def test_an_owed_scan_counts_no_read_of_an_earlier_delivery() -> None:
    """Ruling T5-15: reads before the scan's `created_at` are an earlier delivery's: one whose
    bind failed is not counted again, and one received before is not listed as left out."""
    unbound = {
        **_new_read(),
        "id": "e-old",
        "at": "2026-12-05T09:00:00Z",
        "tray_uid": "AA0000000000000000000000000000E1",
        "tag_uid": "A00000E1",
    }
    received = {**_fixture("receive_scan.json")["reads"][6], "at": "2026-12-05T09:00:01Z"}
    host = _owed_host([GO_ON, {"came": 0}, {"came": 0}, YES], [unbound, received, _new_read()])
    out = host.run()
    assert out["outcome"] == "received"
    assert [args["units"] for args in host.args("invoice_receive_owed")] == ["1"]
    assert [args["tray_uuid"] for args in host.args("filament_spool_bind_tag")] == [
        _new_read()["tray_uid"]
    ]
    text = (host.prompts[-1][2] or [{}])[0]["text"]
    assert "Left out" not in text
    # A scan that read only an earlier delivery's tags is an empty scan.
    empty = _owed_host([{"next": "Stop"}], [unbound, received])
    stopped = empty.run()
    assert empty.prompts[0][0] == "The scan read no tag of this invoice."
    assert stopped["outcome"] == "confirmed" and stopped["reason"] == "scan_stopped"


def test_an_owed_run_where_nothing_came_ends_with_its_reason() -> None:
    """Ruling T5-7: nothing came of any line, so there is no summary task and no receive; the
    run ends `confirmed` with the reason `nothing_came`."""
    host = _owed_host([{"next": "Go on without the scan"}, {"came": 0}, {"came": 0}], [])
    out = host.run()
    assert out["outcome"] == "confirmed" and out["reason"] == "nothing_came"
    assert [title for title, _, _ in host.prompts][-1] == "Line 2: how many came?"
    assert "invoice_receive_owed" not in host.names()
    assert out["counted"] == {"matched": 0, "expected": 2}


def test_an_owed_run_counts_its_own_reads_beside_cores_tally() -> None:
    """Core's `scan` tally counts every read of the invoice; `counted` is the run's own, over
    this delivery's reads (Ruling T5-15)."""
    old = {**_new_read(), "id": "e-old", "at": "2026-12-05T09:00:00Z", "tray_uid": "AA0E"}
    host = _owed_host([GO_ON, {"came": 0}, {"came": 0}, YES], [old, _new_read()])
    out = host.run()
    assert out["outcome"] == "received"
    assert out["scan"] == {"matched": 5, "expected": 6}
    assert out["counted"] == {"matched": 1, "expected": 2}


def test_an_owed_run_that_stops_leaves_the_invoice_as_it_was() -> None:
    """Ruling T5-7: each end before a receive is `confirmed` with its reason."""
    none = _owed_host([{"confirm": False}], [], device_list=[{"devices": []}])
    out = none.run()
    assert out["outcome"] == "confirmed" and out["reason"] == "no_device"
    no = _owed_host([GO_ON, {"came": 0}, {"came": 0}, {"confirm": False}], [_new_read()])
    out = no.run()
    assert out["outcome"] == "confirmed" and out["reason"] == "not_confirmed"
    for host in (none, no):
        assert "invoice_receive_owed" not in host.names()


def test_a_refused_owed_receive_stops_the_receives() -> None:
    refused = _failure("receive owed units failed (HTTP 409, over_owed)")
    host = _owed_host(
        [GO_ON, {"came": 0}, {"came": 1}, YES], [_new_read()], invoice_receive_owed=[refused]
    )
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert out["reason"].startswith("line_not_received:1: ")
    assert len(host.args("invoice_receive_owed")) == 1
    assert "filament_spool_bind_tag" not in host.names()


def test_a_failed_last_read_of_an_owed_run_keeps_its_receives() -> None:
    """Ruling T5-20: the receives and binds stand, `owed` is not known, and the reason is
    `lines_unread` unless the run has one already."""
    unread = _failure("read failed (HTTP 503)")
    answers = [GO_ON, {"came": 0}, {"came": 1}, YES]
    host = _owed_host(answers, [_new_read()], invoice_get=[_fixture("receive_owed.json"), unread])
    out = host.run()
    assert out["outcome"] == "received"
    assert len(host.args("invoice_receive_owed")) == 2
    assert [entry["spool_id"] for entry in out["bound"]] == ["s-owed-c1"]
    assert out["owed"] is None
    assert out["reason"].startswith("lines_unread: ")
    # A refused receive's reason is kept.
    refused = _failure("receive owed units failed (HTTP 409, over_owed)")
    kept = _owed_host(
        list(answers),
        [_new_read()],
        invoice_get=[_fixture("receive_owed.json"), unread],
        invoice_receive_owed=[None, refused],
    )
    out = kept.run()
    assert out["outcome"] == "received"
    assert out["reason"].startswith("line_not_received:2: ")
    assert out["owed"] is None
    assert [entry["spool_id"] for entry in out["bound"]] == ["s-owed-c1"]


def test_a_failed_read_after_a_confirm_with_no_lines_is_its_own_end() -> None:
    """The confirm answered no lines and the read after it failed: no tag is bound or listed,
    `owed` is not known, and the reason says so."""
    host = _Receive(list(ANSWERS))
    host.replies["invoice_confirm"] = [{"status": "confirmed", "lines": []}]
    host.replies["invoice_get"] = [host.invoice, _failure("read failed (HTTP 503)")]
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert out["reason"].startswith("lines_unread: ")
    assert out["bound"] == [] and out["unbound"] == [] and out["owed"] is None
    assert "filament_spool_bind_tag" not in host.names()
    assert len(host.args("invoice_confirm")) == 1


def test_the_binds_use_the_confirms_own_lines() -> None:
    """A read that fails after the confirm loses no bind: the confirm answered the lines."""
    host = _Receive(list(ANSWERS))
    host.replies["invoice_get"] = [host.invoice, _failure("read failed (HTTP 503)")]
    out = host.run()
    assert out["outcome"] == "confirmed"
    assert len(host.args("filament_spool_bind_tag")) == 4
    assert len(host.args("invoice_get")) == 1


def test_import_mode_is_unchanged() -> None:
    """With `receive` off the run is the import: no phone, scan or bind, and its result has
    no receive field."""
    host = _Host([COLOUR, TAKE, GIFT, {"confirm": True}])
    out = host.run()
    assert out["outcome"] == "confirmed"
    for name in (
        "device_list",
        "receive_scan_start",
        "receive_scan_get",
        "filament_spool_bind_tag",
    ):
        assert name not in host.names()
    assert set(out) == {
        "outcome",
        "invoice_id",
        "reason",
        "existing_invoice_id",
        "run_id",
        "session_id",
        "lines",
    }
