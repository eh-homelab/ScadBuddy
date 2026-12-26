"""A print video's download (#10490, spec 2026-11-23 §6.4): `camera_export` remuxes the
recording's segments into one MP4 with ffmpeg (``-c copy``), keeps it in the camera bucket and
answers a sealed, presigned GET of it."""

from __future__ import annotations

import json
import os
import shutil
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import SecretStr
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera import export
from scadbuddy.camera.activities import CameraActivities
from scadbuddy.camera.export import EXPORT_KEEP, URL_LIFE, exists, export_key, sweep_exports
from scadbuddy.camera.presign_seal import (
    EXPORT,
    open_request,
    open_response,
    seal_key,
    seal_request,
)
from scadbuddy.camera.settings import RecorderSettings
from scadbuddy.camera.uploads import Uploader
from tests.camera.support import settings as recorder_settings
from tests.support.store import moto_s3

PRESIGN_SECRET = "presign-secret-of-core-and-the-recorders-0001"
PRINTER = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
RECORDING = "0b5e2f4a-3c1d-4e6f-8a9b-1c2d3e4f5a6b"
EXPORT_ID = "ab" * 32
NAMES = ["2026/12/14/093001.250000", "2026/12/14/093003.250000"]
SEG = Path(__file__).parent / "fixtures" / "seg.mp4"
FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")

needs_ffmpeg = pytest.mark.skipif(
    (FFMPEG is None or FFPROBE is None) and not os.environ.get("SCADBUDDY_TEST_MEDIA_REQUIRED"),
    reason="ffmpeg and ffprobe are not on PATH",
)


@pytest.fixture
def moto() -> Iterator[RecorderSettings]:
    with moto_s3() as s3:
        yield recorder_settings(
            camera_s3_endpoint=s3.endpoint,
            camera_s3_bucket=s3.bucket,
            camera_presign_key=SecretStr(PRESIGN_SECRET),
        )


def _ask(**overrides: Any) -> dict[str, Any]:
    plain: dict[str, Any] = {
        "recording_id": RECORDING,
        "export_id": EXPORT_ID,
        "dir": f"rec/camera/{PRINTER}/",
        "names": NAMES,
        "filename": "H2C-2026-12-14-0930.mp4",
        "expires_s": 600,
        "issued_at": int(time.time()),
    } | overrides
    return {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain, purpose=EXPORT)}


def _answer(ask: dict[str, Any], answer: dict[str, Any]) -> dict[str, Any]:
    key = seal_key(PRESIGN_SECRET)
    nonce, _ = open_request(key, ask["sealed"], purpose=EXPORT)
    assert set(answer) == {"v", "sealed"} and "X-Amz" not in answer["sealed"]
    return open_response(key, nonce, answer["sealed"], purpose=EXPORT)


async def _put_segments(settings: RecorderSettings) -> None:
    uploader = Uploader(settings)
    try:
        client = await uploader.client()
        for name in NAMES:
            await client.put_object(
                Bucket=settings.camera_s3_bucket,
                Key=f"rec/camera/{PRINTER}/{name}.mp4",
                Body=SEG.read_bytes(),
            )
    finally:
        await uploader.aclose()


def _probe(path: Path) -> dict[str, Any]:
    assert FFPROBE is not None
    out = os.popen(
        f"{FFPROBE} -v error -show_entries format=duration:stream=codec_name -of json {path}"
    ).read()
    return dict(json.loads(out))


@needs_ffmpeg
async def test_the_export_remuxes_the_segments_into_one_mp4(
    moto: RecorderSettings, tmp_path: Path
) -> None:
    await _put_segments(moto)
    activities = CameraActivities(moto)
    try:
        ask = _ask()
        got = _answer(ask, await ActivityEnvironment().run(activities.export, ask))
    finally:
        await activities.aclose()
    assert got["built"] is True
    assert datetime.fromisoformat(got["expires_at"]) > datetime.now(UTC)
    async with httpx.AsyncClient() as http:
        response = await http.get(got["url"])
    assert response.status_code == 200, response.text
    assert response.headers["content-disposition"] == (
        'attachment; filename="H2C-2026-12-14-0930.mp4"'
    )
    out = tmp_path / "out.mp4"
    out.write_bytes(response.content)
    probed = _probe(out)
    assert [s["codec_name"] for s in probed["streams"]] == ["h264"]
    # Two 2 s segments, copied: about 4 s.
    assert 3.5 < float(probed["format"]["duration"]) < 4.5
    assert got["bytes"] == len(response.content)


