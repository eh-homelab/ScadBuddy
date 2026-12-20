"""#977 — what each printer is doing now on /prints, whoever started it: every active
printer's live status from Bambuddy, a job ScadBuddy linked pointing at its print, and
a printer whose status cannot be read as a card saying so."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.models import PrinterStatus
from scadbuddy.bambuddy.print_links import PrintLink, PrintSend
from scadbuddy.bambuddy.print_run import PrintRunResult
from scadbuddy.bambuddy.printers_now import (
    PrinterNow,
    PrintersNow,
    has_archive_page,
    printers_now,
    with_lan_print,
)
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.printers.component import PRINTERS, Printers
from scadbuddy.printers.lan_models import LanStarted
from scadbuddy.printers.models import LanLink, PrinterCreate
from tests.api.test_send import API
from tests.api.test_send import configure as configure_bambuddy
from tests.bambuddy.conftest import recording
from tests.printers.conftest import KEK
from tests.support.printers import MERGED_BY

pytestmark = pytest.mark.requires_postgres

SERIAL = "01P00A000000001"
#: Bambu Studio's HMS tables for the strip's text (#9457), trimmed copies.
HMS_TABLES = Path(__file__).resolve().parents[1] / "fixtures" / "hms_tables"
NOW = "/api/v1/print/printers/now"


def configure(client: TestClient, *, version: str | None = "1.3.0") -> respx.Route:
    """Bambuddy configured, with nothing on its queue printing: the strip reads that
    queue once for its marks (#3741). Bambuddy reports ``version``, which says whether
    it has a page per archive (#3743); ``None`` is a version it does not answer. Only
    inside ``respx.mock``. Returns the version's route."""
    configure_bambuddy(client)
    respx.get(f"{API}/queue/", params={"status": "printing"}).mock(
        return_value=httpx.Response(200, json=[])
    )
    return answer_version(version)


def answer_version(version: str | None = "1.3.0") -> respx.Route:
    """Bambuddy reports ``version`` (#3743); ``None`` is a version it does not answer."""
    return respx.get(f"{API}/updates/version").mock(
        return_value=(
            httpx.Response(500)
            if version is None
            else httpx.Response(200, json={"version": version, "repo": "maziggy/bambuddy"})
        )
    )


def printer(printer_id: int, *, active: bool = True) -> dict[str, Any]:
    return {
        **recording("printers.json")[0],
        "id": printer_id,
        "name": f"P{printer_id}",
        "is_active": active,
    }


def status(printer_id: int, **fields: Any) -> dict[str, Any]:
    return {
        **recording("printer-status.json"),
        "id": printer_id,
        "name": f"P{printer_id}",
        **fields,
    }


@respx.mock
def test_every_active_printer_says_what_it_is_doing(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200, json=[printer(1), printer(2), printer(3), printer(4, active=False)]
        )
    )
    # 1: running archive 13, which ScadBuddy linked (the recorded status).
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    # 2: the 2026-10-01 pause: spaghetti detection and AMS feed resistance, archive 90,
    # started from Bambuddy.
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(
            200,
            json=status(
                2,
                state="PAUSE",
                progress=32.0,
                layer_num=9,
                total_layers=90,
                remaining_time=81,
                subtask_name="Bracket",
                current_archive_id=90,
                hms_errors=[
                    {
                        "code": "0x8042",
                        "full_code": "0C008042",
                        "severity": 2,
                        "description": "Spaghetti detected",
                        "actions": ["RESUME_PRINTING_DEFECTS", "STOP_PRINTING"],
                    },
                    {"code": "0x25", "full_code": "0700220000020025", "description": None},
                ],
            ),
        )
    )
    respx.get(f"{API}/printers/3/status").mock(
        return_value=httpx.Response(500, json={"detail": "boom"})
    )
    never = respx.get(f"{API}/printers/4/status")
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    asyncio.run(
        state.print_links.record(
            PrintSubject.library(1630), PrintLink(archive_id=13, matched_by="queue_item")
        )
    )

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    cards = {card["printer_id"]: card for card in response.json()["printers"]}
    assert set(cards) == {1, 2, 3}
    assert not never.called

    running = cards[1]
    assert running["activity"] == "printing"
    assert running["job_name"] == "Name_Keychain_Font_Basic_Plate_1"
    assert (running["progress"], running["layer"], running["total_layers"]) == (55.0, 40, 79)
    assert running["remaining_minutes"] == 50
    assert (running["archive_id"], running["linked"], running["bambuddy_url"]) == (13, True, None)

    paused = cards[2]
    assert paused["activity"] == "paused"
    assert (paused["archive_id"], paused["linked"]) == (90, False)
    # #3743: Bambuddy 1.3.0 has a page per archive (`archives/:id`).
    assert paused["bambuddy_url"] == "https://bambuddy.test/archives/90"
    assert [(hms["code"], hms["description"]) for hms in paused["hms"]] == [
        ("0C008042", "Spaghetti detected"),
        ("0700220000020025", None),
    ]

    assert cards[3]["activity"] == "unknown"
    assert cards[3]["error"]
    # #3632: a failed read does not know the plate is clear, so it never says so.
    assert cards[3]["awaiting_plate_clear"] is None

    # #3742: a job not ScadBuddy's shows Bambuddy's cover (its status's `cover_url`)
    # through ScadBuddy's farm proxy, keyed by the job's archive; a failed read shows none.
    assert running["picture"] == "/api/v1/farm/printers/1/cover?archive=13"
    assert paused["picture"] == "/api/v1/farm/printers/2/cover?archive=90"
    assert cards[3]["picture"] is None


