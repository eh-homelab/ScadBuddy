"""The captures' housekeeping sweep (`main._settle_payment_captures_logged`, #4959) and,
after it, the open requests' approval reads (#8676, `Payments.read_approvals`)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

from scadbuddy import main


def test_the_captures_sweep_reads_the_approvals_even_when_its_captures_fail() -> None:
    """The approvals are read after the captures' pass; that pass failing fails the sweep
    once both ran."""
    ran: list[str] = []

    async def settle_captures() -> int:
        ran.append("captures")
        raise RuntimeError("boom")

    async def read_approvals() -> int:
        ran.append("approvals")
        return 1

    service = SimpleNamespace(settle_captures=settle_captures, read_approvals=read_approvals)
    state: Any = SimpleNamespace(
        components=SimpleNamespace(get=lambda key: SimpleNamespace(service=service))
    )
    with pytest.raises(RuntimeError, match="boom"):
        asyncio.run(main._settle_payment_captures_logged(state))
    assert ran == ["captures", "approvals"]
