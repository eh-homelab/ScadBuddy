"""The history grouped into stacks (epic #9561): one row per group of copies, with the
counts of every copy and not only of a loaded page. Bambuddy is mocked with respx, from
the recordings of the live 1.2.5.6; the links are in Postgres."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.api import print_groups, print_history
from scadbuddy.bambuddy import linking
from scadbuddy.bambuddy.print_links import PrintLink, PrintSend
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.paths import DataPaths
from tests.api.test_print_history import (
    library_file_route,
    link,
    link_library,
    mock_archive,
    mock_bambuddy_lists,
    other_model,
    state,
)
from tests.api.test_send import API, configure, make_output
from tests.support.template_rows import sync_template_rows

pytestmark = pytest.mark.requires_postgres


@pytest.fixture(autouse=True)
def _no_recent_library_scans() -> Iterator[None]:
    linking._last_library_scan.clear()
    linking._last_lan_scan.clear()
    yield
    linking._last_library_scan.clear()
    linking._last_lan_scan.clear()


def mock_queue(*items: dict[str, Any]) -> respx.Route:
    return respx.get(f"{API}/queue/").mock(return_value=httpx.Response(200, json=list(items)))


def send(client: TestClient, output_id: str, queue_item_id: int) -> None:
    asyncio.run(
        state(client).print_links.record_sends(
            PrintSubject.output(output_id), [PrintSend(queue_item_id=queue_item_id)]
        )
    )


def groups(client: TestClient, **params: Any) -> dict[str, Any]:
    response = client.get("/api/v1/print-groups", params=params)
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


@respx.mock
def test_a_same_file_stack_counts_done_failed_printing_and_queued(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    link(client, output_id, 36, printer_id=2)
    link(client, output_id, 37, printer_id=1)
    mock_archive(35)
    mock_archive(36, status="failed", printer_id=2)
    mock_archive(37, status="printing", completed_at=None)
    send(client, output_id, 51)
    mock_queue({"id": 51, "status": "pending"})

    [group] = groups(client, by="file")["items"]

    assert group["key"] == f"file:output:{output_id}"
    assert group["level"] == "file"
    assert group["name"] == "Elan"
    assert group["output_id"] == output_id
    assert group["slug"] == model
    assert group["library_file_id"] is None
    assert group["newest_archive_id"] == 37
    assert group["counted_all"] is True
    assert group["cover"]["url"].startswith("/api/v1/prints/37/")
    counts = group["counts"]
    assert counts == {
        "total": 4,
        "done": 1,
        "failed": 1,
        "cancelled": 0,
        "printing": 1,
        "queued": 1,
        "success_percent": 50.0,
        "average_seconds": 6437,
        "filament_grams": pytest.approx(3 * 16.36),
    }
    assert group["printers"] == [
        {
            "printer_id": 1,
            "printer_name": "3DP-31B-598",
            "done": 1,
            "failed": 0,
            "printing": True,
        },
        {"printer_id": 2, "printer_name": None, "done": 0, "failed": 1, "printing": False},
    ]


@respx.mock
def test_a_family_stack_covers_duplicates_and_copies_of_copies(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    configure(client)
    copy = other_model(paths)
    paths.model_meta(copy).write_text(
        json.dumps({"name": "Other", "upstream": {"id": model, "path": model, "base": None}})
        + "\n",
        encoding="utf-8",
    )
    grandchild = "grandchild"
    paths.model_dir(grandchild).mkdir(parents=True, exist_ok=True)
    paths.model_source(grandchild).write_text("width = 10;\n", encoding="utf-8")
    paths.model_meta(grandchild).write_text(
        json.dumps({"name": "Grandchild", "upstream": {"id": copy, "path": copy, "base": None}})
        + "\n",
        encoding="utf-8",
    )
    sync_template_rows(client)
    link(client, make_output(client, model), 35)
    link(client, make_output(client, copy), 36)
    link(client, make_output(client, grandchild), 37)
    for archive_id in (35, 36, 37):
        mock_archive(archive_id)
    mock_queue()

    [group] = groups(client, by="family")["items"]

    assert group["key"] == f"family:{model}"
    assert group["level"] == "family"
    assert group["slug"] == model
    root_name = client.get(f"/api/v1/models/{model}").json()["name"]
    assert group["name"] == root_name
    assert group["counts"]["total"] == 3
    assert group["counts"]["done"] == 3


@respx.mock
def test_library_prints_stack_by_file(client: TestClient) -> None:
    configure(client)
    link_library(client, 89, 90)
    link_library(client, 89, 91)
    link_library(client, 88, 92)
    for archive_id in (90, 91, 92):
        mock_archive(archive_id)
    library_file_route(89, filename="bracket.3mf")
    library_file_route(88, filename="hook.3mf")
    mock_queue()

    for by, prefix in (("file", "file:library:"), ("family", "family:library:")):
        items = groups(client, by=by)["items"]

        assert [(g["key"], g["name"], g["counts"]["total"]) for g in items] == [
            (f"{prefix}88", "hook.3mf", 1),
            (f"{prefix}89", "bracket.3mf", 2),
        ]
        assert [g["library_file_id"] for g in items] == [88, 89]


@respx.mock
def test_groups_sort_by_newest_activity_and_page_by_cursor(client: TestClient, model: str) -> None:
    configure(client)
    first = make_output(client, model)
    second = make_output(client, model)
    third = make_output(client, model)
    link(client, first, 35)
    link(client, second, 36)
    link(client, third, 37)
    link(client, first, 38)
    for archive_id in (35, 36, 37, 38):
        mock_archive(archive_id)
    mock_queue()

    page = groups(client, by="file", limit=2)
    later = groups(client, by="file", limit=2, cursor=page["next_cursor"])

    assert [g["output_id"] for g in page["items"]] == [first, third]
    assert [g["newest_archive_id"] for g in page["items"]] == [38, 37]
    assert page["next_cursor"] == "37"
    assert [g["output_id"] for g in later["items"]] == [second]
    assert later["next_cursor"] is None
    assert page["items"][0]["counts"]["total"] == 2, "every copy, not the page's"


@respx.mock
def test_a_filter_applies_before_grouping(client: TestClient, model: str) -> None:
    configure(client)
    first = make_output(client, model)
    second = make_output(client, model)
    link(client, first, 35)
    link(client, first, 36)
    link(client, second, 37)
    mock_archive(35)
    mock_archive(36, status="failed")
    mock_archive(37)
    queue = mock_queue()

    [group] = groups(client, by="file", status="failed")["items"]

    assert group["output_id"] == first
    assert group["counts"]["total"] == 1
    assert group["counts"]["failed"] == 1
    assert group["counts"]["done"] == 0
    assert not queue.called


@respx.mock
def test_a_filtered_stack_counts_no_queued(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    mock_archive(35)
    send(client, output_id, 51)
    queue = mock_queue({"id": 51, "status": "pending"})

    [group] = groups(client, by="file", printer_id=1)["items"]

    assert group["counts"]["queued"] == 0
    assert group["counts"]["total"] == 1
    assert not queue.called


@respx.mock
def test_a_group_past_the_count_budget_says_so(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    configure(client)
    monkeypatch.setattr(print_groups, "MAX_COUNTED", 2)
    output_id = make_output(client, model)
    for archive_id in (35, 36, 37):
        link(client, output_id, archive_id)
        mock_archive(archive_id)
    mock_queue()

    [group] = groups(client, by="file")["items"]

    assert group["counted_all"] is False
    assert group["counts"]["total"] == 2
    assert group["newest_archive_id"] == 37


@respx.mock
def test_the_request_budget_ends_a_page_with_a_cursor(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A page that would read more archives than ``MAX_GROUP_ARCHIVES`` stops short and
    carries on from the next request, with each group counted whole."""
    configure(client)
    monkeypatch.setattr(print_groups, "MAX_GROUP_ARCHIVES", 3)
    first = make_output(client, model)
    second = make_output(client, model)
    link(client, second, 35)
    link(client, second, 36)
    link(client, first, 37)
    link(client, first, 38)
    for archive_id in (35, 36, 37, 38):
        mock_archive(archive_id)
    mock_queue()

    page = groups(client, by="file")
    later = groups(client, by="file", cursor=page["next_cursor"])

    assert [(g["output_id"], g["counts"]["total"]) for g in page["items"]] == [(first, 2)]
    assert page["next_cursor"] == "38"
    assert [(g["output_id"], g["counts"]["total"]) for g in later["items"]] == [(second, 2)]
    assert all(g["counted_all"] for g in page["items"] + later["items"])


