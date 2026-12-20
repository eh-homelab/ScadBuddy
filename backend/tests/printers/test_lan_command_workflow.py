"""``LanCommand`` and `execute_lan_commands` (#7276, plan 2026-11-25 Task 2, P5, P9, P20):
the commands run in order, the first failure stops the rest, each failure is the route's
problem, and a key sent again reads the first run's outcome. ``lan_command`` is a stub
here; its own tests are `test_lan_command_activity.py`. No printer is contacted."""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import timedelta
from typing import Any, get_args

import pytest
from fastapi import status
from temporalio import activity
from temporalio.client import Client
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from scadbuddy.bambuddy.runs import PrintRunError
from scadbuddy.core.problems import ApiError
from scadbuddy.printers.lan import MQTT_TIMEOUT
from scadbuddy.printers.lan_command_models import (
    LanCommandInput,
    LanCommandOutcome,
    LanCommandPending,
    LanCommandReply,
    LanCommandRun,
    command_timeout,
    run_timeout,
)
from scadbuddy.workflows import lan_command as lan_command_module
from scadbuddy.workflows.client import sandboxed_runner
from scadbuddy.workflows.lan_command import (
    LanCommandKind,
    LanCommandWorkflow,
    execute_lan_commands,
    lan_command_id,
    read_lan_commands,
    start_lan_commands,
)
from scadbuddy.workflows.print_models import (
    FAILED,
    LAN_CERT_CHANGED,
    LAN_COMMAND_ACTIVITY,
    LAN_NO_ANSWER,
    LAN_REFUSED,
    LAN_UNSURE,
)
from tests.support.temporal import temporal_client

PRINTER = "printer-1"
KIND: LanCommandKind = "kprofile-set"


def command(name: str, kind: str = "write", wait_s: float = 0.1) -> LanCommandInput:
    return LanCommandInput.model_validate(
        {
            "printer_id": PRINTER,
            "name": name,
            "payload": {"print": {"command": name, "sequence_id": "0"}},
            "wait_s": wait_s,
            "kind": kind,
        }
    )


@pytest.fixture
async def client() -> AsyncIterator[Client]:
    async with temporal_client() as client:
        yield client


Answer = Callable[[LanCommandInput], LanCommandReply | Awaitable[LanCommandReply]]
Outcome = LanCommandReply | LanCommandPending | ApiError


async def _run(
    client: Client, answer: Answer, run: LanCommandRun, *, key: str | None = None, times: int = 1
) -> tuple[list[Outcome], list[str]]:
    sent: list[str] = []

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(input: LanCommandInput) -> LanCommandReply:
        sent.append(input.name)
        reply = answer(input)
        return await reply if inspect.isawaitable(reply) else reply

    queue = f"lan-command-{uuid.uuid4().hex[:8]}"
    outcomes: list[Outcome] = []
    async with Worker(
        client,
        task_queue=queue,
        workflows=[LanCommandWorkflow],
        activities=[lan_command],
        workflow_runner=sandboxed_runner(),
    ):
        for _ in range(times):
            try:
                outcome = await execute_lan_commands(
                    client, queue, PRINTER, run, kind=KIND, key=key
                )
                if isinstance(outcome, LanCommandPending):
                    outcomes.append(outcome)
                else:
                    outcomes.extend(outcome.replies)
            except ApiError as error:
                outcomes.append(error)
    return outcomes, sent


def _raises(error: ApplicationError) -> Answer:
    def answer(_: LanCommandInput) -> LanCommandReply:
        raise error

    return answer


def test_a_commands_timeout_is_connect_wait_and_margin() -> None:
    write = command("extrusion_cali_set", wait_s=6.0)
    assert command_timeout(write) == timedelta(seconds=MQTT_TIMEOUT + 6.0 + 2.0)
    read = command("extrusion_cali_get", kind="read", wait_s=5.0)
    # Three tries, each its own connection, and two pauses of 0.5 s.
    assert command_timeout(read) == timedelta(seconds=3 * (MQTT_TIMEOUT + 5.0) + 1.0 + 2.0)
    run = LanCommandRun(commands=[write, read])
    assert run_timeout(run) == command_timeout(write) + command_timeout(read)


