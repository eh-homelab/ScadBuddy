"""A printer's camera still (#9925): `camera_still` makes the first frame of one segment a
JPEG in the bucket, once per `still_id`, and answers a GET of it, sealed for core."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pytest
from pydantic import SecretStr
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera import still
from scadbuddy.camera.activities import CameraActivities
from scadbuddy.camera.presign_seal import (
    STILL,
    TIMELAPSE,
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
NAME = "2026/12/14/093000.000000"
STILL_ID = "ab" * 32
FFMPEG = shutil.which("ffmpeg")
W, H, FPS = 160, 100, 30

needs_ffmpeg = pytest.mark.skipif(
    FFMPEG is None and not os.environ.get("SCADBUDDY_TEST_MEDIA_REQUIRED"),
    reason="ffmpeg is not on PATH",
)


@pytest.fixture
def moto() -> Iterator[RecorderSettings]:
    with moto_s3() as s3:
        yield recorder_settings(
            camera_s3_endpoint=s3.endpoint,
            camera_s3_bucket=s3.bucket,
            camera_presign_key=SecretStr(PRESIGN_SECRET),
        )


def _segment(folder: Path) -> bytes:
    """Two seconds of video as MediaMTX writes it (fragmented MP4): its first frame white,
    every later one black."""
    assert FFMPEG is not None
    frames = [np.full((H, W), 255 if n == 0 else 0, dtype=np.uint8) for n in range(2 * FPS)]
    out = folder / "seg.mp4"
    subprocess.run(
        [
            FFMPEG,
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-s",
            f"{W}x{H}",
            "-r",
            str(FPS),
            "-i",
            "-",
            "-c:v",
            "libx264",
            "-g",
            str(FPS),
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            str(out),
        ],
        input=b"".join(f.tobytes() for f in frames),
        check=True,
    )
    return out.read_bytes()


def _ask(**overrides: Any) -> dict[str, Any]:
    plain: dict[str, Any] = {
        "still_id": STILL_ID,
        "dir": f"rec/camera/{PRINTER}/",
        "name": NAME,
        "expires_s": 300,
        "issued_at": int(time.time()),
    } | overrides
    return {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain, purpose=STILL)}


def _answer(ask: dict[str, Any], answer: dict[str, Any]) -> dict[str, Any]:
    key = seal_key(PRESIGN_SECRET)
    nonce, _ = open_request(key, ask["sealed"], purpose=STILL)
    assert set(answer) == {"v", "sealed"} and "X-Amz" not in answer["sealed"]
    return open_response(key, nonce, answer["sealed"], purpose=STILL)


async def _upload(settings: RecorderSettings, body: bytes) -> None:
    uploader = Uploader(settings)
    try:
        client = await uploader.client()
        await client.put_object(
            Bucket=settings.camera_s3_bucket, Key=f"rec/camera/{PRINTER}/{NAME}.mp4", Body=body
        )
    finally:
        await uploader.aclose()


def _grey(jpeg: bytes) -> np.ndarray:
    assert FFMPEG is not None
    raw = subprocess.run(
        [FFMPEG, "-loglevel", "error", "-i", "-", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
        input=jpeg,
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(H, W)


@needs_ffmpeg
async def test_the_still_is_the_segments_first_frame_made_once(
    moto: RecorderSettings, tmp_path: Path
) -> None:
    await _upload(moto, _segment(tmp_path))
    activities = CameraActivities(moto)
    try:
        ask = _ask()
        got = _answer(ask, await ActivityEnvironment().run(activities.still, ask))
        again = _answer(ask, await ActivityEnvironment().run(activities.still, ask))
    finally:
        await activities.aclose()
    assert got["built"] is True and again["built"] is False
    assert again["sha256"] == got["sha256"] and again["bytes"] == got["bytes"]
    async with httpx.AsyncClient() as http:
        response = await http.get(got["url"])
    assert response.status_code == 200
    jpeg = response.content
    assert jpeg.startswith(still.JPEG_START)
    assert hashlib.sha256(jpeg).hexdigest() == got["sha256"] and len(jpeg) == got["bytes"]
    # The first frame, not a later one: white, where every later frame is black.
    assert _grey(jpeg).mean() > 200


async def test_a_still_of_no_footage_fails(moto: RecorderSettings) -> None:
    activities = CameraActivities(moto, ffmpeg=FFMPEG or "/nonexistent/ffmpeg")
    try:
        with pytest.raises(ApplicationError) as failed:
            await ActivityEnvironment().run(activities.still, _ask())
    finally:
        await activities.aclose()
    assert failed.value.type == "still_failed"
    assert "X-Amz" not in str(failed.value) and PRINTER not in str(failed.value)


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"dir": f"other/camera/{PRINTER}/"}, id="outside the prefix"),
        pytest.param({"name": "../../x"}, id="not a segment's name"),
        pytest.param({"still_id": "../x"}, id="not a still id"),
        pytest.param({"issued_at": int(time.time()) - 3600}, id="too old"),
    ],
)
async def test_the_still_refuses_what_it_should_not_do(overrides: dict[str, Any]) -> None:
    settings = recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET))
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(CameraActivities(settings).still, _ask(**overrides))
    assert refused.value.type == "invalid_input" and refused.value.non_retryable


async def test_another_activitys_request_is_no_still_request() -> None:
    settings = recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET))
    plain: dict[str, Any] = {"still_id": STILL_ID, "dir": f"rec/camera/{PRINTER}/", "name": NAME}
    plain |= {"expires_s": 300, "issued_at": int(time.time())}
    ask = {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain, purpose=TIMELAPSE)}
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(CameraActivities(settings).still, ask)
    assert refused.value.type == "invalid_input"


def test_the_still_runs_ffmpeg_on_one_thread_and_writes_one_frame() -> None:
    argv = still.still_argv("ffmpeg", "https://bucket/seg.mp4")
    assert argv[argv.index("-threads") + 1] == "1"
    assert argv[argv.index("-frames:v") + 1] == "1"
    assert argv[-1] == "pipe:1"


def test_the_still_key_is_under_the_prefix() -> None:
    assert still.still_key("/rec/", STILL_ID) == f"rec/camera-stills/{STILL_ID}.jpg"
    assert still.still_key("", STILL_ID) == f"camera-stills/{STILL_ID}.jpg"
