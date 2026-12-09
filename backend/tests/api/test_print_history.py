"""Issue #308 — the prints API: a list of ScadBuddy's own prints with filters and a
cursor, and a detail joining the output's provenance and files to the archive's media
and outcome (print-history plan §2.4). Bambuddy is mocked with respx, from the
recordings of the live 1.2.5.6; the links are in Postgres."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import psycopg
import pytest
import respx
from fastapi.testclient import TestClient
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.api import print_history
from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.api.params import schema_of
from scadbuddy.api.print_history import FINISHED_STATUSES, UNFINISHED_STATUSES
from scadbuddy.bambuddy import linking
from scadbuddy.bambuddy.component import ARCHIVE_CACHE
from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.models import ArchiveDetail, ArchiveRun, NozzleChoice, SlotChoice
from scadbuddy.bambuddy.options import PrintOptions
from scadbuddy.bambuddy.part_settings import PartSettings
from scadbuddy.bambuddy.print_links import LanArchiveLink, PrintLink, PrintLinkStore, PrintSend
from scadbuddy.bambuddy.print_run import PrintRunResult, RecordedChoices
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.bambuddy.subject import PrintSubject, library_slug
from scadbuddy.bambuddy.uploads import LibraryCopy, SlicedCopy
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library.outputs import OutputStore
from scadbuddy.print_library.ids import NATIVE_ID_BASE
from scadbuddy.printers.lan_models import LanStarted
from tests.api.test_send import API, BASE, configure, make_output
from tests.bambuddy.conftest import recording
from tests.support.saved_outputs import lose_model, rewrite_model

pytestmark = pytest.mark.requires_postgres

OTHER_SLUG = "other"


@pytest.fixture(autouse=True)
def _no_recent_library_scans() -> Iterator[None]:
    """Each test starts with no library file scanned by hash lately (#1755)."""
    linking._last_library_scan.clear()
    linking._last_lan_scan.clear()
    yield
    linking._last_library_scan.clear()
    linking._last_lan_scan.clear()


def state(client: TestClient) -> AppState:
    app_state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    return app_state


def link(client: TestClient, output_id: str, archive_id: int, **fields: Any) -> None:
    asyncio.run(
        state(client).print_links.record(
            PrintSubject.output(output_id),
            PrintLink(archive_id=archive_id, matched_by="queue_item", **fields),
        )
    )


def archive(archive_id: int, **fields: Any) -> dict[str, Any]:
    """The recorded archive 35 (completed, with a finish photo and a timelapse), as
    ``archive_id`` and with ``fields`` changed."""
    return {**recording("archive-detail.json"), "id": archive_id, **fields}


def mock_bambuddy_lists(*archives: dict[str, Any]) -> respx.Route:
    """Bambuddy's printers (#2363: printer 1 is ``3DP-31B-598``), and its archive list
    (#2359) holding ``archives``, by default none: each print is then read singly."""
    respx.get(f"{API}/printers/", name="printers").mock(
        return_value=httpx.Response(200, json=recording("printers.json"))
    )
    return respx.get(f"{API}/archives/", name="archive-list").mock(
        return_value=httpx.Response(200, json=list(archives))
    )


def mock_archive(archive_id: int, **fields: Any) -> respx.Route:
    """The archive, and its runs (named ``runs-<id>``), with Bambuddy's lists."""
    mock_bambuddy_lists()
    respx.get(f"{API}/archives/{archive_id}/runs", name=f"runs-{archive_id}").mock(
        return_value=httpx.Response(200, json=recording("archive-runs.json"))
    )
    return respx.get(f"{API}/archives/{archive_id}").mock(
        return_value=httpx.Response(200, json=archive(archive_id, **fields))
    )


def still_version(path: str | None = None) -> str:
    """The ``v`` a still's URL carries: its timelapse's path, hashed (#2903)."""
    timelapse = path or recording("archive-detail.json")["timelapse_path"]
    return hashlib.sha256(timelapse.encode()).hexdigest()[:12]


def other_model(paths: DataPaths) -> str:
    paths.model_dir(OTHER_SLUG).mkdir(parents=True, exist_ok=True)
    paths.model_source(OTHER_SLUG).write_text('width = 10;\nlabel = "hi";\n', encoding="utf-8")
    paths.model_meta(OTHER_SLUG).write_text(json.dumps({"name": "Other"}) + "\n", encoding="utf-8")
    return OTHER_SLUG


# --- the list -------------------------------------------------------------------


@respx.mock
def test_a_linked_print_is_listed_with_its_summary(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    mock_archive(35)

    response = client.get("/api/v1/prints")

    assert response.status_code == 200
    body = response.json()
    assert body["next_cursor"] is None
    [summary] = body["items"]
    assert summary == {
        # #10126: the row's key; every print this handler lists has an archive.
        "id": "archive:35",
        "archive_id": 35,
        "run_id": None,
        "output_id": output_id,
        "slug": model,
        "library_file_id": None,
        "library_file_name": None,
        "queue_item_id": None,
        "output_name": "Elan",
        "status": "completed",
        "printer_id": 1,
        "printer_name": "3DP-31B-598",
        # #8654: Bambuddy's naive UTC times go out with their zone, or the browser
        # reads them as local time.
        "started_at": "2026-09-27T04:09:36.529201Z",
        "completed_at": "2026-09-27T05:56:53.660315Z",
        "actual_time_seconds": 6437,
        "filament_used_grams": 16.36,
        # #2355: the card's cover is the photo shrunk; the lightbox has it whole.
        "cover": {
            "kind": "photo",
            "url": "/api/v1/prints/35/photos/finish_20260927_015703_93372185.jpg?size=card&v=1",
            "full_url": "/api/v1/prints/35/photos/finish_20260927_015703_93372185.jpg",
        },
        "has_timelapse": True,
        "attachment_count": 0,
        # make_output renders width 12; the template's default is 10.
        "params_diff": {"width": 12},
        "run_count": 1,
        "preview_glb_url": f"/api/v1/outputs/{output_id}/preview.glb",
    }


@respx.mock
def test_a_print_lists_its_3d_preview_url(client: TestClient, model: str) -> None:
    """#9561: the URL the detail's ``preview_glb`` file has, so a printing row can open
    the 3D view without the detail."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    link_library(client, 89, 90)
    mock_archive(35)
    mock_archive(90, plate_id=2, timelapse_path=None)
    mock_detail_reads()
    library_file_route(89)

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    urls = {item["archive_id"]: item["preview_glb_url"] for item in listed.json()["items"]}
    assert urls == {
        35: f"/api/v1/outputs/{output_id}/preview.glb",
        90: "/api/v1/print/library/89/preview.glb?plate=2",
    }
    for archive_id, url in urls.items():
        detail = client.get(f"/api/v1/prints/{archive_id}").json()
        assert detail["preview_glb_url"] == url
        assert {"kind": "preview_glb", "url": url}.items() <= next(
            file for file in detail["files"] if file["kind"] == "preview_glb"
        ).items()


@respx.mock
def test_a_print_whose_output_has_no_preview_has_none(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    monkeypatch.setattr(OutputStore, "has_role", lambda self, _id, role: role != "preview")

    [summary] = client.get("/api/v1/prints").json()["items"]

    assert summary["preview_glb_url"] is None


@respx.mock
def test_a_sliced_library_files_print_has_no_preview(client: TestClient) -> None:
    """#2671: a sliced file has no mesh ScadBuddy reads, so its preview would be a 422."""
    configure(client)
    link_library(client, 89, 90)
    mock_archive(90, timelapse_path=None)
    library_file_route(89, filename="bracket.gcode.3mf", file_type="gcode.3mf")

    listed = client.get("/api/v1/prints", params={"library_file_id": 89})

    assert listed.status_code == 200, listed.text
    [summary] = listed.json()["items"]
    assert summary["preview_glb_url"] is None


@respx.mock
def test_without_photos_the_cover_is_the_thumbnail(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, photos=None, timelapse_path=None)

    [summary] = client.get("/api/v1/prints").json()["items"]

    assert summary["cover"] == {
        "kind": "thumbnail",
        "url": "/api/v1/prints/35/thumbnail",
        "full_url": "/api/v1/prints/35/thumbnail",
    }
    assert summary["has_timelapse"] is False


@respx.mock
def test_a_reprint_still_printing_is_not_covered_by_the_last_runs_photo(
    client: TestClient, model: str
) -> None:
    """#8297: a reprint adds a run to the archive, whose photos are still the earlier
    run's. While it prints, the card shows the sliced plate, not that run's finish."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, status="printing", completed_at=None, latest_run_id=28)

    [summary] = client.get("/api/v1/prints").json()["items"]

    assert summary["status"] == "printing"
    assert summary["cover"] == {
        "kind": "thumbnail",
        "url": "/api/v1/prints/35/thumbnail",
        "full_url": "/api/v1/prints/35/thumbnail",
    }


@respx.mock
def test_a_deleted_archive_is_listed_not_dropped(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    respx.get(f"{API}/archives/35").mock(
        return_value=httpx.Response(404, json={"detail": "Archive not found"})
    )
    runs = respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))

    mock_bambuddy_lists()

    [summary] = client.get("/api/v1/prints").json()["items"]

    assert summary["printer_name"] == "3DP-31B-598", "the printer the link knew, by name"
    assert not runs.called

    assert summary["archive_id"] == 35
    assert summary["status"] == "deleted_in_bambuddy"
    assert summary["printer_id"] == 1, "what the link knew"
    assert summary["cover"] is None
    assert summary["has_timelapse"] is False
    assert summary["run_count"] == 0


def test_with_nothing_linked_the_list_is_empty(client: TestClient) -> None:
    configure(client)
    assert client.get("/api/v1/prints").json() == {"items": [], "next_cursor": None}


@respx.mock
def test_a_records_only_read_is_not_served_here_and_asks_bambuddy_nothing(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10142 — Go core serves the list from ScadBuddy's own records; this handler reads
    Bambuddy, so a read that asks for the records only gets a 404 and opens no client."""
    configure(client)
    link(client, make_output(client, model), 35)
    opened: list[object] = []

    def no_client(*args: object, **kwargs: object) -> object:
        opened.append(args)
        raise AssertionError("a records-only read opened a Bambuddy client")

    monkeypatch.setattr(print_history, "client_for", no_client)

    response = client.get("/api/v1/prints", headers={print_history.RECORDS_ONLY_HEADER: "1"})

    assert response.status_code == 404
    assert response.json()["detail"] == print_history.RECORDS_ONLY_REFUSAL
    assert opened == []
    assert not respx.calls


@respx.mock
def test_bambuddy_unreachable_is_a_problem_not_an_empty_list(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    respx.get(f"{API}/archives/35").mock(side_effect=httpx.ConnectError("refused"))

    assert client.get("/api/v1/prints").status_code == 502


@respx.mock
def test_the_list_pages_by_cursor_newest_archive_first(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    for archive_id in (16, 17, 23):
        link(client, output_id, archive_id)
        mock_archive(archive_id)

    first = client.get("/api/v1/prints", params={"limit": 2}).json()
    second = client.get("/api/v1/prints", params={"limit": 2, "cursor": first["next_cursor"]})

    assert [item["archive_id"] for item in first["items"]] == [23, 17]
    assert first["next_cursor"] is not None
    assert [item["archive_id"] for item in second.json()["items"]] == [16]
    assert second.json()["next_cursor"] is None


@respx.mock
def test_printers_are_named_from_one_printers_read_not_each_prints_runs(
    client: TestClient, model: str
) -> None:
    """#2359, #2363: the runs read per print was half the page's Bambuddy reads, and a
    print still printing has no run, so it was named "Printer 1" beside one named
    "3DP-31B-598". One printers read names every print by the printer's name now."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    link(client, output_id, 36)
    mock_archive(35)
    mock_archive(36, status="printing", run_count=0)
    respx.get(f"{API}/archives/36/runs", name="runs-36").mock(
        return_value=httpx.Response(200, json={"items": [], "total": 0})
    )

    items = client.get("/api/v1/prints").json()["items"]

    assert [(item["archive_id"], item["printer_name"]) for item in items] == [
        (36, "3DP-31B-598"),
        (35, "3DP-31B-598"),
    ]
    assert respx.routes["printers"].call_count == 1
    assert not respx.routes["runs-35"].called
    assert not respx.routes["runs-36"].called


@respx.mock
def test_a_printer_bambuddy_has_no_longer_is_unnamed(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, printer_id=7)

    [summary] = client.get("/api/v1/prints").json()["items"]

    assert summary["printer_id"] == 7
    assert summary["printer_name"] is None


@respx.mock
def test_a_failed_printers_read_leaves_the_list_unnamed_not_failed(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    respx.get(f"{API}/printers/", name="printers").mock(return_value=httpx.Response(500))

    response = client.get("/api/v1/prints")

    assert response.status_code == 200, response.text
    assert response.json()["items"][0]["printer_name"] is None


@respx.mock
def test_a_printer_whose_id_is_0_is_named(client: TestClient, model: str) -> None:
    """#2819: an id of 0 is a printer, as the frontend's ``printer_id !== null`` has it."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, printer_id=0)
    [printer] = recording("printers.json")[:1]
    respx.get(f"{API}/printers/", name="printers").mock(
        return_value=httpx.Response(200, json=[{**printer, "id": 0, "name": "Zero"}])
    )

    [summary] = client.get("/api/v1/prints").json()["items"]
    detail = client.get("/api/v1/prints/35").json()

    assert (summary["printer_id"], summary["printer_name"]) == (0, "Zero")
    assert detail["printer_name"] == "Zero"


@respx.mock
def test_a_page_reads_its_archives_in_one_list_read(
    client: TestClient, model: str, spans: InMemorySpanExporter
) -> None:
    """#2359: 24 single reads, 8 at a time, were a third of the page's time. Bambuddy's
    list filters only by day, so it is read over the days the page's links were seen."""
    configure(client)
    output_id = make_output(client, model)
    singles = {}
    for archive_id in (16, 17, 23):
        link(client, output_id, archive_id)
        singles[archive_id] = mock_archive(archive_id)
    listed = mock_bambuddy_lists(archive(16), archive(17), archive(23), archive(99))

    items = client.get("/api/v1/prints").json()["items"]

    assert [item["archive_id"] for item in items] == [23, 17, 16]
    assert items[0]["status"] == "completed"
    assert listed.call_count == 1
    assert not any(route.called for route in singles.values())
    params = listed.calls.last.request.url.params
    today = datetime.now(UTC).date()
    assert params["date_from"] == (today - timedelta(days=1)).isoformat()
    assert params["date_to"] == (today + timedelta(days=1)).isoformat()
    assert params["limit"] == "12", "four rows per linked print"
    # #2819: how many of the batch the list read held, so a trace shows its hit rate.
    [window] = [held for held in spans.get_finished_spans() if held.name == "prints.archive_window"]
    assert window.attributes is not None
    assert (
        window.attributes["scadbuddy.archives"],
        window.attributes["scadbuddy.archives_missing"],
        window.attributes["scadbuddy.archives_listed"],
    ) == (3, 3, 3)


@respx.mock
def test_the_archives_the_list_read_misses_are_read_singly(client: TestClient, model: str) -> None:
    """Past the list's limit, outside its days, or deleted: each is read on its own."""
    configure(client)
    output_id = make_output(client, model)
    for archive_id in (16, 17):
        link(client, output_id, archive_id)
    mock_archive(16)
    single_17 = mock_archive(17)
    mock_bambuddy_lists(archive(16))
    gone = respx.get(f"{API}/archives/16").mock(return_value=httpx.Response(404))

    items = client.get("/api/v1/prints").json()["items"]

    assert [(item["archive_id"], item["status"]) for item in items] == [
        (17, "completed"),
        (16, "completed"),
    ]
    assert single_17.call_count == 1
    assert not gone.called


@respx.mock
def test_a_page_reads_its_template_revisions_defaults_at_once(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2359: each template revision's defaults can take a schema export, and the page
    read them one after another (0.6-1.4 s each in production)."""
    configure(client)
    other = other_model(paths)
    for archive_id, slug in ((35, model), (36, other)):
        link(client, make_output(client, slug), archive_id)
        mock_archive(archive_id)
    arrived = 0
    both: asyncio.Event | None = None

    async def barrier_schema_of(*args: Any, **kwargs: Any) -> Any:
        # #2820: each read waits for the other, so a page that read them one after
        # another times out here rather than passing on a lucky overlap.
        nonlocal arrived, both
        both = both or asyncio.Event()
        arrived += 1
        if arrived == 2:
            both.set()
        await asyncio.wait_for(both.wait(), timeout=5)
        return await schema_of(*args, **kwargs)

    monkeypatch.setattr(print_history, "schema_of", barrier_schema_of)

    items = client.get("/api/v1/prints").json()["items"]

    assert [item["params_diff"] is not None for item in items] == [True, True], (
        f"{arrived} defaults read(s) reached the barrier, which waits for two at once: "
        "a page reading them one after another times out there and shows no diff"
    )


@respx.mock
def test_a_page_that_ends_the_history_exactly_has_no_next_cursor(
    client: TestClient, model: str
) -> None:
    # #609 review: a full page is not a promise of another one.
    configure(client)
    output_id = make_output(client, model)
    for archive_id in (16, 17):
        link(client, output_id, archive_id)
        mock_archive(archive_id)

    body = client.get("/api/v1/prints", params={"limit": 2}).json()

    assert [item["archive_id"] for item in body["items"]] == [17, 16]
    assert body["next_cursor"] is None


@respx.mock
def test_a_print_the_filters_drop_costs_no_schema_read(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    # #609 review: params_diff is worked out only for the prints that are returned.
    configure(client)
    demo = make_output(client, model)
    other = make_output(client, other_model(paths))
    link(client, demo, 35)
    link(client, other, 36)
    mock_archive(35, status="failed")
    mock_archive(36)
    asked: list[str] = []

    async def counting(slug: str, *args: Any, **kwargs: Any) -> Any:
        asked.append(slug)
        return await schema_of(slug, *args, **kwargs)

    monkeypatch.setattr(print_history, "schema_of", counting)

    [summary] = client.get("/api/v1/prints", params={"status": "failed"}).json()["items"]

    assert summary["params_diff"] == {"width": 12}
    assert set(asked) == {model}


@respx.mock
def test_a_selective_filter_scans_a_bounded_number_of_prints_per_request(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # #609 review: a filter that matches little must not sweep the whole history (and
    # read every archive from Bambuddy) in one request; the cursor carries on.
    monkeypatch.setattr(print_history, "MAX_SCANNED", 2)
    configure(client)
    output_id = make_output(client, model)
    for archive_id in (16, 17, 23):
        link(client, output_id, archive_id)
        mock_archive(archive_id, status="failed" if archive_id == 16 else "completed")

    first = client.get("/api/v1/prints", params={"status": "failed"}).json()

    assert first == {"items": [], "next_cursor": "17"}
    assert not respx.routes["runs-16"].called
    assert len([call for call in respx.calls if call.request.url.path.endswith("/16")]) == 0

    second = client.get("/api/v1/prints", params={"status": "failed", "cursor": "17"}).json()

    assert [item["archive_id"] for item in second["items"]] == [16]
    assert second["next_cursor"] is None


@pytest.mark.parametrize(
    "params",
    [
        {"limit": 0},
        {"limit": 101},
        {"cursor": "nope"},
        # #609 review: a slug is a template's, never a path under data/outputs/.
        {"slug": "../../etc"},
        {"slug": "/proc"},
    ],
)
def test_a_bad_limit_or_cursor_is_rejected(client: TestClient, params: dict[str, Any]) -> None:
    configure(client)
    assert client.get("/api/v1/prints", params=params).status_code == 422


@respx.mock
def test_the_list_filters_by_slug(client: TestClient, model: str, paths: DataPaths) -> None:
    configure(client)
    demo = make_output(client, model)
    other = make_output(client, other_model(paths))
    link(client, demo, 35)
    link(client, other, 36)
    mock_archive(35)
    unasked = mock_archive(36)

    items = client.get("/api/v1/prints", params={"slug": model}).json()["items"]

    assert [item["archive_id"] for item in items] == [35]
    assert not unasked.called, "another template's prints are not read from Bambuddy"


@respx.mock
def test_the_list_filters_by_status_printer_and_date(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    link(client, output_id, 36)
    link(client, output_id, 37)
    mock_archive(35)
    mock_archive(36, status="failed", failure_reason="Spaghetti", printer_id=2)
    mock_archive(
        37, status="printing", started_at="2026-09-20T10:00:00", completed_at=None, printer_id=2
    )

    def ids(**params: Any) -> list[int]:
        items = client.get("/api/v1/prints", params=params).json()["items"]
        return [item["archive_id"] for item in items]

    assert ids(status="failed") == [36]
    assert ids(printer_id=2) == [37, 36]
    assert ids(**{"from": "2026-09-21"}) == [36, 35]
    assert ids(to="2026-09-20") == [37]
    assert ids(**{"from": "2026-09-27", "to": "2026-09-27"}) == [36, 35]


@respx.mock
def test_the_list_filters_by_text(client: TestClient, model: str) -> None:
    configure(client)
    named = make_output(client, model, name="Reagan")
    other = make_output(client, model, name="Elan")
    link(client, named, 35)
    link(client, other, 36)
    mock_archive(35)
    mock_archive(36, print_name="gift tag")

    def ids(q: str) -> list[int]:
        return [
            item["archive_id"]
            for item in client.get("/api/v1/prints", params={"q": q}).json()["items"]
        ]

    assert ids("reagan") == [35], "the output's name, any case"
    assert ids("GIFT") == [36], "the print's name in Bambuddy"
    assert ids('"width": 12') == [36, 35], "the params text"
    assert ids("nothing like it") == []


@respx.mock
def test_archive_reads_are_cached_briefly(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    route = mock_archive(35)
    runs = mock_detail_reads()["runs"]

    client.get("/api/v1/prints")
    client.get("/api/v1/prints")
    client.get("/api/v1/prints/35")
    client.get("/api/v1/prints/35")

    assert route.call_count == 1
    assert runs.call_count == 1


# --- the detail -----------------------------------------------------------------


def mock_detail_reads(archive_id: int = 35) -> dict[str, respx.Route]:
    return {
        "runs": respx.routes[f"runs-{archive_id}"],
        "info": respx.get(f"{API}/archives/{archive_id}/timelapse/info").mock(
            return_value=httpx.Response(200, json=recording("timelapse-info.json"))
        ),
        "thumbnails": respx.get(f"{API}/archives/{archive_id}/timelapse/thumbnails").mock(
            return_value=httpx.Response(200, json=recording("timelapse-thumbnails.json"))
        ),
        "printer_media": respx.get(f"{API}/archives/{archive_id}/printer-media").mock(
            return_value=httpx.Response(200, json=recording("printer-media.json"))
        ),
    }


@respx.mock
def test_the_detail_joins_provenance_files_media_and_outcome(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, plate_id=1)
    mock_archive(35)
    routes = mock_detail_reads()

    response = client.get("/api/v1/prints/35")

    assert response.status_code == 200
    body = response.json()
    # Everything the summary has, too.
    assert body["archive_id"] == 35
    assert body["id"] == "archive:35"
    assert body["params_diff"] == {"width": 12}
    meta = state(client).outputs.get(output_id)
    assert body["provenance"] == {
        "slug": model,
        "model_version": meta.model_version,
        # #4774: the render filled the omitted `label` at its default, so the output
        # records it; `params_diff` above still lists only what differs from defaults.
        "params": {"width": 12, "label": "hi"},
        "output_id": output_id,
        "edit_url": f"/edit/{output_id}",
    }
    files = {file["kind"]: file for file in body["files"]}
    assert set(files) == {"output_3mf", "sliced", "source", "preview_glb"}
    assert files["output_3mf"]["url"] == f"/api/v1/outputs/{output_id}/model.3mf"
    assert files["output_3mf"]["name"] == "demo-elan.3mf"
    assert files["output_3mf"]["size"] > 0
    assert files["preview_glb"]["url"] == f"/api/v1/outputs/{output_id}/preview.glb"
    assert files["sliced"] == {
        "kind": "sliced",
        "name": "name-keychain-9427184559df41f085d4737a2aafa514.gcode.3mf",
        "size": 2091667,
        "url": "/api/v1/prints/35/files/sliced",
    }
    assert files["source"]["url"] == "/api/v1/prints/35/files/source"
    assert files["source"]["name"] == "name-keychain-9427184559df41f085d4737a2aafa514.3mf"

    media = body["media"]
    # The photo Bambuddy captured at the end of the print (plan L11), not also a photo.
    assert media["finish_photo"] == {
        "name": "finish_20260927_015703_93372185.jpg",
        "url": "/api/v1/prints/35/photos/finish_20260927_015703_93372185.jpg",
    }
    assert media["photos"] == []
    # #2360: the stills and the probe are read after the detail, never by it.
    assert media["timelapse"] == {
        "url": "/api/v1/prints/35/timelapse",
        "poster_url": f"/api/v1/prints/35/timelapse/frames/0?v={still_version()}",
        "frames_url": "/api/v1/prints/35/timelapse/frames",
        "filename": "print-35-timelapse.mp4",
    }
    assert not routes["info"].called
    assert not routes["thumbnails"].called
    # #2055: named by what the output's plate holds, as the print dialog names it.
    assert media["plate_thumbnails"] == [
        {"index": 1, "url": "/api/v1/prints/35/plates/1/thumbnail", "name": "demo"}
    ]
    assert media["attachments"] == []

    outcome = body["outcome"]
    assert outcome["status"] == "completed"
    assert outcome["failure_reason"] is None
    assert outcome["estimated_time_seconds"] == 5647
    assert outcome["actual_time_seconds"] == 6437
    assert outcome["filament_used_grams"] == 16.36
    assert outcome["filament_type"] == "PLA"
    assert outcome["cost"] == 0.43
    assert outcome["printer_id"] == 1
    assert outcome["printer_name"] == "3DP-31B-598"
    assert body["printer_name"] == outcome["printer_name"]
    assert [run["id"] for run in outcome["runs"]] == [27]

    assert body["printer_media"] is None
    assert not routes["printer_media"].called, "the printer is not asked by default"
    assert body["links"] == {"bambuddy_url": f"{BASE}/archives", "customize_url": f"/m/{model}"}


@respx.mock
def test_the_runs_list_the_reprint_still_printing(client: TestClient, model: str) -> None:
    """#8297: Bambuddy's run list leaves out a run that has not ended, while the
    archive's status, start and ``latest_run_id`` are that run's. The detail lists it,
    printing, before the runs that ended."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    started = "2026-11-27T15:30:55"
    mock_archive(35, status="printing", started_at=started, completed_at=None, latest_run_id=28)
    mock_detail_reads()

    outcome = client.get("/api/v1/prints/35").json()["outcome"]

    assert outcome["status"] == "printing"
    assert [(run["id"], run["status"]) for run in outcome["runs"]] == [
        (28, "printing"),
        (27, "completed"),
    ]
    [reprint, _] = outcome["runs"]
    assert reprint["started_at"] == f"{started}Z", "as the archive's start, in UTC"
    assert reprint["completed_at"] is None
    assert reprint["printer_id"] == 1


@respx.mock
def test_a_first_print_still_printing_lists_its_one_run(client: TestClient, model: str) -> None:
    """#9643: an archive's first print, still going, has no run in Bambuddy's list. Its
    runs are that one run, printing, named by ``latest_run_id``."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    started = "2026-11-27T15:30:55"
    mock_archive(35, status="printing", started_at=started, completed_at=None, latest_run_id=27)
    respx.routes["runs-35"].mock(return_value=httpx.Response(200, json={"items": [], "total": 0}))
    mock_detail_reads()

    outcome = client.get("/api/v1/prints/35").json()["outcome"]

    assert [(run["id"], run["status"]) for run in outcome["runs"]] == [(27, "printing")]
    [run] = outcome["runs"]
    assert run["started_at"] == f"{started}Z"
    assert run["completed_at"] is None


@respx.mock
def test_a_finished_archive_adds_no_run(client: TestClient, model: str) -> None:
    """#8297: only a run still going is missing from Bambuddy's list."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    mock_archive(35, latest_run_id=27)
    mock_detail_reads()

    outcome = client.get("/api/v1/prints/35").json()["outcome"]

    assert [run["id"] for run in outcome["runs"]] == [27]


@respx.mock
def test_the_printers_media_is_read_only_on_request(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    routes = mock_detail_reads()

    body = client.get("/api/v1/prints/35", params={"printer_media": 1}).json()

    assert routes["printer_media"].called
    assert body["printer_media"]["remote_files"][0]["kind"] == "ipcam"


@respx.mock
def test_a_failed_print_without_a_timelapse(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 36)
    mock_archive(
        36,
        status="failed",
        failure_reason="Spaghetti detected",
        timelapse_path=None,
        source_3mf_path=None,
        photos=["a1b2c3d4.jpg", "finish_20260927_015703_93372185.jpg"],
    )
    routes = mock_detail_reads(36)

    body = client.get("/api/v1/prints/36").json()

    assert body["status"] == "failed"
    assert body["outcome"]["failure_reason"] == "Spaghetti detected"
    assert body["media"]["timelapse"] is None
    assert not routes["info"].called and not routes["thumbnails"].called
    # Wherever Bambuddy lists it, the finish photo is the `finish_` one.
    assert body["media"]["finish_photo"]["name"] == "finish_20260927_015703_93372185.jpg"
    assert [photo["name"] for photo in body["media"]["photos"]] == ["a1b2c3d4.jpg"]
    assert "source" not in {file["kind"] for file in body["files"]}


@respx.mock
def test_a_timelapse_is_named_by_its_own_container(client: TestClient, model: str) -> None:
    # #3107: Bambuddy keeps what the printer recorded, not always an MP4.
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 36)
    mock_archive(36, timelapse_path="archive/1/print/video_2026-10-09_13-59-25.AVI")
    mock_detail_reads(36)

    body = client.get("/api/v1/prints/36").json()

    assert body["media"]["timelapse"]["filename"] == "print-36-timelapse.avi"


@respx.mock
def test_without_a_finish_photo_every_photo_is_a_photo(client: TestClient, model: str) -> None:
    # Bambuddy's `capture_finish_photo` was off: only uploaded photos.
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, photos=["a1b2c3d4.jpg", "e5f6a7b8.png"])
    mock_detail_reads()

    media = client.get("/api/v1/prints/35").json()["media"]

    assert media["finish_photo"] is None
    assert [photo["name"] for photo in media["photos"]] == ["a1b2c3d4.jpg", "e5f6a7b8.png"]


@respx.mock
def test_an_archive_of_an_odd_extra_data_shape_reads_as_having_none(
    client: TestClient, model: str
) -> None:
    """Review on #2760: ``extra_data`` is free-form in Bambuddy. One archive whose slots
    or objects are not the shape ScadBuddy reads must not fail its detail."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(
        35,
        timelapse_path=None,
        extra_data={"filament_slots": [{"slot_id": None}], "printable_objects": {"1": 2}},
    )

    answer = client.get("/api/v1/prints/35")

    assert answer.status_code == 200, answer.text
    assert answer.json()["slicing"]["filament_slots"] == []


@respx.mock
def test_the_detail_shows_everything_bambuddy_knows_of_the_print(
    client: TestClient, model: str
) -> None:
    """#1860: the slicing, the per-slot filament and Bambuddy's bookkeeping, and any
    field ScadBuddy does not map yet, by its own name; never a server path."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(
        35,
        timelapse_path=None,
        brand_new_field="kept",
        nested_field={"a": 1},
        upload_token="t0ken",
        storage_dir="/data/archive",
        printer_ip="10.0.0.5",
        created_by_username="elan",
        access_code="12345678",
        printer_serial="0948AB",
        shipping_description="kept too",
        currency_code="EUR",
        webhook_uri="https://hooks.example/x",
        cloud_apikey="k",
        printer_mac="aa:bb:cc:dd:ee:ff",
        mqtt_credentials="u:p",
    )

    body = client.get("/api/v1/prints/35").json()

    assert body["slicing"] == {
        "sliced_for_model": "H2C",
        "bed_type": "Textured PEI Plate",
        "layer_height_mm": 0.08,
        "total_layers": 86,
        "nozzle_diameter_mm": 0.4,
        "nozzle_temperature_c": 230,
        "bed_temperature_c": 70,
        "objects": ["name-keychain"],
        "filament_used_mm": 3572.29,
        "filament_slots": [
            {"slot_id": 1, "used_grams": 11.34, "filament_type": "PLA", "color": "#00629B"},
            {"slot_id": 2, "used_grams": 5.02, "filament_type": "PLA", "color": "#FF9425"},
        ],
    }
    record = body["record"]
    assert record["project_name"] == "3 keychains"
    assert record["designer"] == "ScadBuddy"
    assert record["time_accuracy_percent"] == 87.7
    assert record["filament_actual_grams"] == 16.3
    assert record["successful_run_count"] == 1
    assert record["created_at"] == "2026-09-27T03:45:32.515537Z"
    other = record["other"]
    assert other["brand_new_field"] == "kept"
    assert other["shipping_description"] == "kept too", "a word that merely contains one"
    assert other["currency_code"] == "EUR", "a currency is no access code"
    assert "nested_field" not in other, "only scalars"
    assert not any(name.endswith("_path") for name in other)
    for private in (
        "upload_token",
        "storage_dir",
        "printer_ip",
        "created_by_username",
        "access_code",
        "printer_serial",
        "webhook_uri",
        "cloud_apikey",
        "printer_mac",
        "mqtt_credentials",
    ):
        assert private not in other, private
    assert "source_ip" not in json.dumps(body), "the sender's address stays in Bambuddy"


@respx.mock
def test_a_deleted_archive_has_no_slicing_or_record(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_bambuddy_lists()
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))

    body = client.get("/api/v1/prints/35").json()

    assert body["slicing"] is None and body["record"] is None


@respx.mock
def test_the_timelapse_stills_are_jpegs_by_url_with_the_probe(
    client: TestClient, model: str
) -> None:
    """#2512: each still is served as a JPEG from its own URL, not base64 in JSON."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    routes = mock_detail_reads()
    recorded = recording("timelapse-thumbnails.json")

    body = client.get("/api/v1/prints/35/timelapse/frames").json()

    assert body["info"]["duration"] == pytest.approx(5.208256)
    assert body["frames"][0] == {
        "timestamp": recorded["timestamps"][0],
        "url": f"/api/v1/prints/35/timelapse/frames/0?v={still_version()}",
    }
    assert len(body["frames"]) == len(recorded["thumbnails"])
    assert "base64" not in json.dumps(body)

    still = client.get("/api/v1/prints/35/timelapse/frames/1")

    assert still.status_code == 200
    assert still.headers["content-type"] == "image/jpeg"
    assert still.headers["cache-control"] == "private, max-age=86400"
    assert still.content == base64.b64decode(recorded["thumbnails"][1])
    assert still.content.startswith(b"\xff\xd8"), "a JPEG"
    assert (
        client.get(f"/api/v1/prints/35/timelapse/frames/{len(body['frames'])}").status_code == 404
    )
    # Bambuddy extracted them once for the list and every still.
    assert routes["thumbnails"].call_count == 1


@respx.mock
def test_a_timelapse_bambuddy_cannot_describe_still_plays(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    routes = mock_detail_reads()
    routes["info"].mock(return_value=httpx.Response(500, json={"detail": "ffprobe failed"}))
    routes["thumbnails"].mock(return_value=httpx.Response(500, json={"detail": "ffmpeg failed"}))

    response = client.get("/api/v1/prints/35/timelapse/frames")

    assert response.status_code == 200
    assert response.json() == {"info": None, "frames": []}
    # #2903: the failure is kept a minute, so the poster's request (and the next view)
    # answer at once rather than having Bambuddy run ffmpeg again.
    assert client.get("/api/v1/prints/35/timelapse/frames/0").status_code == 404
    assert routes["thumbnails"].call_count == 1


@respx.mock
def test_a_replaced_timelapse_gives_its_stills_new_urls(client: TestClient, model: str) -> None:
    """#2903: the browser keeps a still a day, so a new timelapse's stills (and poster)
    are at new URLs, not the old ones'."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    route = mock_archive(35)
    mock_detail_reads()
    before = client.get("/api/v1/prints/35").json()["media"]["timelapse"]["poster_url"]
    route.mock(
        return_value=httpx.Response(200, json=archive(35, timelapse_path="archive/35/redone.mp4"))
    )
    # As a changed archive is, once the cache's 30 s is up.
    state(client).components.get(ARCHIVE_CACHE)._entries.clear()

    after = client.get("/api/v1/prints/35").json()["media"]["timelapse"]["poster_url"]

    assert before != after
    assert (
        after == f"/api/v1/prints/35/timelapse/frames/0?v={still_version('archive/35/redone.mp4')}"
    )


@respx.mock
def test_a_print_without_a_timelapse_has_no_stills(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, timelapse_path=None)

    assert client.get("/api/v1/prints/35/timelapse/frames").status_code == 404
    assert client.get("/api/v1/prints/35/timelapse/frames/0").status_code == 404
    assert client.get("/api/v1/prints/99/timelapse/frames").status_code == 404, "not a print"


@respx.mock
def test_a_print_still_printing_has_not_finished(client: TestClient, model: str) -> None:
    """#2362: Bambuddy fills completed_at on a print still printing, about when it
    created the archive, so the detail read "Finished" 6 s before "Started"."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 152)
    link(client, output_id, 153)
    mock_archive(
        152,
        status="printing",
        started_at="2026-10-11T15:12:07.95",
        completed_at="2026-10-11T15:12:01.99",
    )
    mock_archive(
        153,
        status="completed",
        started_at="2026-10-11T15:12:07.95",
        completed_at="2026-10-11T15:12:01.99",
    )

    items = {item["archive_id"]: item for item in client.get("/api/v1/prints").json()["items"]}

    assert items[152]["completed_at"] is None
    assert items[153]["completed_at"] is None, "never before it started"
    assert items[152]["started_at"] == "2026-10-11T15:12:07.950000Z"
    detail = client.get("/api/v1/prints/152").json()
    assert detail["completed_at"] is None
    assert detail["started_at"] == "2026-10-11T15:12:07.950000Z", "#8654: UTC on the wire"


@respx.mock
def test_the_detail_of_a_deleted_archive_keeps_scadbuddys_half(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    runs = respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    response = client.get("/api/v1/prints/35")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "deleted_in_bambuddy"
    assert body["outcome"]["status"] == "deleted_in_bambuddy"
    assert body["outcome"]["runs"] == []
    assert body["provenance"]["output_id"] == output_id
    assert {file["kind"] for file in body["files"]} == {"output_3mf", "preview_glb"}
    assert body["media"]["photos"] == [] and body["media"]["timelapse"] is None
    assert not runs.called


@respx.mock
def test_the_detail_lists_the_part_settings_its_run_set(client: TestClient, model: str) -> None:
    """#5627: the run that queued the print (its send names it) recorded its settings
    per slot, so a reprint can send them again."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7)
    subject = PrintSubject.output(output_id)
    runs = state(client).print_runs.store
    asyncio.run(
        runs.insert_accepted(
            "run-5627",
            subject=subject,
            key="key-5627",
            slug=model,
            workflow_id="print-key-5627",
            workflow_run_id="wf-run",
            retention=None,
        )
    )
    result = PrintRunResult(
        library_file_id=1,
        copies=1,
        queue_item_ids=[7],
        part_settings={2: PartSettings(top_shell_layers=8)},
    )
    asyncio.run(runs.succeed("run-5627", model, result))
    asyncio.run(
        state(client).print_links.record_sends(
            subject, [PrintSend(queue_item_id=7, plate_id=1, printer_id=1, run_id="run-5627")]
        )
    )
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    body = client.get("/api/v1/prints/35").json()

    # Only what is set: a request (the agent's `print_output`) takes it as it is.
    assert body["part_settings"] == {"2": {"top_shell_layers": 8}}


def queued_run(client: TestClient, output_id: str, slug: str, result: PrintRunResult) -> None:
    """A succeeded run of the output that queued item 7, plate 1, on printer 1."""
    subject = PrintSubject.output(output_id)
    runs = state(client).print_runs.store
    asyncio.run(
        runs.insert_accepted(
            "run-9480",
            subject=subject,
            key="key-9480",
            slug=slug,
            workflow_id="print-key-9480",
            workflow_run_id="wf-run",
            retention=None,
        )
    )
    asyncio.run(runs.succeed("run-9480", slug, result))
    asyncio.run(
        state(client).print_links.record_sends(
            subject, [PrintSend(queue_item_id=7, plate_id=1, printer_id=1, run_id="run-9480")]
        )
    )


#: What a run of #9480 records of its request besides its result's own fields.
CHOSEN = RecordedChoices(
    filament_plan=FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=9)], ids="sb"),
    choices=PrintChoices(nozzles=[NozzleChoice(size="0.6")], tier="fine"),
    options=PrintOptions(timelapse=True),
    print_sequence="by object",
)