def test_the_id_names_the_printer_the_route_kind_and_the_key() -> None:
    """P63: the id's middle part is the route's kind, never the body's commands."""
    key = hashlib.sha256(b"k1").hexdigest()[:32]
    assert lan_command_id(PRINTER, "slot-configure", "k1") == (
        f"lan-command-printer-1-slot-configure-{key}"
    )
    assert lan_command_id(PRINTER, KIND, "k1") == lan_command_id(PRINTER, KIND, "k1")
    assert lan_command_id(PRINTER, KIND, "k2") != lan_command_id(PRINTER, KIND, "k1")
    assert lan_command_id(PRINTER, "kprofile-delete", "k1") != lan_command_id(PRINTER, KIND, "k1")
    assert lan_command_id(PRINTER, KIND, None) != lan_command_id(PRINTER, KIND, None)


#: The agent's check of a command id (`agent/src/tools/printerCommand.ts` `COMMAND_ID`).
AGENT_COMMAND_ID = re.compile(r"^lan-command-[A-Za-z0-9_+-]{1,480}$")


@pytest.mark.parametrize("kind", get_args(LanCommandKind))
@pytest.mark.parametrize("key", ["a/b", "../x", "key with spaces", "\u00fc?#%", "k" * 200])
def test_any_key_makes_an_id_the_read_route_and_the_agent_take(
    key: str, kind: LanCommandKind
) -> None:
    """The key is hashed into the id: a `/` or another character the
    ``GET /printers/{id}/commands/{command_id}`` path or the agent refuses never reaches it.
    Every route kind holds only characters the agent takes."""
    printer = "0b7a3a52-0000-4000-8000-000000000001"
    command_id = lan_command_id(printer, kind, key)
    assert AGENT_COMMAND_ID.match(command_id), command_id
    assert command_id.startswith(f"lan-command-{printer}-")
    assert command_id == lan_command_id(printer, kind, key)


@pytest.mark.requires_temporal
async def test_two_first_sends_of_one_key_with_other_commands_start_one_run(
    client: Client,
) -> None:
    """P63: two first sends of one key on one route at once, whose bodies make two and three
    commands, are one workflow: the printer gets the first run's commands once, and both
    answer that run."""
    two = LanCommandRun(
        commands=[command("ams_filament_setting"), command("extrusion_cali_sel")],
        answer={"body": "two"},
    )
    three = LanCommandRun(
        commands=[
            command("ams_filament_setting"),
            command("extrusion_cali_sel"),
            command("extrusion_cali_set"),
        ],
        answer={"body": "three"},
    )
    sent: list[str] = []
    release = asyncio.Event()

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(input: LanCommandInput) -> LanCommandReply:
        await release.wait()
        sent.append(input.name)
        return LanCommandReply(confirmed=True)

    queue = f"lan-command-{uuid.uuid4().hex[:8]}"
    async with Worker(
        client,
        task_queue=queue,
        workflows=[LanCommandWorkflow],
        activities=[lan_command],
        workflow_runner=sandboxed_runner(),
    ):
        key = f"race-{uuid.uuid4().hex}"
        both = asyncio.gather(
            start_lan_commands(client, queue, PRINTER, two, kind="slot-configure", key=key),
            start_lan_commands(client, queue, PRINTER, three, kind="slot-configure", key=key),
        )
        await asyncio.sleep(0.5)
        release.set()
        (first, first_run), (second, second_run) = await both
    assert first_run == second_run
    assert first == second
    assert sent == [c.name for c in first_run.commands]


