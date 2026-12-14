"""Every mutation route publishes its event (#264, #266), asserted with a listener on
the app's own bus. Payloads carry ids only, so what is checked is kind and ids."""

from __future__ import annotations

import dataclasses
import logging
import threading
from datetime import timedelta
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR, AppState, get_libraries
from scadbuddy.core.events import Event, EventBus, InProcessEventBus, SettingsChanged
from scadbuddy.core.pg_events import PgNotifyEventBus
from scadbuddy.library.libraries import CatalogueLibrary, LibraryStore
from scadbuddy.operations.component import OPERATIONS
from tests.api.conftest import PNG_BYTES, wait_for_job
from tests.api.test_fonts import FakeBackedService, FakeClient
from tests.api.test_print_filaments import queue_route, slice_routes
from tests.api.test_print_run_choices import follow_run, run_request, run_routes
from tests.api.test_send import BASE, configure, make_output, upload_route
from tests.conftest import make_library_upstream
from tests.support.operations import press
from tests.support.printers import linked_printer

API = f"{BASE}/api/v1"
SOURCE = 'width = 10;\nlabel = "hi";\n'


class Recorded(list[Event]):
    """Every event the bus publishes, in order, with a way to wait for one.

    A job's terminal state is committed to the store before its event is published
    (#409): the queue announces a state only once it is true. So a client polling
    `GET /jobs/{id}` can see `failed` a moment before `job.failed` is on the bus,
    and a test that reads the events as soon as the poll settles races the worker.
    `wait_for` blocks on the listener itself instead.
    """

    def __init__(self, bus: EventBus | None = None) -> None:
        super().__init__()
        self._changed = threading.Condition()
        self._bus = bus

    def record(self, event: Event) -> None:
        with self._changed:
            self.append(event)
            self._changed.notify_all()

    def wait_for(self, kind: str, job_id: str, timeout: float = 5.0) -> None:
        def seen() -> bool:
            return any(
                event.kind == kind and getattr(event, "job_id", None) == job_id for event in self
            )

        with self._changed:
            assert self._changed.wait_for(seen, timeout), f"{kind} for {job_id} never published"

    def settle(self, timeout: float = 5.0) -> None:
        """Until everything published so far is in. The Postgres bus delivers through
        LISTEN a moment after the request returned, in commit order: a marker
        published now arrives after every earlier event, and is then dropped."""
        if not isinstance(self._bus, PgNotifyEventBus):
            return
        marker = SettingsChanged(section="connection")
        self._bus.publish(marker)
        with self._changed:
            assert self._changed.wait_for(
                lambda: any(event.id == marker.id for event in self), timeout
            ), "the bus never delivered its marker"
            self[:] = [event for event in self if event.id != marker.id]

    def clear(self) -> None:
        """Settled first, so an event of what came before cannot land after it."""
        self.settle()
        super().clear()

    def wait_for_kind(self, kind: str, timeout: float = 5.0) -> None:
        """Until an event of ``kind`` is in: on the Postgres bus (#374) delivery comes
        back through LISTEN, a moment after the request that published it returned."""
        with self._changed:
            assert self._changed.wait_for(
                lambda: any(event.kind == kind for event in self), timeout
            ), f"{kind} never published"


@pytest.fixture
def events(app: FastAPI) -> Recorded:
    bus = getattr(app.state, STATE_ATTR).events
    # A test with a database gets the Postgres bus (#374), which delivers through the
    # same in-process bus once its NOTIFY comes back.
    assert isinstance(bus, InProcessEventBus | PgNotifyEventBus)
    seen = Recorded(bus)
    bus.add_listener(seen.record)
    return seen


@pytest.fixture
def mine(client: TestClient, events: list[Event]) -> str:
    """A template created through the API, so it is committed like any other."""
    _ok(
        client.post("/api/v1/models", json={"name": "Widget", "source": SOURCE}, headers=press()),
        201,
    )
    events.clear()
    return "widget"


