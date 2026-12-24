"""Each built-in flow that reads a tool's answer reads the agent's real envelope (#11558):
`print-video` failed on every run, because its script parsed the envelope's `content` again
while the tests answered with an envelope the agent never writes."""

from __future__ import annotations

import ast
import json
from collections import Counter
from pathlib import Path
from typing import Any

import pydantic_monty
import pytest

import scadbuddy
from scadbuddy.camera.builtin_flows import camera_flows
from scadbuddy.flows.builtin import BuiltinFlow
from scadbuddy.inventory.invoice_backfill_flow import INVOICE_BACKFILL_FLOW
from scadbuddy.inventory.invoice_import_flow import INVOICE_IMPORT_FLOW
from scadbuddy.orders.builtin_flow import order_flow
from scadbuddy.printers.plate_clear_flow import plate_clear_flow
from tests.flows.tool_answers import tool_answer, wrapped

CASES: list[dict[str, Any]] = json.loads(
    (
        Path(__file__).resolve().parents[3] / "test-fixtures/flows/tool-answer-envelopes.json"
    ).read_text(encoding="utf-8")
)["cases"]

FLOWS: list[BuiltinFlow] = [
    *camera_flows(),
    order_flow(),
    INVOICE_IMPORT_FLOW,
    INVOICE_BACKFILL_FLOW,
]
#: The built-in flows whose scripts read no tool's answer.
NO_READER: list[BuiltinFlow] = [plate_clear_flow()]


@pytest.mark.parametrize("case", CASES, ids=[repr(case["text"]) for case in CASES])
def test_the_tests_envelope_is_the_agents(case: dict[str, Any]) -> None:
    envelope = json.loads(wrapped("t", case["text"]))
    assert envelope == {
        "untrusted_data": {"tool": "t", "source": "ScadBuddy data", "content": case["content"]}
    }


@pytest.mark.parametrize("flow", FLOWS, ids=[flow.name for flow in FLOWS])
def test_a_builtin_script_reads_the_agents_envelope(flow: BuiltinFlow) -> None:
    """The script's own `data`, in Monty, the sandbox a flow runs in."""
    (source,) = [
        ast.get_source_segment(flow.script, node) or ""
        for node in ast.parse(flow.script).body
        if isinstance(node, ast.FunctionDef) and node.name == "data"
    ]
    answers = {
        tool_answer("t", {"a": 1}): {"a": 1},
        tool_answer("t", [1, 2]): [1, 2],
        # Text that is JSON but no object or array stays text in the envelope.
        tool_answer("t", 42): 42,
        # An answer with no envelope.
        json.dumps({"a": 1}): {"a": 1},
    }
    with pydantic_monty.Monty() as pool, pool.checkout() as session:
        read = session.feed_run(f"import json\n{source}\n[data(t) for t in {list(answers)!r}]")
    assert read == list(answers.values())


def test_a_builtin_flow_that_reads_no_answer_defines_no_reader() -> None:
    """`plate-clear` calls tools and never reads their answers; one that starts to belongs in
    ``FLOWS``."""
    for flow in NO_READER:
        assert "def data(" not in flow.script


def test_every_builtin_flow_is_listed_here() -> None:
    """Each `BuiltinFlow(...)` in the package is a flow of ``FLOWS`` or ``NO_READER``, by the
    module that makes it, which its `log` names."""
    package = Path(scadbuddy.__file__).parent
    made: Counter[str] = Counter()
    for path in package.rglob("*.py"):
        source = path.read_text(encoding="utf-8")
        if "BuiltinFlow(" not in source:
            continue
        module = ".".join(("scadbuddy", *path.relative_to(package).with_suffix("").parts))
        made[module] += sum(
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "BuiltinFlow"
            for node in ast.walk(ast.parse(source))
        )
    assert +made == Counter(flow.log.name for flow in [*FLOWS, *NO_READER])
