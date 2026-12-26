"""#11567 — a LAN-only printer's print is linked to what an archive can be imported onto: a
model, a new model made from its kept 3MF, or a file of ScadBuddy's own library."""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Iterator
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from scadbuddy.api.print_imports import NO_KEPT_FILE
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.print_library.store import NativeFile
from scadbuddy.print_watch.component import AUTO_IMPORTS
from scadbuddy.print_watch.lan import INBOX_FOLDER, NO_MATCH, LanCapture, keep
from scadbuddy.print_watch.lan_store import FILE_GONE, StoreLanRecorder
from scadbuddy.workflows.lan_auto_import import LanJob
from tests.api.test_library_native import _native, _native_settings, _three_mf, _upload
from tests.api.test_mesh_models import painted_3mf
from tests.api.test_print_history import state
from tests.api.test_print_watch_lan_routes import a_printer, activity, dismiss, lan, record

pytestmark = pytest.mark.requires_postgres

#: The job's name, as a slicer names a sized copy of the library's file.
JOB = "king_fisher_Size Large - 100mm"
MISSING = 1_999_999_999


@pytest.fixture
def api(settings: Settings, s3: S3Settings) -> Iterator[TestClient]:
    """An app on `library_backend=native` over moto's S3."""
    with TestClient(create_app(_native_settings(settings, s3))) as client:
        yield client


def library_file(client: TestClient, tmp_path: Path, name: str = "king_fisher.3mf") -> NativeFile:
    return _upload(client, _three_mf(tmp_path / name))


def kept(client: TestClient, name: str, data: bytes) -> int:
    """The watcher's own copy of a printed file, in its folder of the library."""
    digest = hashlib.sha256(data).hexdigest()
    assert client.portal is not None
    file_id: int = client.portal.call(partial(keep, _native(client), name, data, digest))
    return file_id


def kept_record(client: TestClient, data: bytes = b"sliced", suffix: str = ".gcode.3mf") -> int:
    name = f"{JOB}{suffix}"
    return record(
        client,
        a_printer(client),
        JOB,
        filename=name,
        library_file_id=kept(client, name, data),
        size=len(data),
    )


def sources(client: TestClient, record_id: int) -> dict[str, Any]:
    response = client.get(f"/api/v1/print-imports/auto/lan/{record_id}/sources")
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def link(client: TestClient, record_id: int, headers: Any = None, **target: Any) -> httpx.Response:
    response: httpx.Response = client.post(
        f"/api/v1/print-imports/auto/lan/{record_id}/link", json=target, headers=headers
    )
    return response


def test_the_sources_name_the_kept_file_and_suggest_the_library_s_not_the_watcher_s(
    api: TestClient, tmp_path: Path
) -> None:
    file = library_file(api, tmp_path)
    library_file(api, tmp_path, "unrelated.3mf")
    record_id = kept_record(api)

    body = sources(api, record_id)

    # The watcher's copy has every word of the job's name, and is not offered.
    assert body["suggested_library_files"] == [
        {"id": file.id, "filename": "king_fisher.3mf", "folder_id": None}
    ]
    [source] = body["sources"]
    assert (source["kind"], source["name"], source["available"], source["sliced"]) == (
        "library",
        f"{JOB}.gcode.3mf",
        True,
        True,
    )
    assert source["preselected"] is True
    assert "sliced file" in body["new_model_refusal"]
    assert (body["record"]["id"], body["record"]["state"]) == (record_id, "inbox")
    missing = api.get("/api/v1/print-imports/auto/lan/999999/sources")
    assert missing.status_code == 404


def test_the_sources_of_a_print_with_no_kept_file_say_why(api: TestClient) -> None:
    why = "no source had the 3MF (printer: not allowed in Settings)"
    record_id = record(
        api, a_printer(api), JOB, source=None, library_file_id=None, filename=None, reason=why
    )

    body = sources(api, record_id)

    [source] = body["sources"]
    assert (source["kind"], source["available"], source["reason"]) == ("printer", False, why)
    assert "kept none" in body["new_model_refusal"]


