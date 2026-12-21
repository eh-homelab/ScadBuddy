"""Operations and print runs as activity (spec 2026-10-09 §3)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest
from starlette.datastructures import Headers

from scadbuddy.activity.index import ActivityIndex
from scadbuddy.activity.models import ActivityRow
from scadbuddy.api.operations import _author
from scadbuddy.bambuddy.activity import row_of as run_row_of
from scadbuddy.bambuddy.print_run import PrintRunResult
from scadbuddy.bambuddy.runs import PrintRun, PrintRunError, PrintRunStore
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.authorship import AgentAuthor, author_from, authored_as
from scadbuddy.operations.store import OperationStore
from scadbuddy.printers.lan_models import AwaitedSpool, LanQueued
from scadbuddy.render.projection import JobProjection
from scadbuddy.workflows.operation_models import OperationAuthor

pytestmark = pytest.mark.requires_postgres


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    projection = JobProjection(pg_conninfo, pool_size=2)
    projection.open()
    try:
        yield projection
    finally:
        projection.close()


@pytest.fixture
def index(jobs: JobProjection) -> ActivityIndex:
    return ActivityIndex(jobs.pool, events=None)


async def _insert(
    store: OperationStore, author: OperationAuthor | None = None, retention: Any = None
) -> Any:
    return await store.insert(
        "o1",
        kind="model_import",
        subject="keychain",
        operation_key="k",
        request={},
        workflow_id="op-model_import-k",
        workflow_run_id="r1",
        retention=retention,
        author=author,
    )


async def test_operation_insert_and_finish_write_activity(
    jobs: JobProjection, index: ActivityIndex
) -> None:
    store = OperationStore(jobs.pool, activity=index)
    op = await _insert(store, OperationAuthor(principal="token:t1", session="s1", tool="render"))
    got = await index.get("operation:o1")
    assert got is not None
    assert (got.status, got.principal, got.kind) == (
        "running",
        "token:t1",
        "operation.model_import",
    )
    assert (got.session, got.via_tool) == ("s1", "render")
    assert (got.workflow_id, got.run_id) == ("op-model_import-k", "r1")
    await store.finish(op.id, result={"ok": True})
    got = await index.get("operation:o1")
    assert got is not None and got.status == "succeeded" and got.principal == "token:t1"
    assert (got.workflow_id, got.run_id) == ("op-model_import-k", "r1")
    assert got.finished_at is not None


async def test_operation_without_author_is_the_browsers(
    jobs: JobProjection, index: ActivityIndex
) -> None:
    await _insert(OperationStore(jobs.pool, activity=index))
    got = await index.get("operation:o1")
    assert got is not None and got.principal == "browser"


async def test_operation_from_a_session_without_a_principal_is_not_the_browsers(
    jobs: JobProjection, index: ActivityIndex
) -> None:
    await _insert(OperationStore(jobs.pool, activity=index), OperationAuthor(session="s1"))
    got = await index.get("operation:o1")
    assert got is not None and got.principal is None


async def test_an_operation_a_flow_run_made_names_the_run(
    jobs: JobProjection, index: ActivityIndex
) -> None:
    """#11073: a flow run's host call names the starter with no tool and no session; the
    row keeps the run, and the operation's end leaves it."""
    store = OperationStore(jobs.pool, activity=index)
    op = await _insert(store, OperationAuthor(principal="user:a", flow_run="run-1"))
    got = await index.get("operation:o1")
    assert got is not None
    assert (got.principal, got.session, got.via_tool, got.flow_run) == (
        "user:a",
        None,
        None,
        "run-1",
    )
    # #11115: under the run's own row, which a later write that names no parent keeps.
    assert got.parent_id == "flow_run:run-1"
    await store.finish(op.id, result={"ok": True})
    got = await index.get("operation:o1")
    assert got is not None and got.status == "succeeded" and got.flow_run == "run-1"
    assert got.parent_id == "flow_run:run-1"