@respx.mock
def test_print_again_opens_on_the_output_with_what_its_run_chose(
    client: TestClient, model: str
) -> None:
    """#9480: Print again opens the print dialog on the output, seeded with this print's
    printer and plate, one copy, and the run's spools, nozzles, quality, options, project
    and settings. Bambuddy no longer has the archive, and it is still offered."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7, plate_id=1)
    queued_run(
        client,
        output_id,
        model,
        PrintRunResult(
            library_file_id=1,
            copies=3,
            queue_item_ids=[7],
            project_id=4,
            process_overrides={"wall_loops": "3"},
            request=CHOSEN,
        ),
    )
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    again = client.get("/api/v1/prints/35").json()["print_again"]

    assert again["output_id"] == output_id
    # #9562: the output's model, so the dialog reads its remembered choices under it.
    assert again["slug"] == model
    assert (again["library_file_id"], again["sliced"]) == (None, False)
    seed = again["seed"]
    assert (seed["printer_id"], seed["plate_id"], seed["copies"], seed["project_id"]) == (
        1,
        1,
        1,
        4,
    )
    assert seed["filament_plan"]["slots"] == [{"slot_id": 1, "spool_id": 9}]
    assert seed["choices"]["nozzles"] == [{"size": "0.6", "flow": "standard"}]
    assert seed["choices"]["tier"] == "fine"
    assert seed["options"]["timelapse"] is True
    assert seed["print_sequence"] == "by object"
    assert seed["process_overrides"] == {"wall_loops": "3"}


@respx.mock
def test_print_again_opens_on_the_switch(client: TestClient, model: str) -> None:
    """#9992: Print again opens with "Apply filament process values" as the run chose it."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7, plate_id=1)
    queued_run(
        client,
        output_id,
        model,
        PrintRunResult(
            library_file_id=1,
            copies=1,
            queue_item_ids=[7],
            request=CHOSEN.model_copy(update={"filament_process_values": False}),
        ),
    )
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    again = client.get("/api/v1/prints/35").json()["print_again"]

    assert again["seed"]["filament_process_values"] is False