def test_a_print_with_no_kept_file_is_linked_to_a_library_file(
    api: TestClient, tmp_path: Path
) -> None:
    """#11637: only a new model is made from the print's own file."""
    file = library_file(api, tmp_path)
    record_id = record(
        api,
        a_printer(api),
        JOB,
        source=None,
        library_file_id=None,
        filename=None,
        reason="no source had the 3MF (printer: not allowed in Settings)",
    )
    assert [f["id"] for f in sources(api, record_id)["suggested_library_files"]] == [file.id]
    made = link(api, record_id, {"Idempotency-Key": "k-none"}, new_model={"name": "Bird"})
    assert made.status_code == 409, made.text
    assert "kept none" in made.json()["detail"]
    assert [row["state"] for row in lan(api)] == ["inbox"]

    linked = link(api, record_id, library_file_id=file.id)

    assert linked.status_code == 200, linked.text
    body = linked.json()
    assert (body["state"], body["linked_library_file_id"], body["library_file_id"]) == (
        "linked",
        file.id,
        None,
    )
    assert activity(api, record_id)["subject"] == f"library:{file.id}"
    # Its file trashed, the print is back in the inbox and can be linked again; the source
    # does not give the target's end as why no file was kept.
    assert api.portal is not None
    api.portal.call(_native(api).trash, [file.id])
    [row] = lan(api, state="inbox")
    assert (row["id"], row["reason"]) == (record_id, FILE_GONE)
    [source] = sources(api, record_id)["sources"]
    assert (source["available"], source["reason"]) == (False, NO_KEPT_FILE)
    # The print's own file is not asked for, but the target still has to stand.
    refused = link(api, record_id, library_file_id=file.id)
    assert refused.status_code == 404, refused.text
    assert refused.json()["type"].endswith("/print-imports/library-file-gone")
    assert refused.json()["replacement"] is None
    # Its bytes added again, the refusal names the live file.
    live = _upload(api, tmp_path / "king_fisher.3mf")
    replaced = link(api, record_id, library_file_id=file.id)
    assert replaced.status_code == 404, replaced.text
    assert replaced.json()["type"].endswith("/print-imports/library-file-gone")
    assert replaced.json()["replacement"]["id"] == live.id
    assert [r["state"] for r in lan(api)] == ["inbox"]
    other = library_file(api, tmp_path, "other.3mf")
    assert link(api, record_id, library_file_id=other.id).status_code == 200


def test_a_link_puts_the_print_on_the_library_file(api: TestClient, tmp_path: Path) -> None:
    file = library_file(api, tmp_path)
    other = library_file(api, tmp_path, "other.3mf")
    record_id = kept_record(api)
    watcher_copy = lan(api)[0]["library_file_id"]

    linked = link(api, record_id, library_file_id=file.id)

    assert linked.status_code == 200, linked.text
    body = linked.json()
    assert (body["state"], body["slug"], body["linked_library_file_id"], body["matched_by"]) == (
        "linked",
        None,
        file.id,
        "import",
    )
    # The file the watcher kept stays the record's own.
    assert body["library_file_id"] == watcher_copy != file.id
    assert lan(api, state="inbox") == []
    assert [row["id"] for row in lan(api, linked_library_file_id=file.id)] == [record_id]
    assert lan(api, linked_library_file_id=other.id) == []
    row = activity(api, record_id)
    assert row["subject"] == f"library:{file.id}"
    assert row["title"] == f"Imported print {JOB} onto library file {file.id}"
    assert row["facets"]["matched_by"] == "import"
    # The same link again gives the same answer; another target, or a dismiss, is refused.
    again = link(api, record_id, library_file_id=file.id)
    assert (again.status_code, again.json()) == (200, body)
    for refused in (link(api, record_id, library_file_id=other.id), dismiss(api, record_id)):
        assert refused.status_code == 409, refused.text
        assert refused.json()["library_file_id"] == file.id
        assert f"a print of library file {file.id}" in refused.json()["detail"]