@pytest.mark.requires_temporal
async def test_a_key_reused_on_another_route_is_another_run(client: Client) -> None:
    """P9, P63: one key on two routes is two workflows, each sent once."""
    run = LanCommandRun(commands=[command("extrusion_cali_set")])
    other = LanCommandRun(commands=[command("extrusion_cali_del")])
    sent: list[str] = []

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(input: LanCommandInput) -> LanCommandReply:
        sent.append(input.name)
        return LanCommandReply(confirmed=True)

    queue = f"lan-command-{uuid.uuid4().hex[:8]}"
    async with Worker(
        client,
        task_queue=queue,
        workflows=[LanCommandWorkflow],
        activities=[lan_command],
        workflow_runner=sandboxed_runner(),
    ):
        key = f"reused-{uuid.uuid4().hex}"
        _, set_run = await start_lan_commands(
            client, queue, PRINTER, run, kind="kprofile-set", key=key
        )
        _, delete_run = await start_lan_commands(
            client, queue, PRINTER, other, kind="kprofile-delete", key=key
        )
    assert (set_run, delete_run) == (run, other)
    assert sent == ["extrusion_cali_set", "extrusion_cali_del"]


@pytest.mark.requires_temporal
async def test_the_commands_run_in_order(client: Client) -> None:
    run = LanCommandRun(commands=[command("ams_filament_setting"), command("extrusion_cali_sel")])
    outcomes, sent = await _run(
        client, lambda input: LanCommandReply(confirmed=input.name == "ams_filament_setting"), run
    )
    assert sent == ["ams_filament_setting", "extrusion_cali_sel"]
    assert [o.confirmed for o in outcomes if isinstance(o, LanCommandReply)] == [True, False]


@pytest.mark.requires_temporal
async def test_a_refusal_stops_the_rest_and_is_409(client: Client) -> None:
    run = LanCommandRun(commands=[command("ams_filament_setting"), command("extrusion_cali_sel")])
    refused = ApplicationError(
        "H2C refused ams_filament_setting: ERROR STATE.", type=LAN_REFUSED, non_retryable=True
    )
    [outcome], sent = await _run(client, _raises(refused), run)
    assert sent == ["ams_filament_setting"]
    assert isinstance(outcome, ApiError)
    assert outcome.status == status.HTTP_409_CONFLICT
    assert outcome.extensions["code"] == "printer_refused"
    assert "ERROR STATE" in outcome.detail


@pytest.mark.requires_temporal
async def test_a_later_failure_names_the_commands_the_printer_confirmed(client: Client) -> None:
    """P61: a configure whose second command is refused still changed the slot with its
    first, so the problem says which earlier commands the printer confirmed."""
    run = LanCommandRun(
        commands=[
            command("ams_filament_setting"),
            command("ams_filament_setting"),
            command("extrusion_cali_sel"),
        ]
    )
    refused = ApplicationError(
        "H2C refused extrusion_cali_sel: busy.", type=LAN_REFUSED, non_retryable=True
    )
    replies = iter([LanCommandReply(confirmed=True), LanCommandReply(confirmed=False)])

    def answer(input: LanCommandInput) -> LanCommandReply:
        if input.name == "extrusion_cali_sel":
            raise refused
        return next(replies)

    [outcome], sent = await _run(client, answer, run)
    assert sent == ["ams_filament_setting", "ams_filament_setting", "extrusion_cali_sel"]
    assert isinstance(outcome, ApiError)
    assert outcome.extensions["code"] == "printer_refused"
    assert outcome.detail.startswith("H2C refused extrusion_cali_sel: busy.")
    assert "confirmed ams_filament_setting" in outcome.detail
    assert "unacknowledged: ams_filament_setting" in outcome.detail
    assert outcome.extensions["earlier_commands"] == ["ams_filament_setting"] * 2


@pytest.mark.requires_temporal
@pytest.mark.parametrize(
    ("kind", "code"), [(LAN_NO_ANSWER, "printer_no_answer"), (LAN_UNSURE, "printer_unreachable")]
)
async def test_no_answer_and_unreachable_are_502(client: Client, kind: str, code: str) -> None:
    run = LanCommandRun(commands=[command("extrusion_cali_get", kind="read")])
    failed = ApplicationError("H2C did not answer.", type=kind, non_retryable=True)
    [outcome], _ = await _run(client, _raises(failed), run)
    assert isinstance(outcome, ApiError)
    assert outcome.status == status.HTTP_502_BAD_GATEWAY
    assert outcome.extensions["code"] == code


