"""#6119 — MakerWorld through Bambuddy's own MakerWorld routes, called by the API with its
own key: the status, a link's resolve, and the import, an operation on the ``library``
worker that files the file in ScadBuddy's own library on ``library_backend`` native.
Bambuddy is respx; its shapes are ``backend/app/schemas/makerworld.py`` of
maziggy/bambuddy at v1.3.2b1-daily.20261112."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
from collections.abc import Iterator
from functools import partial
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from httpx import Request, Response

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.errors import SCOPE_PROBLEM
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.makerworld.imports import DEFAULT_FOLDER, import_model
from scadbuddy.makerworld.models import MakerWorldImported, MakerWorldImportRequest
from scadbuddy.makerworld.operations import IMPORT_TIMEOUT, IMPORT_TRIES, KIND
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.operations.kinds import FinalApiError
from scadbuddy.print_library.copy_store import LibraryCopyStore
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.print_library.native import NativeLibrary
from tests.api.test_library_native import _native, _native_settings
from tests.api.test_model_operations import _workflow_ids
from tests.api.test_send import API, configure
from tests.support.operations import press

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

BYTES = b"PK not really a 3mf, but bytes all the same"
DIGEST = hashlib.sha256(BYTES).hexdigest()


@pytest.fixture
def native_client(settings: Settings, s3: S3Settings) -> Iterator[TestClient]:
    with TestClient(create_app(_native_settings(settings, s3))) as client:
        configure(client)
        yield client


@pytest.fixture
def bambuddy_client(client: TestClient) -> TestClient:
    configure(client)
    return client


def _imported(was_existing: bool = False, folder_id: int | None = 31) -> dict[str, Any]:
    return {
        "library_file_id": 9,
        "filename": "Benchy.3mf",
        "folder_id": folder_id,
        "profile_id": 77,
        "was_existing": was_existing,
    }


def _bambuddy_file() -> None:
    respx.get(f"{API}/library/files/9").mock(
        return_value=Response(
            200, json={"id": 9, "filename": "Benchy.3mf", "folder_id": 31, "file_hash": DIGEST}
        )
    )
    respx.get(f"{API}/library/files/9/download").mock(return_value=Response(200, content=BYTES))


@respx.mock
def test_status_is_bambuddys_read_with_scadbuddys_key(bambuddy_client: TestClient) -> None:
    route = respx.get(f"{API}/makerworld/status").mock(
        return_value=Response(
            200, json={"has_cloud_token": True, "can_download": False, "sign_in_expired": True}
        )
    )
    answer = bambuddy_client.get("/api/v1/makerworld/status")
    assert answer.status_code == 200, answer.text
    assert answer.json() == {
        "has_cloud_token": True,
        "can_download": False,
        "sign_in_expired": True,
    }
    assert route.calls.last.request.headers["X-API-Key"] == "s3cret"


def test_status_without_a_bambuddy_is_the_409(client: TestClient) -> None:
    answer = client.get("/api/v1/makerworld/status")
    assert answer.status_code == 409, answer.text


@respx.mock
def test_resolve_on_bambuddy_names_bambuddys_files(bambuddy_client: TestClient) -> None:
    route = respx.post(f"{API}/makerworld/resolve").mock(
        return_value=Response(
            200,
            json={
                "model_id": 123,
                "profile_id": 456,
                "design": {"title": "Benchy"},
                "instances": [{"profileId": 456}],
                "already_imported_library_ids": [9],
            },
        )
    )
    url = "https://makerworld.com/en/models/123#profileId-456"
    answer = bambuddy_client.post("/api/v1/makerworld/resolve", json={"url": url})
    assert answer.status_code == 200, answer.text
    assert json.loads(route.calls.last.request.content) == {"url": url}
    assert answer.json() == {
        "model_id": 123,
        "profile_id": 456,
        "design": {"title": "Benchy"},
        "instances": [{"profileId": 456}],
        "already_imported_bambuddy_ids": [9],
        "already_imported_library_ids": [9],
        "library": "bambuddy",
    }


@respx.mock
def test_resolve_answers_the_profile_of_the_instance_the_link_names(
    bambuddy_client: TestClient,
) -> None:
    """A link's `#profileId-` number is an instance's `id`; the import takes that
    instance's `profileId` (#9461, measured on prod for model 914674)."""
    respx.post(f"{API}/makerworld/resolve").mock(
        return_value=Response(
            200,
            json={
                "model_id": 914674,
                "profile_id": 876010,
                "design": {"instances": [{"id": 876010, "profileId": 186541616}]},
                "instances": [
                    {"id": 876011, "profileId": 186541617},
                    {"id": 876010, "profileId": 186541616},
                ],
            },
        )
    )
    url = "https://makerworld.com/en/models/914674#profileId-876010"
    answer = bambuddy_client.post("/api/v1/makerworld/resolve", json={"url": url})
    assert answer.status_code == 200, answer.text
    assert answer.json()["profile_id"] == 186541616