def test_a_deleted_library_file_puts_the_print_back_in_the_inbox_and_a_restore_undoes_it(
    api: TestClient, tmp_path: Path
) -> None:
    file = library_file(api, tmp_path)
    record_id = kept_record(api)
    assert link(api, record_id, library_file_id=file.id).status_code == 200
    native = _native(api)
    assert api.portal is not None

    api.portal.call(native.trash, [file.id])
    [row] = lan(api, state="inbox")
    assert (row["id"], row["linked_library_file_id"], row["matched_by"], row["reason"]) == (
        record_id,
        None,
        None,
        FILE_GONE,
    )
    assert lan(api, linked_library_file_id=file.id) == []
    shown = sources(api, record_id)["record"]
    assert (shown["state"], shown["reason"]) == ("inbox", FILE_GONE)
    # A link onto the deleted file is refused; the restore links the print again.
    assert link(api, record_id, library_file_id=file.id).status_code == 404
    api.portal.call(native.restore, [file.id])
    assert [row["id"] for row in lan(api, linked_library_file_id=file.id)] == [record_id]

    api.portal.call(native.trash, [file.id])
    assert api.portal.call(native.purge, file.id, datetime(2999, 1, 1, tzinfo=UTC))
    assert [row["reason"] for row in lan(api, state="inbox")] == [FILE_GONE]
    # It can be linked again elsewhere, or dismissed, and then names no file.
    other = library_file(api, tmp_path, "king_fisher_v2.3mf")
    relinked = link(api, record_id, library_file_id=other.id)
    assert relinked.status_code == 200, relinked.text
    api.portal.call(native.trash, [other.id])
    dismissed = dismiss(api, record_id)
    assert dismissed.status_code == 200, dismissed.text
    assert (dismissed.json()["state"], dismissed.json()["linked_library_file_id"]) == (
        "dismissed",
        None,
    )


def test_a_library_target_is_refused_as_import_print_refuses_it(
    api: TestClient, tmp_path: Path
) -> None:
    path = _three_mf(tmp_path / "king_fisher.3mf")
    old = _upload(api, path)
    record_id = kept_record(api)
    assert api.portal is not None
    api.portal.call(_native(api).trash, [old.id])
    live = _upload(api, path)
    with path.open("rb") as data:
        copy = api.portal.call(
            partial(_native(api).upload, path.name, data, None, print_subject="output:abc")
        )

    replaced = link(api, record_id, library_file_id=old.id)
    assert replaced.status_code == 404
    assert replaced.json()["type"].endswith("/print-imports/library-file-gone")
    assert replaced.json()["replacement"]["id"] == live.id
    assert link(api, record_id, library_file_id=MISSING).status_code == 404
    assert link(api, record_id, library_file_id=copy.id).status_code == 422
    # Exactly one target, and a file of ScadBuddy's own library.
    assert link(api, record_id).status_code == 422
    assert link(api, record_id, slug="demo", library_file_id=live.id).status_code == 422
    assert link(api, record_id, library_file_id=7).status_code == 422
    assert link(api, 999_999, library_file_id=live.id).status_code == 404
    assert [row["state"] for row in lan(api)] == ["inbox"]


