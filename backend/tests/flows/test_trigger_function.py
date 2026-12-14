"""`trigger()` (#2666): the event that started a run, typed per kind, or None. It is
data the script reads, never authority: who the run acts as stays the trigger's record."""

from typing import Any

import pytest
from temporalio import workflow

from scadbuddy.flows.host_interface import host_interface
from scadbuddy.flows.typecheck import check_script
from scadbuddy.orders import builtin_flow
from scadbuddy.printers import plate_clear_flow
from scadbuddy.workflows import flow_tools


def _script(*body: str) -> str:
    lines = ["import asyncio", "async def main():", *(f"    {b}" for b in body)]
    return "\n".join([*lines, "asyncio.run(main())"])


async def test_a_script_reads_its_event_by_kind() -> None:
    script = _script(
        "t = await trigger()",
        "if t is None:",
        "    return 'by hand or on a schedule'",
        "if t['kind'] == 'model.changed':",
        "    return t['slug'] + '@' + t['commit']",
        "if t['kind'] == 'render.finished':",
        "    return t['slug'] + ':' + t['job_id']",
        # The order kinds (#4252) are told apart too: what is left is a print's.
        "if t['kind'] == 'order.changed' or t['kind'] == 'order_item.changed':",
        "    return t['order_id']",
        "printer = t['printer'] or 'no printer'",
        "if t['kind'] == 'print.failed':",
        "    return 'failed ' + t['run_id'] + ' ' + t['output_id'] + ' ' + printer",
        "return 'finished ' + t['run_id'] + ' ' + printer",
    )
    assert await check_script(script) == []


@pytest.mark.parametrize(
    "lines",
    [
        # Not every run has an event.
        ["return t['slug']"],
        # A finished render names its job, not a commit.
        ["if t is not None and t['kind'] == 'render.finished':", "    return t['commit']"],
        # A print's event names its run, not a render's job (#2665).
        ["if t is not None and t['kind'] == 'print.failed':", "    return t['job_id']"],
        # Nor may a render's be read without telling it from a print's.
        ["if t is not None and t['kind'] != 'model.changed':", "    return t['job_id']"],
    ],
)
async def test_the_type_check_catches_misuse_of_the_event(lines: list[str]) -> None:
    problems = await check_script(_script("t = await trigger()", *lines))
    assert problems, lines


def test_the_editor_offers_trigger() -> None:
    names = [f.name for f in host_interface({}).functions]
    assert "trigger" in names


async def test_a_script_reads_an_order_event_by_kind() -> None:
    """#4252: the two order kinds, told apart by `kind` like the rest."""
    script = _script(
        "t = await trigger()",
        "if t is None:",
        "    return None",
        "if t['kind'] == 'order.changed':",
        "    return t['order_id'] + ' ' + t['status'] + ' ' + t['customer_id']",
        "if t['kind'] == 'order_item.changed':",
        "    return [t['order_id'], t['item_id'], t['status'], t['attempt']]",
        "return t['slug']",
    )
    assert await check_script(script) == []


@pytest.mark.parametrize(
    "lines",
    [
        # An order's event names no item.
        ["if t is not None and t['kind'] == 'order.changed':", "    return t['item_id']"],
        # An item's event names no customer.
        ["if t is not None and t['kind'] == 'order_item.changed':", "    return t['customer_id']"],
    ],
)
async def test_the_type_check_catches_misuse_of_an_order_event(lines: list[str]) -> None:
    problems = await check_script(_script("t = await trigger()", *lines))
    assert problems, lines


async def test_a_script_reads_a_block_event_by_kind() -> None:
    """#9889: a print block's events, told apart by `kind` like the rest."""
    script = _script(
        "t = await trigger()",
        "if t is None:",
        "    return None",
        "if t['kind'] == 'print.blocked':",
        "    labels = [s['label'] for s in t['spools']]",
        "    return [t['block_id'], t['reason'], t['detail'], t['waiting'], t['since'], labels]",
        "if t['kind'] == 'print.unblocked':",
        "    return [t['block_id'], t['run_id'], t['reason'], t['how'], t['printer']]",
        "return None",
    )
    assert await check_script(script) == []


