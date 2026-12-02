"""Issue #311 — the print detail page's write: "Pull timelapse from printer" attaches a
timelapse still on the printer (``timelapse/select``, plan A4), only for an archive one
of ScadBuddy's outputs printed, like every other prints route. "Print again" is a print
run since #9480 (`test_print_history.py`)."""

from __future__ import annotations

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import operations
from scadbuddy.bambuddy.archive_cache import ArchiveCache
from scadbuddy.core.settings import Settings
from scadbuddy.main import create_app
from tests.api.test_print_history import link, mock_archive
from tests.api.test_send import API, configure, make_output
from tests.support.operations import press

pytestmark = pytest.mark.requires_postgres


# --- pull timelapse ---------------------------------------------------------------

TIMELAPSE = "video_2026-09-27_12-22-00.mp4"


@respx.mock
def test_pull_timelapse_attaches_the_named_file(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    select = respx.post(f"{API}/archives/35/timelapse/select").mock(
        return_value=httpx.Response(200, json={"status": "attached", "filename": TIMELAPSE})
    )

    response = client.post(
        "/api/v1/prints/35/timelapse/pull", json={"filename": TIMELAPSE}, headers=press()
    )

    assert response.status_code == 204
    assert select.calls.last.request.url.params["filename"] == TIMELAPSE


@respx.mock
def test_pull_timelapse_drops_the_cached_archive(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    before = mock_archive(35, timelapse_path=None)
    respx.get(f"{API}/archives/35/runs").mock(
        return_value=httpx.Response(200, json={"items": [], "total": 0})
    )
    assert client.get("/api/v1/prints/35").json()["media"]["timelapse"] is None
    respx.post(f"{API}/archives/35/timelapse/select").mock(
        return_value=httpx.Response(200, json={"status": "attached", "filename": TIMELAPSE})
    )

    client.post("/api/v1/prints/35/timelapse/pull", json={"filename": TIMELAPSE}, headers=press())
    client.get("/api/v1/prints/35")

    assert before.call_count == 2, "the detail after a pull reads the archive again"


@respx.mock
def test_the_api_drops_its_cached_archive_when_the_print_worker_changed_it(
    settings: Settings, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#1060: on the print worker the kinds keep their own `ArchiveCache`, so the API
    drops its entry itself once a pull ran."""
    over = operations.bambuddy_kinds_over
    monkeypatch.setattr(
        operations,
        "bambuddy_kinds_over",
        lambda **deps: over(**{**deps, "archive_cache": ArchiveCache()}),
    )
    with TestClient(create_app(settings)) as client:
        configure(client)
        output_id = make_output(client, model)
        link(client, output_id, 35, printer_id=1)
        before = mock_archive(35, timelapse_path=None)
        respx.get(f"{API}/archives/35/runs").mock(
            return_value=httpx.Response(200, json={"items": [], "total": 0})
        )
        respx.post(f"{API}/archives/35/timelapse/select").mock(
            return_value=httpx.Response(200, json={"status": "attached", "filename": TIMELAPSE})
        )
        client.get("/api/v1/prints/35")
        reads = before.call_count

        pulled = client.post(
            "/api/v1/prints/35/timelapse/pull", json={"filename": TIMELAPSE}, headers=press()
        )
        assert pulled.status_code == 204, pulled.text
        client.get("/api/v1/prints/35")
        assert before.call_count == reads + 2, "the detail after a pull reads the archive again"


@respx.mock
def test_a_print_deleted_in_bambuddy_cannot_pull_a_timelapse(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35, printer_id=1)
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(404))
    select = respx.post(f"{API}/archives/35/timelapse/select").mock(
        return_value=httpx.Response(200, json={})
    )

    response = client.post(
        "/api/v1/prints/35/timelapse/pull", json={"filename": TIMELAPSE}, headers=press()
    )

    assert response.status_code == 409
    assert "deleted" in response.json()["detail"]
    assert not select.called


@pytest.mark.parametrize("filename", ["", "../etc/passwd", "a/b.mp4", "x" * 300])
def test_pull_timelapse_takes_a_bare_file_name(
    client: TestClient, model: str, filename: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)

    response = client.post(
        "/api/v1/prints/35/timelapse/pull", json={"filename": filename}, headers=press()
    )

    assert response.status_code == 422


@respx.mock
def test_a_timelapse_not_on_the_printer_is_bambuddys_404(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    respx.post(f"{API}/archives/35/timelapse/select").mock(
        return_value=httpx.Response(404, json={"detail": "Timelapse 'x.mp4' not found on printer"})
    )

    response = client.post(
        "/api/v1/prints/35/timelapse/pull", json={"filename": "x.mp4"}, headers=press()
    )

    assert response.status_code == 404


@respx.mock
def test_an_archive_no_output_printed_cannot_pull_a_timelapse(client: TestClient) -> None:
    configure(client)
    select = respx.post(f"{API}/archives/36/timelapse/select").mock(
        return_value=httpx.Response(200, json={})
    )

    response = client.post(
        "/api/v1/prints/36/timelapse/pull", json={"filename": TIMELAPSE}, headers=press()
    )

    assert response.status_code == 404
    assert not select.called


# --- scopes: the pull reads the archive (Read Status), then attaches (Manage Archives)


@respx.mock
def test_a_pull_refused_at_the_archive_read_names_read_status(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    respx.get(f"{API}/archives/35").mock(return_value=httpx.Response(403))
    select = respx.post(f"{API}/archives/35/timelapse/select").mock(
        return_value=httpx.Response(200, json={})
    )

    response = client.post(
        "/api/v1/prints/35/timelapse/pull", json={"filename": TIMELAPSE}, headers=press()
    )

    assert response.status_code == 409
    assert response.json()["required_scope"] == "Read Status"
    assert not select.called


@respx.mock
def test_a_pull_refused_at_the_attach_names_manage_archives(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    link(client, output_id, 35)
    mock_archive(35)
    respx.post(f"{API}/archives/35/timelapse/select").mock(return_value=httpx.Response(403))

    response = client.post(
        "/api/v1/prints/35/timelapse/pull", json={"filename": TIMELAPSE}, headers=press()
    )

    assert response.status_code == 409
    assert response.json()["required_scope"] == "Manage Archives"


@pytest.mark.parametrize(
    ("path", "scopes"),
    [
        ("/api/v1/prints/{archive_id}/timelapse/pull", ("Read Status", "Manage Archives")),
    ],
)
def test_each_write_documents_every_scope_it_needs(
    client: TestClient, path: str, scopes: tuple[str, ...]
) -> None:
    description = client.get("/openapi.json").json()["paths"][path]["post"]["description"]

    for scope in scopes:
        assert scope in description