@pytest.mark.parametrize("kept", [True, False])
@respx.mock
def test_print_again_opens_on_the_runs_sliced_file_while_the_library_has_it(
    client: TestClient, model: str, kept: bool
) -> None:
    """#9480: the print's own sliced file (#2671), queued as it was sliced; once the
    library no longer has it, the output it came from."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7, plate_id=1)
    queued_run(
        client,
        output_id,
        model,
        PrintRunResult(
            library_file_id=1,
            copies=1,
            queue_item_ids=[7],
            sliced_library_file_id=77,
            request=CHOSEN,
        ),
    )
    respx.get(f"{API}/library/files/77").mock(
        return_value=(
            httpx.Response(
                200,
                json={"id": 77, "filename": "sign.gcode.3mf", "file_type": "gcode.3mf"},
            )
            if kept
            else httpx.Response(404)
        )
    )
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    again = client.get("/api/v1/prints/35").json()["print_again"]

    if kept:
        assert (again["library_file_id"], again["library_file_name"], again["sliced"]) == (
            77,
            "sign.gcode.3mf",
            True,
        )
        assert (again["output_id"], again["slug"]) == (None, None)
    else:
        assert (again["output_id"], again["library_file_id"]) == (output_id, None)
    assert again["seed"]["filament_plan"]["slots"] == [{"slot_id": 1, "spool_id": 9}]


@respx.mock
def test_print_again_of_a_print_no_run_names_seeds_its_printer_and_plate(
    client: TestClient, model: str
) -> None:
    """#9480: with no run recorded, the seed is the print's printer and plate alone; the
    dialog keeps its own choice for every null field."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7, plate_id=2)
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    seed = client.get("/api/v1/prints/35").json()["print_again"]["seed"]

    assert (seed["printer_id"], seed["plate_id"], seed["copies"]) == (1, 2, 1)
    assert seed["printer"] is None
    assert seed["filament_plan"] is None and seed["choices"] is None
    assert seed["options"] is None and seed["process_overrides"] is None


