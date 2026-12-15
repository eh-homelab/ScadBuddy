"""`prompt()` with an assignee, a checked context and a widget schema (#8062), on a real
Temporal and Postgres. The parked-run helpers are `tests/flows/test_prompt.py`'s."""

from typing import Any

import pytest

from tests.flows.flows_support import Flows, script
from tests.flows.test_prompt import activities, parked, run_tasks, task_of

temporal = pytest.mark.requires_temporal
postgres = pytest.mark.requires_postgres

SCAN: dict[str, Any] = {
    "type": "object",
    "required": ["code"],
    "properties": {
        "code": {"type": "string", "x-sb-widget": "scan"},
    },
}


@temporal
@postgres
async def test_a_prompt_keeps_its_assignee(flows: Flows) -> None:
    run_id = await flows.start(script(f"await prompt('q', {SCAN!r}, assignee='browser:jo')"))
    run = await parked(flows, run_id)
    task = await task_of(flows, run.waiting_on[0].call_id)
    assert task.assignee == "browser:jo"


@temporal
@postgres
async def test_a_prompt_without_an_assignee_has_none(flows: Flows) -> None:
    run_id = await flows.start(script(f"await prompt('q', {SCAN!r})"))
    run = await parked(flows, run_id)
    assert (await task_of(flows, run.waiting_on[0].call_id)).assignee is None


@temporal
@postgres
async def test_a_bad_context_block_raises_before_any_activity(flows: Flows) -> None:
    bad = "[{'checklist': 'not a list'}]"
    run_id = await flows.start(
        script(
            "try:",
            f"    await prompt('q', {SCAN!r}, context={bad})",
            "except ValueError as e:",
            "    return str(e)",
        )
    )
    done = await flows.finished(run_id)
    assert done.status == "succeeded" and "context[0] checklist" in (done.result or ""), done.result
    assert await run_tasks(flows, run_id) == []
    assert "flow_task_open" not in await activities(flows, run_id)


@temporal
@postgres
async def test_a_widget_schema_reaches_the_task_unchanged(flows: Flows) -> None:
    run_id = await flows.start(script(f"await prompt('q', {SCAN!r})"))
    run = await parked(flows, run_id)
    assert (await task_of(flows, run.waiting_on[0].call_id)).schema_ == SCAN


@pytest.fixture
def prompts_before_8062(monkeypatch: pytest.MonkeyPatch) -> None:
    """A new run's `prompt` checks as a call from before #8062 replays: without
    `PROMPT_WIDGETS_PATCH`. As `waits_before_8062` in `tests/conftest.py`."""
    from temporalio import workflow

    from scadbuddy.workflows.flow_tools import PROMPT_WIDGETS_PATCH

    patched = workflow.patched

    def before(patch_id: str) -> bool:
        return not patch_id.startswith(f"{PROMPT_WIDGETS_PATCH}:") and patched(patch_id)

    monkeypatch.setattr(workflow, "patched", before)


@temporal
@postgres
@pytest.mark.usefixtures("prompts_before_8062")
async def test_a_prompt_from_before_8062_refuses_a_widget_schema(flows: Flows) -> None:
    run_id = await flows.start(
        script(
            "try:",
            f"    await prompt('q', {SCAN!r})",
            "except ValueError as e:",
            "    return str(e)",
        )
    )
    done = await flows.finished(run_id)
    assert done.status == "succeeded" and "'x-sb-widget' is not supported" in (done.result or "")
    assert await run_tasks(flows, run_id) == []
    assert "flow_task_open" not in await activities(flows, run_id)


@temporal
@postgres
@pytest.mark.usefixtures("prompts_before_8062")
async def test_a_prompt_from_before_8062_does_not_check_its_blocks(flows: Flows) -> None:
    """The workflow, the open activity and the CRUD route all take the block as before
    #8062: the task opens with it."""
    plain = {"type": "object", "properties": {"x": {"type": "string"}}}
    old = [{"entity": "SB-1042"}]
    run_id = await flows.start(script(f"await prompt('q', {plain!r}, context={old!r})"))
    run = await parked(flows, run_id)
    assert (await task_of(flows, run.waiting_on[0].call_id)).context == old