@respx.mock
def test_resolve_takes_a_design_instance_when_instances_lack_it(
    bambuddy_client: TestClient,
) -> None:
    respx.post(f"{API}/makerworld/resolve").mock(
        return_value=Response(
            200,
            json={
                "model_id": 914674,
                "profile_id": 876010,
                "design": {"instances": [{"id": 876010, "profileId": 186541616}]},
                "instances": [],
            },
        )
    )
    url = "https://makerworld.com/en/models/914674#profileId-876010"
    answer = bambuddy_client.post("/api/v1/makerworld/resolve", json={"url": url})
    assert answer.status_code == 200, answer.text
    assert answer.json()["profile_id"] == 186541616


@respx.mock
def test_resolve_keeps_a_link_number_that_names_no_instance(
    bambuddy_client: TestClient,
) -> None:
    respx.post(f"{API}/makerworld/resolve").mock(
        return_value=Response(
            200,
            json={
                "model_id": 914674,
                "profile_id": 999,
                "design": {"instances": [{"id": 876010, "profileId": 186541616}]},
                "instances": [{"id": 876011, "profileId": 186541617}],
            },
        )
    )
    url = "https://makerworld.com/en/models/914674#profileId-999"
    answer = bambuddy_client.post("/api/v1/makerworld/resolve", json={"url": url})
    assert answer.status_code == 200, answer.text
    assert answer.json()["profile_id"] == 999


@respx.mock
def test_resolve_on_native_names_the_native_files_of_the_same_bytes(
    native_client: TestClient,
) -> None:
    native: NativeLibrary = _native(native_client)
    assert native_client.portal is not None
    held = native_client.portal.call(partial(native.upload, "Benchy.3mf", io.BytesIO(BYTES), None))
    respx.post(f"{API}/makerworld/resolve").mock(
        return_value=Response(
            200,
            json={
                "model_id": 123,
                "design": {},
                "instances": [],
                "already_imported_library_ids": [9, 10],
            },
        )
    )
    _bambuddy_file()
    # A Bambuddy file gone since its import is left out, not a failure.
    respx.get(f"{API}/library/files/10").mock(
        return_value=Response(404, json={"detail": "File not found"})
    )
    answer = native_client.post(
        "/api/v1/makerworld/resolve", json={"url": "https://makerworld.com/models/123"}
    )
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert body["library"] == "native"
    assert body["profile_id"] is None
    assert body["already_imported_bambuddy_ids"] == [9, 10]
    assert body["already_imported_library_ids"] == [held.id]


@respx.mock
def test_a_link_bambuddy_refuses_is_its_refusal(bambuddy_client: TestClient) -> None:
    respx.post(f"{API}/makerworld/resolve").mock(
        return_value=Response(400, json={"detail": "No registered model provider supports"})
    )
    answer = bambuddy_client.post(
        "/api/v1/makerworld/resolve", json={"url": "https://example.com/x"}
    )
    assert answer.status_code == 422, answer.text
    assert "No registered model provider" in answer.json()["detail"]