@respx.mock
def test_a_print_no_run_names_has_no_part_settings(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7)
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    assert client.get("/api/v1/prints/35").json()["part_settings"] is None


@respx.mock
def test_a_failed_part_settings_read_still_gives_the_print(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5627 review: the run's settings are an extra; a failed read of them is logged and
    the print record loads without them."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, queue_item_id=7)
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/35/runs").mock(return_value=httpx.Response(404))
    mock_bambuddy_lists()

    async def broken(queue_item_id: int) -> PrintSend | None:
        raise psycopg.OperationalError("the database went away")

    monkeypatch.setattr(state(client).print_links, "send", broken)

    response = client.get("/api/v1/prints/35")

    assert response.status_code == 200, response.text
    assert response.json()["part_settings"] is None


#: Two run ids that share the 8 characters a LAN start's name carries (#5661).
LAN_RUN = "5661abcd" + "0" * 24
LAN_TWIN = "5661abcd" + "f" * 24


def lan_run(
    client: TestClient,
    run_id: str,
    subject: PrintSubject,
    slug: str,
    *,
    subtask_names: tuple[str, ...],
    top_shell_layers: int = 8,
    started_at: datetime = datetime(2026, 11, 8, tzinfo=UTC),
) -> None:
    """A succeeded native run of ``subject`` that started ``subtask_names`` over the LAN,
    each on plate 1 at ``started_at``, and recorded its settings for slot 2."""
    runs = state(client).print_runs.store
    asyncio.run(
        runs.insert_accepted(
            run_id,
            subject=subject,
            key=f"key-{run_id}",
            slug=slug,
            workflow_id=f"print-{run_id}",
            workflow_run_id="wf-run",
            retention=None,
        )
    )
    result = PrintRunResult(
        library_file_id=1,
        copies=len(subtask_names),
        path="native",
        lan=[
            LanStarted(
                subtask_name=name,
                started_at=started_at,
                plate_id=1,
                run_id=run_id,
            )
            for name in subtask_names
        ],
        part_settings={2: PartSettings(top_shell_layers=top_shell_layers)},
    )
    asyncio.run(runs.succeed(run_id, slug, result))


def set_run_status(pg_conninfo: str, run_id: str, status: str) -> None:
    """Set a run's status by hand, on the test's own database (#5739): no store path gives a
    run a result and then another status."""
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        conn.execute("UPDATE print_runs SET status = %s WHERE id = %s", (status, run_id))


def hash_link(client: TestClient, output_id: str, archive_id: int) -> None:
    """A link found by content hash, as a LAN print's is: it names no queue item."""
    asyncio.run(
        state(client).print_links.record(
            PrintSubject.output(output_id),
            PrintLink(archive_id=archive_id, matched_by="content_hash", printer_id=1),
        )
    )


@respx.mock
@pytest.mark.parametrize(
    ("filename", "subtask_name"),
    [
        ("scadbuddy-5661abcd-p1.3mf", "scadbuddy-5661abcd-p1"),
        # A start sent again under a new name keeps the start's name (`_start_lan`).
        ("scadbuddy-5661abcd-p1-2.3mf", "scadbuddy-5661abcd-p1"),
        ("scadbuddy-5661abcd-p1-c2.3mf", "scadbuddy-5661abcd-p1-c2"),
    ],
)
def test_the_detail_lists_a_lan_print_s_part_settings(
    client: TestClient, model: str, filename: str, subtask_name: str
) -> None:
    """#5661: Bambuddy archives a LAN print under the file name the run uploaded, which
    names the run's start. The link from the start to the archive is recorded once."""
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(output_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1", "scadbuddy-5661abcd-p1-c2"),
    )
    mock_archive(40, filename=filename)

    body = client.get("/api/v1/prints/40").json()

    assert body["part_settings"] == {"2": {"top_shell_layers": 8}}
    recorded = asyncio.run(state(client).print_links.lan_start(40))
    assert recorded is not None
    assert (recorded.run_id, recorded.subtask_name, recorded.plate_id) == (
        LAN_RUN,
        subtask_name,
        1,
    )


@respx.mock
def test_a_recorded_lan_link_is_followed_once_the_archive_is_gone(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(output_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    assert client.get("/api/v1/prints/40").json()["part_settings"] is not None
    respx.get(f"{API}/archives/40").mock(return_value=httpx.Response(404))
    respx.get(f"{API}/archives/40/runs").mock(return_value=httpx.Response(404))
    state(client).components.get(ARCHIVE_CACHE)._entries.clear()

    body = client.get("/api/v1/prints/40").json()

    assert body["status"] == "deleted_in_bambuddy"
    assert body["part_settings"] == {"2": {"top_shell_layers": 8}}


@respx.mock
@pytest.mark.parametrize(
    "filename",
    [
        None,
        "name-keychain.gcode.3mf",
        # A name of the run's form that no start of it carries.
        "scadbuddy-5661abcd-p2.3mf",
        "scadbuddy-5661abcd-p1.gcode",
    ],
)
def test_a_lan_print_whose_file_names_no_start_has_no_part_settings(
    client: TestClient, model: str, filename: str | None
) -> None:
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(output_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    mock_archive(40, filename=filename)

    assert client.get("/api/v1/prints/40").json()["part_settings"] is None
    assert asyncio.run(state(client).print_links.lan_start(40)) is None


@respx.mock
def test_a_lan_start_name_two_runs_carry_links_none(client: TestClient, model: str) -> None:
    """Never a guess: two runs of the subject whose ids share the 8 characters the name
    carries both started it, so the archive is either one's."""
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    subject = PrintSubject.output(output_id)
    lan_run(client, LAN_RUN, subject, model, subtask_names=("scadbuddy-5661abcd-p1",))
    lan_run(
        client,
        LAN_TWIN,
        subject,
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
        top_shell_layers=3,
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")

    assert client.get("/api/v1/prints/40").json()["part_settings"] is None
    assert asyncio.run(state(client).print_links.lan_start(40)) is None


@respx.mock
def test_another_subject_s_lan_start_is_not_linked(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    other_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(other_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")

    assert client.get("/api/v1/prints/40").json()["part_settings"] is None
    assert asyncio.run(state(client).print_links.lan_start(40)) is None


#: A native slice's library file (`is_native_id`), and the copy it was sliced from.
NATIVE_COPY = NATIVE_ID_BASE + 1
NATIVE_SLICE = NATIVE_ID_BASE + 2
NATIVE_HASH = "ab" * 32


def native_slice(client: TestClient, pg_conninfo: str, output_id: str) -> None:
    """A native run's slice of ``output_id``, as ``print_record`` records it: the copy,
    the slice under it, and the slice's row in the native library, with its sha256."""
    uploads = state(client).uploads
    asyncio.run(
        uploads.record(output_id, LibraryCopy(id=NATIVE_COPY, folder_id=None, target_key="H2C"))
    )
    asyncio.run(uploads.record_sliced(output_id, NATIVE_COPY, SlicedCopy(id=NATIVE_SLICE)))
    native_row(pg_conninfo)


def native_row(pg_conninfo: str) -> None:
    """The native library's row of `NATIVE_SLICE`, with its sha256."""
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO library_files (id, name, size, sha256, blob_key, media_type)"
            " VALUES (%s, %s, 10, %s, %s, 'model/3mf')",
            (NATIVE_SLICE, "demo.plate1.gcode.3mf", NATIVE_HASH, f"library/{NATIVE_SLICE}"),
        )


def recent_lan_run(client: TestClient, subject: PrintSubject, slug: str, **fields: Any) -> None:
    """`lan_run` of ``scadbuddy-5661abcd-p1``, started now unless ``fields`` say."""
    lan_run(
        client,
        LAN_RUN,
        subject,
        slug,
        subtask_names=("scadbuddy-5661abcd-p1",),
        **{"started_at": datetime.now(UTC), **fields},
    )


@respx.mock
def test_the_list_links_a_native_lan_print_by_its_sliced_file_s_hash(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#5724: a native run uploads its slice straight to the printer, so no Bambuddy
    library file has its hash. Bambuddy archives the print with the hash of the file the
    printer printed, which is the native slice's own sha256. The list links it, and names
    the start by the archive's file name."""
    configure(client)
    output_id = make_output(client, model)
    native_slice(client, pg_conninfo, output_id)
    recent_lan_run(client, PrintSubject.output(output_id), model)
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "printing", "content_hash": NATIVE_HASH},
        {"id": 41, "printer_id": 1, "status": "completed", "content_hash": "cd" * 32},
    )

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert [item["archive_id"] for item in listed.json()["items"]] == [40]
    recorded = asyncio.run(state(client).print_links.lan_start(40))
    assert recorded is not None
    assert (recorded.run_id, recorded.subtask_name) == (LAN_RUN, "scadbuddy-5661abcd-p1")
    assert client.get("/api/v1/prints/40").status_code == 200


@respx.mock
def test_a_scan_with_two_archives_of_one_start_records_neither(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#8316: a failed LAN print printed again from the printer's own storage makes a
    second archive of the same file. The file name cannot tell which is the start's
    print, so the scan records neither, as the orders read does (#8306)."""
    configure(client)
    output_id = make_output(client, model)
    native_slice(client, pg_conninfo, output_id)
    recent_lan_run(client, PrintSubject.output(output_id), model)
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_archive(41, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "failed", "content_hash": NATIVE_HASH},
        {"id": 41, "printer_id": 1, "status": "completed", "content_hash": NATIVE_HASH},
    )

    assert client.get("/api/v1/prints").status_code == 200

    assert asyncio.run(state(client).print_links.lan_start(40)) is None
    assert asyncio.run(state(client).print_links.lan_start(41)) is None


@respx.mock
def test_a_later_scan_leaves_a_start_its_first_archive(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#8329: archive 40 became plate 1's start in an earlier read. A later scan, made for
    plate 2's start, finds 41 too, a reprint of plate 1's file. The scan alone would give
    41 to plate 1; `record_lan_start_in` refuses it, so plate 1 keeps 40."""
    configure(client)
    output_id = make_output(client, model)
    native_slice(client, pg_conninfo, output_id)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(output_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1", "scadbuddy-5661abcd-p2"),
        started_at=datetime.now(UTC),
    )
    first = LanArchiveLink(
        archive_id=40, run_id=LAN_RUN, subtask_name="scadbuddy-5661abcd-p1", plate_id=1
    )
    assert asyncio.run(state(client).print_links.record_lan_start(first))
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_archive(41, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "failed", "content_hash": NATIVE_HASH},
        {"id": 41, "printer_id": 1, "status": "completed", "content_hash": NATIVE_HASH},
    )

    assert client.get("/api/v1/prints").status_code == 200

    assert asyncio.run(state(client).print_links.lan_start(40)) == first
    assert asyncio.run(state(client).print_links.lan_start(41)) is None


def test_a_named_lan_start_is_not_looked_for_again(client: TestClient, model: str) -> None:
    """#5724: once an archive names it, a start is not looked for again."""
    configure(client)
    output_id = make_output(client, model)
    recent_lan_run(client, PrintSubject.output(output_id), model)
    runs = state(client).print_runs.store
    since = datetime.now(UTC) - timedelta(days=1)
    assert [pending.subject for pending in asyncio.run(runs.lan_unnamed(since, 10))] == [output_id]
    asyncio.run(
        state(client).print_links.record_lan_start(
            LanArchiveLink(
                archive_id=40, run_id=LAN_RUN, subtask_name="scadbuddy-5661abcd-p1", plate_id=1
            )
        )
    )

    assert asyncio.run(runs.lan_unnamed(since, 10)) == []


@respx.mock
def test_a_lan_start_older_than_the_window_is_not_looked_for(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    native_slice(client, pg_conninfo, output_id)
    recent_lan_run(
        client,
        PrintSubject.output(output_id),
        model,
        started_at=datetime.now(UTC) - linking.LAN_LINK_WINDOW - timedelta(days=1),
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "completed", "content_hash": NATIVE_HASH}
    )

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert listed.json()["items"] == []


@respx.mock
def test_a_lan_print_of_another_subject_s_slice_is_not_linked(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """The scan matches the subject's own slices only: another output's slice hash never
    names this run's print."""
    configure(client)
    output_id = make_output(client, model)
    other_id = make_output(client, model)
    native_slice(client, pg_conninfo, other_id)
    recent_lan_run(client, PrintSubject.output(output_id), model)
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "printing", "content_hash": NATIVE_HASH}
    )

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert listed.json()["items"] == []


@respx.mock
def test_a_lan_scan_asks_bambuddy_for_no_native_slice(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#5749: a native slice's id names no file in Bambuddy's library, so the scan never
    asks Bambuddy for it, even where it is recorded under a Bambuddy copy. Its hash is
    the native row's. A refusal there (a key without the library scope) cannot fail the
    scan."""
    configure(client)
    output_id = make_output(client, model)
    uploads = state(client).uploads
    asyncio.run(uploads.record(output_id, LibraryCopy(id=12, folder_id=None, target_key="H2C")))
    asyncio.run(uploads.record_sliced(output_id, 12, SlicedCopy(id=NATIVE_SLICE)))
    native_row(pg_conninfo)
    asked = respx.get(f"{API}/library/files/{NATIVE_SLICE}").mock(return_value=httpx.Response(403))
    recent_lan_run(client, PrintSubject.output(output_id), model)
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "printing", "content_hash": NATIVE_HASH}
    )

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert [item["archive_id"] for item in listed.json()["items"]] == [40]
    assert not asked.called


def test_a_start_of_a_run_made_long_before_the_window_is_not_looked_for(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#5749: the read expands only the starts of runs made since a bound before the
    window (`runs.LAN_RUN_SPAN`), not those of every run retention keeps."""
    configure(client)
    output_id = make_output(client, model)
    recent_lan_run(client, PrintSubject.output(output_id), model)
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        conn.execute(
            "UPDATE print_runs SET created_at = now() - interval '60 days' WHERE id = %s",
            (LAN_RUN,),
        )
    runs = state(client).print_runs.store

    assert asyncio.run(runs.lan_unnamed(datetime.now(UTC) - timedelta(days=1), 10)) == []


@respx.mock
def test_a_subject_scanned_lately_leaves_its_place_to_an_older_one(
    client: TestClient, model: str, pg_conninfo: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5749: the read skips the subjects scanned within `LAN_SCAN_INTERVAL`, so newer
    subjects whose prints never reached Bambuddy cannot fill `LAN_PENDING_LIMIT` and
    keep an older one from its scan."""
    monkeypatch.setattr(linking, "LAN_PENDING_LIMIT", 1)
    configure(client)
    older = make_output(client, model)
    newer = make_output(client, model)
    native_slice(client, pg_conninfo, older)
    recent_lan_run(
        client,
        PrintSubject.output(older),
        model,
        started_at=datetime.now(UTC) - timedelta(hours=2),
    )
    lan_run(
        client,
        LAN_TWIN,
        PrintSubject.output(newer),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
        started_at=datetime.now(UTC),
    )
    assert linking.claim_lan_scan(newer, time.monotonic())
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")
    mock_bambuddy_lists(
        {"id": 40, "printer_id": 1, "status": "printing", "content_hash": NATIVE_HASH}
    )

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert [item["archive_id"] for item in listed.json()["items"]] == [40]


@respx.mock
def test_a_failed_lan_scan_gives_back_its_claim_and_the_list_still_loads(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#5749: Bambuddy's archive list fails; the list answers, and the subject is not
    held for `LAN_SCAN_INTERVAL`, so the next list tries again."""
    configure(client)
    output_id = make_output(client, model)
    native_slice(client, pg_conninfo, output_id)
    recent_lan_run(client, PrintSubject.output(output_id), model)
    respx.get(f"{API}/printers/", name="printers").mock(
        return_value=httpx.Response(200, json=recording("printers.json"))
    )
    archives = respx.get(f"{API}/archives/").mock(return_value=httpx.Response(500))

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert listed.json()["items"] == []
    assert archives.called
    assert output_id not in linking._last_lan_scan


@respx.mock
def test_a_recorded_lan_start_whose_run_was_pruned_has_no_part_settings(
    client: TestClient, model: str
) -> None:
    """#5733: the run's row is pruned by its retention; the record stays, the settings
    are gone with the run."""
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    asyncio.run(
        state(client).print_links.record_lan_start(
            LanArchiveLink(archive_id=40, run_id=LAN_RUN, subtask_name="scadbuddy-5661abcd-p1")
        )
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")

    response = client.get("/api/v1/prints/40")

    assert response.status_code == 200, response.text
    assert response.json()["part_settings"] is None


@respx.mock
def test_a_lan_start_of_a_run_that_is_not_succeeded_is_matched(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """#5733: the match is on the start the run's result holds, whatever the run's
    status. Today only a succeeded run holds a result; the status is set by hand here."""
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(output_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    set_run_status(pg_conninfo, LAN_RUN, "failed")
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")

    assert client.get("/api/v1/prints/40").json()["part_settings"] == {"2": {"top_shell_layers": 8}}


@respx.mock
def test_a_failed_archive_fetch_cancels_the_part_settings_read(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5739: the request's database read never outlives the request. The caller sees
    the archive fetch's own error, not a group of them."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 40, printer_id=1, queue_item_id=7)
    mock_bambuddy_lists()
    links = state(client).print_links
    started: list[int] = []
    cancelled: list[int] = []

    async def stuck(queue_item_id: int) -> PrintSend | None:
        started.append(queue_item_id)
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.append(queue_item_id)
            raise
        return None

    monkeypatch.setattr(links, "send", stuck)
    cache = state(client).components.get(ARCHIVE_CACHE)

    async def broken(client: Any, archive_id: int) -> ArchiveDetail | None:
        for _ in range(100):
            if started:
                break
            await asyncio.sleep(0.01)
        raise ApiError(502, "Bambuddy did not answer")

    monkeypatch.setattr(cache, "archive", broken)

    response = client.get("/api/v1/prints/40")

    assert response.status_code == 502, response.text
    assert started == [7]
    assert cancelled == [7]


@respx.mock
@pytest.mark.parametrize("kind", ["queue_item", "lan_start"])
def test_the_part_settings_read_runs_beside_the_archive_fetch(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    """#5733: a send or a recorded start needs no archive, so its read does not wait for
    Bambuddy's answer. Only the file name's match waits for it."""
    configure(client)
    output_id = make_output(client, model)
    if kind == "queue_item":
        link(client, output_id, 40, printer_id=1, queue_item_id=7)
    else:
        hash_link(client, output_id, 40)
    mock_archive(40)
    read: list[int] = []
    links = state(client).print_links
    reader = links.send if kind == "queue_item" else links.lan_start

    async def noted(key: int) -> Any:
        read.append(key)
        return await reader(key)

    monkeypatch.setattr(links, "send" if kind == "queue_item" else "lan_start", noted)
    cache = state(client).components.get(ARCHIVE_CACHE)
    fetch = cache.archive
    read_before_fetch: list[bool] = []

    async def slow(client: Any, archive_id: int) -> ArchiveDetail | None:
        for _ in range(100):
            if read:
                break
            await asyncio.sleep(0.01)
        read_before_fetch.append(bool(read))
        return await fetch(client, archive_id)

    monkeypatch.setattr(cache, "archive", slow)

    assert client.get("/api/v1/prints/40").status_code == 200
    assert read_before_fetch[:1] == [True]


@respx.mock
def test_a_recorded_lan_start_of_another_subject_s_run_is_not_followed(
    client: TestClient, model: str
) -> None:
    """#5723 review: the archive belongs to another subject since its start was recorded,
    so the recorded run's settings are not this print's."""
    configure(client)
    output_id = make_output(client, model)
    other_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(other_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    asyncio.run(
        state(client).print_links.record_lan_start(
            LanArchiveLink(archive_id=40, run_id=LAN_RUN, subtask_name="scadbuddy-5661abcd-p1")
        )
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")

    assert client.get("/api/v1/prints/40").json()["part_settings"] is None


@respx.mock
def test_a_failed_lan_record_still_lists_the_run_s_settings(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5723 review: the run is found exactly; only the record is lost, and is logged."""
    configure(client)
    output_id = make_output(client, model)
    hash_link(client, output_id, 40)
    lan_run(
        client,
        LAN_RUN,
        PrintSubject.output(output_id),
        model,
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    mock_archive(40, filename="scadbuddy-5661abcd-p1.3mf")

    async def broken(link: LanArchiveLink) -> None:
        raise psycopg.OperationalError("the database went away")

    monkeypatch.setattr(state(client).print_links, "record_lan_start", broken)

    body = client.get("/api/v1/prints/40").json()

    assert body["part_settings"] == {"2": {"top_shell_layers": 8}}


@respx.mock
def test_the_detail_lists_a_library_file_s_lan_print_s_part_settings(
    client: TestClient,
) -> None:
    """A library file's run is keyed ``library:<file id>`` (`PrintSubject.run_subject`)."""
    configure(client)
    subject = PrintSubject.library(89)
    asyncio.run(
        state(client).print_links.record(
            subject, PrintLink(archive_id=90, matched_by="content_hash", printer_id=1)
        )
    )
    lan_run(
        client,
        LAN_RUN,
        subject,
        library_slug(subject),
        subtask_names=("scadbuddy-5661abcd-p1",),
    )
    mock_archive(90, filename="scadbuddy-5661abcd-p1.3mf", timelapse_path=None)
    library_file_route(89)

    detail = client.get("/api/v1/prints/90")

    assert detail.status_code == 200, detail.text
    assert detail.json()["part_settings"] == {"2": {"top_shell_layers": 8}}
    recorded = asyncio.run(state(client).print_links.lan_start(90))
    assert recorded is not None and recorded.run_id == LAN_RUN


@respx.mock
def test_the_detail_names_a_running_print_s_printer_as_the_list_does(
    client: TestClient, model: str
) -> None:
    """#2363: a print still printing has no run, and the detail showed "#1"."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 36)
    mock_archive(36, status="printing", run_count=0, timelapse_path=None)
    respx.get(f"{API}/archives/36/runs").mock(
        return_value=httpx.Response(200, json={"items": [], "total": 0})
    )

    body = client.get("/api/v1/prints/36").json()

    assert body["printer_name"] == "3DP-31B-598"
    assert body["outcome"]["printer_name"] == "3DP-31B-598"


@respx.mock
def test_the_detail_of_a_print_on_a_removed_printer_keeps_the_runs_name(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35, printer_id=7, timelapse_path=None)

    body = client.get("/api/v1/prints/35").json()

    assert body["outcome"]["printer_name"] == "3DP-31B-598", "as its run recorded it"


@respx.mock
def test_an_archive_no_output_printed_has_no_detail(client: TestClient) -> None:
    configure(client)
    route = mock_archive(36)

    assert client.get("/api/v1/prints/36").status_code == 404
    assert not route.called


def test_the_output_preview_mesh_is_served(client: TestClient, model: str) -> None:
    output_id = make_output(client, model)

    response = client.get(f"/api/v1/outputs/{output_id}/preview.glb")

    assert response.status_code == 200
    assert response.headers["content-type"] == "model/gltf-binary"
    assert response.content.startswith(b"glTF")


def test_a_print_is_dated_by_its_utc_day_whatever_the_clock_says() -> None:
    # #609 review: Bambuddy's times are naive and read as UTC (as `hardware.py` does);
    # an aware one, and Postgres's first_seen, are converted to UTC before the day is
    # taken, so one moment is one day however it was written.
    from datetime import UTC, date, datetime, timedelta, timezone

    from scadbuddy.api.print_history import _day
    from scadbuddy.bambuddy.models import ArchiveDetail
    from scadbuddy.bambuddy.print_links import LinkedPrint

    perth = timezone(timedelta(hours=8))
    seen = datetime(2026, 9, 27, 2, 0, tzinfo=perth)  # 2026-09-26 18:00 UTC
    link = LinkedPrint(
        subject="output:" + "a" * 32,
        output_id="a" * 32,
        archive_id=35,
        matched_by="queue_item",
        first_seen=seen,
    )

    def dated(started_at: datetime | None) -> ArchiveDetail:
        return ArchiveDetail(id=35, started_at=started_at)

    assert _day(link, dated(datetime(2026, 9, 26, 23, 30))) == date(2026, 9, 26)
    assert _day(link, dated(datetime(2026, 9, 27, 2, 0, tzinfo=perth))) == date(2026, 9, 26)
    assert _day(link, dated(datetime(2026, 9, 26, 23, 30, tzinfo=UTC))) == date(2026, 9, 26)
    assert _day(link, None) == date(2026, 9, 26)


def test_a_list_row_may_have_no_archive_but_the_print_page_has_one() -> None:
    """#10126: Go core lists a LAN start with no archive; the print page is an archive's."""

    def archive_id(model: type[print_history.PrintSummary]) -> dict[str, Any]:
        schema = model.model_json_schema(mode="serialization")
        assert "id" in schema["required"]
        assert schema["properties"]["id"]["type"] == "string"
        field: dict[str, Any] = schema["properties"]["archive_id"]
        return field

    listed = archive_id(print_history.PrintSummary)
    assert {kind["type"] for kind in listed["anyOf"]} == {"integer", "null"}
    assert archive_id(print_history.PrintDetail)["type"] == "integer"


def _print_89(*runs: ArchiveRun) -> print_history.PrintOutcome:
    """#950's /prints/89: a 15.01 g archive whose one run read a whole spool."""
    summary = print_history.PrintSummary.model_construct(
        status="completed", printer_id=1, printer_name=None
    )
    archive = ArchiveDetail(id=89, status="completed", filament_used_grams=15.01, cost=13.91)
    return print_history._outcome(summary, archive, list(runs))


def _run(run_id: int, grams: float | None, cost: float | None) -> ArchiveRun:
    return ArchiveRun(id=run_id, status="completed", filament_used_grams=grams, cost=cost)


def test_a_run_reading_far_over_the_archive_is_flagged_and_does_not_set_the_cost() -> None:
    outcome = _print_89(_run(1, 1004.2, 13.91))

    (run,) = outcome.runs
    assert run.filament_used_grams == 1004.2, "what Bambuddy recorded is still shown"
    assert run.filament_reading_suspect
    # The run's own price per gram, at the archive's 15.01 g.
    assert run.cost == pytest.approx(0.21)
    assert outcome.cost == pytest.approx(0.21)
    assert outcome.filament_used_grams == 15.01


def test_runs_that_agree_with_the_archive_are_taken_as_they_are() -> None:
    outcome = _print_89(_run(1, 14.9, 13.91), _run(2, 6.0, 0.1))

    assert [run.filament_reading_suspect for run in outcome.runs] == [False, False]
    assert [run.cost for run in outcome.runs] == [13.91, 0.1]
    assert outcome.cost == 13.91


def record_library(client: TestClient, queue_item_id: int) -> None:
    asyncio.run(
        state(client).print_links.record_sends(
            PrintSubject.library(89),
            [PrintSend(queue_item_id=queue_item_id, plate_id=1, printer_id=1)],
        )
    )


@respx.mock
def test_library_prints_are_linked_only_for_the_first_unfiltered_page(
    client: TestClient, model: str
) -> None:
    """#1663: a later page or a slug filter cannot show a print linked now."""
    configure(client)
    record_library(client, 51)
    item = respx.get(f"{API}/queue/51").mock(
        return_value=httpx.Response(200, json={"id": 51, "status": "pending"})
    )
    mock_bambuddy_lists()

    later = client.get("/api/v1/prints", params={"cursor": "100"})
    filtered = client.get("/api/v1/prints", params={"slug": model})

    assert later.status_code == 200, later.text
    assert filtered.status_code == 200, filtered.text
    assert not item.called

    first = client.get("/api/v1/prints")

    assert first.status_code == 200, first.text
    assert item.call_count == 1


@respx.mock
def test_the_list_answers_when_linking_a_library_print_fails_on_the_database(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#1662: the link is logged and retried on the next list, never a 500."""
    configure(client)
    record_library(client, 51)
    respx.get(f"{API}/queue/51").mock(
        return_value=httpx.Response(200, json={"id": 51, "status": "printing", "archive_id": 90})
    )

    async def failing(self: PrintLinkStore, *args: object) -> None:
        raise psycopg.OperationalError("connection lost")

    monkeypatch.setattr(PrintLinkStore, "link_library", failing)
    mock_bambuddy_lists()

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert listed.json()["items"] == []


def link_library(client: TestClient, file_id: int, archive_id: int) -> None:
    asyncio.run(
        state(client).print_links.record(
            PrintSubject.library(file_id),
            PrintLink(archive_id=archive_id, matched_by="queue_item", plate_id=2),
        )
    )


def library_file_route(
    file_id: int,
    *,
    deleted: bool = False,
    filename: str = "bracket.3mf",
    file_type: str = "3mf",
) -> respx.Route:
    # The detail names the printed plate from the file's plates (#2055); none by default.
    respx.get(f"{API}/library/files/{file_id}/plates").mock(
        return_value=(
            httpx.Response(404, json={"detail": "File not found"})
            if deleted
            else httpx.Response(200, json={"file_id": file_id, "plates": []})
        )
    )
    return respx.get(f"{API}/library/files/{file_id}").mock(
        return_value=(
            httpx.Response(404, json={"detail": "File not found"})
            if deleted
            else httpx.Response(
                200,
                json={
                    "id": file_id,
                    "filename": filename,
                    "file_type": file_type,
                    "file_size": 1234,
                },
            )
        )
    )


@respx.mock
def test_a_library_prints_files_name_the_file_and_its_preview(client: TestClient) -> None:
    """#1753 (H5, F8): the file printed, and a preview of the plate printed, as an
    output's print lists its 3MF and preview."""
    configure(client)
    link_library(client, 89, 90)
    mock_archive(90, plate_id=2, timelapse_path=None)
    library_file_route(89)

    detail = client.get("/api/v1/prints/90")

    assert detail.status_code == 200, detail.text
    files = {file["kind"]: file for file in detail.json()["files"]}
    assert files["library_file"] == {
        "kind": "library_file",
        "name": "bracket.3mf",
        "size": 1234,
        "url": "/api/v1/print/library/89/file",
    }
    assert files["preview_glb"] == {
        "kind": "preview_glb",
        "name": "bracket.glb",
        "size": None,
        "url": "/api/v1/print/library/89/preview.glb?plate=2",
    }
    assert {"sliced", "source"} <= files.keys()


@respx.mock
def test_a_library_prints_plate_is_named_by_what_it_holds(client: TestClient) -> None:
    """#2055: the plate the archive printed, named from the library file's plates."""
    configure(client)
    link_library(client, 89, 90)
    mock_archive(90, plate_id=2, timelapse_path=None)
    library_file_route(89)
    respx.get(f"{API}/library/files/89/plates").mock(
        return_value=httpx.Response(
            200,
            json={
                "file_id": 89,
                "filename": "bracket.3mf",
                "plates": [
                    {"index": 1, "name": "Base", "has_thumbnail": True},
                    {"index": 2, "name": "Lid", "has_thumbnail": True},
                ],
            },
        )
    )

    detail = client.get("/api/v1/prints/90")

    assert detail.status_code == 200, detail.text
    assert detail.json()["media"]["plate_thumbnails"] == [
        {"index": 2, "url": "/api/v1/prints/90/plates/2/thumbnail", "name": "Lid"}
    ]


@pytest.mark.parametrize("damage", ["deleted", "not-a-zip"])
@respx.mock
def test_an_output_prints_plates_that_cannot_be_read_leave_the_number(
    client: TestClient, model: str, damage: str
) -> None:
    """#2097: an output whose model blob is lost (#7257) or damaged still answers,
    unnamed."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1, plate_id=1)
    mock_archive(35)
    mock_detail_reads()
    if damage == "deleted":
        lose_model(client, output_id)
    else:
        rewrite_model(client, output_id, lambda path: path.write_bytes(b"not a zip"))

    detail = client.get("/api/v1/prints/35")

    assert detail.status_code == 200, detail.text
    assert detail.json()["media"]["plate_thumbnails"] == [
        {"index": 1, "url": "/api/v1/prints/35/plates/1/thumbnail", "name": None}
    ]


@respx.mock
def test_a_library_prints_plates_that_cannot_be_read_leave_the_number(
    client: TestClient,
) -> None:
    """#2055: the name is advisory; the detail still answers, unnamed."""
    configure(client)
    link_library(client, 89, 90)
    mock_archive(90, plate_id=2, timelapse_path=None)
    library_file_route(89)
    respx.get(f"{API}/library/files/89/plates").mock(return_value=httpx.Response(500))

    detail = client.get("/api/v1/prints/90")

    assert detail.status_code == 200, detail.text
    assert detail.json()["media"]["plate_thumbnails"] == [
        {"index": 2, "url": "/api/v1/prints/90/plates/2/thumbnail", "name": None}
    ]


@respx.mock
def test_a_library_print_whose_file_is_gone_lists_bambuddys_files_alone(
    client: TestClient,
) -> None:
    configure(client)
    link_library(client, 89, 90)
    mock_archive(90, timelapse_path=None)
    library_file_route(89, deleted=True)

    detail = client.get("/api/v1/prints/90")

    assert detail.status_code == 200, detail.text
    assert {file["kind"] for file in detail.json()["files"]} == {"sliced", "source"}


@respx.mock
def test_a_library_print_whose_file_cannot_be_read_still_has_its_detail(
    client: TestClient,
) -> None:
    """#1755: the print is Bambuddy's archive; the file only names it and lists its files."""
    configure(client)
    link_library(client, 89, 90)
    mock_archive(90, timelapse_path=None)
    respx.get(f"{API}/library/files/89").mock(return_value=httpx.Response(500))
    respx.get(f"{API}/library/files/89/plates").mock(return_value=httpx.Response(500))

    detail = client.get("/api/v1/prints/90")

    assert detail.status_code == 200, detail.text
    assert detail.json()["library_file_name"] is None
    assert {file["kind"] for file in detail.json()["files"]} == {"sliced", "source"}


# --- one library file's history (#1755) ------------------------------------------


@respx.mock
def test_the_list_filters_by_library_file_and_names_each_print_by_its_file(
    client: TestClient, model: str
) -> None:
    """H4 and F9: one file's prints, each named by the file as Bambuddy has it now; an
    output's print names no file."""
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    link_library(client, 89, 90)
    link_library(client, 77, 91)
    mock_archive(35)
    mock_archive(90)
    unasked = mock_archive(91)
    library_file_route(89)
    library_file_route(77, filename="hook.stl")

    listed = client.get("/api/v1/prints", params={"library_file_id": 89})

    assert listed.status_code == 200, listed.text
    [item] = listed.json()["items"]
    assert (item["archive_id"], item["library_file_id"]) == (90, 89)
    assert item["library_file_name"] == "bracket.3mf"
    assert not unasked.called, "another file's prints are not read from Bambuddy"
    everything = client.get("/api/v1/prints").json()["items"]
    names = {item["archive_id"]: item["library_file_name"] for item in everything}
    assert names == {91: "hook.stl", 90: "bracket.3mf", 35: None}


@respx.mock
def test_a_library_print_whose_file_is_gone_or_unreadable_is_still_listed(
    client: TestClient,
) -> None:
    """The name is a label: a file deleted in Bambuddy, or a read that fails, leaves it
    out rather than the print."""
    configure(client)
    link_library(client, 89, 90)
    link_library(client, 77, 91)
    mock_archive(90)
    mock_archive(91)
    library_file_route(89, deleted=True)
    respx.get(f"{API}/library/files/77").mock(return_value=httpx.Response(500))

    listed = client.get("/api/v1/prints")

    assert listed.status_code == 200, listed.text
    assert [(item["archive_id"], item["library_file_name"]) for item in listed.json()["items"]] == [
        (91, None),
        (90, None),
    ]


@respx.mock
def test_the_text_filter_matches_a_library_prints_file_name(client: TestClient) -> None:
    configure(client)
    link_library(client, 89, 90)
    link_library(client, 77, 91)
    mock_archive(90, print_name="plate 1")
    mock_archive(91, print_name="plate 1")
    library_file_route(89)
    library_file_route(77, filename="hook.stl")

    items = client.get("/api/v1/prints", params={"q": "HOOK"}).json()["items"]

    assert [item["archive_id"] for item in items] == [91]


def test_a_template_and_a_library_file_cannot_both_filter(client: TestClient, model: str) -> None:
    configure(client)

    response = client.get("/api/v1/prints", params={"slug": model, "library_file_id": 89})

    assert response.status_code == 422, response.text


@respx.mock
def test_one_library_files_history_finds_its_reprints_made_inside_bambuddy(
    client: TestClient,
) -> None:
    """H3: a reprint of the file's slice from Bambuddy's own library has no queue item
    of ScadBuddy's; its hash names it, as an output's reprint is found."""
    configure(client)
    uploads = state(client).uploads
    subject = PrintSubject.library(89).run_subject
    asyncio.run(uploads.record(subject, LibraryCopy(id=12, folder_id=None, target_key="H2C")))
    asyncio.run(uploads.record_sliced(subject, 12, SlicedCopy(id=81)))
    asyncio.run(uploads.record_slice_hash(subject, 81, "f0" * 32))
    mock_archive(92)
    mock_bambuddy_lists(
        {"id": 92, "printer_id": 1, "status": "completed", "content_hash": "f0" * 32},
        {"id": 93, "printer_id": 1, "status": "completed", "content_hash": "other"},
    )
    library_file_route(89)

    listed = client.get("/api/v1/prints", params={"library_file_id": 89})

    assert listed.status_code == 200, listed.text
    assert [item["archive_id"] for item in listed.json()["items"]] == [92]


def test_every_recorded_archive_status_is_known() -> None:
    """#2904: a status Bambuddy starts writing that is in neither list fails here, rather
    than a running print quietly reading "Finished"."""
    statuses = {row["status"] for row in recording("archives-full.json")}
    assert statuses <= UNFINISHED_STATUSES | FINISHED_STATUSES, statuses
    assert "printing" in statuses & UNFINISHED_STATUSES