@respx.mock
def test_a_library_stack_counts_what_its_copy_list_lists(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A library group looks for reprints made inside Bambuddy before it counts, as its
    ``?group=`` copy list does, so the stack's total is that list's length."""
    configure(client)
    link_library(client, 89, 90)
    for archive_id in (90, 95):
        mock_archive(archive_id)
    library_file_route(89)
    mock_queue()
    scans: list[int] = []

    async def scan(_client: Any, _uploads: Any, _links: Any, file_id: int) -> None:
        if file_id not in scans:
            await state(client).print_links.record(
                PrintSubject.library(file_id), PrintLink(archive_id=95, matched_by="content_hash")
            )
        scans.append(file_id)

    monkeypatch.setattr(print_groups, "scan_library_by_hash", scan)
    monkeypatch.setattr(print_history, "scan_library_by_hash", scan)

    [group] = groups(client, by="file")["items"]
    copies = client.get("/api/v1/prints", params={"group": group["key"]}).json()["items"]

    assert scans[0] == 89
    assert group["counts"]["total"] == len(copies) == 2


def test_by_is_required_and_checked(client: TestClient) -> None:
    configure(client)
    assert client.get("/api/v1/print-groups").status_code == 422
    assert client.get("/api/v1/print-groups", params={"by": "nope"}).status_code == 422
    both = client.get(
        "/api/v1/print-groups", params={"by": "file", "slug": "x", "library_file_id": 1}
    )
    assert both.status_code == 422
    assert client.get("/api/v1/print-groups", params={"by": "file", "limit": 51}).status_code == 422


@respx.mock
def test_bambuddy_unreachable_is_a_problem_not_an_empty_list(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_bambuddy_lists()
    mock_queue()
    respx.get(f"{API}/archives/35").mock(side_effect=httpx.ConnectError("refused"))

    assert client.get("/api/v1/print-groups", params={"by": "file"}).status_code == 502