@respx.mock
def test_a_cover_is_keyed_by_its_print_not_its_name(client: TestClient) -> None:
    """#3742 review: Bambu job names repeat, so a cover is keyed by its archive, one per
    print (Bambuddy's ``current_archive_id`` while it runs or is paused): two jobs of one
    name have two covers. With no archive the job's name keys it, and with neither
    nothing does; the route then lets no browser keep it (`api/farm.py`)."""
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[printer(p) for p in (1, 2, 3, 4)])
    )
    name = "Name_Keychain_Font_Basic_Plate_1"
    jobs: dict[int, dict[str, Any]] = {
        1: {"subtask_name": name, "current_archive_id": 13},
        2: {"subtask_name": name, "current_archive_id": 14},
        3: {"subtask_name": name, "current_archive_id": None},
        4: {"subtask_name": None, "current_print": None, "current_archive_id": None},
    }
    for printer_id, fields in jobs.items():
        respx.get(f"{API}/printers/{printer_id}/status").mock(
            return_value=httpx.Response(200, json=status(printer_id, **fields))
        )

    response = client.get(NOW)

    assert response.status_code == 200, response.text
    cards = {card["printer_id"]: card["picture"] for card in response.json()["printers"]}
    assert cards == {
        1: "/api/v1/farm/printers/1/cover?archive=13",
        2: "/api/v1/farm/printers/2/cover?archive=14",
        3: f"/api/v1/farm/printers/3/cover?job={name}",
        4: "/api/v1/farm/printers/4/cover",
    }


@respx.mock
def test_a_job_bambuddy_gives_no_cover_has_no_picture(client: TestClient) -> None:
    """#3742: Bambuddy names a cover only while a job is running or paused
    (`cover_url`); an idle printer, or a job it gives none, has no picture."""
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[printer(1), printer(2)])
    )
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, cover_url=None))
    )
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(200, json=status(2, state="IDLE", subtask_name=None))
    )

    response = client.get(NOW)

    assert response.status_code == 200, response.text
    cards = {card["printer_id"]: card for card in response.json()["printers"]}
    assert (cards[1]["activity"], cards[1]["picture"]) == ("printing", None)
    assert (cards[2]["activity"], cards[2]["picture"]) == ("idle", None)


@pytest.mark.parametrize(
    ("version", "has_page"),
    [
        ("1.2.5.7", False),
        ("1.2.6b1", False),  # prod on 2026-11-09
        ("1.3.0b1", False),  # ed72611, before the route
        # 2be2b26 set it before the route and 666f78f replaced it after: either.
        ("1.3.1b1", False),
        ("1.3.0", True),  # 666f78f, after the route
        ("v1.3.0", True),
        ("1.3.1", True),
        ("1.3.2b1", True),
        ("1.3.2b1-daily.20261201", True),
        ("1.2.6b1-daily.20261001", False),
        ("1.4", True),
        ("unknown", False),
        ("", False),
        (None, False),
    ],
)
def test_which_bambuddy_has_a_page_per_archive(version: str | None, has_page: bool) -> None:
    assert has_archive_page(version) is has_page


def _bambuddy_job(archive_id: int = 90) -> None:
    """One printer, printing archive ``archive_id``, which ScadBuddy did not link."""
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(2)]))
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(
            200, json=status(2, subtask_name="Bracket", current_archive_id=archive_id)
        )
    )


@pytest.mark.parametrize(
    ("version", "url"),
    [
        # Before `archives/:id` (maziggy/bambuddy d43bf57): the archives page.
        ("1.2.6b1", "https://bambuddy.test/archives"),
        ("1.2.5.7", "https://bambuddy.test/archives"),
        # Not answered: the page every Bambuddy has.
        (None, "https://bambuddy.test/archives"),
        ("1.3.0", "https://bambuddy.test/archives/90"),
    ],
)
@respx.mock
def test_a_bambuddy_job_links_its_archive_only_where_bambuddy_has_that_page(
    client: TestClient, version: str | None, url: str
) -> None:
    configure(client, version=version)
    _bambuddy_job()

    cards = client.get(NOW).json()["printers"]

    assert [(card["archive_id"], card["bambuddy_url"]) for card in cards] == [(90, url)]
    # #5840: the card says whether the link is the archive's own page.
    assert cards[0]["bambuddy_archive_page"] is url.endswith("/archives/90")


@pytest.mark.parametrize(
    "answer",
    [
        {"json": ["1.3.0"]},
        {"json": "1.3.0"},
        {"json": 130},
        {"json": None},
        {"text": "<html>Bambuddy</html>"},
    ],
    ids=["array", "string", "number", "null", "not-json"],
)
@respx.mock
def test_a_version_body_that_is_not_an_object_gives_the_archives_page(
    client: TestClient, answer: dict[str, Any]
) -> None:
    """#5840: a 200 whose body is not an object, or not JSON (#5841), is no version,
    never a failed strip."""
    version = configure(client)
    # Built here, not at collection: a response is read once, so none is shared.
    version.mock(return_value=httpx.Response(200, **answer))
    _bambuddy_job()

    response = client.get(NOW)

    assert response.status_code == 200, response.text
    [card] = response.json()["printers"]
    assert (card["bambuddy_url"], card["bambuddy_archive_page"]) == (
        "https://bambuddy.test/archives",
        False,
    )


@pytest.mark.parametrize("version", ["1.2.6b1", None], ids=["read", "failed"])
@respx.mock
def test_bambuddys_version_is_read_once_not_on_every_poll(
    client: TestClient, version: str | None
) -> None:
    """A failed read is kept too (#5840): it is not asked again on every poll."""
    route = configure(client, version=version)
    _bambuddy_job()

    for _ in range(3):
        assert client.get(NOW).status_code == 200

    assert route.call_count == 1


@respx.mock
def test_a_strip_with_no_bambuddy_archive_does_not_ask_the_version(client: TestClient) -> None:
    version = configure(client)
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(1)]))
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, state="IDLE"))
    )

    assert client.get(NOW).status_code == 200
    assert not version.called


@respx.mock
def test_an_idle_printer_names_no_job(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(1)]))
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, state="FINISH", progress=100.0))
    )

    card = client.get("/api/v1/print/printers/now").json()["printers"][0]

    assert card["activity"] == "finished"
    assert card["job_name"] is None and card["progress"] is None and card["archive_id"] is None


DRIFTED = {
    "state": "PAUSE",
    "progress": "n/a",
    "remaining_time": 12.7,
    "layer_num": None,
    "total_layers": "90",
    "hms_errors": [
        {"code": 32834, "full_code": 201359426, "severity": "2", "actions": "STOP"},
        "garbage",
    ],
}


