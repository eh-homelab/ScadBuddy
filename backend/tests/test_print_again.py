"""#9480: the sliced file a print printed, which Print again opens the print dialog on
(`api/print_history.py` `_sliced_file_id`). Only a file named exactly is this print's:
another plate's never is."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, cast

import pytest

from scadbuddy.api.print_history import _again_seed, _sliced_file_id
from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.models import NozzleChoice, SlotChoice
from scadbuddy.bambuddy.print_links import LanArchiveLink, LinkedPrint, PrintSend
from scadbuddy.bambuddy.print_run import PrintRunResult, RecordedChoices
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.bambuddy.runs import PrintRun
from scadbuddy.printers.lan_models import LanStarted

OUTPUT = "a" * 32
SUBJECT = f"output:{OUTPUT}"
STARTED = datetime(2026, 12, 1, tzinfo=UTC)


class Links:
    """The reads `_sliced_file_id` makes of `PrintLinkStore`."""

    def __init__(
        self, sends: list[PrintSend] | None = None, start: LanArchiveLink | None = None
    ) -> None:
        self._sends = sends or []
        self._start = start

    async def send(self, queue_item_id: int) -> PrintSend | None:
        return next((s for s in self._sends if s.queue_item_id == queue_item_id), None)

    async def run_sends(self, subject: Any, run_id: str) -> list[PrintSend]:
        return [s for s in self._sends if s.run_id == run_id]

    async def lan_start(self, archive_id: int) -> LanArchiveLink | None:
        return self._start


def run(**result: Any) -> PrintRun:
    return PrintRun(
        id="r1",
        subject=SUBJECT,
        status="succeeded",
        created_at=STARTED,
        result=PrintRunResult(library_file_id=1, copies=1, **result),
    )


def linked(**fields: Any) -> LinkedPrint:
    return LinkedPrint(archive_id=40, matched_by="queue_item", subject=SUBJECT, **fields)


def started(name: str, plate: int, sliced: int | None = None) -> LanStarted:
    return LanStarted(
        subtask_name=name, started_at=STARTED, plate_id=plate, sliced_library_file_id=sliced
    )


async def sliced(links: Links, link: LinkedPrint, printed: PrintRun) -> int | None:
    return await _sliced_file_id(cast(Any, links), link, printed)


@pytest.mark.parametrize(("item", "expected"), [(51, 77), (52, None)])
async def test_a_queued_print_takes_the_runs_file_for_the_first_plate_only(
    item: int, expected: int | None
) -> None:
    links = Links(
        sends=[
            PrintSend(queue_item_id=51, plate_id=1, run_id="r1"),
            PrintSend(queue_item_id=52, plate_id=2, run_id="r1"),
        ]
    )
    printed = run(queue_item_ids=[51, 52], sliced_library_file_id=77)

    assert await sliced(links, linked(queue_item_id=item), printed) == expected


async def test_a_send_of_another_run_names_no_file() -> None:
    links = Links(sends=[PrintSend(queue_item_id=51, plate_id=1, run_id="r0")])

    assert await sliced(links, linked(queue_item_id=51), run(sliced_library_file_id=77)) is None


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        # The start's own file (#8618).
        ("scadbuddy-r1-p2", 82),
        # A start of the first plate that names none takes the run's.
        ("scadbuddy-r1-p1", 77),
        # Another plate's start that names none: never the first plate's file.
        ("scadbuddy-r1-p3", None),
    ],
)
async def test_a_lan_print_takes_its_starts_file(name: str, expected: int | None) -> None:
    links = Links(start=LanArchiveLink(archive_id=40, run_id="r1", subtask_name=name))
    printed = run(
        path="native",
        sliced_library_file_id=77,
        lan=[
            started("scadbuddy-r1-p1", 1),
            started("scadbuddy-r1-p2", 2, sliced=82),
            started("scadbuddy-r1-p3", 3),
        ],
    )

    assert await sliced(links, linked(), printed) == expected


async def test_a_lan_start_of_another_run_names_no_file() -> None:
    links = Links(start=LanArchiveLink(archive_id=40, run_id="r0", subtask_name="x"))
    printed = run(path="native", sliced_library_file_id=77, lan=[started("x", 1)])

    assert await sliced(links, linked(), printed) is None


@pytest.mark.parametrize(("ids", "seeded"), [("sb", True), ("bb", False)])
def test_the_seed_takes_a_plan_of_sb_spools_only(ids: str, seeded: bool) -> None:
    """A plan of Bambuddy spool ids names no SB spool, so the dialog seeds its own."""
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=9)], ids=ids)  # type: ignore[arg-type]
    chosen = PrintChoices(nozzles=[NozzleChoice(size="0.4")])
    printed = run(request=RecordedChoices(filament_plan=plan, choices=chosen))

    seed = _again_seed(linked(plate_id=2), None, 1, printed)

    assert (seed.plate_id, seed.copies, seed.printer_id) == (2, 1, 1)
    assert (seed.filament_plan == plan) is seeded
    assert seed.choices == chosen
