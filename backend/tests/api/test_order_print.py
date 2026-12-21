"""Printing an order item end to end (#4719, spec 2026-10-18 §5.4):
``POST /orders/{id}/items/{item}/print`` answers with the ``order_item_print``
operation, whose run starts the item's output's print run as ``POST .../run`` starts one
(Bambuddy's slice and queue over the ``respx`` recordings ``tests/api/test_print.py``
uses), records the attempt and queues the item; the item then follows the print's
recorded outcome."""

from __future__ import annotations

import dataclasses
import json
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from fastapi import Response
from fastapi.testclient import TestClient

import scadbuddy.orders.projects as projects_module
from scadbuddy.activity.component import ACTIVITY
from scadbuddy.analyzers import builtin
from scadbuddy.api import library_print as library_print_api
from scadbuddy.api import printing as printing_api
from scadbuddy.api.library_print import start_library_run
from scadbuddy.api.printing import accept_run
from scadbuddy.bambuddy.part_settings import dumped
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.bambuddy.runs import PrintRun
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.core.events import PrintOutcome
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.orders.component import ORDERS
from scadbuddy.orders.lifecycle import FULFILMENT_HOLDER
from scadbuddy.orders.operations import ORDER_ITEM_PRINT, existing_run, print_body
from scadbuddy.orders.printing import print_request_id
from scadbuddy.printers.component import PRINTERS, Printers
from scadbuddy.printers.models import PrinterPatch
from scadbuddy.workflows.print_models import SourceSpec
from tests.api.conftest import follow_operation
from tests.api.test_analyzers import VERIFIED
from tests.api.test_customers import create as create_customer
from tests.api.test_order_quote import (
    COPY,
    BambuddySlices,
    price_book,
    sliced_plate,
    two_colours,
)
from tests.api.test_order_quote import Shop as QuoteShop
from tests.api.test_orders import create_order
from tests.api.test_orders_lifecycle import add_item, problem, quote_and_accept
from tests.api.test_print_filaments import queue_route, slice_routes
from tests.api.test_print_library import flow_copy_routes, library_file, one_color
from tests.api.test_print_run_accepted_fixes import _accept as accept_fix
from tests.api.test_print_run_choices import body, follow_run, run_routes
from tests.api.test_print_run_native import (
    FakeLibrary,
    _app,
    _lan_routed,
    library,  # noqa: F401
    no_unknown_trays,  # noqa: F401
)
from tests.api.test_send import API, configure, make_output, upload_route
from tests.api.test_settings_runtime import _state
from tests.api.test_versions import SECOND, SLUG, put_source, upload
from tests.orders.test_lifecycle import BY
from tests.support.fake_slicer import fake_slicer_worker
from tests.support.native_app import kek_file  # noqa: F401
from tests.support.operations import press
from tests.support.sb_rows import seed_app_sb_spools

pytestmark = [
    pytest.mark.requires_postgres,
    pytest.mark.requires_git,
    pytest.mark.usefixtures("recorded_sb_spools"),
]


class Projects:
    """Bambuddy's project create (§8.1): ids from 700, each with its folder."""

    def __init__(self) -> None:
        self.made: list[dict[str, Any]] = []
        #: Projects deleted in Bambuddy (#5263).
        self.deleted: set[int] = set()
        #: Creates that fail with a 500 before one succeeds.
        self.failing = 0
        respx.post(f"{API}/projects/").mock(side_effect=self.create)
        respx.get(url__regex=rf"{API}/projects/\d+$").mock(side_effect=self.read)
        respx.get(url__regex=rf"{API}/library/folders/by-project/\d+").mock(
            side_effect=self.folders
        )

    def create(self, request: httpx.Request) -> httpx.Response:
        if self.failing:
            self.failing -= 1
            return httpx.Response(500, json={"detail": "down"})
        body = json.loads(request.content)
        project = {"id": 700 + len(self.made), "status": "active", **body}
        self.made.append(project)
        return httpx.Response(200, json=project)

    def read(self, request: httpx.Request) -> httpx.Response:
        project_id = int(request.url.path.rsplit("/", 1)[1])
        found = next((p for p in self.made if p["id"] == project_id), None)
        if found is None or project_id in self.deleted:
            return httpx.Response(404, json={"detail": "Project not found"})
        return httpx.Response(200, json=found)

    def folders(self, request: httpx.Request) -> httpx.Response:
        project_id = int(request.url.path.rsplit("/", 1)[1])
        folder = {"id": project_id + 100, "name": "p", "project_id": project_id}
        return httpx.Response(200, json=[folder])


@pytest.fixture
def bambuddy(client: TestClient, fake_openscad: str) -> Iterator[TestClient]:
    with respx.mock as router:
        router.route(host="testserver").pass_through()
        two_colours(fake_openscad)
        configure(client)
        upload_route(COPY)
        run_routes()
        Projects()
        yield client


class Item:
    """One item of an order from an output, quoted by hand and accepted."""

    def __init__(self, client: TestClient, *, quantity: int = 2, accept: bool = True) -> None:
        self.client = client
        upload(client)
        customer = create_customer(client)
        self.order = create_order(client, customer["id"])
        self.output_id = make_output(client, SLUG)
        self.item = add_item(client, self.order["id"], output_id=self.output_id, quantity=quantity)
        quote_and_accept(client, self.order["id"], self.item["id"])
        if accept:
            accepted = client.post(f"/api/v1/orders/{self.order['id']}/accept")
            assert accepted.status_code == 200, accepted.text
        self.path = f"/api/v1/orders/{self.order['id']}/items/{self.item['id']}"

    def post(self, key: str | None = None, **extra: Any) -> Any:
        headers = {"Idempotency-Key": key} if key else press()
        return self.client.post(f"{self.path}/print", json={**body(), **extra}, headers=headers)

    def get(self) -> dict[str, Any]:
        detail = self.client.get(f"/api/v1/orders/{self.order['id']}").json()
        found: dict[str, Any] = next(i for i in detail["items"] if i["id"] == self.item["id"])
        return found

    def order_status(self) -> str:
        detail = self.client.get(f"/api/v1/orders/{self.order['id']}").json()
        status: str = detail["order"]["status"]
        return status


def answered(client: TestClient, started: httpx.Response) -> dict[str, Any]:
    """The attempt a print answered with, followed past a 202."""
    assert started.status_code in (200, 202), started.text
    if started.status_code == 200:
        answer: dict[str, Any] = started.json()
        return answer
    op = follow_operation(client, started.json(), timeout=120)
    assert op["status"] == "succeeded", op
    result: dict[str, Any] = op["result"]
    return result


def printed(item: Item, key: str | None = None) -> dict[str, Any]:
    return answered(item.client, item.post(key))