@pytest.mark.requires_temporal
@pytest.mark.parametrize("problem_status", [409, 503])
async def test_the_printer_rows_refusals_keep_their_status(
    client: Client, problem_status: int
) -> None:
    detail = "This printer is no longer linked over the LAN. Link it again in Settings > Printers."
    problem = PrintRunError(status=problem_status, title="Conflict", detail=detail)
    failed = ApplicationError(detail, problem, type=FAILED, non_retryable=True)
    [outcome], _ = await _run(client, _raises(failed), LanCommandRun(commands=[command("x")]))
    assert isinstance(outcome, ApiError)
    assert outcome.status == problem_status
    assert outcome.detail == detail
    assert outcome.extensions["code"] == (
        "not_lan_linked" if problem_status == 409 else "lan_unavailable"
    )


@pytest.mark.requires_temporal
async def test_a_resent_key_publishes_once_and_answers_the_first_outcome(client: Client) -> None:
    run = LanCommandRun(commands=[command("extrusion_cali_set")])
    outcomes, sent = await _run(
        client, lambda _: LanCommandReply(confirmed=True), run, key="resend-1", times=2
    )
    assert sent == ["extrusion_cali_set"]
    assert [o.confirmed for o in outcomes if isinstance(o, LanCommandReply)] == [True, True]


@pytest.mark.requires_temporal
async def test_a_resent_key_of_a_failed_run_answers_its_failure(client: Client) -> None:
    run = LanCommandRun(commands=[command("extrusion_cali_set")])
    refused = ApplicationError("refused: busy.", type=LAN_REFUSED, non_retryable=True)
    outcomes, sent = await _run(client, _raises(refused), run, key="resend-2", times=2)
    assert sent == ["extrusion_cali_set"]
    assert [o.extensions["code"] for o in outcomes if isinstance(o, ApiError)] == [
        "printer_refused",
        "printer_refused",
    ]


@pytest.fixture
def short_timeouts(monkeypatch: pytest.MonkeyPatch) -> None:
    """A command's start-to-close of about 0.7 s, so a stub that sleeps is timed out."""
    monkeypatch.setattr("scadbuddy.printers.lan_command_models.MQTT_TIMEOUT", 0.1)
    monkeypatch.setattr("scadbuddy.printers.lan_command_models.LAN_COMMAND_MARGIN", 0.5)


@pytest.fixture
def long_run(monkeypatch: pytest.MonkeyPatch) -> None:
    """A run's timeout well past its commands' sum, so a timed-out command's own activity
    timeout fails the run, never the run's timeout racing it."""
    monkeypatch.setattr(lan_command_module, "run_timeout", lambda _: timedelta(seconds=30))


def _sleeps(seconds: float) -> Answer:
    async def answer(_: LanCommandInput) -> LanCommandReply:
        await asyncio.sleep(seconds)
        return LanCommandReply(confirmed=True)

    return answer


@pytest.mark.requires_temporal
@pytest.mark.usefixtures("short_timeouts")
async def test_a_write_timed_out_is_unconfirmed_and_the_rest_still_run(client: Client) -> None:
    run = LanCommandRun(commands=[command("ams_filament_setting"), command("extrusion_cali_sel")])

    def answer(input: LanCommandInput) -> LanCommandReply | Awaitable[LanCommandReply]:
        if input.name == "ams_filament_setting":
            return _sleeps(5.0)(input)
        return LanCommandReply(confirmed=True)

    outcomes, sent = await _run(client, answer, run)
    assert sent == ["ams_filament_setting", "extrusion_cali_sel"]
    assert [o.confirmed for o in outcomes if isinstance(o, LanCommandReply)] == [False, True]


@pytest.mark.requires_temporal
@pytest.mark.usefixtures("short_timeouts", "long_run")
async def test_a_read_timed_out_is_no_answer(client: Client) -> None:
    run = LanCommandRun(commands=[command("extrusion_cali_get", kind="read", wait_s=0.0)])
    # Three tries of 0.1 s and two pauses: about 1.8 s.
    [outcome], _ = await _run(client, _sleeps(5.0), run)
    assert isinstance(outcome, ApiError)
    assert outcome.status == status.HTTP_502_BAD_GATEWAY
    assert outcome.extensions["code"] == "printer_no_answer"
    # N3: the read that timed out is the failure itself, not a command sent before it.
    assert "unacknowledged" not in outcome.detail


