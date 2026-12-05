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
        app=None, flows="defs" if switch else None, core=SimpleNamespace(aclose=aclose)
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
