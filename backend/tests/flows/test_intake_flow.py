"""The built-in `intake` flow (#9484, spec 2026-12-02-batch-scan-design.md version 2): it is
registered as a built-in, and its script collects a box of tag reads and acts on them from a
menu."""

from __future__ import annotations

from pathlib import Path

import pytest

from scadbuddy.filament import intake_flow
from scadbuddy.filament.intake_flow import BUILTIN
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.repository import FlowHistory
from scadbuddy.flows.states import FlowStates
from scadbuddy.flows.store import FlowStore
from scadbuddy.orders.builtin_flow import Builtin, ensure_builtin_flow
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