@pytest.mark.requires_temporal
@pytest.mark.usefixtures("short_timeouts", "long_run")
async def test_a_read_timed_out_after_a_write_names_only_the_write(client: Client) -> None:
    """N3: only a timed-out write is an earlier command; the timed-out read failed the run."""
    run = LanCommandRun(
        commands=[
            command("ams_filament_setting"),
            command("ams_get_rfid", kind="read", wait_s=0.0),
        ]
    )

    def answer(input: LanCommandInput) -> LanCommandReply | Awaitable[LanCommandReply]:
        return _sleeps(5.0)(input)

    [outcome], sent = await _run(client, answer, run)
    assert sent[0] == "ams_filament_setting" and "ams_get_rfid" in sent
    assert isinstance(outcome, ApiError)
    assert outcome.extensions["code"] == "printer_no_answer"
    assert "unacknowledged: ams_filament_setting." in outcome.detail
    assert "ams_get_rfid" not in outcome.detail.split("unacknowledged:", 1)[1]


@pytest.mark.requires_temporal
@pytest.mark.parametrize(("kind", "expect"), [("write", "unconfirmed"), ("read", "no_answer")])
async def test_a_run_that_timed_out_whole(
    client: Client, monkeypatch: pytest.MonkeyPatch, kind: str, expect: str
) -> None:
    monkeypatch.setattr(lan_command_module, "run_timeout", lambda _: timedelta(seconds=0.5))
    run = LanCommandRun(commands=[command("extrusion_cali_set", kind=kind)])
    [outcome], _ = await _run(client, _sleeps(3.0), run)
    if expect == "unconfirmed":
        assert isinstance(outcome, LanCommandReply)
        assert not outcome.confirmed
    else:
        assert isinstance(outcome, ApiError)
        assert outcome.status == status.HTTP_502_BAD_GATEWAY
        assert outcome.extensions["code"] == "printer_no_answer"


@pytest.mark.requires_temporal
async def test_a_changed_certificate_is_409_printer_cert_changed(client: Client) -> None:
    changed = ApplicationError("link it again", type=LAN_CERT_CHANGED, non_retryable=True)
    [outcome], _ = await _run(client, _raises(changed), LanCommandRun(commands=[command("x")]))
    assert isinstance(outcome, ApiError)
    assert outcome.status == status.HTTP_409_CONFLICT
    assert outcome.extensions["code"] == "printer_cert_changed"


@pytest.mark.requires_temporal
async def test_a_run_past_the_route_wait_is_pending_then_read(
    client: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0.2)
    run = LanCommandRun(commands=[command("extrusion_cali_set")])
    queue = f"lan-command-{uuid.uuid4().hex[:8]}"
    # The command answers only once the test has read it pending twice: no race with a sleep.
    release = asyncio.Event()

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(input: LanCommandInput) -> LanCommandReply:
        await release.wait()
        return LanCommandReply(confirmed=True)

    async with Worker(
        client,
        task_queue=queue,
        workflows=[LanCommandWorkflow],
        activities=[lan_command],
        workflow_runner=sandboxed_runner(),
    ):
        pending = await execute_lan_commands(client, queue, PRINTER, run, kind=KIND, key="slow-1")
        assert isinstance(pending, LanCommandPending)
        assert pending.workflow_id == lan_command_id(PRINTER, KIND, "slow-1")
        still, _ = await read_lan_commands(client, PRINTER, pending.workflow_id)
        assert isinstance(still, LanCommandPending)
        release.set()
        await client.get_workflow_handle(pending.workflow_id).result()
        done, _ = await read_lan_commands(client, PRINTER, pending.workflow_id)
    assert not isinstance(done, LanCommandPending)
    assert [reply.confirmed for reply in done.replies] == [True]