def published(events: list[Event], kind: str | None = None) -> list[dict[str, Any]]:
    """What was published, as kind plus ids, in order; the event's own id and time
    are left out so the assertions read as the payloads they are about.
    `activity.changed` mirrors every job and operation write into the activity log and
    is asserted by its own tests, so it is left out unless asked for by kind."""
    if isinstance(events, Recorded):
        events.settle()
    return [
        event.model_dump(exclude={"id", "at"})
        for event in events
        if (event.kind != "activity.changed" if kind is None else event.kind == kind)
    ]


def queue_item(status: str) -> dict[str, Any]:
    return {"id": 51, "printer_id": 1, "printer_name": "3DP-31B-598", "status": status}


def _ok(response: httpx.Response, status: int = 200) -> Any:
    assert response.status_code == status, response.text
    return response.json() if response.content else None


# ── models ───────────────────────────────────────────────────────────────────────


def test_creating_a_model_publishes_model_created(client: TestClient, events: list[Event]) -> None:
    _ok(
        client.post("/api/v1/models", json={"name": "Widget", "source": SOURCE}, headers=press()),
        201,
    )
    _ok(
        client.post(
            "/api/v1/models",
            content=SOURCE,
            headers={**press(), "content-type": "text/plain", "X-Model-Name": "Pasted"},
        ),
        201,
    )
    _ok(
        client.post(
            "/api/v1/models",
            files={"file": ("uploaded.scad", SOURCE.encode(), "text/plain")},
            headers=press(),
        ),
        201,
    )
    assert published(events, "model.created") == [
        {"kind": "model.created", "slug": "widget"},
        {"kind": "model.created", "slug": "pasted"},
        {"kind": "model.created", "slug": "uploaded"},
    ]


def test_a_refused_create_publishes_nothing(
    client: TestClient, model: str, events: list[Event]
) -> None:
    response = client.post(
        "/api/v1/models", json={"name": "Demo", "source": SOURCE}, headers=press()
    )
    assert response.status_code == 409
    assert published(events) == []


@respx.mock
@pytest.mark.usefixtures("fake_dns")
def test_importing_a_model_publishes_model_created(client: TestClient, events: list[Event]) -> None:
    url = "https://raw.githubusercontent.com/someone/models/main/Bin.scad"
    respx.get(url).mock(return_value=httpx.Response(200, text=SOURCE))
    _ok(client.post("/api/v1/models/import", json={"url": url}, headers=press()), 201)
    assert published(events, "model.created") == [{"kind": "model.created", "slug": "bin"}]


def test_editing_metadata_publishes_model_updated(
    client: TestClient, model: str, events: list[Event]
) -> None:
    _ok(client.patch(f"/api/v1/models/{model}", json={"description": "new"}, headers=press()))
    assert published(events, "model.updated") == [{"kind": "model.updated", "slug": model}]


def test_saving_source_publishes_source_changed_and_model_updated(
    client: TestClient, model: str, events: list[Event]
) -> None:
    _ok(
        client.put(
            f"/api/v1/models/{model}/source", json={"source": SOURCE + "// v2\n"}, headers=press()
        )
    )
    assert published(events, "source.changed") == [{"kind": "source.changed", "slug": model}]
    assert published(events, "model.updated") == [{"kind": "model.updated", "slug": model}]


def test_thumbnail_and_readme_writes_publish_model_updated(
    client: TestClient, model: str, events: list[Event]
) -> None:
    png = {"file": ("thumb.png", PNG_BYTES, "image/png")}
    _ok(client.put(f"/api/v1/models/{model}/thumbnail", files=png, headers=press()))
    _ok(client.delete(f"/api/v1/models/{model}/thumbnail", headers=press()))
    _ok(client.put(f"/api/v1/models/{model}/readme", json={"content": "# Demo\n"}, headers=press()))
    _ok(client.delete(f"/api/v1/models/{model}/readme", headers=press()))
    assert published(events, "model.updated") == [{"kind": "model.updated", "slug": model}] * 4


def test_duplicating_and_deleting_publish_created_and_deleted(
    client: TestClient, mine: str, events: list[Event]
) -> None:
    _ok(
        client.post(f"/api/v1/models/{mine}/duplicate", json={"name": "Copy"}, headers=press()), 201
    )
    _ok(client.delete("/api/v1/models/copy", headers=press()), 204)
    assert published(events, "model.created") == [{"kind": "model.created", "slug": "copy"}]
    assert published(events, "model.deleted") == [{"kind": "model.deleted", "slug": "copy"}]