@respx.mock
def test_a_drifted_status_field_reads_as_unknown_not_a_failed_strip(client: TestClient) -> None:
    """#2750 review: an int HMS code, a fractional ``remaining_time`` or a non-dict HMS
    entry reads leniently, so neither /prints nor the print dialog's own status reads
    fail on a field they barely use."""
    configure(client)
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(1)]))
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, **DRIFTED))
    )

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    (card,) = response.json()["printers"]
    assert card["activity"] == "paused" and card["error"] is None
    assert (card["progress"], card["remaining_minutes"], card["total_layers"]) == (None, 12, 90)
    assert [hms["code"] for hms in card["hms"]] == ["201359426"]


def test_the_print_dialogs_status_read_takes_the_same_drifted_payload() -> None:
    """#2967 review: the print decisions read ``PrinterStatus`` directly, so the drifted
    payload must validate there too, not only on /prints."""
    read = PrinterStatus.model_validate(status(1, **DRIFTED))

    assert (read.progress, read.remaining_time, read.total_layers) == (None, 12, 90)
    assert [error.full_code for error in read.hms_errors] == ["201359426"]


@pytest.mark.parametrize(("sent", "read"), [(True, True), (False, False), ("yes", None), (1, None)])
def test_the_plate_flag_is_unknown_unless_it_is_a_bool(sent: Any, read: bool | None) -> None:
    """#3632: a drifted ``awaiting_plate_clear`` is unknown, never a quiet "no"."""
    assert (
        PrinterStatus.model_validate(status(1, awaiting_plate_clear=sent)).awaiting_plate_clear
        is read
    )


def test_a_status_without_the_plate_flag_reads_as_not_waiting() -> None:
    without = {name: value for name, value in status(1).items() if name != "awaiting_plate_clear"}

    assert PrinterStatus.model_validate(without).awaiting_plate_clear is False


@respx.mock
def test_a_finished_plate_is_on_the_card(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(1)]))
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(
            200, json=status(1, state="FINISH", awaiting_plate_clear="pending")
        )
    )

    card = client.get("/api/v1/print/printers/now").json()["printers"][0]

    assert (card["activity"], card["awaiting_plate_clear"]) == ("finished", None)


def test_a_number_too_large_for_a_float_reads_as_unknown() -> None:
    """#2967 review: ``float()`` raises OverflowError, not ValueError, on a huge JSON int."""
    read = PrinterStatus.model_validate(status(1, progress=10**400, remaining_time=10**400))

    assert (read.progress, read.remaining_time) == (None, None)


@respx.mock
def test_a_status_body_that_is_not_json_is_that_printers_card(client: TestClient) -> None:
    """#2967 review: a proxy error page in place of JSON is one card, not a failed strip."""
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[printer(1), printer(2)])
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(200, text="<html>Bad gateway</html>")
    )

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    cards = {card["printer_id"]: card for card in response.json()["printers"]}
    assert cards[1]["activity"] == "printing"
    assert cards[2]["activity"] == "unknown"
    assert "can't read" in cards[2]["error"]


@respx.mock
def test_a_status_in_an_unreadable_shape_is_that_printers_card(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[printer(1), printer(2)])
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    # A field the print decisions do model, in a shape nothing coerces.
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(200, json=status(2, nozzles="not a list"))
    )

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    cards = {card["printer_id"]: card for card in response.json()["printers"]}
    assert cards[1]["activity"] == "printing"
    assert cards[2]["activity"] == "unknown"
    assert "can't read" in cards[2]["error"]


# --- the registry (#3823, plan 2026-10-16, Task 6) -------------------------------------


def _registry(client: TestClient) -> Printers:
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    return state.components.get(PRINTERS)


def _lan_printer(client: TestClient, serial: str = SERIAL, name: str = "Garage") -> str:
    """A LAN-linked row, written straight to the store (the link's probe is Task 3's)."""
    printers = _registry(client)
    printers.store.kek = KEK
    row = printers.store.create(PrinterCreate(serial=serial, name=name))
    printers.store.link_lan(
        row.id, LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32
    )
    return row.id


@respx.mock
def test_now_prefers_the_lan_report_when_both_links_are_set(client: TestClient) -> None:
    """D4 (hot-path plan, 2026-10-18): a fresh LAN report answers, and Bambuddy's
    status is never read for that printer."""
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}])
    )
    status_read = respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1))
    )
    pid = _lan_printer(client)
    _registry(client).reports.put(pid, {"gcode_state": "IDLE"}, datetime.now(UTC))

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert (card["id"], card["printer_id"]) == (pid, 1)
    assert (card["path"], card["activity"]) == ("native", "idle")
    assert "serial" not in card  # I6: the serial stays out of the strip
    assert not status_read.called


@respx.mock
def test_now_reads_bambuddy_for_a_bambuddy_only_printer(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}])
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert (card["printer_id"], card["path"], card["activity"]) == (1, "bambuddy", "printing")


@respx.mock
def test_now_reads_bambuddy_when_the_lan_report_is_stale(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}])
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    pid = _lan_printer(client)
    _registry(client).reports.put(
        pid, {"gcode_state": "IDLE"}, datetime.now(UTC) - timedelta(seconds=91)
    )

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert (card["id"], card["path"], card["activity"]) == (pid, "bambuddy", "printing")


@respx.mock
def test_now_with_bambuddy_down_still_lists_lan_printers(client: TestClient) -> None:
    """I1: an unreachable Bambuddy costs only what only it can say."""
    configure(client)
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(503))
    lan_only = _lan_printer(client, serial="01P00A000000002", name="Attic")
    _registry(client).reports.put(lan_only, {"gcode_state": "IDLE"}, datetime.now(UTC))
    both = _lan_printer(client)
    _registry(client).store.link_bambuddy(both, 1, by=MERGED_BY)
    _registry(client).reports.put(both, {"gcode_state": "RUNNING"}, datetime.now(UTC))
    bambuddy_only = _registry(client).store.ensure_bambuddy(
        2, serial="01P00A000000003", name="P2", model=None, by=MERGED_BY
    )

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    cards = {card["id"]: card for card in response.json()["printers"]}
    assert (cards[lan_only]["path"], cards[lan_only]["activity"]) == ("native", "idle")
    assert (cards[both]["path"], cards[both]["activity"]) == ("native", "printing")
    gone = cards[bambuddy_only.id]
    assert (gone["path"], gone["activity"], gone["printer_id"]) == ("bambuddy", "unknown", 2)
    assert gone["error"]