async def test_a_flow_runs_attributed_step_is_a_child_of_the_run(index: ActivityIndex) -> None:
    """#11115: a route's attribution (`attribute_request`) comes before the source's write;
    the step stays under the run's row through the source's writes, and the run lists it."""
    await index.attribute(
        "render:j1", principal="user:a", session=None, via_tool=None, flow_run="run-1"
    )
    with index.pool.connection() as conn:
        for status in ("running", "succeeded"):
            assert index.upsert_in(
                conn,
                ActivityRow(
                    id="render:j1",
                    kind="render",
                    status=status,
                    title="Render lid",
                    source="render_jobs",
                    source_id="j1",
                ),
            )
    got = await index.get("render:j1")
    assert got is not None and (got.status, got.parent_id) == ("succeeded", "flow_run:run-1")
    assert [row.id for row in await index.children("flow_run:run-1")] == ["render:j1"]


async def test_operation_without_activity_index_still_inserts(jobs: JobProjection) -> None:
    op = await _insert(OperationStore(jobs.pool))
    assert op.status == "running"


async def test_an_operation_row_names_its_requests_ids_and_why_it_failed(
    jobs: JobProjection, index: ActivityIndex
) -> None:
    """#9488: the request's ids, and only those, reach the row as `detail.refs`; #9490:
    a failure says why in `detail.summary`. The repair builds the same row."""
    store = OperationStore(jobs.pool, activity=index)
    op = await store.insert(
        "o1",
        kind="order_item_edit",
        subject="order_item:i3",
        operation_key="k",
        request={
            "order_id": "o9",
            "item_id": "i3",
            "archive_id": 35,
            "fulfilment_id": "f" * 129,
            "dry_id": True,
            "note": "keep it",
            "body": {"nested_id": "x"},
        },
        workflow_id="op-order_item_edit-k",
        workflow_run_id="r1",
        retention=None,
    )
    got = await index.get("operation:o1")
    assert got is not None
    assert got.detail == {"refs": {"order_id": "o9", "item_id": "i3", "archive_id": 35}}
    await store.finish(
        op.id,
        error=PrintRunError(title="t", detail="The item is shipped.\nmore", status=409),
    )
    got = await index.get("operation:o1")
    assert got is not None and got.status == "failed"
    assert got.detail == {
        "refs": {"order_id": "o9", "item_id": "i3", "archive_id": 35},
        "summary": "The item is shipped.",
    }
    with jobs.pool.connection() as conn:
        conn.execute("DELETE FROM activity")
    assert await index.repair(3600) >= 1
    restored = await index.get("operation:o1")
    assert restored is not None and restored.detail == got.detail


def make_run(status: str = "running", may_have_queued: bool = False) -> PrintRun:
    return PrintRun(
        id="p1",
        subject=PrintSubject.output("abc").key,
        status=status,  # type: ignore[arg-type]
        created_at=datetime.now(UTC),
        may_have_queued=may_have_queued,
    )


@pytest.mark.parametrize(
    ("run_status", "expected"),
    [("running", "running"), ("succeeded", "succeeded"), ("failed", "failed")],
)
def test_print_run_status_mapping(run_status: str, expected: str) -> None:
    row = run_row_of(make_run(status=run_status))
    assert (row.status, row.kind, row.id) == (expected, "print_run", "print_run:p1")
    assert row.facets["may_have_queued"] is False


async def test_print_run_insert_and_finish_write_activity(
    jobs: JobProjection, index: ActivityIndex
) -> None:
    store = PrintRunStore(jobs.pool, activity=index)
    run = await store.insert_accepted(
        "p1",
        subject=PrintSubject.output("abc"),
        key="k",
        slug="demo",
        workflow_id="print-k",
        workflow_run_id="w1",
        retention=None,
    )
    got = await index.get("print_run:p1")
    assert got is not None and (got.status, got.subject) == ("running", run.subject)
    assert got.title == "Print demo" and got.workflow_id == "print-k" and got.run_id == "w1"
    assert got.detail == {
        "stages": [
            {"name": "Prepare and slice", "status": "running"},
            {"name": "Queue or start the print", "status": "queued"},
        ]
    }
    await store.fail(run.id, "demo", PrintRunError(title="t", detail="d", status=502))
    got = await index.get("print_run:p1")
    assert got is not None and got.status == "failed" and got.workflow_id == "print-k"
    assert got.detail == {
        "stages": [
            {"name": "Prepare and slice", "status": "failed"},
            {"name": "Queue or start the print", "status": "cancelled"},
        ],
        "summary": "d",
    }