@pytest.mark.requires_postgres
def test_every_preset_write_publishes_presets_changed(
    client: TestClient, model: str, events: list[Event]
) -> None:
    """#357: another tab, or the assistant, sees a preset change without a reload."""
    url = f"/api/v1/models/{model}/presets"
    saved = _ok(
        client.post(url, json={"name": "Big", "params": {"width": 25}}, headers=press()), 201
    )
    _ok(client.patch(f"{url}/{saved['id']}", json={"name": "Bigger"}, headers=press()))
    copy = _ok(
        client.post(f"{url}/{saved['id']}/duplicate", json={"name": "Copy"}, headers=press()), 201
    )
    _ok(client.delete(f"{url}/{copy['id']}"), 204)
    # A refused write changed nothing, so it says nothing.
    assert (
        client.post(url, json={"name": "bigger", "params": {}}, headers=press()).status_code == 409
    )
    assert published(events, "presets.changed") == [{"kind": "presets.changed", "slug": model}] * 4


@pytest.mark.requires_git
def test_every_commit_publishes_version_committed(
    client: TestClient, mine: str, events: list[Event]
) -> None:
    saved = _ok(
        client.put(
            f"/api/v1/models/{mine}/source", json={"source": SOURCE + "// v2\n"}, headers=press()
        )
    )
    committed = published(events, "version.committed")
    assert committed == [{"kind": "version.committed", "slug": mine, "commit": saved["version"]}]


@pytest.mark.requires_git
def test_restoring_a_version_publishes_source_changed_and_its_commit(
    client: TestClient, mine: str, events: list[Event]
) -> None:
    first = _ok(client.get(f"/api/v1/models/{mine}"))["version"]
    _ok(
        client.put(
            f"/api/v1/models/{mine}/source", json={"source": SOURCE + "// v2\n"}, headers=press()
        )
    )
    events.clear()

    restored = _ok(client.post(f"/api/v1/models/{mine}/versions/{first}/restore", headers=press()))

    assert published(events, "source.changed") == [{"kind": "source.changed", "slug": mine}]
    assert published(events, "version.committed") == [
        {"kind": "version.committed", "slug": mine, "commit": restored["commit"]}
    ]


@pytest.mark.requires_git
def test_an_upstream_edit_is_announced_to_its_duplicates(
    client: TestClient, mine: str, events: list[Event]
) -> None:
    _ok(
        client.post(f"/api/v1/models/{mine}/duplicate", json={"name": "Copy"}, headers=press()), 201
    )
    events.clear()

    saved = _ok(
        client.put(
            f"/api/v1/models/{mine}/source",
            json={"source": SOURCE.replace("width = 10", "width = 11")},
            headers=press(),
        )
    )

    assert published(events, "upstream.available") == [
        {
            "kind": "upstream.available",
            "slug": "copy",
            "upstream": mine,
            "commit": saved["version"],
        }
    ]


@pytest.mark.requires_git
def test_merging_dismissing_and_detaching_publish_their_events(
    client: TestClient, mine: str, events: list[Event]
) -> None:
    _ok(
        client.post(f"/api/v1/models/{mine}/duplicate", json={"name": "Copy"}, headers=press()), 201
    )
    _ok(
        client.put(
            f"/api/v1/models/{mine}/source", json={"source": SOURCE + "// v2\n"}, headers=press()
        )
    )
    events.clear()
    _ok(client.post("/api/v1/models/copy/upstream/dismiss", headers=press()))
    assert published(events, "model.updated") == [{"kind": "model.updated", "slug": "copy"}]

    events.clear()
    _ok(client.post("/api/v1/models/copy/upstream/merge", headers=press()))
    assert published(events, "source.changed") == [{"kind": "source.changed", "slug": "copy"}]
    assert published(events, "model.updated") == [{"kind": "model.updated", "slug": "copy"}]

    _ok(client.delete(f"/api/v1/models/{mine}", params={"force": "true"}, headers=press()), 204)
    events.clear()
    _ok(client.post("/api/v1/models/copy/upstream/detach", headers=press()))
    assert published(events, "model.updated") == [{"kind": "model.updated", "slug": "copy"}]