@respx.mock
def test_a_merged_printer_keeps_its_id_on_the_strip(client: TestClient) -> None:
    """I7: once Bambuddy reports the serial, the synthetic row's card becomes the row
    holding the serial, and nothing keeps the synthetic id."""
    configure(client)
    listing = respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": ""}])
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    (synthetic,) = client.get("/api/v1/print/printers/now").json()["printers"]
    mine = _registry(client).store.create(PrinterCreate(serial=SERIAL, name="Mine"))
    listing.mock(return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}]))

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert card["id"] == mine.id != synthetic["id"]
    assert _registry(client).store.get(synthetic["id"]) is None


@respx.mock
def test_every_bambuddy_printer_gets_a_registry_row(client: TestClient) -> None:
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200, json=[{**printer(1), "serial_number": SERIAL}, {**printer(2), "serial_number": ""}]
        )
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    respx.get(f"{API}/printers/2/status").mock(return_value=httpx.Response(200, json=status(2)))

    first = client.get("/api/v1/print/printers/now").json()["printers"]
    again = client.get("/api/v1/print/printers/now").json()["printers"]

    assert [card["id"] for card in first] == [card["id"] for card in again]
    serials = [_registry(client).store.require(card["id"]).serial for card in first]
    assert [card["printer_id"] for card in first] == [1, 2]
    assert serials == [SERIAL, "bambuddy-2"]
    assert len(_registry(client).store.list()) == 2


def test_now_uses_report_for_lan_only_printer(client: TestClient) -> None:
    pid = _lan_printer(client)
    _registry(client).reports.put(
        pid,
        {"gcode_state": "RUNNING", "mc_percent": 30, "subtask_name": "Bracket", "layer_num": 3},
        datetime.now(UTC),
    )

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert (card["id"], card["printer_id"], card["path"]) == (pid, None, "native")
    assert (card["activity"], card["job_name"], card["progress"]) == ("printing", "Bracket", 30.0)


def test_each_hms_code_has_bambu_studios_text_module_and_severity(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9457: a code the report sends with no text takes the text of Bambu Studio's table
    for the printer's type (the serial's first three characters); a code the table lists
    with no text is `listed`; one it lacks is neither."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    monkeypatch.setattr(state.settings, "slicer_profiles_dir", HMS_TABLES)
    pid = _lan_printer(client, serial="31B00A000000001")
    hms = [
        {"attr": 0x03000100, "code": 0x00010007},
        {"attr": 0x05000600, "code": 0x00020005},
        {"attr": 0x07002200, "code": 0x00020025},
    ]
    _registry(client).reports.put(pid, {"gcode_state": "PAUSE", "hms": hms}, datetime.now(UTC))

    (card,) = client.get(NOW).json()["printers"]

    shown = [
        (
            n["code"],
            n["description_source"],
            n["listed"],
            n["table"],
            n["module"],
            n["severity_label"],
        )
        for n in card["hms"]
    ]
    assert shown == [
        ("0300010000010007", "bambu_studio", True, True, "Motion controller", "fatal"),
        ("0500060000020005", None, True, True, "Mainboard", "serious"),
        ("0700220000020025", None, False, True, "AMS", "serious"),
    ]
    assert card["hms"][0]["description"].startswith("The heatbed temperature is abnormal")


def test_an_hms_code_of_a_printer_with_no_bambu_table_is_neither_listed_nor_tabled(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10977: a printer whose type has no table of Bambu Studio's answers `table` false,
    so the card does not call its code unknown."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    monkeypatch.setattr(state.settings, "slicer_profiles_dir", HMS_TABLES)
    pid = _lan_printer(client, serial="22E00A000000001")
    hms = [{"attr": 0x03000100, "code": 0x00010007}]
    _registry(client).reports.put(pid, {"gcode_state": "PAUSE", "hms": hms}, datetime.now(UTC))

    (card,) = client.get(NOW).json()["printers"]

    (code,) = card["hms"]
    assert (code["code"], code["listed"], code["table"], code["description_source"]) == (
        "0300010000010007",
        False,
        False,
        None,
    )


def test_a_lan_linked_virtual_printer_is_not_on_the_strip(client: TestClient) -> None:
    """#4747: a Bambuddy virtual printer is never counted as hardware, even with the
    LAN link prod's hand-made row has."""
    pid = _lan_printer(client, serial="09400A391800001", name="H2C virtual")
    with _registry(client).store.pool.connection() as conn:
        conn.execute(
            "UPDATE printers SET kind = 'bambuddy_virtual', bambuddy_vp_id = 1 WHERE id = %s",
            (pid,),
        )
    _registry(client).reports.put(pid, {"gcode_state": "IDLE"}, datetime.now(UTC))

    assert client.get("/api/v1/print/printers/now").json()["printers"] == []


def test_a_stale_report_is_offline(client: TestClient) -> None:
    """Review Focus 5: past `STALE_AFTER` without a report the card is offline."""
    pid = _lan_printer(client)
    _registry(client).reports.put(
        pid, {"gcode_state": "RUNNING"}, datetime.now(UTC) - timedelta(seconds=91)
    )

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert (card["path"], card["activity"]) == ("native", "offline")


def test_now_without_bambuddy_configured_still_lists_lan_printers(client: TestClient) -> None:
    reported = _lan_printer(client)
    silent = _lan_printer(client, serial="01P00A000000002", name="Attic")
    _registry(client).reports.put(reported, {"gcode_state": "IDLE"}, datetime.now(UTC))

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    cards = {card["id"]: card for card in response.json()["printers"]}
    assert (cards[reported]["path"], cards[reported]["activity"]) == ("native", "idle")
    assert (cards[silent]["path"], cards[silent]["activity"]) == ("none", "offline")


@respx.mock
def test_with_bambuddy_down_the_strip_hides_what_it_hid(client: TestClient) -> None:
    """#4186 re-review N4: an inactive or removed Bambuddy printer stays off the strip
    during an outage, from what Bambuddy last listed."""
    configure(client)
    listing = respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200,
            json=[
                {**printer(1), "serial_number": SERIAL},
                {**printer(2), "serial_number": "01P00A000000002"},
            ],
        )
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    respx.get(f"{API}/printers/2/status").mock(return_value=httpx.Response(200, json=status(2)))
    first = client.get("/api/v1/print/printers/now").json()["printers"]
    assert [card["printer_id"] for card in first] == [1, 2]
    listing.mock(
        return_value=httpx.Response(
            200,
            json=[
                {**printer(1), "serial_number": SERIAL},
                {**printer(2, active=False), "serial_number": "01P00A000000002"},
            ],
        )
    )
    assert [
        c["printer_id"] for c in client.get("/api/v1/print/printers/now").json()["printers"]
    ] == [1]
    listing.mock(return_value=httpx.Response(503))

    down = client.get("/api/v1/print/printers/now").json()["printers"]

    assert [(card["printer_id"], card["activity"]) for card in down] == [(1, "unknown")]