async def test_an_unblocked_event_names_no_detail() -> None:
    script = _script(
        "t = await trigger()",
        "if t is not None and t['kind'] == 'print.unblocked':",
        "    return t['detail']",
    )
    assert await check_script(script)


_SPOOL_EVENT = {
    "kind": "spool.changed",
    "spool_id": "0b1c2d3e-0000-4000-8000-000000000001",
    "event_id": "0b1c2d3e-0000-4000-8000-000000000002",
    "event_kind": "consumed",
}


def test_bus_event_returns_spool_changed() -> None:
    ev = flow_tools.untyped_trigger_event(dict(_SPOOL_EVENT))
    assert ev is not None
    assert ev.kind == "spool.changed"
    assert ev.facts == {k: v for k, v in _SPOOL_EVENT.items() if k != "kind"}


def test_bus_event_is_none_for_a_typed_kind() -> None:
    assert (
        flow_tools.untyped_trigger_event({"kind": "model.changed", "slug": "a", "commit": "c"})
        is None
    )


def test_bus_event_is_none_without_an_event() -> None:
    assert flow_tools.untyped_trigger_event(None) is None


def test_trigger_is_none_for_spool_changed() -> None:
    assert flow_tools.typed_trigger_event(dict(_SPOOL_EVENT)) is None
    typed = flow_tools.typed_trigger_event({"kind": "model.changed", "slug": "a", "commit": "c"})
    assert isinstance(typed, flow_tools.ModelChanged)


def test_the_editor_offers_bus_event() -> None:
    assert "bus_event" in [f.name for f in host_interface({}).functions]
    assert "bus_event" in flow_tools.HOST_FUNCTION_NAMES


async def test_stored_builtin_flows_still_type_check() -> None:
    assert (
        await check_script(plate_clear_flow.SCRIPT, plate_clear_flow.INPUTS_SCHEMA, stored=True)
        == []
    )
    assert await check_script(builtin_flow.SCRIPT, builtin_flow.INPUTS_SCHEMA, stored=True) == []


async def test_a_script_reading_bus_event_type_checks() -> None:
    script = _script(
        "ev = await bus_event()",
        "if ev is not None and ev['kind'] == 'spool.changed':",
        "    return ev['facts']['spool_id']",
        "return None",
    )
    assert await check_script(script) == []


def _user_fn(tool: Any) -> Any:
    """The function `tool_defn` wrapped: it keeps it in the wrapper's closure."""
    cells = dict(zip(tool.__code__.co_freevars, tool.__closure__ or (), strict=True))
    return cells["user_fn"].cell_contents


class _Owner:
    def __init__(self, event: dict[str, Any] | None) -> None:
        self.trigger_event = event


def _run_as(monkeypatch: pytest.MonkeyPatch, event: dict[str, Any] | None) -> None:
    monkeypatch.setattr(workflow, "instance", lambda: _Owner(event))


async def test_the_bus_event_host_function_reads_the_runs_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _run_as(monkeypatch, dict(_SPOOL_EVENT))
    ev = await _user_fn(flow_tools.bus_event)()
    assert isinstance(ev, flow_tools.BusEvent)
    assert ev.kind == "spool.changed"
    assert ev.facts["spool_id"] == _SPOOL_EVENT["spool_id"]
    _run_as(monkeypatch, {"kind": "model.changed", "slug": "a", "commit": "c"})
    assert await _user_fn(flow_tools.bus_event)() is None
    _run_as(monkeypatch, None)
    assert await _user_fn(flow_tools.bus_event)() is None


async def test_the_trigger_host_function_reads_the_runs_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _run_as(monkeypatch, dict(_SPOOL_EVENT))
    assert await _user_fn(flow_tools.trigger)() is None
    _run_as(monkeypatch, {"kind": "model.changed", "slug": "a", "commit": "c"})
    assert isinstance(await _user_fn(flow_tools.trigger)(), flow_tools.ModelChanged)
    _run_as(monkeypatch, None)
    assert await _user_fn(flow_tools.trigger)() is None