@respx.mock
def test_import_on_native_files_the_file_in_scadbuddys_library_once(
    native_client: TestClient,
) -> None:
    seen: list[dict[str, Any]] = []
    answers = iter([_imported(), _imported(was_existing=True)])

    def bambuddy_import(request: Request) -> Response:
        seen.append(json.loads(request.content))
        return Response(200, json=next(answers))

    respx.post(f"{API}/makerworld/import").mock(side_effect=bambuddy_import)
    _bambuddy_file()
    body = {"model_id": 123, "profile_id": 77, "bambuddy_folder_id": 31}
    first = native_client.post("/api/v1/makerworld/import", json=body, headers=press())
    assert first.status_code == 200, first.text
    imported = first.json()
    assert imported["library"] == "native"
    assert is_native_id(imported["library_file_id"])
    assert imported["bambuddy_library_file_id"] == 9
    assert imported["bambuddy_folder_id"] == 31
    assert imported["filename"] == "Benchy.3mf"
    assert imported["profile_id"] == 77
    assert imported["was_existing"] is False
    assert imported["bambuddy_was_existing"] is False
    assert imported["copied"] is True
    assert seen == [
        {"model_id": 123, "source_type": "makerworld", "profile_id": 77, "folder_id": 31}
    ]
    native = _native(native_client)
    folder = next(f for f in native_client.portal.call(native.folders) if f.name == DEFAULT_FOLDER)  # type: ignore[union-attr]
    assert imported["folder_id"] == folder.id
    row = native.rows.file(imported["library_file_id"])
    assert row is not None and row.sha256 == DIGEST
    assert _workflow_ids(native_client.app, "makerworld_import")  # type: ignore[arg-type]

    # A repeat, with a new key: Bambuddy reuses its file, and the native copy is skipped.
    again = native_client.post("/api/v1/makerworld/import", json=body, headers=press())
    assert again.status_code == 200, again.text
    assert again.json()["library_file_id"] == imported["library_file_id"]
    assert again.json()["was_existing"] is True
    assert again.json()["bambuddy_was_existing"] is True
    assert again.json()["copied"] is False
    assert len(native.rows.files_by_sha256([DIGEST])) == 1


@respx.mock
def test_import_on_native_names_each_side_that_made_a_new_file(native_client: TestClient) -> None:
    # Bambuddy reuses its file, but ScadBuddy's library does not hold it yet; then
    # Bambuddy downloads it again, but ScadBuddy's library already holds the bytes.
    answers = iter([_imported(was_existing=True), _imported()])
    respx.post(f"{API}/makerworld/import").mock(
        side_effect=lambda _: Response(200, json=next(answers))
    )
    _bambuddy_file()
    body = {"model_id": 123, "profile_id": 77}
    first = native_client.post("/api/v1/makerworld/import", json=body, headers=press())
    assert first.status_code == 200, first.text
    assert first.json()["was_existing"] is False
    assert first.json()["bambuddy_was_existing"] is True
    assert first.json()["copied"] is True
    again = native_client.post("/api/v1/makerworld/import", json=body, headers=press())
    assert again.status_code == 200, again.text
    assert again.json()["library_file_id"] == first.json()["library_file_id"]
    assert again.json()["was_existing"] is False
    assert again.json()["bambuddy_was_existing"] is False
    assert again.json()["copied"] is False