def test_an_accepted_order_and_its_item_get_projects_the_print_files_under(
    client: TestClient, fake_openscad: str
) -> None:
    """§8.1: accepting makes the order's Bambuddy project and the item's nested under it;
    the item's print is queued in the item's project."""
    with respx.mock as router:
        router.route(host="testserver").pass_through()
        two_colours(fake_openscad)
        configure(client)
        upload_route(COPY)
        run_routes()
        slice_routes()
        queued = queue_route()
        projects = Projects()
        item = Item(client)
        number = item.order["number"]
        assert [(p["name"], p.get("parent_id")) for p in projects.made] == [
            (number, None),
            (f"{number} · 1 {item.item['title']}".strip(), 700),
        ]
        detail = client.get(f"/api/v1/orders/{item.order['id']}").json()
        assert [(p["subject"], p["project_id"], p["item_id"]) for p in detail["projects"]] == [
            (f"order:{item.order['id']}", 700, None),
            (f"order_item:{item.item['id']}", 701, item.item["id"]),
        ]
        attempt = printed(item, key="print-projects")
        run = follow_run(client, attempt["print_run_id"])
        assert run["status"] == "succeeded", run
        sent = json.loads(queued.calls.last.request.content)
        assert sent["project_id"] == 701
        # Ensured again by the print, nothing new was made.
        assert len(projects.made) == 2


def test_an_item_prints_from_its_quote_and_follows_the_print(bambuddy: TestClient) -> None:
    slice_routes()
    queued = queue_route()
    item = Item(bambuddy)
    attempt = printed(item, key="print-1")
    assert (attempt["attempt"], attempt["outcome"], attempt["quantity"]) == (1, "unknown", 0)
    assert attempt["copies"] == 2 and attempt["print_run_id"]
    # A manual quote names no sliced file.
    assert attempt["sliced_sha256"] is None
    assert item.get()["status"] == "queued"
    assert item.order_status() == "in_production"

    run = follow_run(bambuddy, attempt["print_run_id"])
    assert run["status"] == "succeeded", run
    assert run["subject"] == f"output:{item.output_id}"
    sent = json.loads(queued.calls.last.request.content)
    # §5.4: the quantity still to print.
    assert sent["quantity"] == 2

    # The same press again repeats its run and records nothing twice.
    assert printed(item, key="print-1")["id"] == attempt["id"]
    assert len(item.get()["fulfilments"]) == 1

    # The print's follow records its outcome (#2665): the item follows it.
    state = _state(bambuddy)
    with state.projection.pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_outcomes (run_id, subject, slug, outcome)"
            " VALUES (%s, %s, %s, 'finished')",
            (run["id"], item.output_id, SLUG),
        )
    state.events.publish(
        PrintOutcome(output_id=item.output_id, slug=SLUG, run_id=run["id"], outcome="finished")
    )
    deadline = time.monotonic() + 30
    while item.get()["status"] != "printed" and time.monotonic() < deadline:
        time.sleep(0.05)
    current = item.get()
    assert current["status"] == "printed"
    [done] = current["fulfilments"]
    assert (done["outcome"], done["quantity"]) == ("succeeded", 2)
    accepted = bambuddy.post(f"{item.path}/fulfilments/{done['id']}/accept")
    assert accepted.status_code == 200, accepted.text
    assert item.get()["status"] == "fulfilled"
    assert item.order_status() == "ready"


def test_a_print_is_refused_before_anything_starts(bambuddy: TestClient) -> None:
    item = Item(bambuddy, accept=False)
    problem(item.post(), "order_not_accepted")
    # Nothing was started or recorded.
    assert item.get()["fulfilments"] == []
    assert item.get()["status"] == "approved"


def test_a_slice_quote_prints_and_holds_its_sliced_file(bambuddy: TestClient) -> None:
    """The attempt names and holds the accepted slice quote's file (§6.1); a file that is
    no longer the one the quote priced wants a new quote."""
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    op = shop.quote()
    assert op["status"] == "succeeded", op
    quote = op["result"]
    assert bambuddy.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
    assert bambuddy.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200

    sliced = _state(bambuddy).store.blobs.dir_for(quote["sliced_blob_key"]) / "sliced.3mf"
    kept = sliced.read_bytes()
    sliced.write_bytes(b"not the file it priced")
    problem(bambuddy.post(f"{shop.path}/print", json=body(), headers=press()), "requote_needed")
    sliced.write_bytes(kept)

    # #4251 §5.4 "Spools": spools 9 and 5 are not the red PLA and green PETG it was
    # quoted with, so the print is refused before anything starts.
    refused = problem(
        bambuddy.post(f"{shop.path}/print", json=body(), headers=press()), "spool_not_filament"
    )
    assert refused["slots"] == [0, 1]
    # The book's records made the recorded spools' filaments (a bookkeeping fix, which
    # moves no quote): now they are the slots'.
    for record, (material, subtype, colour) in (
        (shop.pla, ("PETG", "Basic", "#688197")),
        (shop.petg, ("PLA", "Tri Color", "#0047BB")),
    ):
        fixed = bambuddy.patch(
            f"/api/v1/orders/price-book/filaments/{record}",
            json={"material": material, "subtype": subtype, "brand": "Bambu Lab", "colour": colour},
        )
        assert fixed.status_code == 200, fixed.text

    queue_route()
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=body(), headers=press()))
    assert attempt["sliced_sha256"] == quote["sliced_sha256"]
    assert attempt["sliced_blob_key"] == quote["sliced_blob_key"]
    refs = _state(bambuddy).refs
    with refs.pool.connection() as conn:
        held = conn.execute(
            "SELECT key FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
            (FULFILMENT_HOLDER, attempt["id"]),
        ).fetchall()
    assert [row["key"] for row in held] == [quote["sliced_blob_key"]]


def _lookup(client: TestClient, item: Item, request: dict[str, Any], copies: int) -> Any:
    """``existing_run`` as a refused retry asks it, on the app's own loop and client."""
    state = _state(client)
    # The item's Bambuddy project (§8.1) is part of the run's request, so of its key.
    project = next(
        p["project_id"]
        for p in client.get(f"/api/v1/orders/{item.order['id']}").json()["projects"]
        if p["item_id"] == item.item["id"]
    )

    async def run() -> PrintRun | None:
        return await existing_run(
            state.print_runs,
            PrintSubject.output(item.output_id),
            print_body(request, copies, project),
        )

    assert client.portal is not None
    return client.portal.call(run)


def _operation_request(client: TestClient, item: Item, key: str) -> dict[str, Any]:
    with _state(client).projection.pool.connection() as conn:
        row = conn.execute(
            "SELECT request FROM operations WHERE kind = 'order_item_print' AND subject = %s"
            " ORDER BY created_at DESC LIMIT 1",
            (f"order_item:{item.item['id']}",),
        ).fetchone()
    assert row is not None, key
    request: dict[str, Any] = row["request"]
    return request


def test_a_retry_finds_the_run_its_request_made(bambuddy: TestClient) -> None:
    """The lookup a refused retry makes before it releases its claim (#5149 review): the
    run the print path recorded for the request, by its key, or none."""
    slice_routes()
    queue_route()
    item = Item(bambuddy)
    attempt = printed(item, key="print-1")
    run = follow_run(bambuddy, attempt["print_run_id"])
    assert run["status"] == "succeeded", run
    request = _operation_request(bambuddy, item, "print-1")
    found = _lookup(bambuddy, item, request, attempt["copies"])
    assert found is not None and found.id == attempt["print_run_id"]
    # Another request (a key never sent) made no run, so a claim of it is released.
    other = {**request, "request_id": request["request_id"][:-4] + "beef"}
    assert other["request_id"] != request["request_id"]
    assert _lookup(bambuddy, item, other, attempt["copies"]) is None


