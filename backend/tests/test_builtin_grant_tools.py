"""`builtin_tool_problems` (#8774 ruling T8-4): a run grant names `invoice_confirm` only
for a version of the built-in invoice-import flow that the build wrote."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from scadbuddy.api.flows import builtin_tool_problems
from scadbuddy.flows.grants import GrantRule, GrantSpec
from scadbuddy.inventory.invoice_import_flow import INVOICE_IMPORT_FLOW


def spec(*tools: str) -> GrantSpec:
    return GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=1),
        rules=[GrantRule(fn="tool", tool=tool, max_calls=1) for tool in tools],
    )


def test_the_builtins_own_version_may_be_granted_invoice_confirm() -> None:
    assert builtin_tool_problems(spec("invoice_confirm"), INVOICE_IMPORT_FLOW.author) == []


@pytest.mark.parametrize(
    "tool", ["invoice_confirm", "filament_invoice_confirm", "invoice_receive_owed"]
)
def test_another_authors_version_may_not(tool: str) -> None:
    """By every name that reaches the confirm's handler: the agent's alias
    (`agent/src/tools/filamentPurchasing.ts` `ALIASES`) runs the same tool."""
    for author in (
        {"kind": "browser"},
        {"kind": "agent", "principal": "p", "session": "s"},
        {"kind": "builtin", "name": "order-fulfilment"},
    ):
        problems = builtin_tool_problems(spec("get_model", tool), author)
        assert len(problems) == 1 and problems[0].startswith(f"rules[1]: {tool}")
    assert builtin_tool_problems(spec(tool), INVOICE_IMPORT_FLOW.author) == []


def test_a_grant_of_other_tools_is_not_asked_about() -> None:
    assert builtin_tool_problems(spec("get_model"), {"kind": "browser"}) == []
