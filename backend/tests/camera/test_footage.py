"""The recorders' footage deletes and listings (#7333, `camera/footage.py`): only what core
sealed for that activity, only segment keys under the prefix a day old or more, a key already
gone counts as deleted, and the answer is sealed to the request."""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from pydantic import SecretStr
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera import presign_seal
from scadbuddy.camera.footage import MIN_AGE_S, FootageActivities, segment_start
from scadbuddy.camera.footage_seal import (
    Operation,
    footage_key,
    open_request,
    open_response,
    seal_request,
    seal_response,
)
from scadbuddy.camera.presign_seal import SealRefusedError
from scadbuddy.camera.settings import RecorderSettings
from scadbuddy.camera.uploads import Uploader
from tests.camera.support import settings as recorder_settings
from tests.support.store import moto_s3

SECRET = "presign-secret-of-core-and-the-recorders-0001"
PRINTER = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
#: The recorder's clock in these tests.
NOW = datetime(2026, 12, 14, 12, 0, 0, tzinfo=UTC).timestamp()
OLD = f"rec/camera/{PRINTER}/2026/12/12/093001.250000.mp4"
OLDER = f"rec/camera/{PRINTER}/2026/12/11/080000.000000.mp4"
#: Started 23 hours before NOW: younger than a day.
YOUNG = f"rec/camera/{PRINTER}/2026/12/13/130000.000000.mp4"


def _ask(op: Operation, plain: dict[str, Any], secret: str = SECRET) -> dict[str, Any]:
    return {"v": 1, "sealed": seal_request(footage_key(secret), op, plain)}


def _delete(keys: list[str], issued_at: float = NOW) -> dict[str, Any]:
    return _ask("camera_delete", {"keys": keys, "issued_at": int(issued_at)})


def _activities(settings: RecorderSettings | None = None) -> FootageActivities:
    base = settings or recorder_settings()
    return FootageActivities(
        base.model_copy(update={"camera_presign_key": SecretStr(SECRET)}), clock=lambda: NOW
    )


def _answer(op: Operation, ask: dict[str, Any], answer: dict[str, Any]) -> dict[str, Any]:
    key = footage_key(SECRET)
    nonce, _ = open_request(key, op, ask["sealed"])
    return open_response(key, op, nonce, answer["sealed"])


@pytest.fixture
def moto() -> Iterator[RecorderSettings]:
    with moto_s3() as s3:
        yield recorder_settings(camera_s3_endpoint=s3.endpoint, camera_s3_bucket=s3.bucket)


async def _put(settings: RecorderSettings, *keys: str) -> Uploader:
    uploader = Uploader(settings)
    client = await uploader.client()
    for key in keys:
        await client.put_object(Bucket=settings.camera_s3_bucket, Key=key, Body=b"seg")
    return uploader


async def _held(uploader: Uploader, settings: RecorderSettings) -> list[str]:
    client = await uploader.client()
    page = await client.list_objects_v2(Bucket=settings.camera_s3_bucket)
    return sorted(item["Key"] for item in page.get("Contents", []))


def test_a_segment_key_names_its_start() -> None:
    assert segment_start(OLD.removeprefix("rec/")) == datetime(
        2026, 12, 12, 9, 30, 1, 250000, tzinfo=UTC
    )
    assert segment_start("camera/not-a-printer/2026/12/12/093001.250000.mp4") is None
    assert segment_start(f"camera/{PRINTER}/2026/13/12/093001.250000.mp4") is None


async def test_a_delete_removes_the_objects_and_a_missing_one_is_deleted_too(
    moto: RecorderSettings,
) -> None:
    uploader = await _put(moto, OLD, YOUNG)
    activities = FootageActivities(
        moto.model_copy(update={"camera_presign_key": SecretStr(SECRET)}),
        uploader,
        clock=lambda: NOW,
    )
    ask = _delete([OLD, OLDER])
    answer = await ActivityEnvironment().run(activities.delete, ask)
    assert set(answer) == {"v", "sealed"}
    assert _answer("camera_delete", ask, answer) == {"deleted": [OLD, OLDER], "errors": []}
    assert await _held(uploader, moto) == [YOUNG]
    await uploader.aclose()


async def test_a_listing_answers_the_segments_a_page_at_a_time(moto: RecorderSettings) -> None:
    uploader = await _put(moto, OLDER, OLD, YOUNG, "rec/camera/notes.txt", "rec/other/x.mp4")
    activities = FootageActivities(
        moto.model_copy(update={"camera_presign_key": SecretStr(SECRET)}),
        uploader,
        clock=lambda: NOW,
    )
    first = _ask("camera_list", {"after": "", "max_keys": 2, "issued_at": int(NOW)})
    page = _answer("camera_list", first, await ActivityEnvironment().run(activities.list, first))
    assert [o["key"] for o in page["objects"]] == [OLDER, OLD]
    assert page["objects"][0]["bytes"] == 3
    assert datetime.fromisoformat(page["objects"][0]["modified"]).tzinfo is not None
    assert page["next"] == OLD
    after = {"after": page["next"], "max_keys": 2, "issued_at": int(NOW)}
    second = _ask("camera_list", after)
    rest = _answer("camera_list", second, await ActivityEnvironment().run(activities.list, second))
    assert [o["key"] for o in rest["objects"]] == [YOUNG]
    assert rest["skipped"] == 1
    assert rest["next"] is None
    await uploader.aclose()