async def test_an_export_that_exists_is_signed_and_not_built_again(
    moto: RecorderSettings,
) -> None:
    uploader = Uploader(moto)
    try:
        client = await uploader.client()
        await client.put_object(
            Bucket=moto.camera_s3_bucket,
            Key=export_key("rec", RECORDING, EXPORT_ID),
            Body=b"made before",
        )
    finally:
        await uploader.aclose()
    # No ffmpeg at all: a build would fail.
    activities = CameraActivities(moto, ffmpeg="/nonexistent/ffmpeg")
    try:
        ask = _ask()
        got = _answer(ask, await ActivityEnvironment().run(activities.export, ask))
    finally:
        await activities.aclose()
    assert got["built"] is False
    async with httpx.AsyncClient() as http:
        assert (await http.get(got["url"])).content == b"made before"


async def test_a_failed_build_leaves_no_export(moto: RecorderSettings) -> None:
    """A segment that is not in the bucket fails ffmpeg; nothing is kept under the key."""
    activities = CameraActivities(moto, ffmpeg=FFMPEG or "/nonexistent/ffmpeg")
    try:
        with pytest.raises(ApplicationError) as failed:
            await ActivityEnvironment().run(activities.export, _ask())
        client = await activities.client()
        listed = await client.list_objects_v2(Bucket=moto.camera_s3_bucket, Prefix="rec/camera-")
        uploads = await client.list_multipart_uploads(Bucket=moto.camera_s3_bucket)
    finally:
        await activities.aclose()
    assert failed.value.type == "export_failed"
    # No URL or key reaches the error.
    assert "X-Amz" not in str(failed.value) and PRINTER not in str(failed.value)
    assert listed.get("KeyCount", 0) == 0
    assert not uploads.get("Uploads")


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"dir": f"other/camera/{PRINTER}/"}, id="outside the prefix"),
        pytest.param({"dir": "rec/camera/../"}, id="not a printer's folder"),
        pytest.param({"names": ["2026/12/14/../../x"]}, id="not a segment"),
        pytest.param({"names": []}, id="no segments"),
        pytest.param({"export_id": "../x"}, id="not an export id"),
        pytest.param({"recording_id": "x/y"}, id="not a recording id"),
        pytest.param({"filename": 'a"b.mp4'}, id="a filename that is not safe"),
        pytest.param({"expires_s": 7 * 3600}, id="too long a life"),
        pytest.param({"issued_at": int(time.time()) - 3600}, id="too old"),
    ],
)
async def test_the_export_refuses_what_it_should_not_do(overrides: dict[str, Any]) -> None:
    settings = recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET))
    activities = CameraActivities(settings)
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(activities.export, _ask(**overrides))
    assert refused.value.type == "invalid_input" and refused.value.non_retryable


async def test_a_presign_request_is_no_export_request() -> None:
    settings = recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET))
    plain = {"keys": [], "expires_s": 600, "issued_at": int(time.time())}
    ask = {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain)}
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(CameraActivities(settings).export, ask)
    assert refused.value.type == "invalid_input"


async def test_the_sweep_deletes_exports_past_their_day_and_nothing_else(
    moto: RecorderSettings,
) -> None:
    uploader = Uploader(moto)
    try:
        client = await uploader.client()
        old = export_key("rec", RECORDING, "cd" * 32)
        new = export_key("rec", RECORDING, EXPORT_ID)
        segment = f"rec/camera/{PRINTER}/{NAMES[0]}.mp4"
        for key in (old, new, segment):
            await client.put_object(Bucket=moto.camera_s3_bucket, Key=key, Body=b"x")
        # moto stamps each object now: a sweep now keeps them, one past EXPORT_KEEP and
        # URL_LIFE does not.
        kept = await sweep_exports(client, moto.camera_s3_bucket, "rec", datetime.now(UTC))
        later = datetime.now(UTC) + EXPORT_KEEP + URL_LIFE + timedelta(minutes=1)
        removed = await sweep_exports(client, moto.camera_s3_bucket, "rec", later)
        listed = await client.list_objects_v2(Bucket=moto.camera_s3_bucket)
    finally:
        await uploader.aclose()
    assert (kept, removed) == (0, 2)
    assert [o["Key"] for o in listed["Contents"]] == [segment]