def test_a_print_run_that_may_have_queued_failed_at_the_queue() -> None:
    run = make_run(status="failed", may_have_queued=True).model_copy(
        update={"error": PrintRunError(title="t", detail="Bambuddy timed out.", status=504)}
    )
    assert run_row_of(run).detail == {
        "stages": [
            {"name": "Prepare and slice", "status": "succeeded"},
            {"name": "Queue or start the print", "status": "failed"},
        ],
        "summary": "Bambuddy timed out.",
    }


@pytest.mark.parametrize(
    ("path", "name"), [("bambuddy", "Queue in Bambuddy"), ("native", "Send to the printer")]
)
def test_a_succeeded_print_run_names_its_path(path: str, name: str) -> None:
    """Only the result records the path: a running or failed run names neither."""
    result = PrintRunResult(library_file_id=1, copies=1, path=path)  # type: ignore[arg-type]
    run = make_run(status="succeeded").model_copy(update={"result": result})
    assert run_row_of(run).detail == {
        "stages": [
            {"name": "Prepare and slice", "status": "succeeded"},
            {"name": name, "status": "succeeded"},
        ]
    }


@pytest.mark.parametrize(
    "held",
    [
        {"lan_queued": LanQueued(state="RUNNING")},
        {"lan_awaiting_spools": [AwaitedSpool(slot_id=1, sb_number=7, label="S-7")]},
    ],
    ids=["lan_queued", "lan_awaiting_spools"],
)
async def test_a_held_lan_run_sends_once_its_print_starts(
    jobs: JobProjection, index: ActivityIndex, held: dict[str, Any]
) -> None:
    """A LAN run held on a busy printer or for a spool waits at its send, and the
    rewritten result that clears the hold rewrites its activity row as sent."""
    store = PrintRunStore(jobs.pool, activity=index)
    run = await store.insert_accepted(
        "p1",
        subject=PrintSubject.output("abc"),
        key="k",
        slug="demo",
        workflow_id="print-k",
        workflow_run_id="w1",
        retention=None,
    )
    started = PrintRunResult(library_file_id=1, copies=1, path="native")
    await store.succeed(run.id, "demo", started.model_copy(update=held))
    got = await index.get("print_run:p1")
    assert got is not None and got.status == "succeeded"
    assert got.detail == {
        "stages": [
            {"name": "Prepare and slice", "status": "succeeded"},
            {"name": "Send to the printer", "status": "waiting"},
        ]
    }
    await store.update_result(run.id, "demo", started)
    got = await index.get("print_run:p1")
    assert got is not None and got.status == "succeeded"
    assert got.detail == {
        "stages": [
            {"name": "Prepare and slice", "status": "succeeded"},
            {"name": "Send to the printer", "status": "succeeded"},
        ]
    }


def test_author_from_tool_alone_is_none() -> None:
    assert author_from(Headers({"x-scadbuddy-agent-tool": "render_model"})) is None


def test_author_keeps_flow_run() -> None:
    """#11073: the operation's author carries the flow run to its activity row."""
    with authored_as(AgentAuthor("user:a", None, None, "run-1")):
        got = _author()
    assert got is not None
    assert got.model_dump() == {
        "principal": "user:a",
        "session": None,
        "tool": None,
        "flow_run": "run-1",
    }


def test_a_flow_run_header_alone_marks_nothing() -> None:
    """A run with no starter sends no author: its flow run header alone names no author, so
    it marks no row."""
    assert author_from(Headers({"x-scadbuddy-flow-run": "run-1"})) is None


def test_author_keeps_tool() -> None:
    with authored_as(AgentAuthor("token:t1", "s1", "render_model")):
        got = _author()
    assert got == OperationAuthor(principal="token:t1", session="s1", tool="render_model")
    assert _author() is None