@respx.mock
def test_an_unlink_survives_the_strips_next_read(client: TestClient) -> None:
    """claude-review on #4186: the strip's `ensure_bambuddy` must not link the printer
    again by its serial, so the row stays unlinked and can be deleted."""
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}])
    )
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status(1)))
    created = client.post("/api/v1/printers", json={"serial": SERIAL, "name": "Mine"})
    pid = created.json()["id"]
    linked = client.put(f"/api/v1/printers/{pid}/bambuddy", json={"bambuddy_printer_id": 1})
    assert linked.status_code == 200, linked.text
    assert client.delete(f"/api/v1/printers/{pid}/bambuddy").status_code == 200

    strip = client.get("/api/v1/print/printers/now")

    assert strip.status_code == 200, strip.text
    assert client.get(f"/api/v1/printers/{pid}").json()["bambuddy_printer_id"] is None
    assert [card["printer_id"] for card in strip.json()["printers"]] == [1]  # still shown
    assert client.delete(f"/api/v1/printers/{pid}").status_code == 204


@respx.mock
def test_a_native_printer_never_asks_bambuddy_for_its_status(client: TestClient) -> None:
    """#4551: a row a run reaches natively is its LAN report's card even while that
    report is stale (its path is set to the LAN), and Bambuddy's status is read only for
    the Bambuddy-path printer beside it."""
    configure(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}, printer(2)])
    )
    native_status = respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1))
    )
    bambuddy_status = respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(200, json=status(2))
    )
    registry = _registry(client)
    pid = _lan_printer(client)
    registry.store.link_bambuddy(pid, 1, by=MERGED_BY)
    registry.reports.put(pid, {"gcode_state": "IDLE"}, datetime.now(UTC) - timedelta(seconds=91))
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]

    async def read() -> PrintersNow:
        async with client_for(state.settings_store.load()) as bambuddy:
            return await printers_now(
                bambuddy,
                state.print_links,
                registry.store,
                registry.reports,
                now=datetime.now(UTC),
                native=frozenset({pid}),
            )

    cards = {card.id: card for card in asyncio.run(read()).printers}

    assert cards[pid].path == "native"
    assert not native_status.called
    assert bambuddy_status.called
    assert [card.path for card in cards.values() if card.id != pid] == ["bambuddy"]


# --- #3741: the jobs ScadBuddy queued or started -------------------------------------


def printing_item(item_id: int, printer_id: int, archive_id: int) -> dict[str, Any]:
    """A queue item Bambuddy says is printing on ``printer_id``."""
    return {
        **recording("queue.json")[0],
        "id": item_id,
        "printer_id": printer_id,
        "archive_id": archive_id,
        "status": "printing",
    }


@respx.mock
def test_a_job_whose_queue_item_scadbuddy_sent_is_marked(client: TestClient) -> None:
    """#3741: a Bambuddy card is marked by the queue item Bambuddy says it prints, when a
    ScadBuddy run sent that item. A linked archive alone marks nothing: Bambuddy's
    reprint of it prints the same archive (printer 2, its item not ScadBuddy's), and a
    job with no printing item may be one too (printer 3)."""
    configure_bambuddy(client)
    answer_version()
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[printer(1), printer(2), printer(3)])
    )
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, current_archive_id=13))
    )
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(
            200, json=status(2, state="PAUSE", subtask_name="Bracket", current_archive_id=90)
        )
    )
    respx.get(f"{API}/printers/3/status").mock(
        return_value=httpx.Response(200, json=status(3, current_archive_id=91))
    )
    printing = respx.get(f"{API}/queue/", params={"status": "printing"}).mock(
        return_value=httpx.Response(
            200, json=[printing_item(300, 1, 13), printing_item(301, 2, 90)]
        )
    )
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    output = PrintSubject.output("o" * 32)

    async def seed() -> None:
        await state.print_links.record_sends(output, [PrintSend(queue_item_id=300, plate_id=1)])
        for archive_id in (13, 90, 91):
            await state.print_links.record(
                output, PrintLink(archive_id=archive_id, matched_by="content_hash")
            )

    asyncio.run(seed())

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    assert printing.call_count == 1  # one read for every card
    cards = {card["printer_id"]: card for card in response.json()["printers"]}
    assert cards[1]["scadbuddy"] == {
        "subject": "output:" + "o" * 32,
        "output_id": "o" * 32,
        "library_file_id": None,
        "slug": None,
        "run_id": None,
        "archive_id": None,
        "matched_by": "queue_item",
        "plate": 1,
        "sliced_library_file_id": None,
    }
    assert cards[2]["scadbuddy"] is None
    assert cards[3]["scadbuddy"] is None
    # #8618: ScadBuddy's job shows Bambuddy's image of the sliced file its item prints,
    # drawn in the spools it prints, not the output's thumbnail in the design's colours.
    assert cards[1]["picture"] == "/api/v1/farm/library/1615/thumbnail"
    assert cards[2]["picture"] == "/api/v1/farm/printers/2/cover?archive=90"


