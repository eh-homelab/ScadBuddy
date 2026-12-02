"""The built-in `intake` flow (#9484, spec 2026-12-02-batch-scan-design.md version 2): it is
registered as a built-in, and its script collects a box of tag reads and acts on them from a
menu."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pydantic_monty
import pytest

from scadbuddy.filament import intake_flow
from scadbuddy.filament.intake_flow import BUILTIN, INPUTS_SCHEMA, SCRIPT
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.repository import FlowHistory
from scadbuddy.flows.states import FlowStates
from scadbuddy.flows.store import FlowStore
from scadbuddy.flows.typecheck import check_script
from scadbuddy.orders.builtin_flow import Builtin, ensure_builtin_flow, script_calls
from scadbuddy.render.projection import JobProjection


@pytest.fixture
def definitions(tmp_path: Path, jobs: JobProjection) -> FlowDefinitions:
    store = FlowStore(jobs.pool)
    return FlowDefinitions(FlowHistory(tmp_path / "flows"), store, FlowStates(jobs.pool))


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_intake_registered_once(definitions: FlowDefinitions) -> None:
    await definitions.start()
    assert BUILTIN.name == "intake"
    assert BUILTIN.display_name == "Intake"
    assert await ensure_builtin_flow(definitions, None, BUILTIN) is True
    [first] = definitions.history.versions("intake")
    assert definitions.history.script_at("intake", first.commit) == intake_flow.SCRIPT
    assert first.builtin == "intake"
    assert await ensure_builtin_flow(definitions, None, BUILTIN) is False
    assert len(definitions.history.versions("intake")) == 1


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_intake_upgrade_new_script(definitions: FlowDefinitions) -> None:
    await definitions.start()
    older = Builtin(
        BUILTIN.name,
        BUILTIN.display_name,
        BUILTIN.description,
        BUILTIN.script.replace("def main", "def older_main").replace(
            "asyncio.run(main())", "asyncio.run(older_main())"
        ),
        BUILTIN.inputs_schema,
    )
    assert older.script != BUILTIN.script
    assert await ensure_builtin_flow(definitions, None, older) is True
    assert await ensure_builtin_flow(definitions, None, BUILTIN) is True
    newest, first = definitions.history.versions("intake")
    assert definitions.history.script_at("intake", newest.commit) == BUILTIN.script
    assert definitions.history.script_at("intake", first.commit) == older.script
    assert newest.builtin == "intake"


# The script against fake host functions, as the order flow's tests run theirs.

Answer = dict[str, Any] | Callable[[str, dict[str, Any], list[Any]], dict[str, Any]]
Handler = Callable[[dict[str, Any]], Any]

#: The tools the script may call: the flow's grant covers these and no other.
TOOLS = {
    "filament_code_resolve",
    "filament_spool_get",
    "filament_type_get",
    "filament_spool_upsert",
    "filament_spool_bind_tag",
    "invoice_list",
    "invoice_get",
    "invoice_upsert",
    "filament_spool_move",
    "filament_spools_bulk_update",
    "label_queues",
    "label_print",
}


class _Host:
    """`answers` answers each prompt in turn; `tools` answers each tool by name (a raised
    exception is the tool's refusal); `agents` answers each `agent` call in turn."""

    def __init__(
        self,
        answers: list[Answer],
        tools: dict[str, Handler] | None = None,
        agents: list[Any] | None = None,
    ) -> None:
        self.answers = answers
        self.tools = tools or {}
        self.agents = agents or []
        self.prompts: list[tuple[str, dict[str, Any], list[Any]]] = []
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.asked: list[str] = []

    async def prompt(
        self, title: str, schema: dict[str, Any], context: list[Any] | None = None
    ) -> dict[str, Any]:
        self.prompts.append((title, schema, context or []))
        answer = self.answers.pop(0)
        return answer(title, schema, context or []) if callable(answer) else answer

    async def tool(self, name: str, args: dict[str, Any]) -> str:
        self.calls.append((name, args))
        return json.dumps(self.tools[name](args))

    async def agent(self, prompt: str, skills: list[str], schema: Any = None) -> Any:
        self.asked.append(prompt)
        answer = self.agents.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def args(self, name: str) -> list[dict[str, Any]]:
        return [args for called, args in self.calls if called == name]

    def titles(self) -> list[str]:
        return [title for title, _, _ in self.prompts]

    def run(self) -> Any:
        scope: dict[str, Any] = {"prompt": self.prompt, "tool": self.tool, "agent": self.agent}
        exec(SCRIPT.replace("asyncio.run(main())", "RESULT = asyncio.run(main())"), scope)
        return scope["RESULT"]


def _row(key: str, *, code: str | None = None, type_id: str | None = None) -> str:
    return json.dumps(
        {"key": key, "reads": [f"read-{key}"], "code": code, "summary": key, "type": type_id}
    )


def _collect(*rows: str) -> dict[str, Any]:
    return {"rows": list(rows)}


def _menu(action: str) -> Answer:
    """The menu's answer: `action` on every row (the default ticks them all)."""

    def answer(title: str, schema: dict[str, Any], context: list[Any]) -> dict[str, Any]:
        assert title == "What next?"
        rows = schema["properties"].get("rows")
        return {"action": action, "rows": rows["default"] if rows else None}

    return answer


def _end() -> Answer:
    return _menu("End")


def _spools(*ids: str) -> dict[str, Handler]:
    """`S-<n>` codes resolve to the spools `ids`, each of type `t1`."""
    return {
        "filament_code_resolve": lambda args: {
            "kind": "spool",
            "id": ids[int(args["code"][2:]) - 1],
            "code": args["code"],
        },
        "filament_spool_get": lambda args: {"id": args["spool_id"], "type_id": "t1"},
        "filament_type_get": lambda args: {
            "id": args["type_id"],
            "code": "PLA",
            "colour_name": "Red",
            "label_weight_g": 1000,
        },
    }


def _invoices(*states: dict[str, Any]) -> dict[str, Handler]:
    """`invoice_get` answers each state in turn; the last one stands."""
    reads: list[int] = [0]

    def get(args: dict[str, Any]) -> dict[str, Any]:
        state = states[min(reads[0], len(states) - 1)]
        reads[0] += 1
        return {"id": args["invoice_id"], **state}

    return {
        "invoice_list": lambda args: {
            "invoices": [{"id": "inv", "number": "US-1", "invoice_date": "2026-12-01"}]
        },
        "invoice_get": get,
        "invoice_upsert": lambda args: {"id": args["invoice_id"]},
    }


def _line(line_id: str, adopt: list[str], **more: Any) -> dict[str, Any]:
    return {
        "id": line_id,
        "description": "PLA Red",
        "quantity": len(adopt),
        "unit_price": "1.0000",
        "line_subtotal": "2.0000",
        "line_tax": "0.0000",
        "tax_basis": "invoice",
        "kind": "stock",
        "item_id": "t1",
        "pack_size": "1",
        "adopt_ids": adopt,
        "made": [],
        **more,
    }


_QUEUES: dict[str, Handler] = {
    "label_queues": lambda args: {"queues": [{"name": "zebra"}]},
    "label_print": lambda args: {"job_id": 1, "queue": args["queue"], "labels": 1},
}


def _print(**more: Any) -> Answer:
    def answer(title: str, schema: dict[str, Any], context: list[Any]) -> dict[str, Any]:
        assert title == "Print labels"
        props = schema["properties"]
        kinds = props["kinds"]["default"] if "kinds" in props else None
        return {"queue": "zebra", "media_type": "The printer's own", "copies": 1, "kinds": kinds}

    return answer


def test_collect_then_end() -> None:
    host = _Host([_collect(_row("tray-1", type_id="t1")), _end()])
    result = host.run()
    [row] = result["rows"]
    assert row["key"] == "tray-1"
    assert row["reads"] == ["read-tray-1"]
    assert row["type_id"] == "t1"
    assert row["spool_id"] is None
    assert row["marks"] == []
    assert result["session"]["invoice_id"] is None
    _title, schema, context = host.prompts[1]
    assert schema["properties"]["action"]["enum"][-1] == "End"
    assert context[0]["table"]["rows"][0][0] == "tray-1"
    assert host.prompts[0][1]["properties"]["rows"]["x-sb-widget"] == "scan_list"


def test_make_spools_full_weight() -> None:
    tools = _spools()
    tools["filament_spool_upsert"] = lambda args: [{"id": "s1", "number": 12}]
    tools["filament_spool_bind_tag"] = lambda args: {"ok": True}
    host = _Host([_collect(_row("tray-1", type_id="t1")), _menu("Make spools"), _end()], tools)
    [row] = host.run()["rows"]
    [upsert] = host.args("filament_spool_upsert")
    assert upsert["fields"] == {"type_id": "t1", "grams_left": 1000, "added_full": True}
    assert host.args("filament_spool_bind_tag") == [
        {"spool_id": "s1", "tray_uuid": "tray-1", "kind": "bambu_mifare"}
    ]
    assert row["spool_id"] == "s1"
    assert row["code"] == "S-12"
    assert row["marks"] == ["made"]


def test_make_spools_without_a_type_asks_and_the_assistant_gives_it() -> None:
    tools = _spools()
    tools["filament_spool_upsert"] = lambda args: [{"id": "s1", "number": 3}]
    tools["filament_spool_bind_tag"] = lambda args: {"ok": True}
    host = _Host(
        [
            _collect(_row("uid:04AA")),
            _menu("Make spools"),
            {"choice": "Ask the assistant to fix it"},
            _end(),
        ],
        tools,
        agents=[{"type_id": "t9"}],
    )
    [row] = host.run()["rows"]
    assert host.args("filament_spool_upsert")[0]["fields"]["type_id"] == "t9"
    assert host.args("filament_spool_bind_tag")[0]["tag_uid"] == "04AA"
    assert row["spool_id"] == "s1"


def _invoice_run(*more: Answer, states: list[dict[str, Any]], price: str = "12.5") -> _Host:
    tools = {**_spools("s1", "s2"), **_invoices(*states), **_QUEUES}
    return _Host(
        [
            _collect(_row("code:S-1", code="S-1"), _row("code:S-2", code="S-2")),
            _menu("Add to invoice"),
            {"invoice": "1. US-1, 2026-12-01"},
            {"split": "No line", "price_0": price, "go": "Save"},
            *more,
            _end(),
        ],
        tools,
    )


def test_add_to_invoice_sets_line_ids() -> None:
    old = _line("L0", ["x9"], line_tax="0.5000", tax_basis="line", sku="SKU")
    host = _invoice_run(
        states=[{"lines": [old]}, {"lines": [old, _line("L1", ["s1", "s2"])]}],
    )
    result = host.run()
    [upsert] = host.args("invoice_upsert")
    kept, new = upsert["lines"]
    assert kept["description"] == "PLA Red"
    assert kept["line_tax"] == "0.5000"
    assert kept["pack_size"] == 1
    assert kept["adopt_ids"] == ["x9"]
    assert new == {
        "description": "PLA Red",
        "quantity": 2,
        "unit_price": "12.5000",
        "line_subtotal": None,
        "line_tax": None,
        "kind": "stock",
        "item_id": "t1",
        "adopt_ids": ["s1", "s2"],
    }
    assert [row["line_id"] for row in result["rows"]] == ["L1", "L1"]
    assert [row["invoice_id"] for row in result["rows"]] == ["inv", "inv"]
    assert result["session"]["invoice_id"] == "inv"
    assert all("invoiced" in row["marks"] for row in result["rows"])


def test_add_to_invoice_splits_a_line_by_spool_count() -> None:
    old = _line("L0", [], line_subtotal="10.0000", line_tax="1.0000", tax_basis="line")
    tools = {**_spools("s1", "s2", "s3"), **_invoices({"lines": [old]})}
    tools["filament_spool_get"] = lambda args: {"type_id": {"s3": "t2"}.get(args["spool_id"], "t1")}
    host = _Host(
        [
            _collect(*(_row(f"code:S-{n}", code=f"S-{n}") for n in (1, 2, 3))),
            _menu("Add to invoice"),
            {"invoice": "1. US-1, 2026-12-01"},
            {"split": "1. PLA Red (10.0000)", "go": "Save"},
            _end(),
        ],
        tools,
    )
    host.run()
    [upsert] = host.args("invoice_upsert")
    lines = upsert["lines"]
    assert [line["line_subtotal"] for line in lines] == ["6.6667", "3.3333"]
    assert [line["unit_price"] for line in lines] == ["3.3334", "3.3333"]
    assert [line["line_tax"] for line in lines] == ["0.6667", "0.3333"]
    assert [line["adopt_ids"] for line in lines] == [["s1", "s2"], ["s3"]]


def test_add_to_invoice_without_a_price_asks_again() -> None:
    host = _invoice_run(
        {"split": "No line", "price_0": "12.5", "go": "Save"},
        states=[{"lines": []}, {"lines": [_line("L1", ["s1", "s2"])]}],
        price="",
    )
    host.run()
    assert host.titles().count("Prices for the new lines") == 2
    assert host.prompts[4][2][-1] == {
        "text": "Give a unit price for each new line, or split a line."
    }


def test_print_labels_reads_invoice_again() -> None:
    # The person confirmed the invoice between the menus: the spools are on a new line now.
    confirmed = _line(
        "L9",
        [],
        made=[
            {"kind": "unit", "id": "u1", "spool_id": "s1"},
            {"kind": "unit", "id": "u2", "spool_id": "s2"},
        ],
    )
    host = _invoice_run(
        _menu("Print labels"),
        _print(),
        states=[{"lines": []}, {"lines": [_line("L1", ["s1", "s2"])]}, {"lines": [confirmed]}],
    )
    result = host.run()
    assert [row["line_id"] for row in result["rows"]] == ["L9", "L9"]
    [printed] = host.args("label_print")
    assert printed == {"queue": "zebra", "spool_ids": ["s1", "s2"], "copies": 1}
    labels = host.prompts[-2][1]["properties"]["kinds"]
    assert labels["items"]["enum"] == ["PLA Red, 2"]
    assert all("labelled" in row["marks"] for row in result["rows"])


def test_missing_line_offers_choices() -> None:
    host = _invoice_run(
        _menu("Print labels"),
        {"choice": "Skip this item"},
        _print(),
        states=[
            {"lines": []},
            {"lines": [_line("L1", ["s1", "s2"])]},
            {"lines": [_line("L1", ["s1"])]},
        ],
    )
    host.run()
    failed = [p for p in host.prompts if p[0] == "This item failed"]
    assert len(failed) == 1
    assert "not on the invoice now" in failed[0][2][0]["text"]
    assert host.args("label_print")[0]["spool_ids"] == ["s1"]


def test_fix_answer_bad_shape_asks_again() -> None:
    host = _invoice_run(
        _menu("Print labels"),
        {"choice": "Ask the assistant to fix it"},
        {"choice": "Ask the assistant to fix it"},
        _print(),
        states=[
            {"lines": []},
            {"lines": [_line("L1", ["s1", "s2"])]},
            {"lines": [_line("L1", ["s1"]), _line("L2", ["z"])]},
        ],
    )
    host.agents = [
        ValueError(
            "the session's answer does not match result_schema: 'line_id' is a required property"
        ),
        {"line_id": "L2"},
    ]
    result = host.run()
    failed = [p for p in host.prompts if p[0] == "This item failed"]
    assert len(failed) == 2
    assert "could not be used" in failed[1][2][0]["text"]
    assert result["rows"][1]["line_id"] == "L2"
    assert host.args("label_print")[0]["spool_ids"] == ["s1", "s2"]


def test_set_location_box_full_offers_choices() -> None:
    tools = _spools("s1")

    def move(args: dict[str, Any]) -> Any:
        raise Exception("ToolFailedError: filament_spool_move: box_full: L-4 holds S-9")

    tools["filament_spool_move"] = move
    tools["filament_code_resolve"] = lambda args: {
        "kind": "spool" if args["code"].startswith("S-") else "location",
        "id": "s1" if args["code"].startswith("S-") else "loc4",
        "code": args["code"],
    }
    host = _Host(
        [
            _collect(_row("code:S-1", code="S-1")),
            _menu("Set location"),
            {"place": "L-4", "step": "Put it here"},
            {"choice": "Skip this item"},
            _end(),
        ],
        tools,
    )
    [row] = host.run()["rows"]
    failed = [p for p in host.prompts if p[0] == "This item failed"]
    assert len(failed) == 1
    assert "box_full" in failed[0][2][0]["text"]
    assert failed[0][1]["properties"]["choice"]["enum"] == [
        "Ask the assistant to fix it",
        "Skip this item",
        "Cancel",
    ]
    assert row["location_id"] is None


def test_add_location_default_used_by_set_location() -> None:
    tools = _spools("s1")
    tools["filament_code_resolve"] = lambda args: {
        "kind": "spool" if args["code"].startswith("S-") else "location",
        "id": "s1" if args["code"].startswith("S-") else "loc3",
        "code": args["code"],
    }
    tools["filament_spool_move"] = lambda args: {"ok": True}
    host = _Host(
        [
            _collect(_row("code:S-1", code="S-1")),
            _menu("Add location"),
            {"place": "L-3"},
            _menu("Set location"),
            lambda title, schema, context: {
                "place": schema["properties"]["place"]["default"],
                "step": "Put it here",
            },
            _end(),
        ],
        tools,
    )
    result = host.run()
    assert result["session"]["location_id"] == "loc3"
    assert host.args("filament_spool_move") == [{"spool_id": "s1", "location_id": "loc3"}]
    assert result["rows"][0]["location_id"] == "loc3"
    assert "placed" in result["rows"][0]["marks"]


def test_a_failed_action_comes_back_to_the_menu_with_its_reason() -> None:
    tools = _spools("s1")

    def refuse(args: dict[str, Any]) -> Any:
        raise Exception("ToolFailedError: nope")

    tools["filament_spools_bulk_update"] = refuse
    host = _Host(
        [
            _collect(_row("code:S-1", code="S-1")),
            _menu("Edit spools"),
            {"note": "From the box", "low_stock_pct": None},
            _end(),
        ],
        tools,
    )
    host.run()
    assert host.args("filament_spools_bulk_update") == [
        {"spool_ids": ["s1"], "patch": {"note": "From the box"}}
    ]
    assert host.prompts[-1][2][-1] == {"text": "Edit spools stopped: ToolFailedError: nope"}


async def test_script_under_limits() -> None:
    assert len(SCRIPT.encode()) < 64 * 1024
    assert await check_script(SCRIPT, INPUTS_SCHEMA, stored=True) == []
    calls = script_calls(SCRIPT)
    assert {fn for fn, _ in calls} == {"tool", "agent"}
    assert {name for fn, name in calls if fn == "tool"} <= TOOLS


async def test_the_script_runs_in_monty() -> None:
    """The script's Python is what Monty runs: one make and an end, through Monty itself."""
    tools = _spools()
    tools["filament_spool_upsert"] = lambda args: [{"id": "s1", "number": 12}]
    tools["filament_spool_bind_tag"] = lambda args: {"ok": True}
    host = _Host([_collect(_row("tray-1", type_id="t1")), _menu("Make spools"), _end()], tools)

    async def prompt(title: str, schema: dict[str, Any], context: Any = None) -> dict[str, Any]:
        return await host.prompt(title, schema, context)

    async def tool(name: str, args: dict[str, Any]) -> str:
        return await host.tool(name, args)

    async def agent(*args: Any) -> Any:
        return await host.agent(*args)

    async with pydantic_monty.AsyncMonty() as pool, pool.checkout() as session:
        result = await session.feed_run(
            SCRIPT,
            external_lookup={"prompt": prompt, "tool": tool, "agent": agent},
            skip_type_check=True,
        )
    assert result["rows"][0]["spool_id"] == "s1"
    assert result["rows"][0]["marks"] == ["made"]


#: The tools the script only reads with: a run needs no grant for them.
_READS = {
    "filament_code_resolve",
    "filament_spool_get",
    "filament_type_get",
    "invoice_get",
    "invoice_list",
    "label_queues",
}
_WRITES = Path(__file__).resolve().parents[3] / "test-fixtures/flows/intake-writes.json"


def test_the_scan_pages_grant_is_exactly_the_scripts_writes() -> None:
    """The scan page grants `intake-writes.json`'s tools (#9484): every tool the script calls
    is a read or in that list, and the list names no tool the script does not call."""
    tools = {tool for fn, tool in script_calls(SCRIPT) if fn == "tool" and tool is not None}
    writes = set(json.loads(_WRITES.read_text())["writes"])
    assert tools - _READS == writes