def test_a_file_trashed_after_the_route_s_check_is_not_linked(
    api: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    file = library_file(api, tmp_path)
    record_id = kept_record(api)
    assert api.portal is not None
    api.portal.call(_native(api).trash, [file.id])

    async def stands(library: object, file_id: int) -> None:
        return None

    monkeypatch.setattr("scadbuddy.api.print_imports._require_native_file", stands)
    refused = link(api, record_id, library_file_id=file.id)
    assert refused.status_code == 404, refused.text
    assert lan(api, state="linked") == []


def test_a_library_link_names_no_model_for_a_later_print_of_the_same_file(
    api: TestClient, tmp_path: Path
) -> None:
    """The watcher matches a print by the models earlier imports of its file named; a link
    to a library file names none, so the later print goes to Unsorted imports."""
    file = library_file(api, tmp_path)
    printer = a_printer(api)
    record_id = record(api, printer, JOB, sha256="ab" * 32)
    assert link(api, record_id, library_file_id=file.id).status_code == 200

    store = state(api).components.get(AUTO_IMPORTS).lan
    assert asyncio.run(store.slugs_by_hash("ab" * 32)) == set()
    again = LanCapture(
        job=LanJob(
            printer_id=printer, subtask_name=JOB, started_at=datetime(2026, 11, 12, tzinfo=UTC)
        ),
        source="printer",
        filename=f"{JOB}.gcode.3mf",
        sha256="ab" * 32,
    )
    reprint = asyncio.run(StoreLanRecorder(store, list, lambda slug: True).record(again))
    assert (reprint.state, reprint.linked_library_file_id, reprint.reason) == (
        "inbox",
        None,
        NO_MATCH,
    )


@pytest.mark.requires_git
def test_a_new_model_is_made_from_the_kept_file(api: TestClient, tmp_path: Path) -> None:
    record_id = kept_record(api, painted_3mf(), suffix=".3mf")
    assert sources(api, record_id)["new_model_refusal"] is None
    key = {"Idempotency-Key": "lan-new-model-1"}

    assert link(api, record_id, new_model={"name": "King Fisher"}).status_code == 428
    made = link(api, record_id, key, new_model={"name": "King Fisher"})

    assert made.status_code == 200, made.text
    assert (made.json()["state"], made.json()["slug"]) == ("linked", "king-fisher")
    assert api.get("/api/v1/models/king-fisher/scene").status_code == 200
    again = link(api, record_id, key, new_model={"name": "King Fisher"})
    assert (again.status_code, again.json()) == (200, made.json())
    # A second model is refused before it is made.
    other = link(api, record_id, {"Idempotency-Key": "k2"}, new_model={"name": "Other"})
    assert other.status_code == 409, other.text
    assert api.get("/api/v1/models/other").status_code == 404


def test_a_new_model_is_refused_for_a_sliced_or_a_deleted_kept_file(api: TestClient) -> None:
    sliced = kept_record(api)
    new = {"name": "King Fisher"}
    refused = link(api, sliced, {"Idempotency-Key": "k1"}, new_model=new)
    assert refused.status_code == 422, refused.text
    assert "sliced file" in refused.json()["detail"]
    assert link(api, 999_999, {"Idempotency-Key": "k1"}, new_model=new).status_code == 404

    data = b"unsliced"
    file_id = kept(api, "vase.3mf", data)
    printer = lan(api)[0]["printer_id"]
    deleted = record(api, printer, "vase", filename="vase.3mf", library_file_id=file_id)
    assert api.portal is not None
    api.portal.call(_native(api).trash, [file_id])
    gone = link(api, deleted, {"Idempotency-Key": "k2"}, new_model=new)
    assert gone.status_code == 409, gone.text
    assert "was deleted from ScadBuddy's library" in gone.json()["detail"]
    assert api.get("/api/v1/models/king-fisher").status_code == 404


@pytest.mark.requires_git
def test_a_resend_links_the_model_its_first_send_made(
    api: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first send made the model and lost its link: the resend links that model, and
    does not read the kept file again, which is gone by then."""
    record_id = kept_record(api, painted_3mf(), suffix=".3mf")
    kept_id = lan(api)[0]["library_file_id"]
    key = {"Idempotency-Key": "lan-resend-1"}
    store = state(api).components.get(AUTO_IMPORTS).lan

    async def lost(*args: Any) -> None:
        raise RuntimeError("the answer was lost")

    with monkeypatch.context() as patched:
        patched.setattr(store, "link", lost)
        with pytest.raises(RuntimeError, match="the answer was lost"):
            link(api, record_id, key, new_model={"name": "King Fisher"})
    assert api.get("/api/v1/models/king-fisher").status_code == 200
    assert lan(api, state="linked") == []
    assert api.portal is not None
    api.portal.call(_native(api).trash, [kept_id])

    linked = link(api, record_id, key, new_model={"name": "King Fisher"})

    assert linked.status_code == 200, linked.text
    assert (linked.json()["state"], linked.json()["slug"]) == ("linked", "king-fisher")


def test_a_kept_file_trashed_after_the_route_s_check_is_named(
    api: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    record_id = kept_record(api, suffix=".3mf")
    assert api.portal is not None
    api.portal.call(_native(api).trash, [lan(api)[0]["library_file_id"]])

    async def none(library: object, record: object) -> None:
        return None

    monkeypatch.setattr("scadbuddy.api.print_imports._new_model_refusal", none)
    gone = link(api, record_id, {"Idempotency-Key": "k1"}, new_model={"name": "King Fisher"})
    assert gone.status_code == 409, gone.text
    assert "was deleted from ScadBuddy's library" in gone.json()["detail"]


def test_a_kept_file_in_a_subfolder_is_not_suggested(api: TestClient) -> None:
    record_id = kept_record(api)
    native = _native(api)
    assert api.portal is not None
    inbox = api.portal.call(native.template_folder, INBOX_FOLDER)
    inside = api.portal.call(native.create_folder, "November", inbox.id)
    deeper = api.portal.call(native.create_folder, "Birds", inside.id)
    kept_id = lan(api)[0]["library_file_id"]
    api.portal.call(partial(native.update_file, kept_id, folder_id=deeper.id))
    assert sources(api, record_id)["suggested_library_files"] == []
    # Filed elsewhere, it is a library file like any other.
    api.portal.call(partial(native.update_file, kept_id, folder_id=None))
    assert [f["id"] for f in sources(api, record_id)["suggested_library_files"]] == [kept_id]