@respx.mock
def test_an_unreadable_queue_costs_only_the_marks(client: TestClient) -> None:
    """#3741: Bambuddy's queue not answering leaves the cards, unmarked. A Bambuddy card
    is then not matched by a LAN start either (#3741 review): its job may be a queue item
    Bambuddy could not name, its reprint of that print for one."""
    configure_bambuddy(client)
    answer_version()
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(1)]))
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, subtask_name="scadbuddy-blip-p1"))
    )
    respx.get(f"{API}/queue/").mock(return_value=httpx.Response(500, json={"detail": "boom"}))
    (first,) = client.get("/api/v1/print/printers/now").json()["printers"]
    _lan_run(client, first["id"], "scadbuddy-blip-p1", run_id="blip")

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    (card,) = response.json()["printers"]
    assert (card["activity"], card["scadbuddy"]) == ("printing", None)


def _lan_run(
    client: TestClient,
    printer: str,
    subtask: str,
    *,
    run_id: str,
    ended: Any = None,
    plate: int | None = 1,
    sliced: int | None = None,
    run_sliced: int | None = None,
    before: Sequence[LanStarted] = (),
) -> None:
    """A native run on ``printer`` that started ``subtask`` (its plate ``plate``, from
    the sliced file ``sliced``) over the LAN, after the starts ``before``. The result
    names ``run_sliced``, its first plate's sliced file."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    store = state.print_runs.store
    started = LanStarted(
        subtask_name=subtask,
        started_at=datetime.now(UTC),
        plate_id=plate,
        ended=ended,
        sliced_library_file_id=sliced,
    )

    async def seed() -> None:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output("o" * 32),
            key=run_id,
            slug="keychain",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        await store.succeed(
            run_id,
            "keychain",
            PrintRunResult(
                library_file_id=41,
                sliced_library_file_id=run_sliced,
                copies=1,
                path="native",
                lan=[*before, started],
            ),
        )

    asyncio.run(seed())


def test_a_job_a_run_started_over_the_lan_is_marked(client: TestClient) -> None:
    """#3741: a native card whose ``subtask_name`` is a LAN start a run on that printer
    recorded names the run; the same name on another printer, or a job started on the
    printer itself, names none."""
    garage = _lan_printer(client)
    shed = _lan_printer(client, serial="01P00A000000002", name="Shed")
    loft = _lan_printer(client, serial="01P00A000000003", name="Loft")
    reports = _registry(client).reports
    now = datetime.now(UTC)
    reports.put(garage, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-run3741-p1"}, now)
    # The garage run's name on another printer: not that run's start.
    reports.put(shed, {"gcode_state": "PAUSE", "subtask_name": "scadbuddy-run3741-p1"}, now)
    reports.put(loft, {"gcode_state": "RUNNING", "subtask_name": "Bracket"}, now)
    _lan_run(client, garage, "scadbuddy-run3741-p1", run_id="run3741")

    response = client.get("/api/v1/print/printers/now")

    assert response.status_code == 200, response.text
    cards = {card["id"]: card for card in response.json()["printers"]}
    assert cards[garage]["scadbuddy"] == {
        "subject": "output:" + "o" * 32,
        "output_id": "o" * 32,
        "library_file_id": None,
        "slug": "keychain",
        "run_id": "run3741",
        "archive_id": None,
        "matched_by": "lan_start",
        "plate": 1,
        "sliced_library_file_id": None,
    }
    assert cards[shed]["scadbuddy"] is None
    assert cards[loft]["scadbuddy"] is None
    # #3742: a LAN card asks Bambuddy nothing, so only ScadBuddy's job has a picture.
    assert cards[garage]["picture"] == f"/api/v1/outputs/{'o' * 32}/thumbnail"
    assert cards[loft]["picture"] is None


#: A card's picture for the plate its job records (#8031): plate 2 or later is that
#: plate's image, and plate 1 or no plate is the thumbnail.
RUNNING_PLATE_PICTURES = [
    (2, f"/api/v1/outputs/{'o' * 32}/plates/2/thumbnail?cover_if_missing=true"),
    (1, f"/api/v1/outputs/{'o' * 32}/thumbnail"),
    (None, f"/api/v1/outputs/{'o' * 32}/thumbnail"),
]


@pytest.mark.parametrize(("plate", "picture"), RUNNING_PLATE_PICTURES)
def test_a_lan_card_shows_the_running_plates_picture(
    client: TestClient, plate: int | None, picture: str
) -> None:
    """#8031: a LAN card whose run started plate 2 shows plate 2's image, not the
    thumbnail, which is plate 1's."""
    garage = _lan_printer(client)
    _registry(client).reports.put(
        garage, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-r8031-p2"}, datetime.now(UTC)
    )
    _lan_run(client, garage, "scadbuddy-r8031-p2", run_id="r8031", plate=plate)

    (card,) = client.get(NOW).json()["printers"]

    assert card["scadbuddy"]["plate"] == plate
    assert card["picture"] == picture


#: A sliced file's picture for the plate its job records (#8618): that plate's image of
#: the sliced file, the file's thumbnail when it has none.
SLICED_PLATE_PICTURES = [
    (2, "/api/v1/print/library/1000000042/plates/2/thumbnail?cover_if_missing=true"),
    (1, "/api/v1/print/library/1000000042/plates/1/thumbnail?cover_if_missing=true"),
    (None, "/api/v1/print/library/1000000042/plates/1/thumbnail?cover_if_missing=true"),
]


@pytest.mark.parametrize(("plate", "picture"), SLICED_PLATE_PICTURES)
def test_a_lan_card_shows_its_sliced_plate(
    client: TestClient, plate: int | None, picture: str
) -> None:
    """#8618: a LAN card shows the plate it prints from the sliced file its start
    recorded, which is drawn in the spools the print dialog chose, not the output's
    thumbnail in the design's colours."""
    garage = _lan_printer(client)
    _registry(client).reports.put(
        garage, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-r8618-p2"}, datetime.now(UTC)
    )
    _lan_run(
        client, garage, "scadbuddy-r8618-p2", run_id="r8618", plate=plate, sliced=1_000_000_042
    )

    (card,) = client.get(NOW).json()["printers"]

    assert card["scadbuddy"]["sliced_library_file_id"] == 1_000_000_042
    assert card["picture"] == picture