@pytest.mark.requires_temporal
async def test_a_read_of_another_printers_command_is_404(client: Client) -> None:
    run = LanCommandRun(commands=[command("extrusion_cali_set")])
    outcomes, _ = await _run(client, lambda _: LanCommandReply(confirmed=True), run, key="k404")
    assert outcomes
    with pytest.raises(ApiError) as raised:
        await read_lan_commands(client, "printer-2", lan_command_id(PRINTER, KIND, "k404"))
    assert raised.value.status == status.HTTP_404_NOT_FOUND
    with pytest.raises(ApiError) as missing:
        await read_lan_commands(client, PRINTER, f"lan-command-{PRINTER}-x-none")
    assert missing.value.status == status.HTTP_404_NOT_FOUND


@pytest.mark.requires_temporal
async def test_a_closed_run_that_ended_whole_reads_its_history_once(
    client: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The follow route answers a terminated write from the run it was started with, and
    reads that run once (`read_lan_commands` hands it to the route's view too)."""
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0.2)
    run = LanCommandRun(commands=[command("extrusion_cali_set")])
    queue = f"lan-command-{uuid.uuid4().hex[:8]}"
    never = asyncio.Event()

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(input: LanCommandInput) -> LanCommandReply:
        await never.wait()
        return LanCommandReply(confirmed=True)

    async with Worker(
        client,
        task_queue=queue,
        workflows=[LanCommandWorkflow],
        activities=[lan_command],
        workflow_runner=sandboxed_runner(),
        graceful_shutdown_timeout=timedelta(seconds=0),
    ):
        pending = await execute_lan_commands(client, queue, PRINTER, run, kind=KIND, key="once-1")
        assert isinstance(pending, LanCommandPending)
        handle = client.get_workflow_handle(pending.workflow_id)
        await handle.terminate("test")
        reads = 0
        started_run = lan_command_module._started_run

        async def counted(*args: Any) -> LanCommandRun:
            nonlocal reads
            reads += 1
            return await started_run(*args)

        monkeypatch.setattr(lan_command_module, "_started_run", counted)
        outcome, started = await read_lan_commands(client, PRINTER, pending.workflow_id)
    assert isinstance(outcome, LanCommandOutcome)
    assert [reply.confirmed for reply in outcome.replies] == [False]
    assert started == run
    assert reads == 1


@pytest.mark.requires_temporal
@pytest.mark.parametrize("end", ["cancel", "terminate"])
@pytest.mark.parametrize(("kind", "expect"), [("write", "unconfirmed"), ("read", "no_answer")])
async def test_a_run_cancelled_or_terminated_answers_as_one_timed_out(
    client: Client, monkeypatch: pytest.MonkeyPatch, end: str, kind: str, expect: str
) -> None:
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0.2)
    run = LanCommandRun(commands=[command("extrusion_cali_set", kind=kind)])
    queue = f"lan-command-{uuid.uuid4().hex[:8]}"

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(input: LanCommandInput) -> LanCommandReply:
        await asyncio.sleep(30)
        return LanCommandReply(confirmed=True)

    async with Worker(
        client,
        task_queue=queue,
        workflows=[LanCommandWorkflow],
        activities=[lan_command],
        workflow_runner=sandboxed_runner(),
        graceful_shutdown_timeout=timedelta(seconds=0),
    ):
        pending = await execute_lan_commands(
            client, queue, PRINTER, run, kind=KIND, key=f"{end}-{kind}"
        )
        assert isinstance(pending, LanCommandPending)
        handle = client.get_workflow_handle(pending.workflow_id)
        if end == "cancel":
            await handle.cancel()
        else:
            await handle.terminate("test")
        for _ in range(50):
            outcome: LanCommandPending | LanCommandOutcome | ApiError
            try:
                outcome, _ = await read_lan_commands(client, PRINTER, pending.workflow_id)
            except ApiError as error:
                outcome = error
            if not isinstance(outcome, LanCommandPending):
                break
            await asyncio.sleep(0.1)
    if expect == "unconfirmed":
        assert isinstance(outcome, LanCommandOutcome)
        assert [reply.confirmed for reply in outcome.replies] == [False]
    else:
        assert isinstance(outcome, ApiError)
        assert outcome.status == status.HTTP_502_BAD_GATEWAY
        assert outcome.extensions["code"] == "printer_no_answer"