@respx.mock
def test_two_imports_at_once_make_one_default_folder(
    native_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each import reads the tree, then makes `MakerWorld` where it is missing. A slow read
    # lets both read the tree before either makes the folder: only the folder lock keeps
    # the second from making a second `MakerWorld`.
    state = getattr(native_client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    native = _native(native_client)
    read_tree = native.folders

    async def slow_folders() -> Any:
        tree = await read_tree()
        await asyncio.sleep(0.5)
        return tree

    monkeypatch.setattr(native, "folders", slow_folders)
    respx.post(f"{API}/makerworld/import").mock(return_value=Response(200, json=_imported()))
    _bambuddy_file()
    settings = state.settings_store.load()

    async def one() -> MakerWorldImported:
        async with client_for(settings) as client:
            return await import_model(
                MakerWorldImportRequest(model_id=123, profile_id=77),
                client=client,
                native=native,
                locks=lambda: LibraryCopyStore(state.settings_store.pool).locks(),
            )

    async def both() -> list[MakerWorldImported]:
        return list(await asyncio.gather(one(), one()))

    assert native_client.portal is not None
    first, second = native_client.portal.call(both)
    folders = [f for f in native.rows.folders() if f.name == DEFAULT_FOLDER]
    assert len(folders) == 1, folders
    assert first.folder_id == second.folder_id == folders[0].id
    assert first.library_file_id == second.library_file_id


@respx.mock
def test_a_copy_that_cannot_pass_says_not_to_import_again(native_client: TestClient) -> None:
    # Bambuddy serves bytes that do not hash to its own `file_hash`: every try fails so.
    route = respx.post(f"{API}/makerworld/import").mock(
        return_value=Response(200, json=_imported())
    )
    respx.get(f"{API}/library/files/9").mock(
        return_value=Response(
            200, json={"id": 9, "filename": "Benchy.3mf", "folder_id": 31, "file_hash": DIGEST}
        )
    )
    respx.get(f"{API}/library/files/9/download").mock(
        return_value=Response(200, content=b"other bytes")
    )
    answer = native_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123}, headers=press()
    )
    assert answer.status_code == 502, answer.text
    detail = answer.json()["detail"]
    assert "sha256 mismatch" in detail
    assert "Importing again fails the same way" in detail
    assert route.call_count == 1


@pytest.fixture
def full_store_client(settings: Settings, s3: S3Settings) -> Iterator[TestClient]:
    with TestClient(create_app(_native_settings(settings, s3, store_max_total_bytes=16))) as client:
        configure(client)
        yield client


@respx.mock
def test_a_copy_into_a_full_store_says_to_make_room(full_store_client: TestClient) -> None:
    route = respx.post(f"{API}/makerworld/import").mock(
        return_value=Response(200, json=_imported())
    )
    _bambuddy_file()
    answer = full_store_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123}, headers=press()
    )
    assert answer.status_code == 507, answer.text
    assert "Make room in the blob store, then import again" in answer.json()["detail"]
    # Bambuddy imported once; the full store does not make the route import again.
    assert route.call_count == 1


@respx.mock
def test_import_on_native_into_a_named_folder(native_client: TestClient) -> None:
    native = _native(native_client)
    folder = native.rows.create_folder("Boats", None)
    respx.post(f"{API}/makerworld/import").mock(
        return_value=Response(200, json=_imported(folder_id=None))
    )
    _bambuddy_file()
    answer = native_client.post(
        "/api/v1/makerworld/import",
        json={"model_id": 123, "folder_id": folder.id},
        headers=press(),
    )
    assert answer.status_code == 200, answer.text
    assert answer.json()["folder_id"] == folder.id
    assert answer.json()["bambuddy_folder_id"] is None


@respx.mock
def test_import_into_a_native_folder_that_is_not_there_is_refused_before_bambuddy(
    native_client: TestClient,
) -> None:
    route = respx.post(f"{API}/makerworld/import")
    answer = native_client.post(
        "/api/v1/makerworld/import",
        json={"model_id": 123, "folder_id": 1000000999},
        headers=press(),
    )
    assert answer.status_code == 404, answer.text
    assert not route.called


@respx.mock
def test_import_on_bambuddy_answers_bambuddys_file(bambuddy_client: TestClient) -> None:
    respx.post(f"{API}/makerworld/import").mock(return_value=Response(200, json=_imported()))
    answer = bambuddy_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123}, headers=press()
    )
    assert answer.status_code == 200, answer.text
    assert answer.json() == {
        "library": "bambuddy",
        "library_file_id": 9,
        "folder_id": 31,
        "filename": "Benchy.3mf",
        "profile_id": 77,
        "bambuddy_library_file_id": 9,
        "bambuddy_folder_id": 31,
        "was_existing": False,
        "bambuddy_was_existing": False,
        "copied": False,
    }