def test_a_start_from_before_its_sliced_file_was_recorded(client: TestClient) -> None:
    """#8618: a start recorded before it named its sliced file takes the run's, which is
    its first plate's, when it prints that plate (its first start, or a copy of it). A
    start of another plate has none, so it shows the output's picture."""
    garage = _lan_printer(client)
    shed = _lan_printer(client, serial="01P00A000000002", name="Shed")
    reports = _registry(client).reports
    now = datetime.now(UTC)
    reports.put(garage, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-old1-p1-c2"}, now)
    reports.put(shed, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-old2-p2"}, now)
    first = LanStarted(subtask_name="scadbuddy-old-p1", started_at=now, plate_id=1, ended="done")
    _lan_run(
        client,
        garage,
        "scadbuddy-old1-p1-c2",
        run_id="old1",
        run_sliced=1_000_000_007,
        before=[first],
    )
    _lan_run(
        client,
        shed,
        "scadbuddy-old2-p2",
        run_id="old2",
        plate=2,
        run_sliced=1_000_000_008,
        before=[first],
    )

    cards = {card["id"]: card for card in client.get(NOW).json()["printers"]}

    assert cards[garage]["scadbuddy"]["sliced_library_file_id"] == 1_000_000_007
    assert cards[garage]["picture"] == (
        "/api/v1/print/library/1000000007/plates/1/thumbnail?cover_if_missing=true"
    )
    assert cards[shed]["scadbuddy"]["sliced_library_file_id"] is None
    assert cards[shed]["picture"] == (
        f"/api/v1/outputs/{'o' * 32}/plates/2/thumbnail?cover_if_missing=true"
    )


#: Bambuddy's image of the sliced file a queue card's item prints, for the plate the
#: send recorded (#8618).
QUEUED_PLATE_PICTURES = [
    (2, "/api/v1/farm/library/1615/plates/2/thumbnail"),
    (1, "/api/v1/farm/library/1615/thumbnail"),
    (None, "/api/v1/farm/library/1615/thumbnail"),
]


@respx.mock
@pytest.mark.parametrize(
    ("plate", "picture", "pictured"),
    [(plate, picture, True) for plate, picture in QUEUED_PLATE_PICTURES]
    + [(plate, picture, False) for plate, picture in RUNNING_PLATE_PICTURES],
)
def test_a_queue_card_shows_the_running_plates_picture(
    client: TestClient, plate: int | None, picture: str, pictured: bool
) -> None:
    """#8031: a Bambuddy card whose printing item ScadBuddy sent for plate 2 shows plate
    2's image, from the plate the send recorded, not the thumbnail. It is Bambuddy's image
    of the item's sliced file (#8618), and the output's only when Bambuddy has none."""
    configure_bambuddy(client)
    answer_version()
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(1)]))
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, current_archive_id=13))
    )
    item = printing_item(310, 1, 13)
    if not pictured:
        item.update(library_file_thumbnail=None, archive_thumbnail=None)
    respx.get(f"{API}/queue/", params={"status": "printing"}).mock(
        return_value=httpx.Response(200, json=[item])
    )
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    asyncio.run(
        state.print_links.record_sends(
            PrintSubject.output("o" * 32), [PrintSend(queue_item_id=310, plate_id=plate)]
        )
    )

    (card,) = client.get(NOW).json()["printers"]

    assert card["scadbuddy"]["plate"] == plate
    assert card["picture"] == picture


def test_a_lan_start_two_runs_share_is_not_marked(client: TestClient) -> None:
    """#3741: never a guess. A name two runs on the printer recorded names neither."""
    garage = _lan_printer(client)
    _registry(client).reports.put(
        garage, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-twin-p1"}, datetime.now(UTC)
    )
    _lan_run(client, garage, "scadbuddy-twin-p1", run_id="twin-a")
    _lan_run(client, garage, "scadbuddy-twin-p1", run_id="twin-b")

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert card["scadbuddy"] is None


def test_a_lan_start_its_run_saw_end_is_not_marked(client: TestClient) -> None:
    """#3741: a start the run recorded as ended is not the job running now, even under
    the same name."""
    garage = _lan_printer(client)
    _registry(client).reports.put(
        garage, {"gcode_state": "RUNNING", "subtask_name": "scadbuddy-old-p1"}, datetime.now(UTC)
    )
    _lan_run(client, garage, "scadbuddy-old-p1", run_id="old", ended="done")

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert card["scadbuddy"] is None


def test_an_idle_printer_is_not_marked(client: TestClient) -> None:
    """#3741: only a printing or paused job is marked, even when the report still names
    the run's last start."""
    garage = _lan_printer(client)
    _registry(client).reports.put(
        garage, {"gcode_state": "FINISH", "subtask_name": "scadbuddy-done-p1"}, datetime.now(UTC)
    )
    _lan_run(client, garage, "scadbuddy-done-p1", run_id="done")

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert card["scadbuddy"] is None


@respx.mock
def test_a_bambuddy_item_decides_alone_never_the_lan_start(client: TestClient) -> None:
    """#3741 review: a card whose printing Bambuddy item ScadBuddy has no record of is not
    marked, even when a run's LAN start on that printer recorded the same job name and
    no end (a run's last start never records one). A LAN start has no queue item, so
    Bambuddy's item is a job of its own: its reprint of that print, for one."""
    configure_bambuddy(client)
    answer_version()
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(2)]))
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(
            200, json=status(2, subtask_name="scadbuddy-again-p1", current_archive_id=90)
        )
    )
    respx.get(f"{API}/queue/", params={"status": "printing"}).mock(
        return_value=httpx.Response(200, json=[printing_item(301, 2, 90)])
    )
    (first,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert first["job_name"] == "scadbuddy-again-p1"
    _lan_run(client, first["id"], "scadbuddy-again-p1", run_id="again")

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]

    assert card["scadbuddy"] is None


