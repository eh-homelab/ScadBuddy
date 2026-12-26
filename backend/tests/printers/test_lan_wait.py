"""``lan_wait`` keeps whether a report named the print across a retry (#4541, #4965)."""

from __future__ import annotations

import asyncio
import dataclasses
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from temporalio.testing import ActivityEnvironment

from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.printers.lan_models import LanStarted
from scadbuddy.printers.print_activities import LanActivities, LanDeps
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore
from scadbuddy.workflows.print_models import LanGiveWayInput, LanWaitInput

STARTED = LanStarted(
    subtask_name="scadbuddy-run-p1", started_at=datetime(2026, 10, 29, 12, tzinfo=UTC)
)
#: The printer idle under another print's name, seen after the start.
MOVED_ON = (
    {"gcode_state": "IDLE", "subtask_name": "theirs"},
    STARTED.started_at + timedelta(hours=3),
)


class Reports:
    def __init__(self, report: tuple[dict[str, Any], datetime]) -> None:
        self.report = report

    def get(self, printer_id: str) -> tuple[dict[str, Any], datetime]:
        return self.report


def _wait() -> LanActivities:
    deps = LanDeps(
        printers=cast(PrinterStore, None),
        settings_store=cast(SettingsStore, None),
        reports=cast(PrinterReportStore, Reports(MOVED_ON)),
        wait_poll=0.05,
    )
    return LanActivities(deps)


async def test_a_retry_that_had_seen_the_print_reads_another_name_as_its_end() -> None:
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, heartbeat_details=[True])
    async with asyncio.timeout(5):
        ended: LanStarted = await env.run(
            _wait().lan_wait, LanWaitInput(printer="p", started=STARTED)
        )
    assert ended.ended == "unknown" and ended.subtask_name == STARTED.subtask_name


class Rack:
    def __init__(self) -> None:
        self.settled: list[tuple[str, str | None, bool]] = []

    async def settle_lan(
        self, run_id: str, subtask_name: str | None = None, *, timed: bool = True
    ) -> int:
        self.settled.append((run_id, subtask_name, timed))
        return 1


@pytest.mark.parametrize(
    ("report", "timed"),
    [
        (({"gcode_state": "FINISH", "subtask_name": STARTED.subtask_name}, MOVED_ON[1]), True),
        (MOVED_ON, False),
    ],
    ids=["finished", "moved on"],
)
async def test_a_start_it_waited_out_settles_its_rack_picks(
    report: tuple[dict[str, Any], datetime], timed: bool
) -> None:
    """#4543: each copy's pick is settled as the printer ends it, so Least used counts
    its wear before the next copy is picked; timed only when the report said it ended."""
    rack = Rack()
    deps = LanDeps(
        printers=cast(PrinterStore, None),
        settings_store=cast(SettingsStore, None),
        reports=cast(PrinterReportStore, Reports(report)),
        rack=rack,  # type: ignore[arg-type]
        wait_poll=0.05,
    )
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, heartbeat_details=[True])
    started = STARTED.model_copy(update={"run_id": "run-1"})
    async with asyncio.timeout(5):
        await env.run(LanActivities(deps).lan_wait, LanWaitInput(printer="p", started=started))
    assert rack.settled == [("run-1", STARTED.subtask_name, timed)]


async def test_a_start_from_before_its_run_was_named_settles_nothing() -> None:
    rack = Rack()
    deps = LanDeps(
        printers=cast(PrinterStore, None),
        settings_store=cast(SettingsStore, None),
        reports=cast(PrinterReportStore, Reports(MOVED_ON)),
        rack=rack,  # type: ignore[arg-type]
        wait_poll=0.05,
    )
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, heartbeat_details=[True])
    async with asyncio.timeout(5):
        await env.run(LanActivities(deps).lan_wait, LanWaitInput(printer="p", started=STARTED))
    assert rack.settled == []


async def test_a_first_attempt_that_never_saw_the_print_keeps_waiting() -> None:
    beats: list[Any] = []
    env = ActivityEnvironment()
    env.on_heartbeat = lambda *details: beats.append(details)
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.3):
            await env.run(_wait().lan_wait, LanWaitInput(printer="p", started=STARTED))
    # What a retry would read: still not seen.
    assert beats and all(details == (False,) for details in beats)


class Order:
    """`PrintRunStore.moved_ahead`, answering each of ``answers`` once, then the last."""

    def __init__(self, *answers: bool | Exception) -> None:
        self.answers = list(answers)
        self.asked = 0

    async def queue_place(self, printer: str, run_id: str) -> int:
        return 1

    async def moved_ahead(self, printer: str, run_id: str) -> bool:
        self.asked += 1
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer


class Watched:
    """The report the printer's watch keeps: each of ``states`` once, then the last. The
    first was seen ``age`` ago (below zero: by a clock that runs ahead), and each other one a
    second after the one before it."""

    def __init__(self, *states: str, age: timedelta = timedelta(0)) -> None:
        seen = datetime.now(UTC) - age
        self.reports = [
            ({"gcode_state": state}, seen + timedelta(seconds=number))
            for number, state in enumerate(states)
        ]

    def get(self, printer_id: str) -> tuple[dict[str, Any], datetime] | None:
        if not self.reports:
            return None
        return self.reports.pop(0) if len(self.reports) > 1 else self.reports[0]