ATTACHED: dict[str, Any] = {
    "type": "object",
    "properties": {
        "box": {"type": "string", "x-sb-widget": "scan"},
        "shot": {"type": "string", "x-sb-widget": "photo", "attach_to": {"field": "box"}},
    },
}


@temporal
@postgres
async def test_an_attach_to_schema_reaches_the_task_unchanged(flows: Flows) -> None:
    """#9003."""
    run_id = await flows.start(script(f"await prompt('q', {ATTACHED!r})"))
    run = await parked(flows, run_id)
    assert (await task_of(flows, run.waiting_on[0].call_id)).schema_ == ATTACHED


@pytest.fixture
def prompts_before_9003(monkeypatch: pytest.MonkeyPatch) -> None:
    """A new run's `prompt` checks as a call from before #9003 replays: without
    `PROMPT_ATTACH_PATCH`."""
    from temporalio import workflow

    from scadbuddy.workflows.flow_tools import PROMPT_ATTACH_PATCH

    patched = workflow.patched

    def before(patch_id: str) -> bool:
        return not patch_id.startswith(f"{PROMPT_ATTACH_PATCH}:") and patched(patch_id)

    monkeypatch.setattr(workflow, "patched", before)


@temporal
@postgres
@pytest.mark.usefixtures("prompts_before_9003")
async def test_a_prompt_from_before_9003_refuses_attach_to(flows: Flows) -> None:
    run_id = await flows.start(
        script(
            "try:",
            f"    await prompt('q', {ATTACHED!r})",
            "except ValueError as e:",
            "    return str(e)",
        )
    )
    done = await flows.finished(run_id)
    assert done.status == "succeeded" and "'attach_to' is not supported" in (done.result or "")
    assert await run_tasks(flows, run_id) == []


@temporal
@postgres
async def test_a_bad_print_labels_block_raises_before_any_activity(flows: Flows) -> None:
    """#10360."""
    bad = "[{'print_labels': ['order:S-1']}]"
    run_id = await flows.start(
        script(
            "try:",
            f"    await prompt('q', {SCAN!r}, context={bad})",
            "except ValueError as e:",
            "    return str(e)",
        )
    )
    done = await flows.finished(run_id)
    assert done.status == "succeeded" and "context[0] print_labels" in (done.result or "")
    assert "flow_task_open" not in await activities(flows, run_id)


@temporal
@postgres
async def test_a_bad_write_tag_block_raises_before_any_activity(flows: Flows) -> None:
    """#10365."""
    bad = "[{'write_tag': 'spool:S-1'}]"
    run_id = await flows.start(
        script(
            "try:",
            f"    await prompt('q', {SCAN!r}, context={bad})",
            "except ValueError as e:",
            "    return str(e)",
        )
    )
    done = await flows.finished(run_id)
    assert done.status == "succeeded" and "context[0] write_tag" in (done.result or "")
    assert "flow_task_open" not in await activities(flows, run_id)


def test_a_prompt_from_before_10365_takes_any_write_tag_item() -> None:
    """A call replayed without `PROMPT_TAGS_PATCH` is checked as it was: the item is stored."""
    from scadbuddy.workflows.flow_tools import _prompt_task

    old = [{"write_tag": "anything"}]
    fields: dict[str, Any] = {"title": "q", "schema": SCAN, "context": old}
    assert _prompt_task("c1", "r1", widgets=True, tags=False, **fields)["context"] == old
    with pytest.raises(ValueError, match="write_tag"):
        _prompt_task("c1", "r1", widgets=True, **fields)


def test_a_prompt_from_before_10360_takes_any_print_labels_item() -> None:
    """A call replayed without `PROMPT_LABELS_PATCH` is checked as it was: the item is stored."""
    from scadbuddy.workflows.flow_tools import _prompt_task

    old = [{"print_labels": "anything"}]
    fields: dict[str, Any] = {"title": "q", "schema": SCAN, "context": old}
    assert _prompt_task("c1", "r1", widgets=True, labels=False, **fields)["context"] == old
    with pytest.raises(ValueError, match="print_labels"):
        _prompt_task("c1", "r1", widgets=True, **fields)
