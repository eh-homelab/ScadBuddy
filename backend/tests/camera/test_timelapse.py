"""A print's timelapse (#7331, spec 2026-11-23 §6.5): `camera_timelapse` takes one frame per
layer change, the toolhead's park where the footage shows one, and encodes them as an MP4.

The footage here is made: a still scene with a growing print, and a toolhead that moves all
the time except for 0.4 s at its park, 1.5 s after each layer change but the last."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pytest
from pydantic import SecretStr
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera.activities import CameraActivities
from scadbuddy.camera.presign_seal import (
    PRESIGN,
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
RECORDING = "0b5e2f4a-3c1d-4e6f-8a9b-1c2d3e4f5a6b"
TIMELAPSE_ID = "cd" * 32
FFMPEG = shutil.which("ffmpeg")

W, H, FPS = 160, 100, 30
SEGMENT_S = 4
LAYERS_S = (2.0, 6.0, 10.0, 14.0, 18.0)
PARK_AFTER_S = 1.5
PARK_FOR_S = 0.4
#: The toolhead's park: the top left corner, which its path never reaches.
PARK = (4, 4)
HEAD = 12
START = datetime(2026, 12, 14, 9, 30, 0, tzinfo=UTC)

needs_ffmpeg = pytest.mark.skipif(
    FFMPEG is None and not os.environ.get("SCADBUDDY_TEST_MEDIA_REQUIRED"),
    reason="ffmpeg is not on PATH",
)


def _parked(t: float) -> bool:
    return any(at + PARK_AFTER_S <= t < at + PARK_AFTER_S + PARK_FOR_S for at in LAYERS_S[:-1])


def _frame(n: int) -> np.ndarray:
    t = n / FPS
    img = np.full((H, W), 40, dtype=np.uint8)
    grown = sum(1 for at in LAYERS_S if at <= t)
    img[H - 10 - 3 * grown : H - 10, 60:100] = 140
    if _parked(t):
        x, y = PARK
    else:
        x = int(70 + 50 * np.sin(2 * np.pi * t / 2.3))
        y = int(50 + 25 * np.sin(2 * np.pi * t / 1.7))
    img[y : y + HEAD, x : x + HEAD] = 250
    return img


def _make_segments(folder: Path) -> list[Path]:
    assert FFMPEG is not None
    total = int((LAYERS_S[-1] + 4) * FPS)
    raw = b"".join(_frame(n).tobytes() for n in range(total))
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
            "-keyint_min",
            str(FPS),
            "-sc_threshold",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "segment",
            "-segment_time",
            str(SEGMENT_S),
            "-reset_timestamps",
            "1",
            "-segment_format",
            "mp4",
            "-segment_format_options",
            "movflags=frag_keyframe+empty_moov+default_base_moof",
            str(folder / "seg%03d.mp4"),
        ],
        input=raw,
        check=True,
    )
    return sorted(folder.glob("seg*.mp4"))


def _name(at: datetime) -> str:
    return at.strftime("%Y/%m/%d/%H%M%S.%f")


@pytest.fixture
def moto() -> Iterator[RecorderSettings]:
    with moto_s3() as s3:
        yield recorder_settings(
            camera_s3_endpoint=s3.endpoint,
            camera_s3_bucket=s3.bucket,
            camera_presign_key=SecretStr(PRESIGN_SECRET),
        )


def _ms(at: datetime) -> int:
    return int(at.timestamp() * 1000)


def _ask(segment_list: list[dict[str, Any]], **overrides: Any) -> dict[str, Any]:
    plain: dict[str, Any] = {
        "recording_id": RECORDING,
        "timelapse_id": TIMELAPSE_ID,
        "dir": f"rec/camera/{PRINTER}/",
        "segments": segment_list,
        "layers": [_ms(START + timedelta(seconds=at)) for at in LAYERS_S],
        "fps": 24,
        "filename": "H2C-timelapse.mp4",
        "expires_s": 600,
        "issued_at": int(time.time()),
    } | overrides
    return {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain, purpose=TIMELAPSE)}


def _answer(ask: dict[str, Any], answer: dict[str, Any]) -> dict[str, Any]:
    key = seal_key(PRESIGN_SECRET)
    nonce, _ = open_request(key, ask["sealed"], purpose=TIMELAPSE)
    assert set(answer) == {"v", "sealed"} and "X-Amz" not in answer["sealed"]
    return open_response(key, nonce, answer["sealed"], purpose=TIMELAPSE)


async def _upload(settings: RecorderSettings, files: list[Path]) -> list[dict[str, Any]]:
    segments = []
    uploader = Uploader(settings)
    try:
        client = await uploader.client()
        for i, path in enumerate(files):
            at = START + timedelta(seconds=i * SEGMENT_S)
            await client.put_object(
                Bucket=settings.camera_s3_bucket,
                Key=f"rec/camera/{PRINTER}/{_name(at)}.mp4",
                Body=path.read_bytes(),
            )
            segments.append(
                {"name": _name(at), "start_ms": _ms(at), "duration_ms": SEGMENT_S * 1000}
            )
    finally:
        await uploader.aclose()
    return segments


def _frames_of(path: Path) -> np.ndarray:
    assert FFMPEG is not None
    raw = subprocess.run(
        [FFMPEG, "-loglevel", "error", "-i", str(path), "-f", "rawvideo", "-pix_fmt", "gray", "-"],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, H, W)


@needs_ffmpeg
async def test_the_timelapse_takes_the_park_of_each_layer_change(
    moto: RecorderSettings, tmp_path: Path
) -> None:
    segments = await _upload(moto, _make_segments(tmp_path))
    activities = CameraActivities(moto)
    try:
        ask = _ask(segments)
        got = _answer(ask, await ActivityEnvironment().run(activities.timelapse, ask))
        again = _answer(ask, await ActivityEnvironment().run(activities.timelapse, ask))
    finally:
        await activities.aclose()
    assert (got["frames"], got["parked"]) == (len(LAYERS_S), len(LAYERS_S) - 1)
    assert got["built"] is True and again["built"] is False and again["sha256"] == got["sha256"]
    async with httpx.AsyncClient() as http:
        response = await http.get(got["url"])
    assert response.status_code == 200
    assert response.headers["content-disposition"] == 'attachment; filename="H2C-timelapse.mp4"'
    out = tmp_path / "timelapse.mp4"
    out.write_bytes(response.content)
    assert hashlib.sha256(response.content).hexdigest() == got["sha256"]
    assert got["bytes"] == len(response.content)
    frames = _frames_of(out)
    assert len(frames) == len(LAYERS_S)
    px, py = PARK
    park = frames[:, py + 2 : py + HEAD - 2, px + 2 : px + HEAD - 2].mean(axis=(1, 2))
    # The parked layers show the toolhead at its park; the last one, with no park, does not.
    assert all(level > 180 for level in park[:-1]), park
    assert park[-1] < 100, park


@needs_ffmpeg
async def test_a_layer_change_with_no_footage_after_it_has_no_frame(
    moto: RecorderSettings, tmp_path: Path
) -> None:
    segments = await _upload(moto, _make_segments(tmp_path))
    late = _ms(START + timedelta(hours=1))
    activities = CameraActivities(moto)
    try:
        ask = _ask(segments, layers=[_ms(START + timedelta(seconds=2)), late])
        got = _answer(ask, await ActivityEnvironment().run(activities.timelapse, ask))
    finally:
        await activities.aclose()
    assert got["frames"] == 1


async def test_a_timelapse_of_no_footage_fails(moto: RecorderSettings) -> None:
    activities = CameraActivities(moto, ffmpeg=FFMPEG or "/nonexistent/ffmpeg")
    try:
        segments = [{"name": _name(START), "start_ms": _ms(START), "duration_ms": 4000}]
        with pytest.raises(ApplicationError) as failed:
            await ActivityEnvironment().run(activities.timelapse, _ask(segments))
    finally:
        await activities.aclose()
    assert failed.value.type == "timelapse_failed"
    assert "X-Amz" not in str(failed.value) and PRINTER not in str(failed.value)


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"dir": f"other/camera/{PRINTER}/"}, id="outside the prefix"),
        pytest.param({"segments": []}, id="no segments"),
        pytest.param({"layers": []}, id="no layer changes"),
        pytest.param({"fps": 0}, id="no frame rate"),
        pytest.param({"timelapse_id": "../x"}, id="not a timelapse id"),
        pytest.param({"filename": "a/b.mp4"}, id="a filename that is not safe"),
        pytest.param({"issued_at": int(time.time()) - 3600}, id="too old"),
    ],
)
async def test_the_timelapse_refuses_what_it_should_not_do(overrides: dict[str, Any]) -> None:
    settings = recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET))
    segments = [{"name": _name(START), "start_ms": _ms(START), "duration_ms": 4000}]
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(
            CameraActivities(settings).timelapse, _ask(segments, **overrides)
        )
    assert refused.value.type == "invalid_input" and refused.value.non_retryable


async def test_another_activitys_request_is_no_timelapse_request() -> None:
    settings = recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET))
    plain = {"keys": [], "expires_s": 600, "issued_at": int(time.time())}
    ask = {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain, purpose=PRESIGN)}
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(CameraActivities(settings).timelapse, ask)
    assert refused.value.type == "invalid_input"