def _giving_way(
    monkeypatch: pytest.MonkeyPatch, order: Order, probes: list[bool], reports: Watched
) -> LanActivities:
    """Activities whose printer answers each question of whether it prints with the next of
    ``probes``; one asked past the last fails."""
    lan = _wait()
    lan.d.runs = order
    lan.d.reports = cast(PrinterReportStore, reports)

    async def printing(printer: str) -> bool:
        return probes.pop(0)

    monkeypatch.setattr(lan, "_prints", printing)
    return lan


@pytest.mark.parametrize(
    ("answers", "probes", "stored", "attempt", "gave_way", "asked"),
    [
        ([False], [], [], 1, False, 1),
        ([True, False], [False], [], 1, True, 2),
        # The run put before it has started: its print is waited out by the stored report,
        # and the printer is asked once (#11924). The first report is the one kept as the
        # printer answers, the print before's.
        ([True, False], [True], ["FINISH", "RUNNING", "PAUSE", "FINISH"], 1, True, 5),
        # Another run put before it meanwhile: the printer is asked again after it.
        ([True, False, True, False], [True, False], ["FINISH"], 1, True, 4),
        # An order that cannot be read holds a run that waits already, and no other.
        ([True, OSError("down"), False], [False], [], 1, True, 3),
        ([OSError("down")], [], [], 1, False, 1),
        # A retry that no heartbeat told of a wait reads the printer too.
        ([False], [True], ["RUNNING", "FINISH"], 2, True, 2),
        ([False], [False], [], 2, False, 1),
    ],
    ids=[
        "none",
        "ahead",
        "prints",
        "ahead-again",
        "unread-held",
        "unread",
        "retried-busy",
        "retried-idle",
    ],
)
async def test_a_run_gives_way_to_one_put_before_it(
    monkeypatch: pytest.MonkeyPatch,
    answers: list[bool | Exception],
    probes: list[bool],
    stored: list[str],
    attempt: int,
    gave_way: bool,
    asked: int,
) -> None:
    """#11779: it waits while a run put before it waits or prints, and says that it did."""
    order = Order(*answers)
    lan = _giving_way(monkeypatch, order, probes, Watched(*stored))
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, attempt=attempt)
    async with asyncio.timeout(5):
        answer = await env.run(lan.lan_give_way, LanGiveWayInput(printer="p", run_id="a" * 32))
    assert answer is gave_way
    assert (order.asked, probes) == (asked, [])


@pytest.mark.parametrize(
    ("states", "age"),
    [
        (["FINISH"], timedelta(minutes=1)),
        # #11969: seen before the answer too, by a watch whose host's clock runs ahead.
        (["FINISH"], timedelta(seconds=-20)),
        ([], timedelta(0)),
    ],
    ids=["older", "clock-ahead", "none"],
)
async def test_a_stored_report_older_than_the_printers_answer_ends_no_wait(
    monkeypatch: pytest.MonkeyPatch, states: list[str], age: timedelta
) -> None:
    """#11924: the printer said that it prints, and no report since says otherwise: the
    run goes on giving way, and asks the printer again only once that answer is stale."""
    order, reports = Order(True, False), Watched(*states, age=age)
    probes = [True]
    lan = _giving_way(monkeypatch, order, probes, reports)
    env, wait = ActivityEnvironment(), LanGiveWayInput(printer="p", run_id="a" * 32)
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.5):
            await env.run(lan.lan_give_way, wait)
    assert probes == [] and order.asked > 2

    monkeypatch.setattr("scadbuddy.printers.print_activities.STALE_AFTER", timedelta(0))
    probes = [True, True, False]
    lan = _giving_way(monkeypatch, Order(True, False), probes, reports)
    async with asyncio.timeout(5):
        assert await ActivityEnvironment().run(lan.lan_give_way, wait) is True
    assert probes == []


async def test_an_end_that_the_watch_keeps_as_the_printer_answers_is_not_missed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#11995: the report of the print's end comes after the printer said that it prints and
    before the kept report is read, so no newer one tells of the end: the printer does, asked
    again once its answer is stale."""
    reports, probes = Watched("RUNNING"), [True, False]
    lan = _giving_way(monkeypatch, Order(True, False), probes, reports)

    async def printing(printer: str) -> bool:
        reports.reports = [({"gcode_state": "FINISH"}, datetime.now(UTC))]
        return probes.pop(0)

    monkeypatch.setattr(lan, "_prints", printing)
    monkeypatch.setattr("scadbuddy.printers.print_activities.STALE_AFTER", timedelta(seconds=0.3))
    async with asyncio.timeout(5):
        assert await ActivityEnvironment().run(
            lan.lan_give_way, LanGiveWayInput(printer="p", run_id="a" * 32)
        )
    assert probes == []


async def test_a_retry_that_was_giving_way_reads_the_printer_and_says_so(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#11779: the heartbeat keeps that it waited, so the plate is asked for after it."""
    lan = _wait()
    lan.d.runs = Order(False)

    async def printing(printer: str) -> bool:
        return False

    monkeypatch.setattr(lan, "_prints", printing)
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, heartbeat_details=[True], attempt=2)
    async with asyncio.timeout(5):
        assert await env.run(lan.lan_give_way, LanGiveWayInput(printer="p", run_id="a" * 32))