async def test_the_sweep_reaches_old_files_past_a_page_of_young_ones(
    moto: RecorderSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The keys sort by name, so young ones can fill the listing's first page (#11903)."""
    monkeypatch.setattr(export, "SWEEP_MAX", 2)
    young = [export_key("rec", RECORDING, f"{n:064x}") for n in range(5)]
    old = [export_key("rec", RECORDING, f"f{n:063x}") for n in range(3)]
    uploader = Uploader(moto)
    try:
        client = await uploader.client()

        class Aged:
            """The bucket, which stamps each file at its put, with the ``old`` ones past their
            time."""

            def __getattr__(self, name: str) -> Any:
                return getattr(client, name)

            async def list_objects_v2(self, **kwargs: Any) -> Any:
                listed = await client.list_objects_v2(**kwargs)
                for found in listed.get("Contents", []):
                    if found["Key"] in old:
                        found["LastModified"] -= EXPORT_KEEP + URL_LIFE + timedelta(minutes=1)
                return listed

        for key in (*young, *old):
            await client.put_object(Bucket=moto.camera_s3_bucket, Key=key, Body=b"x")
        aged: Any = Aged()
        # At most SWEEP_MAX go in one sweep; the next takes the rest.
        removed = [
            await sweep_exports(aged, moto.camera_s3_bucket, "rec", datetime.now(UTC))
            for _ in range(3)
        ]
        listed = await client.list_objects_v2(Bucket=moto.camera_s3_bucket)
    finally:
        await uploader.aclose()
    assert removed == [2, 1, 0]
    assert [o["Key"] for o in listed["Contents"]] == young


async def test_a_sweep_lists_a_folder_with_nothing_old_only_so_far(
    moto: RecorderSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11967: a person's still or timelapse waits for the sweep before it."""
    monkeypatch.setattr(export, "SWEEP_MAX", 1)
    monkeypatch.setattr(export, "SWEEP_PAGES", 2)
    uploader = Uploader(moto)
    try:
        client = await uploader.client()
        for n in range(4):
            key = export_key("rec", RECORDING, f"{n:064x}")
            await client.put_object(Bucket=moto.camera_s3_bucket, Key=key, Body=b"x")
        pages: list[int] = []

        class Counted:
            def __getattr__(self, name: str) -> Any:
                return getattr(client, name)

            async def list_objects_v2(self, **kwargs: Any) -> Any:
                listed = await client.list_objects_v2(**kwargs)
                pages.append(len(listed.get("Contents", [])))
                return listed

        counted: Any = Counted()
        removed = await sweep_exports(counted, moto.camera_s3_bucket, "rec", datetime.now(UTC))
    finally:
        await uploader.aclose()
    assert (removed, pages) == (0, [1, 1])


async def test_an_export_past_its_day_is_kept_while_a_url_may_name_it(
    moto: RecorderSettings,
) -> None:
    """An export past `EXPORT_KEEP` is built again, never signed, and the sweep keeps it
    `URL_LIFE` more, so a URL signed before its day ended still reads it."""
    uploader = Uploader(moto)
    try:
        client = await uploader.client()
        key = export_key("rec", RECORDING, EXPORT_ID)
        await client.put_object(Bucket=moto.camera_s3_bucket, Key=key, Body=b"x")
        now = datetime.now(UTC)
        late = now + EXPORT_KEEP + URL_LIFE - timedelta(minutes=1)
        fresh = await exists(client, moto.camera_s3_bucket, key, now)
        stale = await exists(
            client, moto.camera_s3_bucket, key, now + EXPORT_KEEP + timedelta(minutes=1)
        )
        removed = await sweep_exports(client, moto.camera_s3_bucket, "rec", late)
        listed = await client.list_objects_v2(Bucket=moto.camera_s3_bucket)
    finally:
        await uploader.aclose()
    assert (fresh, stale, removed) == (1, None, 0)
    assert [o["Key"] for o in listed["Contents"]] == [key]