@pytest.mark.requires_git
def test_pinning_and_unpinning_a_library_publish_library_changed(
    app: FastAPI, client: TestClient, mine: str, events: list[Event], tmp_path: Path
) -> None:
    url, _ = make_library_upstream(tmp_path, {"v1": "module marker() cube(1);\n"})
    state: AppState = getattr(app.state, STATE_ATTR)
    store = LibraryStore(
        state.paths,
        catalogue=(
            CatalogueLibrary(
                name="BOSL2", url=url, ref="v1", licence="BSD-2-Clause", homepage="https://x"
            ),
        ),
        protocols=("file",),
    )
    app.dependency_overrides[get_libraries] = lambda: store
    getattr(app.state, STATE_ATTR).libraries = store

    _ok(client.put(f"/api/v1/models/{mine}/libraries/BOSL2", json={}, headers=press()))
    _ok(client.delete(f"/api/v1/models/{mine}/libraries/BOSL2", headers=press()))

    assert (
        published(events, "library.changed")
        == [{"kind": "library.changed", "slug": mine, "name": "BOSL2"}] * 2
    )


@pytest.mark.requires_git
def test_repinning_and_removing_checkouts_publish_their_events(
    app: FastAPI, client: TestClient, mine: str, events: list[Event], tmp_path: Path
) -> None:
    """#253: a re-pin changes the model as a pin does; removing checkouts changes no
    model (it is refused while one pins them), so it is `library.removed` alone. A
    refused removal and a refused re-pin publish nothing."""
    url, commits = make_library_upstream(
        tmp_path, {"v1": "module marker() cube(1);\n", "v2": "module marker() cube(2);\n"}
    )
    state: AppState = getattr(app.state, STATE_ATTR)
    store = LibraryStore(
        state.paths,
        catalogue=(
            CatalogueLibrary(
                name="BOSL2", url=url, ref="v1", licence="BSD-2-Clause", homepage="https://x"
            ),
        ),
        protocols=("file",),
    )
    app.dependency_overrides[get_libraries] = lambda: store
    getattr(app.state, STATE_ATTR).libraries = store
    _ok(client.put(f"/api/v1/models/{mine}/libraries/BOSL2", json={}, headers=press()))
    events.clear()

    _ok(client.patch(f"/api/v1/models/{mine}/libraries/BOSL2", json={"ref": "v2"}, headers=press()))
    # Still pinned.
    assert client.delete("/api/v1/libraries/BOSL2", headers=press()).status_code == 409
    assert (
        client.patch("/api/v1/models/widget/libraries/other", json={}, headers=press()).status_code
        == 404
    )
    # Through published(), which settles the Postgres bus first (#562).
    repinned = [
        event
        for event in published(events)
        if event["kind"] in ("library.changed", "model.updated", "library.removed")
    ]
    events.clear()
    _ok(
        client.delete("/api/v1/libraries/BOSL2", params={"commit": commits["v1"]}, headers=press()),
        204,
    )

    assert repinned == [
        {"kind": "library.changed", "slug": mine, "name": "BOSL2"},
        {"kind": "model.updated", "slug": mine},
    ]
    # The removal is an operation (#1054), announced as `operation.changed` beside it;
    # review #1119 2: nothing else, in particular no `model.updated`.
    assert [event for event in published(events) if event["kind"] != "operation.changed"] == [
        {"kind": "library.removed", "name": "BOSL2", "commits": [commits["v1"]]}
    ]


@pytest.fixture
def short_pins(app: FastAPI) -> None:
    """``library_pin`` with a short run timeout; before the app starts, so its worker
    serves the kind as replaced. #10558: the timeout stays under the route's
    ``COMMAND_ANSWER_DEADLINE``, so the route answers the run's failure, not a 202."""
    state: AppState = getattr(app.state, STATE_ATTR)
    ops = state.components.get(OPERATIONS)
    pin = dataclasses.replace(ops.kinds["library_pin"], run_timeout=timedelta(seconds=6))
    state.components.override(
        OPERATIONS, dataclasses.replace(ops, kinds={**ops.kinds, "library_pin": pin})
    )