def test_a_deleted_project_is_made_again_and_a_failed_make_is_tried_again(
    client: TestClient, fake_openscad: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5263: the item's project was deleted in Bambuddy, and its first make again
    fails (a 500): the operation tries the print again, which makes it and files the
    print under the new one."""
    # Past the time the accept's projects are taken to stand unasked (#5273).
    monkeypatch.setattr(projects_module, "EXISTS_TTL_SECONDS", 0.0)
    with respx.mock as router:
        router.route(host="testserver").pass_through()
        two_colours(fake_openscad)
        configure(client)
        upload_route(COPY)
        run_routes()
        slice_routes()
        queued = queue_route()
        projects = Projects()
        item = Item(client)
        projects.deleted.add(701)
        projects.failing = 1
        attempt = printed(item, key="print-remade")
        assert follow_run(client, attempt["print_run_id"])["status"] == "succeeded"
        assert projects.failing == 0
        assert json.loads(queued.calls.last.request.content)["project_id"] == 702
        detail = client.get(f"/api/v1/orders/{item.order['id']}").json()
        assert [p["project_id"] for p in detail["projects"] if p["item_id"]] == [702]


def test_a_claim_from_before_finds_the_run_its_start_made(bambuddy: TestClient) -> None:
    """#5263: a claim from before claims recorded their project, whose run was keyed
    with no project (before #5231), is retried after the deploy: the retry attaches the
    run its start made, never a second print under the item's project's key."""
    slice_routes()
    queue_route()
    item = Item(bambuddy)
    state = _state(bambuddy)
    kind = state.components.get(OPERATIONS).kinds[ORDER_ITEM_PRINT]
    request = {
        "order_id": item.order["id"],
        "item_id": item.item["id"],
        "request": body(),
        "request_id": print_request_id(item.item["id"], "legacy"),
        "by": BY.model_dump(mode="json"),
    }
    assert bambuddy.portal is not None
    checked = bambuddy.portal.call(kind.check, request)
    claim = state.components.get(ORDERS).lifecycle.claim_print(
        item.order["id"],
        item.item["id"],
        BY,
        request_id=request["request_id"],
        sliced_sha256=checked["sliced_sha256"],
        sliced_blob_key=checked["sliced_blob_key"],
    )
    copies = claim.copies
    assert copies is not None
    with state.projection.pool.connection() as conn:
        conn.execute(
            "UPDATE order_item_fulfilments SET print_project_keyed = false WHERE id = %s",
            (claim.id,),
        )

    async def start_before() -> PrintRun:
        run = await accept_run(
            state.print_runs,
            Response(),
            subject=PrintSubject.output(item.output_id),
            slug=checked["slug"],
            request=print_body(request, copies),
            source=SourceSpec(kind="output", output_id=item.output_id),
            activity=state.components.get(ACTIVITY),
        )
        assert isinstance(run, PrintRun)
        return run

    before = bambuddy.portal.call(start_before)
    attempt = bambuddy.portal.call(kind.run, request, checked)

    assert attempt["id"] == claim.id
    assert attempt["print_run_id"] == before.id
    with state.projection.pool.connection() as conn:
        row = conn.execute(
            "SELECT count(*) AS n FROM print_runs WHERE output_id = %s",
            (item.output_id,),
        ).fetchone()
    assert row is not None and row["n"] == 1


JPEG = b"\xff\xd8\xff\xe0" + b"j" * 1024


def test_an_attempts_archive_offers_its_finish_photo_as_a_copy(bambuddy: TestClient) -> None:
    """§8.2: the attempt's run's archive (``print_links`` by its queue item) is read from
    Bambuddy and its ``finish_`` photo copied into the item's files, once."""
    slice_routes()
    queue_route()
    item = Item(bambuddy)
    attempt = printed(item, key="print-archive")
    assert follow_run(bambuddy, attempt["print_run_id"])["status"] == "succeeded"
    with _state(bambuddy).projection.pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_links (subject, archive_id, matched_by, queue_item_id)"
            " VALUES (%s, 81, 'queue_item', 51) ON CONFLICT DO NOTHING",
            (f"output:{item.output_id}",),
        )
    respx.get(f"{API}/archives/81").mock(
        return_value=httpx.Response(
            200,
            json={
                "id": 81,
                "status": "completed",
                "photos": ["a1b2c3d4.jpg", "finish_20261101_ab12.jpg"],
                "timelapse_path": None,
                "actual_time_seconds": 3600,
                "filament_used_grams": 9.5,
            },
        )
    )
    photo = respx.get(f"{API}/archives/81/photos/finish_20261101_ab12.jpg").mock(
        return_value=httpx.Response(200, content=JPEG, headers={"content-type": "image/jpeg"})
    )
    base = f"{item.path}/fulfilments/{attempt['id']}/archives"
    read = bambuddy.get(base)
    assert read.status_code == 200, read.text
    offers = read.json()
    assert offers["linked"] is True
    assert [(a["archive_id"], a["finish_photos"], a["timelapse"]) for a in offers["archives"]] == [
        (81, ["finish_20261101_ab12.jpg"], False)
    ]
    # Not settled yet: nothing is copied onto the attempt.
    assert offers["attempt"]["archive_ids"] == []

    # #7233: the read started the attempt's media import, which copies the photo with no
    # click, written by the attempt's creator.
    order_path = f"/api/v1/orders/{item.order['id']}"
    deadline = time.monotonic() + 30
    while not bambuddy.get(order_path).json()["attachments"] and time.monotonic() < deadline:
        time.sleep(0.1)
    [imported] = bambuddy.get(order_path).json()["attachments"]
    assert (imported["archive_id"], imported["archive_media"]) == (81, "finished_photo")
    assert imported["created_by"] == attempt["created_by"]
    assert photo.call_count == 1

    # The button still copies: the same bytes answer the imported row. The copy route
    # downloads before it compares (spec 2026-11-05 F2), so Bambuddy is asked again.
    copied = answered(
        bambuddy,
        bambuddy.post(f"{base}/81/copy", json={"what": "finished_photo"}, headers=press()),
    )
    assert (copied["role"], copied["kind"], copied["item_id"]) == (
        "finished",
        "image",
        item.item["id"],
    )
    assert copied["id"] == imported["id"]
    assert photo.call_count == 2
    # #7232 (spec 2026-11-05 §4.2): the copy names its archive and medium.
    assert (copied["archive_id"], copied["archive_media"]) == (81, "finished_photo")
    # F14: the archive's 3MF is no medium to copy.
    assert (
        bambuddy.post(f"{base}/81/copy", json={"what": "file"}, headers=press()).status_code == 422
    )
    refused = bambuddy.post(f"{base}/81/copy", json={"what": "timelapse"}, headers=press())
    problem(refused, "no_timelapse")
    elsewhere = bambuddy.post(f"{base}/99/copy", json={"what": "timelapse"}, headers=press())
    problem(elsewhere, "archive_not_attempts")
    detail = bambuddy.get(f"/api/v1/orders/{item.order['id']}").json()
    assert [a["id"] for a in detail["attachments"]] == [copied["id"]]


# -- test prints (storefront spec §4.4) -------------------------------------------------------


def _books_spools(shop: QuoteShop) -> None:
    """The book's records made the dialog's spools' filaments, so the slots match."""
    _book_spools(shop.client, shop.pla, shop.petg)


def _book_spools(client: TestClient, pla: str, petg: str) -> None:
    for record, (material, subtype, colour) in (
        (pla, ("PETG", "Basic", "#688197")),
        (petg, ("PLA", "Tri Color", "#0047BB")),
    ):
        fixed = client.patch(
            f"/api/v1/orders/price-book/filaments/{record}",
            json={"material": material, "subtype": subtype, "brand": "Bambu Lab", "colour": colour},
        )
        assert fixed.status_code == 200, fixed.text


def test_a_test_print_runs_from_a_slice_quote_of_its_revision(bambuddy: TestClient) -> None:
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    op = shop.quote()
    assert op["status"] == "succeeded", op
    quote = op["result"]
    item = shop.get_item()
    revision = item["current_revision_id"]
    assert quote["revision_id"] == revision
    _books_spools(shop)
    queued = queue_route()
    answer = bambuddy.post(
        f"{shop.path}/revisions/{revision}/test-print",
        json=body(),
        headers={"Idempotency-Key": "test-print-1"},
    )
    attempt = answered(bambuddy, answer)
    assert attempt["purpose"] == "test" and attempt["revision_id"] == revision
    assert attempt["copies"] == 1 and attempt["sliced_blob_key"] == quote["sliced_blob_key"]
    run = follow_run(bambuddy, attempt["print_run_id"])
    assert run["status"] == "succeeded", run
    assert json.loads(queued.calls.last.request.content)["quantity"] == 1
    # The item and the order stay where they were.
    assert shop.get_item()["status"] == item["status"]
    detail = bambuddy.get(f"/api/v1/orders/{shop.order['id']}").json()
    assert detail["order"]["status"] == "draft"


def test_a_test_print_without_a_slice_quote_is_requote_needed(bambuddy: TestClient) -> None:
    item = Item(bambuddy, accept=False)
    revision = item.item["current_revision_id"]
    answer = bambuddy.post(
        f"{item.path}/revisions/{revision}/test-print", json=body(), headers=press()
    )
    assert answer.status_code == 409 and answer.json()["type"].endswith("/requote_needed")
    store = _state(bambuddy).components.get(ORDERS).store
    assert store.fulfilments(item.item["id"], purpose=None) == []


#: #5352: the calibrations and timelapse a print sets on Bambuddy's queue.
CALIBRATIONS = {
    "bed_levelling": "on",
    "flow_cali": "on",
    "nozzle_offset_cali": "off",
    "vibration_cali": False,
    "timelapse": True,
}


def test_an_item_prints_through_bambuddys_queue_with_its_calibrations(
    bambuddy: TestClient,
) -> None:
    """#5352: asked through Bambuddy's queue, the item's print is filed under the item's
    project in the order's and carries the calibrations and timelapse to the queue item.
    The quote's own slice is printed: nothing is sliced or uploaded again."""
    shop = QuoteShop(bambuddy)
    slices = BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    op = shop.quote()
    assert op["status"] == "succeeded", op
    quote = op["result"]
    assert bambuddy.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
    assert bambuddy.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200
    # The book's records are made the spools' filaments (as in the slice quote test).
    for record, (material, subtype, colour) in (
        (shop.pla, ("PETG", "Basic", "#688197")),
        (shop.petg, ("PLA", "Tri Color", "#0047BB")),
    ):
        fixed = bambuddy.patch(
            f"/api/v1/orders/price-book/filaments/{record}",
            json={"material": material, "subtype": subtype, "brand": "Bambu Lab", "colour": colour},
        )
        assert fixed.status_code == 200, fixed.text
    queued = queue_route()

    def uploads() -> int:
        return sum(
            1
            for call in respx.calls
            if call.request.method == "POST" and call.request.url.path == "/api/v1/library/files"
        )

    sliced_before, uploaded_before = slices.posted.call_count, uploads()
    attempt = answered(
        bambuddy,
        bambuddy.post(
            f"{shop.path}/print",
            json={**body(), "path": "bambuddy", "options": CALIBRATIONS},
            headers=press(),
        ),
    )
    run = follow_run(bambuddy, attempt["print_run_id"])
    assert run["status"] == "succeeded", run

    item_project = next(
        p["project_id"]
        for p in bambuddy.get(f"/api/v1/orders/{shop.order['id']}").json()["projects"]
        if p["item_id"] == shop.item["id"]
    )
    sent = json.loads(queued.calls.last.request.content)
    assert sent["project_id"] == item_project
    assert {name: sent[name] for name in CALIBRATIONS} == CALIBRATIONS
    # The queue item is the quote's own sliced file (`BambuddySlices`: 300 + plate): no
    # second slice, and no sliced file uploaded. The one upload is the unsliced copy
    # filed in the item's project folder (#79).
    assert sent["library_file_id"] == 301
    assert slices.posted.call_count == sliced_before
    assert uploads() == uploaded_before + 1


#: A LAN quote's choices that slice on both routes (#4673): each slot pinned to Bambu
#: Studio's own PLA Basic, which the native slicer reads and Bambuddy's recorded
#: catalogue (`slicer-presets-h2c.json`) lists.
PLA_BASIC: dict[str, Any] = {"source": "standard", "id": "Bambu PLA Basic @BBL H2C"}
LAN_CHOICES: dict[str, Any] = {
    "nozzles": [{"size": "0.4"}],
    "tier": "standard",
    "filament_overrides": {"1": PLA_BASIC, "2": PLA_BASIC},
}


@pytest.mark.usefixtures("no_unknown_trays")  # LAN_REPORT's filled trays hold no SB spool
def test_a_quote_sliced_over_the_lan_prints_through_bambuddys_queue_by_a_second_slice(
    model: str,
    settings: Settings,
    s3: S3Settings,
    kek_file: Path,  # noqa: F811
    tmp_path: Path,
    fake_openscad: str,
    library: FakeLibrary,  # noqa: F811
) -> None:
    """#5352: a quote made on the native route (no `path`) still stands for an item
    printed with `path: "bambuddy"`: never `requote_needed`, since the quote's file and
    digest are unchanged. The run cannot queue the LAN's slice (it is planned for the
    LAN start and the printer's trays), so it slices the output again on Bambuddy's
    route. A quote asked with `path: "bambuddy"` is the one whose slice the print reuses."""
    two_colours(fake_openscad)
    Projects()
    for client in _app(settings, s3, kek_file, tmp_path, library_backend="native"):
        seed_app_sb_spools(client)
        configure(client)
        with fake_slicer_worker(client, settings.temporal_task_queue_slicer) as slicer:
            slicer.sliced = sliced_plate(1, 3600, [12.5, 3.0])
            row = _lan_routed(client)
            shop = QuoteShop(client)
            # The report's PLA tray for both slots: the test tree has no 0.4 PETG preset.
            lan_plan = {
                "slots": [
                    {"slot_id": 1, "spool_id": tray_spool_id(0, 1)},
                    {"slot_id": 2, "spool_id": tray_spool_id(0, 1)},
                ]
            }
            started = shop.post(
                printer=row,
                printer_id=None,
                filament_plan=lan_plan,
                # #4673: the print slices with the quote's choices on Bambuddy's route
                # too, so each slot is pinned to a preset the native slicer reads there
                # (a cloud ref of Bambu Studio's own PLA Basic, `slicing/catalogue.py`).
                choices=LAN_CHOICES,
            )
            assert started.status_code == 202, started.text
            op = follow_operation(client, started.json(), timeout=120, poll=0.2)
            assert op["status"] == "succeeded", op
            quote = op["result"]
            assert slicer.calls == 1
            assert client.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
            assert client.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200
            # Bambuddy's spools 9 and 5 are of the item's filaments, as in the test above.
            for record, (material, subtype, colour) in (
                (shop.pla, ("PETG", "Basic", "#688197")),
                (shop.petg, ("PLA", "Tri Color", "#0047BB")),
            ):
                fixed = client.patch(
                    f"/api/v1/orders/price-book/filaments/{record}",
                    json={
                        "material": material,
                        "subtype": subtype,
                        "brand": "Bambu Lab",
                        "colour": colour,
                    },
                )
                assert fixed.status_code == 200, fixed.text

            # #4673: the quote's printer and choices, Bambuddy's spools and its route.
            attempt = answered(
                client,
                client.post(
                    f"{shop.path}/print",
                    json={
                        "filament_plan": body()["filament_plan"],
                        "path": "bambuddy",
                        "options": CALIBRATIONS,
                    },
                    headers=press(),
                ),
            )
            run = follow_run(client, attempt["print_run_id"], timeout=120)
            assert run["status"] == "succeeded", run
            assert slicer.calls == 2
            (queued,) = library.queue_bodies
            assert {name: queued[name] for name in CALIBRATIONS} == CALIBRATIONS


def test_a_quotes_lan_path_on_a_printer_no_longer_on_the_lan_wants_a_new_quote(
    model: str,
    settings: Settings,
    s3: S3Settings,
    kek_file: Path,  # noqa: F811
    tmp_path: Path,
    fake_openscad: str,
    library: FakeLibrary,  # noqa: F811
) -> None:
    """#5732 review: a print that leaves `path` out takes the quote's `native`. When the
    printer no longer prints over the LAN, the refusal says the path was the quote's and
    how to go on, never the run's own words about a path the print did not send."""
    two_colours(fake_openscad)
    Projects()
    for client in _app(settings, s3, kek_file, tmp_path, library_backend="native"):
        seed_app_sb_spools(client)
        configure(client)
        with fake_slicer_worker(client, settings.temporal_task_queue_slicer) as slicer:
            slicer.sliced = sliced_plate(1, 3600, [12.5, 3.0])
            row = _lan_routed(client)
            shop = QuoteShop(client)
            lan_plan = {
                "slots": [
                    {"slot_id": 1, "spool_id": tray_spool_id(0, 1)},
                    {"slot_id": 2, "spool_id": tray_spool_id(0, 1)},
                ]
            }
            started = shop.post(
                printer=row,
                printer_id=None,
                path="native",
                filament_plan=lan_plan,
                choices=LAN_CHOICES,
            )
            assert started.status_code == 202, started.text
            op = follow_operation(client, started.json(), timeout=120, poll=0.2)
            assert op["status"] == "succeeded", op
            quote = op["result"]
            assert quote["choices"]["path"] == "native"
            assert client.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
            assert client.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200

            printers: Printers = _state(client).components.get(PRINTERS)
            printers.store.patch(row, PrinterPatch.model_validate({"preferred_path": "bambuddy"}))
            refusal = problem(
                client.post(f"{shop.path}/print", json={}, headers=press()), "requote_needed"
            )
            assert "quote was sliced on the LAN" in refusal["detail"]
            assert 'path "bambuddy"' in refusal["detail"]


def test_a_print_that_sends_no_part_settings_prints_with_the_quotes(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5571 review: the quote sliced with settings per slot, so a print that sends none
    (the order page's) prints with them, and one that sends others wants a new quote."""
    sent: list[PrintRunRequest] = []

    async def recorded(*args: Any, request: PrintRunRequest, **kwargs: Any) -> Any:
        sent.append(request)
        return await accept_run(*args, request=request, **kwargs)

    monkeypatch.setattr(printing_api, "accept_run", recorded)
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    settings = {"2": {"top_shell_layers": 8}}
    started = shop.post(part_settings=settings)
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op
    quote = op["result"]
    assert quote["part_settings"] == settings
    assert bambuddy.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
    assert bambuddy.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200
    _books_spools(shop)

    other = {**body(), "part_settings": {"2": {"top_shell_layers": 9}}}
    problem(bambuddy.post(f"{shop.path}/print", json=other, headers=press()), "requote_needed")
    assert not sent

    queue_route()
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=body(), headers=press()))
    assert attempt["sliced_sha256"] == quote["sliced_sha256"]
    [request] = sent
    assert dumped(request.part_settings) == settings


def test_a_print_whose_part_settings_set_nothing_prints_with_the_quotes() -> None:
    """#5627: `{}` (or slots that set nothing) is none sent, as the check takes it, so
    the run slices what the quote priced, never a copy without the quote's settings."""
    settings = {"2": {"top_shell_layers": 8}}
    sent: dict[str, Any]
    for sent in ({}, {"1": {}}):
        request = {"request": {**body(), "part_settings": sent}, "request_id": "r-5627"}

        run = print_body(request, 1, part_settings=settings)

        assert dumped(run.part_settings) == settings


def test_a_test_print_takes_its_slice_quotes_part_settings(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5571 review: a test print (`test_print_check`, the revision's newest slice quote)
    refuses settings per slot its quote was not sliced with, and one that sends none
    prints with the quote's."""
    sent: list[PrintRunRequest] = []

    async def recorded(*args: Any, request: PrintRunRequest, **kwargs: Any) -> Any:
        sent.append(request)
        return await accept_run(*args, request=request, **kwargs)

    monkeypatch.setattr(printing_api, "accept_run", recorded)
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    settings = {"1": {"wall_loops": 4}}
    started = shop.post(part_settings=settings)
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op
    assert op["result"]["part_settings"] == settings
    revision = shop.get_item()["current_revision_id"]
    _books_spools(shop)
    url = f"{shop.path}/revisions/{revision}/test-print"

    other = {**body(), "part_settings": {"1": {"wall_loops": 5}}}
    problem(bambuddy.post(url, json=other, headers=press()), "requote_needed")
    assert not sent

    queue_route()
    attempt = answered(bambuddy, bambuddy.post(url, json=body(), headers=press()))
    assert attempt["purpose"] == "test"
    [request] = sent
    assert dumped(request.part_settings) == settings


#: A print setup beyond the dialog's choices (#4673): the tower, supports and sequence.
SETUP: dict[str, Any] = {
    "prime_tower": {"enabled": True, "no_sparse_layers": True},
    "supports": {"enabled": False},
    "print_sequence": "by object",
}
SETUP_KEYS = ("prime_tower", "supports", "print_sequence")


def _quoted_with_setup(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> tuple[QuoteShop, dict[str, Any], list[PrintRunRequest]]:
    """A slice quote of SETUP, its print run requests recorded."""
    sent: list[PrintRunRequest] = []

    async def recorded(*args: Any, request: PrintRunRequest, **kwargs: Any) -> Any:
        sent.append(request)
        return await accept_run(*args, request=request, **kwargs)

    monkeypatch.setattr(printing_api, "accept_run", recorded)
    shop = QuoteShop(client)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    # A support setting is written in the preset's shape, so the preset is read (#1899).
    respx.get(f"{API}/slicer/preset-values").mock(
        return_value=httpx.Response(200, json={"resolved": True, "values": {"enable_support": "0"}})
    )
    started = shop.post(**SETUP)
    assert started.status_code == 202, started.text
    op = follow_operation(client, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op.get("error")
    return shop, op["result"], sent


def _setup_of(request: PrintRunRequest) -> dict[str, Any]:
    return request.model_dump(mode="json", include=set(SETUP_KEYS))


def test_a_print_that_sends_no_setup_prints_with_the_quotes(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4673 (PR #5720 review): the quote sliced with a tower, supports and sequence, so
    a print that sends none prints with them, and one that sends another wants a new
    quote: it would print what was not priced."""
    shop, quote, sent = _quoted_with_setup(bambuddy, monkeypatch)
    assert bambuddy.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
    assert bambuddy.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200
    _books_spools(shop)

    for other in (
        {"print_sequence": "by layer"},
        {"supports": {"enabled": True}},
        {"prime_tower": {"enabled": False}},
    ):
        problem(
            bambuddy.post(f"{shop.path}/print", json={**body(), **other}, headers=press()),
            "requote_needed",
        )
    assert not sent

    queue_route()
    same = {**body(), "print_sequence": "by object"}
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=same, headers=press()))
    assert attempt["sliced_sha256"] == quote["sliced_sha256"]
    [request] = sent
    assert _setup_of(request) == {key: quote["choices"][key] for key in SETUP_KEYS}


def test_a_test_print_takes_its_slice_quotes_setup(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4673: a test print (the revision's newest slice quote) refuses a tower, supports
    or sequence its quote was not sliced with, and one that sends none prints with the
    quote's."""
    shop, quote, sent = _quoted_with_setup(bambuddy, monkeypatch)
    revision = shop.get_item()["current_revision_id"]
    _books_spools(shop)
    url = f"{shop.path}/revisions/{revision}/test-print"

    other = {**body(), "print_sequence": "by layer"}
    problem(bambuddy.post(url, json=other, headers=press()), "requote_needed")
    assert not sent

    queue_route()
    attempt = answered(bambuddy, bambuddy.post(url, json=body(), headers=press()))
    assert attempt["purpose"] == "test"
    [request] = sent
    assert _setup_of(request) == {key: quote["choices"][key] for key in SETUP_KEYS}


# -- the print sends what was quoted (#4673 PR 2, order operations spec §5.1) ------------------


def _accepted(client: TestClient, shop: QuoteShop, quote: dict[str, Any]) -> None:
    assert client.post(f"{shop.path}/quotes/{quote['id']}/accept").status_code == 200
    assert client.post(f"/api/v1/orders/{shop.order['id']}/accept").status_code == 200
    _books_spools(shop)


def test_a_print_with_no_choices_prints_the_quotes_setup(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A print that sends no choices of its own prints with the accepted quote's printer,
    path, choices, spools, tower, supports and sequence, so it prints the quote's slice."""
    shop, quote, sent = _quoted_with_setup(bambuddy, monkeypatch)
    _accepted(bambuddy, shop, quote)
    queue_route()

    # #5732 review: an explicit null is left out, as `{}`: never a 500.
    nulls = {"choices": None, "filament_plan": None}
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=nulls, headers=press()))

    assert attempt["sliced_sha256"] == quote["sliced_sha256"]
    [request] = sent
    recorded = quote["choices"]
    assert request.printer_id == recorded["printer_id"]
    assert request.choices.model_dump(mode="json") == recorded["choices"]
    assert _setup_of(request) == {key: recorded[key] for key in SETUP_KEYS}
    assert [s.model_dump(mode="json") for s in request.filament_plan.slots] == quote[
        "filament_plan"
    ]["slots"]


def test_a_print_whose_choices_differ_from_the_quotes_wants_a_new_quote(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Never sliced again silently: another printer or quality than the quote's is
    `requote_needed`, naming what differs. The quote's own sent again prints. (Another
    `path` is #5352's: the same setup on another route.)"""
    shop, quote, sent = _quoted_with_setup(bambuddy, monkeypatch)
    _accepted(bambuddy, shop, quote)

    for other, named in (
        (body(tier="draft"), "choices"),
        ({**body(), "printer_id": 2}, "printer_id"),
        # #5732 review: an explicit null is named as one.
        ({**body(), "prime_tower": None}, "prime_tower (null)"),
    ):
        refusal = problem(
            bambuddy.post(f"{shop.path}/print", json=other, headers=press()), "requote_needed"
        )
        assert named in refusal["detail"]
        # #5732 review: the setup refusal names what differs, apart from the words.
        assert refusal["differs"] == [named.removesuffix(" (null)")]
        assert refusal["reason"] == "setup_differs"
    assert not sent

    queue_route()
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=body(), headers=press()))
    assert attempt["sliced_sha256"] == quote["sliced_sha256"]


def test_an_accepted_item_prints_and_updates_its_quote_in_one_step(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9090: a slice quote of other settings, taken after the item's quote was accepted,
    is printed by `POST …/quotes/{quote}/print`: its run accepts the quote with the price
    policy, then prints the quote's own slice. With `absorb` the item's charge stays the
    agreed one and the new quote's cost is booked."""
    shop, agreed, sent = _quoted_with_setup(bambuddy, monkeypatch)
    _accepted(bambuddy, shop, agreed)
    total = bambuddy.get(f"/api/v1/orders/{shop.order['id']}").json()["totals"]["total_minor"]
    other = {**SETUP, "print_sequence": "by layer"}
    BambuddySlices({1: sliced_plate(1, 7200, [25.0, 6.0])})
    started = shop.post(**other)
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op.get("error")
    new = op["result"]
    assert new["total_minor"] > agreed["total_minor"]
    asked = {**body(), "print_sequence": "by layer"}
    problem(bambuddy.post(f"{shop.path}/print", json=asked, headers=press()), "requote_needed")

    queue_route()
    attempt = answered(
        bambuddy,
        bambuddy.post(
            f"{shop.path}/quotes/{new['id']}/print",
            json={**asked, "price_policy": "absorb"},
            headers=press(),
        ),
    )

    assert attempt["sliced_sha256"] == new["sliced_sha256"]
    [request] = sent
    assert request.print_sequence == "by layer"
    quotes = {q["id"]: q for q in shop.get_item()["quotes"]}
    taken = quotes[new["id"]]
    assert taken["accepted"] and not quotes[agreed["id"]]["accepted"]
    assert taken["total_minor"] == agreed["total_minor"]
    assert taken["absorbed_minor"] == new["total_minor"] - agreed["total_minor"]
    assert taken["price_policy"] == "absorb"
    order = bambuddy.get(f"/api/v1/orders/{shop.order['id']}").json()
    assert order["totals"]["total_minor"] == total


@pytest.mark.parametrize(
    ("quoted", "printed", "refused"),
    [(False, True, True), (None, True, False), (False, None, False)],
)
def test_the_filament_values_switch_is_part_of_the_quotes_setup(
    bambuddy: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    quoted: bool | None,
    printed: bool | None,
    refused: bool,
) -> None:
    """#9992: a print that turns "Apply filament process values" on over a quote made
    with it off wants a new quote; unset and on are one choice, so a print that says on
    over a quote that left it out prints the quote's slice, as does one that sends none."""
    sent: list[PrintRunRequest] = []

    async def recorded(*args: Any, request: PrintRunRequest, **kwargs: Any) -> Any:
        sent.append(request)
        return await accept_run(*args, request=request, **kwargs)

    monkeypatch.setattr(printing_api, "accept_run", recorded)
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    extra: dict[str, Any] = {} if quoted is None else {"filament_process_values": quoted}
    started = shop.post(**extra)
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op.get("error")
    quote = op["result"]
    _accepted(bambuddy, shop, quote)
    asked = {**body(), **({} if printed is None else {"filament_process_values": printed})}

    if refused:
        refusal = problem(
            bambuddy.post(f"{shop.path}/print", json=asked, headers=press()), "requote_needed"
        )
        assert refusal["differs"] == ["filament_process_values"]
        assert not sent
        return
    queue_route()
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=asked, headers=press()))
    assert attempt["sliced_sha256"] == quote["sliced_sha256"]
    [request] = sent
    assert request.filament_process_values == (quoted if printed is None else printed)


def test_a_test_print_with_no_choices_prints_its_quotes_setup(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    shop, quote, sent = _quoted_with_setup(bambuddy, monkeypatch)
    revision = shop.get_item()["current_revision_id"]
    _books_spools(shop)
    url = f"{shop.path}/revisions/{revision}/test-print"
    problem(bambuddy.post(url, json=body(tier="draft"), headers=press()), "requote_needed")

    queue_route()
    attempt = answered(bambuddy, bambuddy.post(url, json={}, headers=press()))

    assert attempt["purpose"] == "test"
    [request] = sent
    assert request.choices.model_dump(mode="json") == quote["choices"]["choices"]


# -- accepted analyzer fixes (#9492) ----------------------------------------------------------


def test_a_quotes_accepted_fixes_are_recorded_and_its_print_applies_them(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A quote's slice applies the accepted fixes it names, as a print's run does, and
    records them with its setup. The item's print that sends none applies the quote's:
    SB9001's timelapse (`tests/api/test_analyzers.py` `VERIFIED`) reaches the queue item.
    One that sends other fixes wants a new quote."""
    monkeypatch.setattr(builtin, "BUILTIN", (*builtin.BUILTIN, VERIFIED))
    sent: list[PrintRunRequest] = []

    async def recorded(*args: Any, request: PrintRunRequest, **kwargs: Any) -> Any:
        sent.append(request)
        return await accept_run(*args, request=request, **kwargs)

    monkeypatch.setattr(printing_api, "accept_run", recorded)
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    decision = accept_fix(bambuddy, shop.item["output_id"], body())

    started = shop.post(accepted_fixes=[decision, decision])
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op.get("error")
    quote = op["result"]
    assert quote["choices"]["accepted_fixes"] == [decision]
    _accepted(bambuddy, shop, quote)

    refusal = problem(
        bambuddy.post(f"{shop.path}/print", json={**body(), "accepted_fixes": []}, headers=press()),
        "requote_needed",
    )
    assert refusal["differs"] == ["accepted_fixes"]
    assert not sent

    queued = queue_route()
    attempt = answered(bambuddy, bambuddy.post(f"{shop.path}/print", json=body(), headers=press()))
    assert attempt["sliced_sha256"] == quote["sliced_sha256"]
    [request] = sent
    assert request.accepted_fixes == [decision]
    run = follow_run(bambuddy, attempt["print_run_id"])
    assert run["status"] == "succeeded", run
    assert json.loads(queued.calls.last.request.content)["timelapse"] is True


def test_a_quote_naming_a_fix_that_no_longer_holds_fails(
    bambuddy: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """As a print's run refuses it (409 `analyzer-fix-stale`), before any quote is
    recorded."""
    monkeypatch.setattr(builtin, "BUILTIN", (*builtin.BUILTIN, VERIFIED))
    shop = QuoteShop(bambuddy)
    BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])})
    decision = accept_fix(bambuddy, shop.item["output_id"], body())
    removed = bambuddy.delete(f"/api/v1/analyzers/decisions/{decision}")
    assert removed.status_code == 204, removed.text

    started = shop.post(accepted_fixes=[decision])
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "failed", op
    assert op["error"]["type"].endswith("/analyzer-fix-stale")
    assert shop.get_item()["quotes"] == []


#: The library file a library-file item prints (#5544), as `test_order_library_items.py`'s.
LIBRARY_FILE_ID = 89


def _accept_library_fix(client: TestClient, file_id: int, request: dict[str, Any]) -> str:
    """SB9001's timelapse fix accepted on the library file, as Checks applies it."""
    analysis = {key: request[key] for key in ("printer_id", "filament_plan", "choices", "copies")}
    fix = {
        "target": {"library_file_id": file_id},
        "request": analysis,
        "diagnostic_key": "SB9001",
        "fix_id": "timelapse",
    }
    preview = client.post("/api/v1/analyzers/fixes/preview", json=fix)
    assert preview.status_code == 200, preview.text
    applied = client.post(
        "/api/v1/analyzers/fixes/apply",
        json={**fix, "fingerprint": preview.json()["fingerprint"], "confirm": True},
    )
    assert applied.status_code == 200, applied.text
    decision: str = applied.json()["id"]
    return decision


@pytest.mark.parametrize("sends_fixes", [True, False], ids=["same-fixes", "no-fixes"])
def test_a_library_file_items_quote_records_its_fixes_and_its_print_applies_them(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, sends_fixes: bool
) -> None:
    """#9545: a library file item's slice quote applies the accepted fixes it names
    (`PreviewSlicer._fixed` through `Fixes.for_library`) and records them. Its print that
    sends the same fixes, or none (#9718: the print dialog omits them when the person did
    not change Checks' fixes), applies them; one that sends other fixes wants a new
    quote."""
    # VERIFIED needs an output; a library file's print has none.
    on_files = dataclasses.replace(VERIFIED, needs=frozenset())
    monkeypatch.setattr(builtin, "BUILTIN", (*builtin.BUILTIN, on_files))
    sent: list[PrintRunRequest] = []

    async def recorded(file_id: int, request: PrintRunRequest, **kwargs: Any) -> Any:
        sent.append(request)
        return await start_library_run(file_id, request, **kwargs)

    monkeypatch.setattr(library_print_api, "start_library_run", recorded)
    with respx.mock as router:
        router.route(host="testserver").pass_through()
        configure(client)
        one_color(LIBRARY_FILE_ID)
        flow_copy_routes()
        library_file(LIBRARY_FILE_ID)
        run_routes()
        Projects()
        BambuddySlices({1: sliced_plate(1, 3600, [12.5, 3.0])}, copy=141)
        pla, petg = price_book(client)
        order = create_order(client, create_customer(client)["id"])
        item = add_item(client, order["id"], library_file_id=LIBRARY_FILE_ID, quantity=1)
        path = f"/api/v1/orders/{order['id']}/items/{item['id']}"
        decision = _accept_library_fix(client, LIBRARY_FILE_ID, body())

        dialog = {name: value for name, value in body().items() if name != "copies"}
        started = client.post(
            f"{path}/quote",
            json={**dialog, "filaments": {"0": pla, "1": petg}, "accepted_fixes": [decision]},
            headers=press(),
        )
        assert started.status_code == 202, started.text
        op = follow_operation(client, started.json(), timeout=120, poll=0.2)
        assert op["status"] == "succeeded", op.get("error")
        quote = op["result"]
        assert quote["choices"]["accepted_fixes"] == [decision]
        assert client.post(f"{path}/quotes/{quote['id']}/accept").status_code == 200
        assert client.post(f"/api/v1/orders/{order['id']}/accept").status_code == 200
        _book_spools(client, pla, petg)

        refusal = problem(
            client.post(f"{path}/print", json={**body(), "accepted_fixes": []}, headers=press()),
            "requote_needed",
        )
        assert refusal["differs"] == ["accepted_fixes"]
        assert not sent

        # The copy is filed in the item's project's folder (§8.1), empty so far.
        respx.get(f"{API}/library/files", params={"folder_id": 801}).mock(
            return_value=httpx.Response(200, json=[])
        )
        queued = queue_route()
        fixes = {"accepted_fixes": [decision]} if sends_fixes else {}
        attempt = answered(
            client, client.post(f"{path}/print", json={**body(), **fixes}, headers=press())
        )
        assert attempt["sliced_sha256"] == quote["sliced_sha256"]
        [request] = sent
        assert request.accepted_fixes == [decision]
        run = follow_run(client, attempt["print_run_id"])
        assert run["status"] == "succeeded", run
        assert run["subject"] == f"library:{LIBRARY_FILE_ID}"
        assert json.loads(queued.calls.last.request.content)["timelapse"] is True


def test_a_manual_quote_prints_with_the_requests_choices_and_needs_some(
    bambuddy: TestClient,
) -> None:
    """A manual quote sliced nothing and records no setup: the print slices with the
    request's choices, and a request with none is refused, naming them."""
    slice_routes()
    queue_route()
    item = Item(bambuddy)
    refusal = problem(
        bambuddy.post(f"{item.path}/print", json={}, headers=press()), "print_setup_missing", 422
    )
    assert "choices" in refusal["detail"]
    # #5732 review: an explicit null is none sent: a 422 naming it, never a 500.
    nulled = {"choices": None, "filament_plan": body()["filament_plan"]}
    refusal = problem(
        bambuddy.post(f"{item.path}/print", json=nulled, headers=press()),
        "print_setup_missing",
        422,
    )
    assert "choices" in refusal["detail"] and "filament_plan" not in refusal["detail"]
    attempt = printed(item, key="print-manual")
    assert attempt["sliced_sha256"] is None


def test_an_accepted_item_with_no_output_renders_at_its_commit_and_prints(
    bambuddy: TestClient,
) -> None:
    """#8481: an accepted item with a design and no output (a storefront item) is
    rendered by ``POST .../render`` at its reference's commit, not the model's newer one,
    keeps its accepted quote, and then prints from that output."""
    slice_routes()
    queue_route()
    upload(bambuddy)
    first = bambuddy.get(f"/api/v1/models/{SLUG}").json()["version"]
    customer = create_customer(bambuddy)
    order = create_order(bambuddy, customer["id"])
    item = add_item(
        bambuddy,
        order["id"],
        slug=SLUG,
        commit=first,
        inputs={"params": {"width": 12}},
        quantity=1,
    )
    quote_and_accept(bambuddy, order["id"], item["id"])
    assert bambuddy.post(f"/api/v1/orders/{order['id']}/accept").status_code == 200
    path = f"/api/v1/orders/{order['id']}/items/{item['id']}"
    # On hold, the render that changes what prints is refused, as the print is.
    assert bambuddy.post(f"/api/v1/orders/{order['id']}/hold").status_code == 200
    problem(bambuddy.post(f"{path}/render", headers=press()), "order_on_hold")
    assert bambuddy.post(f"/api/v1/orders/{order['id']}/release").status_code == 200
    # The model moves on after the order pinned its commit.
    assert put_source(bambuddy, SECOND).status_code == 200
    assert bambuddy.get(f"/api/v1/models/{SLUG}").json()["version"] != first

    def current() -> dict[str, Any]:
        detail = bambuddy.get(f"/api/v1/orders/{order['id']}").json()
        found: dict[str, Any] = next(i for i in detail["items"] if i["id"] == item["id"])
        return found

    quotes = [(q["id"], q["accepted"]) for q in current()["quotes"]]
    # With no output, the print wants one first.
    problem(bambuddy.post(f"{path}/print", json=body(), headers=press()), "requote_needed")

    started = bambuddy.post(f"{path}/render", headers=press())
    assert started.status_code == 202, started.text
    op = follow_operation(bambuddy, started.json(), timeout=120, poll=0.2)
    assert op["status"] == "succeeded", op
    rendered = current()
    assert rendered["output_id"] is not None
    output = bambuddy.get(f"/api/v1/outputs/{rendered['output_id']}").json()
    assert output["model_version"] == first
    # The customer's accepted price stays locked.
    assert [(q["id"], q["accepted"]) for q in rendered["quotes"]] == quotes
    assert rendered["status"] == "approved"

    attempt = answered(bambuddy, bambuddy.post(f"{path}/print", json=body(), headers=press()))
    assert attempt["print_run_id"]
    run = follow_run(bambuddy, attempt["print_run_id"])
    assert run["subject"] == f"output:{rendered['output_id']}"
    # The item follows the print: queued, or printing already once the run is read.
    assert current()["status"] in ("queued", "printing")