@respx.mock
def test_a_bambuddy_card_uses_a_lan_start_only_when_its_queue_names_nothing(
    client: TestClient,
) -> None:
    """#3741 review: a Bambuddy card is matched by a LAN start only when Bambuddy's queue
    was read and names no printing item on its printer (printer 3). An item there that
    the card cannot take (its archive is not the card's, printer 2) still means
    Bambuddy runs a job of its own, so the card gets no badge."""
    configure_bambuddy(client)
    answer_version()
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[printer(2), printer(3)])
    )
    for printer_id in (2, 3):
        respx.get(f"{API}/printers/{printer_id}/status").mock(
            return_value=httpx.Response(
                200,
                json=status(
                    printer_id, subtask_name=f"scadbuddy-own{printer_id}-p1", current_archive_id=90
                ),
            )
        )
    respx.get(f"{API}/queue/", params={"status": "printing"}).mock(
        return_value=httpx.Response(200, json=[printing_item(301, 2, 91)])
    )
    first = {c["printer_id"]: c for c in client.get(NOW).json()["printers"]}
    for printer_id in (2, 3):
        _lan_run(
            client,
            first[printer_id]["id"],
            f"scadbuddy-own{printer_id}-p1",
            run_id=f"own{printer_id}",
        )

    cards = {c["printer_id"]: c for c in client.get(NOW).json()["printers"]}

    assert cards[2]["scadbuddy"] is None
    assert cards[3]["scadbuddy"] is not None
    assert (cards[3]["scadbuddy"]["run_id"], cards[3]["scadbuddy"]["matched_by"]) == (
        "own3",
        "lan_start",
    )


@respx.mock
def test_two_printing_items_on_one_printer_take_none(client: TestClient) -> None:
    """#5833: a card takes an item only when exactly one printing item names its printer.
    With two, the queue still decides the card (no LAN start matches it), it takes
    neither item, and it gets no badge, even when ScadBuddy sent one of them."""
    configure_bambuddy(client)
    answer_version()
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=[printer(2)]))
    respx.get(f"{API}/printers/2/status").mock(
        return_value=httpx.Response(
            200, json=status(2, subtask_name="scadbuddy-twice-p1", current_archive_id=90)
        )
    )
    respx.get(f"{API}/queue/", params={"status": "printing"}).mock(
        return_value=httpx.Response(
            200, json=[printing_item(301, 2, 90), printing_item(302, 2, 90)]
        )
    )
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    output = PrintSubject.output("o" * 32)
    asyncio.run(state.print_links.record_sends(output, [PrintSend(queue_item_id=301)]))
    (first,) = client.get(NOW).json()["printers"]
    _lan_run(client, first["id"], "scadbuddy-twice-p1", run_id="twice")

    (card,) = client.get(NOW).json()["printers"]

    assert card["scadbuddy"] is None


def _card_in(state: str | None, activity: str, *, error: str | None = None) -> PrintersNow:
    card = PrinterNow(
        id="p1",
        path="native" if state else "none",
        printer_id=None,
        name="Garage",
        activity=activity,  # type: ignore[arg-type]
        state=state,
        error=error,
    )
    return PrintersNow(printers=[card])


@pytest.mark.parametrize(
    ("state", "activity", "queue", "plate_clear", "does"),
    [
        # It runs a print: the run waits in ScadBuddy's queue, or the printer refuses it.
        ("RUNNING", "printing", True, False, "queues"),
        ("PREPARE", "printing", True, False, "queues"),
        ("SLICING", "printing", True, True, "queues"),
        ("PAUSE", "paused", True, False, "queues"),
        ("RUNNING", "printing", False, False, "refused"),
        ("PREPARE", "printing", False, True, "refused"),
        ("SLICING", "printing", False, False, "refused"),
        ("PAUSE", "paused", False, True, "refused"),
        # It holds an ended print: busy only when a cleared plate is asked for.
        ("FINISH", "finished", True, True, "queues_for_plate"),
        ("FAILED", "failed", True, True, "queues_for_plate"),
        ("FINISH", "finished", True, False, "starts"),
        ("FAILED", "failed", False, True, "starts"),
        ("FINISH", "finished", False, False, "starts"),
        # It has no print.
        ("IDLE", "idle", True, True, "starts"),
        ("IDLE", "idle", False, False, "starts"),
        # No report of it: the start cannot reach it, whatever the settings.
        (None, "offline", True, True, "unreachable"),
        (None, "offline", False, False, "unreachable"),
        # A state ScadBuddy does not know says nothing.
        ("WAT", "unknown", True, True, None),
        (None, "unknown", True, False, None),
    ],
)
def test_what_a_print_over_the_lan_does_now(
    state: str | None, activity: str, queue: bool, plate_clear: bool, does: str | None
) -> None:
    """#10314: the card says what a print sent over the LAN does now, by the rule the
    run's own check applies (`printers/lan_models.py` `busy_with`) and the two stored
    settings a new run takes."""
    now = with_lan_print(_card_in(state, activity), queue_when_busy=queue, plate_clear=plate_clear)

    assert now.printers[0].lan_print == does


def test_a_card_whose_status_read_failed_says_nothing_of_a_lan_print() -> None:
    now = with_lan_print(
        _card_in("RUNNING", "unknown", error="Bambuddy did not answer"),
        queue_when_busy=True,
        plate_clear=False,
    )

    assert now.printers[0].lan_print is None


def test_the_strip_says_what_a_lan_print_does_by_the_stored_settings(client: TestClient) -> None:
    """A LAN-only printer that prints: a new print waits in ScadBuddy's queue while
    "Queue when the printer is busy" is on, and the printer refuses it once it is off."""
    pid = _lan_printer(client)
    _registry(client).reports.put(
        pid, {"gcode_state": "RUNNING", "subtask_name": "Bracket"}, datetime.now(UTC)
    )

    (queued,) = client.get(NOW).json()["printers"]
    saved = client.put("/api/v1/settings", json={"lan_queue_when_busy": False})
    (refused,) = client.get(NOW).json()["printers"]

    assert saved.status_code == 200, saved.text
    assert (queued["activity"], queued["lan_print"]) == ("printing", "queues")
    assert refused["lan_print"] == "refused"