@pytest.mark.requires_git
def test_a_pin_that_lands_after_its_run_was_cancelled_still_publishes(
    app: FastAPI,
    short_pins: None,
    client: TestClient,
    mine: str,
    events: Recorded,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review #1119 1: the commit in its thread cannot be stopped, so a pin past its
    timeout still lands, and is announced like any other."""
    url, _ = make_library_upstream(tmp_path, {"v1": "module marker() cube(1);\n"})
    state: AppState = getattr(app.state, STATE_ATTR)
    store = LibraryStore(
        state.paths,
        catalogue=(
            CatalogueLibrary(
                name="BOSL2", url=url, ref="v1", licence="BSD-2-Clause", homepage="https://x"
            ),
        ),
        protocols=("file",),
    )
    app.dependency_overrides[get_libraries] = lambda: store
    state.libraries = store
    # #10567: cloned here, before the run, which takes this pin at once. A cancel
    # during the run's clone would stop it before `pin_library`, so the run's
    # timeout must count only the held pin below, however slow a clone is.
    cloned = store.resolve("BOSL2", url=url, ref="v1")
    monkeypatch.setattr(store, "resolve", lambda *args, **kwargs: cloned)
    pin_library = state.catalogue.pin_library

    released = threading.Event()

    def slow_pin(*args: Any, **kwargs: Any) -> Any:
        # #10558: held until the route has answered the run's failure, so the pin lands
        # after the run's timeout.
        released.wait(timeout=120)
        return pin_library(*args, **kwargs)

    monkeypatch.setattr(state.catalogue, "pin_library", slow_pin)

    try:
        response = client.put(f"/api/v1/models/{mine}/libraries/BOSL2", json={}, headers=press())
    finally:
        released.set()
    assert response.status_code == 500, response.text
    assert "may have been done" in response.json()["detail"]
    events.wait_for_kind("model.updated", timeout=40)
    assert [
        event
        for event in published(events)
        if event["kind"] in ("library.changed", "model.updated")
    ] == [
        {"kind": "library.changed", "slug": mine, "name": "BOSL2"},
        {"kind": "model.updated", "slug": mine},
    ]


# ── renders and outputs ──────────────────────────────────────────────────────────


def test_a_render_publishes_each_job_state(
    client: TestClient, model: str, events: Recorded
) -> None:
    job_id = _ok(
        client.post(f"/api/v1/models/{model}/render", json={"params": {"width": 12}}), 202
    )["job_id"]
    assert wait_for_job(client, job_id)["status"] == "done"
    events.wait_for("job.done", job_id)

    assert published(events) == [
        {"kind": "job.pending", "job_id": job_id, "slug": model},
        {"kind": "job.running", "job_id": job_id, "slug": model},
        {"kind": "job.done", "job_id": job_id, "slug": model},
    ]


def test_a_failed_render_publishes_job_failed(
    client: TestClient, model: str, events: Recorded
) -> None:
    job_id = _ok(
        client.post(f"/api/v1/models/{model}/render", json={"params": {"width": 999}}), 202
    )["job_id"]
    assert wait_for_job(client, job_id)["status"] == "failed"
    events.wait_for("job.failed", job_id)

    assert published(events) == [
        {"kind": "job.pending", "job_id": job_id, "slug": model},
        {"kind": "job.running", "job_id": job_id, "slug": model},
        {"kind": "job.failed", "job_id": job_id, "slug": model},
    ]


@pytest.mark.requires_postgres
def test_saving_and_deleting_an_output_publish_their_events(
    client: TestClient, model: str, events: list[Event]
) -> None:
    output_id = make_output(client, model)
    _ok(client.delete(f"/api/v1/outputs/{output_id}", headers=press()), 204)
    cast(Recorded, events).wait_for_kind("output.deleted")
    assert published(events, "output.created") == [
        {"kind": "output.created", "output_id": output_id, "slug": model}
    ]
    assert published(events, "output.deleted") == [
        {"kind": "output.deleted", "output_id": output_id, "slug": model}
    ]


# ── printing ─────────────────────────────────────────────────────────────────────


@pytest.mark.requires_postgres
@pytest.mark.usefixtures("recorded_sb_spools")
@respx.mock
def test_a_print_publishes_progress_and_then_settled_once(
    client: TestClient, model: str, events: list[Event]
) -> None:
    configure(client)
    output_id = make_output(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()
    item = respx.get(f"{API}/queue/51").mock(
        return_value=httpx.Response(200, json=queue_item("pending"))
    )
    events.clear()

    run_id = _ok(client.post(f"/api/v1/print/outputs/{output_id}/run", json=run_request()), 202)[
        "id"
    ]
    follow_run(client, run_id)
    _ok(client.get(f"/api/v1/print/outputs/{output_id}/progress"))
    _ok(client.get(f"/api/v1/print/outputs/{output_id}/progress"))  # nothing new
    item.mock(return_value=httpx.Response(200, json=queue_item("completed")))
    _ok(client.get(f"/api/v1/print/outputs/{output_id}/progress"))
    _ok(client.get(f"/api/v1/print/outputs/{output_id}/progress"))

    cast(Recorded, events).wait_for_kind("print.settled")
    ids = {"output_id": output_id, "slug": model}
    # The run's own (#470): accepted, then ended. The second is published once the end
    # is recorded, so it may land either side of the first progress read.
    assert published(events, "print.run") == [{"kind": "print.run", **ids, "run_id": run_id}] * 2
    assert [e for e in published(events) if e["kind"] in {"print.progress", "print.settled"}] == [
        {"kind": "print.progress", **ids},  # the run queued it
        {"kind": "print.progress", **ids},  # the first read
        {"kind": "print.progress", **ids},  # it finished
        {"kind": "print.settled", **ids},
    ]


# ── settings and fonts ───────────────────────────────────────────────────────────


def test_every_settings_write_publishes_settings_changed(
    client: TestClient, model: str, events: list[Event]
) -> None:
    _ok(client.put("/api/v1/settings", json={"public_url": "https://scad.example"}))
    _ok(
        client.put(
            "/api/v1/settings/print-options",
            json={"scope": "global", "options": {"use_ams": False}},
        )
    )
    _ok(client.put(f"/api/v1/print/models/{model}/choices", json={"printer_id": 2}))
    linked_printer(client, 1)
    _ok(client.put("/api/v1/print/printers/1/bed-type", json={"bed_type": "Supertack Plate"}))

    assert [event["section"] for event in published(events, "settings.changed")] == [
        "connection",
        "print_options",
        "model_choices",
        "printer_bed_type",
    ]


def test_installing_a_font_publishes_font_installed(
    app: FastAPI, client: TestClient, data_dir: Path, events: list[Event]
) -> None:
    service = FakeBackedService(data_dir, client=FakeClient())
    # The install runs as an operation, which reads the state's fonts (#1054); the route
    # resolves no get_fonts, so no override would reach it. Without this the real client
    # downloaded Pacifico from GitHub (#3264, #3511).
    getattr(app.state, STATE_ATTR).fonts = service
    # No request leaves the test: respx refuses any httpx call it was not told about.
    with respx.mock:
        _ok(client.post("/api/v1/fonts/install", json={"family": "Pacifico"}, headers=press()))
    assert published(events, "font.installed") == [{"kind": "font.installed", "family": "Pacifico"}]
    # The fake's bytes, not a real font's.
    assert (service.family_dir("Pacifico") / "Pacifico-Regular.ttf").read_bytes() == (
        b"\x00\x01\x00\x00"
    )


def test_a_broken_bus_never_fails_the_request(
    app: FastAPI,
    client: TestClient,
    model: str,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = getattr(app.state, STATE_ATTR).events

    def broken(event: Event) -> None:
        raise RuntimeError("the bus is down")

    monkeypatch.setattr(bus, "publish", broken)
    with caplog.at_level(logging.ERROR):
        _ok(
            client.patch(
                f"/api/v1/models/{model}", json={"description": "still saved"}, headers=press()
            )
        )
        _ok(client.put("/api/v1/settings", json={"public_url": "https://scad.example"}))
    assert _ok(client.get(f"/api/v1/models/{model}"))["description"] == "still saved"
    assert "could not publish an event" in caplog.text