@respx.mock
def test_an_import_tries_a_quick_failure_again(bambuddy_client: TestClient) -> None:
    route = respx.post(f"{API}/makerworld/import").mock(
        side_effect=[httpx.ConnectError("refused"), Response(200, json=_imported())]
    )
    answer = bambuddy_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123}, headers=press()
    )
    assert answer.status_code == 200, answer.text
    assert route.call_count == 2


def _import_kind_run(client: TestClient, request: dict[str, Any]) -> dict[str, Any]:
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    kind = state.components.get(OPERATIONS).kinds[KIND]
    assert client.portal is not None
    result: dict[str, Any] = client.portal.call(kind.run, request, {})
    return result


def test_an_import_tries_again_after_a_lost_worker_within_the_follow_budget(
    native_client: TestClient,
) -> None:
    """#8734: Temporal tries the run again after a lost worker, and every attempt
    together stays inside ``IMPORT_TIMEOUT``, so the browser's follow still outlasts it."""
    state = getattr(native_client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    kind = state.components.get(OPERATIONS).kinds[KIND]
    assert kind.run_attempts > 1
    assert kind.run_total == IMPORT_TIMEOUT
    assert kind.run_timeout is not None and kind.run_timeout <= kind.run_total


@respx.mock
def test_an_import_run_again_answers_the_same_file_and_copies_nothing_twice(
    native_client: TestClient,
) -> None:
    """#8734: a second attempt of one import (its first ended after the effect) copies
    nothing twice into the native library, which skips bytes it holds. Bambuddy's answer
    is stubbed as ``was_existing``, so this test does not check Bambuddy's dedupe
    (``makerworld/operations.py`` ``RUN_ATTEMPTS``)."""
    answers = iter([_imported(), _imported(was_existing=True)])
    route = respx.post(f"{API}/makerworld/import").mock(
        side_effect=lambda request: Response(200, json=next(answers))
    )
    _bambuddy_file()
    request = {"model_id": 123, "profile_id": 77, "bambuddy_folder_id": 31}
    first = _import_kind_run(native_client, request)
    again = _import_kind_run(native_client, request)
    assert route.call_count == 2
    assert again["library_file_id"] == first["library_file_id"]
    assert again["copied"] is False
    assert len(_native(native_client).rows.files_by_sha256([DIGEST])) == 1


@respx.mock
def test_an_import_whose_tries_failed_is_final(bambuddy_client: TestClient) -> None:
    """#8734: a Bambuddy failure the run gave up on is not tried again by Temporal: only
    a lost worker or a crash is."""
    route = respx.post(f"{API}/makerworld/import").mock(
        return_value=Response(502, json={"detail": "bad gateway"})
    )
    with pytest.raises(FinalApiError):
        _import_kind_run(bambuddy_client, {"model_id": 123})
    assert route.call_count == IMPORT_TRIES


@respx.mock
def test_an_import_never_tries_a_timed_out_download_again(bambuddy_client: TestClient) -> None:
    route = respx.post(f"{API}/makerworld/import").mock(
        side_effect=[httpx.ReadTimeout("slow"), Response(200, json=_imported())]
    )
    answer = bambuddy_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123}, headers=press()
    )
    assert answer.status_code == 504, answer.text
    assert route.call_count == 1


@respx.mock
def test_a_native_folder_on_bambuddy_is_refused_before_bambuddy(
    bambuddy_client: TestClient,
) -> None:
    route = respx.post(f"{API}/makerworld/import")
    answer = bambuddy_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123, "folder_id": 5}, headers=press()
    )
    assert answer.status_code == 422, answer.text
    assert "bambuddy_folder_id" in answer.json()["detail"]
    assert not route.called


@respx.mock
def test_an_import_bambuddy_refuses_names_the_scope(bambuddy_client: TestClient) -> None:
    respx.post(f"{API}/makerworld/import").mock(
        return_value=Response(403, json={"detail": "API key lacks permission"})
    )
    answer = bambuddy_client.post(
        "/api/v1/makerworld/import", json={"model_id": 123}, headers=press()
    )
    assert answer.status_code == 409, answer.text
    assert answer.json()["type"] == SCOPE_PROBLEM
    assert "Manage Library" in answer.json()["detail"]