@pytest.mark.parametrize(
    ("ask", "why"),
    [
        (_ask("camera_delete", {"keys": [OLD], "issued_at": int(NOW)}, "x" * 40), "sealed"),
        (_ask("camera_list", {"keys": [OLD], "issued_at": int(NOW)}), "sealed"),
        (
            {
                "v": 1,
                "sealed": presign_seal.seal_request(
                    presign_seal.seal_key(SECRET),
                    {"keys": [OLD], "expires_s": 60, "issued_at": int(NOW)},
                ),
            },
            "sealed",
        ),
        ({"v": 1, "sealed": "bm90IHNlYWxlZA=="}, "sealed"),
        ({"keys": [OLD], "issued_at": int(NOW)}, "sealed"),
        (_delete([OLD], NOW - 301), "too old"),
        (_delete([OLD], NOW + 301), "too old"),
        (_delete([YOUNG]), "younger than a day"),
        (_delete([OLD.removeprefix("rec/")]), "not one of"),
        (_delete(["rec/models/x.3mf"]), "not one of"),
        (_delete([f"rec/camera/{PRINTER}/../../models/a.mp4"]), "not one of"),
        (_delete([OLD.replace(PRINTER, "not-a-printer")]), "not one of"),
        (_delete([OLD.removesuffix(".mp4") + ".m3u8"]), "not one of"),
        (_delete([]), "not a delete request"),
        (_delete([OLD] * 1001), "not a delete request"),
    ],
)
async def test_a_delete_refuses_what_core_did_not_seal_for_it(
    ask: dict[str, Any], why: str
) -> None:
    """Another key, the listing's seal, `camera_presign`'s seal, no seal, an old request, a
    key outside the prefix or younger than a day: refused before the bucket is touched."""
    with pytest.raises(ApplicationError, match=why) as refused:
        await ActivityEnvironment().run(_activities().delete, ask)
    assert refused.value.type == "invalid_input"
    assert refused.value.non_retryable


async def test_a_delete_request_never_opens_as_a_listing() -> None:
    with pytest.raises(ApplicationError, match="sealed"):
        await ActivityEnvironment().run(_activities().list, _delete([OLD]))


async def test_a_listing_starts_only_in_the_camera_folder() -> None:
    ask = _ask("camera_list", {"after": "rec/models/a", "max_keys": 10, "issued_at": int(NOW)})
    with pytest.raises(ApplicationError, match="outside the camera folder"):
        await ActivityEnvironment().run(_activities().list, ask)


async def test_a_recorder_with_no_presign_key_deletes_nothing() -> None:
    with pytest.raises(ApplicationError, match="no presign key"):
        await ActivityEnvironment().run(
            FootageActivities(recorder_settings(), clock=lambda: NOW).delete, _delete([OLD])
        )


def test_the_youngest_deletable_segment_is_a_day_old() -> None:
    assert MIN_AGE_S == 86400


VECTORS = Path(__file__).parents[1] / "fixtures" / "camera-footage-seal-vectors.json"


def _vectors() -> dict[str, Any]:
    key = footage_key(SECRET)
    request_nonce = bytes(range(12))
    request = {"keys": [OLD, "é \u2028"], "issued_at": 1765704605}
    response = {"deleted": [OLD], "errors": [{"key": "é", "code": "ClientError AccessDenied"}]}
    return {
        "secret": SECRET,
        "key_hex": key.hex(),
        "op": "camera_delete",
        "request": request,
        "request_nonce_hex": request_nonce.hex(),
        "sealed_request": seal_request(key, "camera_delete", request, request_nonce),
        "response": response,
        "sealed_response": seal_response(
            key, "camera_delete", request_nonce, response, bytes(range(12, 24))
        ),
    }


def test_the_seal_vectors_are_what_python_writes() -> None:
    """Go's `camerafootage/seal.go` reads these (`seal_test.go`), so both sides open each
    other's values. `UPDATE_CAMERA_FOOTAGE_SEAL_VECTORS=1` writes the file again."""
    want = _vectors()
    if os.environ.get("UPDATE_CAMERA_FOOTAGE_SEAL_VECTORS"):
        VECTORS.write_text(json.dumps(want, indent=2, ensure_ascii=False) + "\n")
    assert json.loads(VECTORS.read_text()) == want
    key = bytes.fromhex(want["key_hex"])
    assert open_request(key, "camera_delete", want["sealed_request"])[1] == want["request"]
    with pytest.raises(SealRefusedError):
        open_request(key, "camera_list", want["sealed_request"])
    assert (
        open_response(key, "camera_delete", bytes(range(12)), want["sealed_response"])
        == want["response"]
    )
    with pytest.raises(SealRefusedError):
        open_response(key, "camera_delete", bytes(12), want["sealed_response"])
