"""A print's timelapse (#7331, spec 2026-11-23 §6.5): `camera_timelapse` takes one frame per
layer change, the toolhead's park where the footage shows one, and encodes them as an MP4.

The footage here is made: a still scene with a growing print, and a toolhead that moves all
the time except for 0.4 s at its park, 1.5 s after each layer change but the last."""

from __future__ import annotations

import asyncio
import hashlib
import itertools
import os
import shutil
import subprocess
import tempfile
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
import pytest
from pydantic import SecretStr
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera import activities as camera_activities
from scadbuddy.camera import timelapse
from scadbuddy.camera.activities import CameraActivities
from scadbuddy.camera.export import ExportFailedError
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


@needs_ffmpeg
async def test_each_read_is_signed_when_it_is_made_and_tried_again(
    moto: RecorderSettings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A long print's make outlives a signed URL and takes thousands of reads (#11656): each
    read, and each new try of one, signs its own URL, and one failed read ends nothing."""
    monkeypatch.setattr(timelapse, "READ_RETRY_S", (0, 0))
    segments = await _upload(moto, _make_segments(tmp_path))
    activities = CameraActivities(moto)
    signed: list[list[str]] = []
    sign = activities._signed_urls

    def signing(folder: str, names: list[str]) -> list[str]:
        signed.append(names)
        return sign(folder, names)

    run = timelapse.run_ffmpeg
    runs = 0

    async def flaky(argv: list[str], what: str) -> bytes:
        nonlocal runs
        runs += 1
        if runs % 3 == 1:
            raise ExportFailedError(f"ffmpeg exited with 1 on {what}")
        return await run(argv, what)

    monkeypatch.setattr(activities, "_signed_urls", signing)
    monkeypatch.setattr(timelapse, "run_ffmpeg", flaky)
    try:
        ask = _ask(segments)
        got = _answer(ask, await ActivityEnvironment().run(activities.timelapse, ask))
    finally:
        await activities.aclose()
    assert (got["frames"], got["parked"]) == (len(LAYERS_S), len(LAYERS_S) - 1)
    assert len(signed) == runs and all(len(names) == 1 for names in signed)


async def _keys(settings: RecorderSettings, prefix: str) -> list[str]:
    uploader = Uploader(settings)
    try:
        client = await uploader.client()
        listed = await client.list_objects_v2(Bucket=settings.camera_s3_bucket, Prefix=prefix)
    finally:
        await uploader.aclose()
    return [o["Key"] for o in listed.get("Contents", [])]


@needs_ffmpeg
@pytest.mark.parametrize("stopped_in", ["a segment's decode", "a frame's read"])
async def test_a_make_goes_on_from_where_the_last_recorder_stopped(
    moto: RecorderSettings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stopped_in: str
) -> None:
    """A rollout of the recorders ends a make that has run for hours (#11870): the next run
    does only the work that was left, and makes the same file."""
    monkeypatch.setattr(timelapse, "CHUNK_LAYERS", 1)
    segments = await _upload(moto, _make_segments(tmp_path))
    run = timelapse.run_ffmpeg
    reads: list[str] = []
    stop_at: int | None = None

    async def counted(argv: list[str], what: str) -> bytes:
        if what == stopped_in and reads.count(what) == stop_at:
            raise asyncio.CancelledError
        reads.append(what)
        return await run(argv, what)

    monkeypatch.setattr(timelapse, "run_ffmpeg", counted)

    async def make(timelapse_id: str) -> dict[str, Any]:
        activities = CameraActivities(moto)
        try:
            ask = _ask(segments, timelapse_id=timelapse_id)
            return _answer(ask, await ActivityEnvironment().run(activities.timelapse, ask))
        finally:
            await activities.aclose()

    whole = await make("ab" * 32)
    all_reads = reads.copy()
    reads.clear()
    stop_at = all_reads.count(stopped_in) - 1
    with pytest.raises(asyncio.CancelledError):
        await make(TIMELAPSE_ID)
    assert await _keys(moto, f"rec/camera-timelapses/{RECORDING}/{TIMELAPSE_ID}.progress")
    reads.clear()
    stop_at = None
    got = await make(TIMELAPSE_ID)
    assert (got["sha256"], got["frames"], got["parked"]) == (
        whole["sha256"],
        whole["frames"],
        whole["parked"],
    )
    # A window that was cut reads its segments again, at most the two it covers.
    left = 1 if stopped_in == "a frame's read" else 2
    assert 1 <= reads.count(stopped_in) <= left < all_reads.count(stopped_in)
    if stopped_in == "a frame's read":
        assert "a segment's decode" not in reads
    # The finished make leaves only its file.
    kept = await _keys(moto, f"rec/camera-timelapses/{RECORDING}/{TIMELAPSE_ID}")
    assert kept == [f"rec/camera-timelapses/{RECORDING}/{TIMELAPSE_ID}.mp4"]


@needs_ffmpeg
async def test_progress_that_cannot_be_read_is_made_again(tmp_path: Path) -> None:
    class Broken:
        async def load(self, name: str) -> bytes | None:
            return b"not an npz" if name.startswith("windows") else None

        async def save(self, name: str, body: bytes) -> None: ...

    where = [
        timelapse.Segment(str(path), i * SEGMENT_S * 1000, SEGMENT_S * 1000)
        for i, path in enumerate(_make_segments(tmp_path))
    ]
    out = bytearray()

    async def sink(chunk: bytes) -> None:
        out.extend(chunk)

    assert FFMPEG is not None
    picks = await timelapse.build_timelapse(
        [round(at * 1000) for at in LAYERS_S],
        where,
        lambda segment: segment.name,
        ffmpeg=FFMPEG,
        fps=24,
        sink=sink,
        beat=lambda: None,
        progress=Broken(),
    )
    assert sum(pick.parked for pick in picks) == len(LAYERS_S) - 1 and out


async def test_a_frame_read_that_gives_nothing_is_tried_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(timelapse, "READ_RETRY_S", (0,))
    answers = [b"", b"jpeg"]

    async def run(argv: list[str], what: str) -> bytes:
        return answers.pop(0)

    monkeypatch.setattr(timelapse, "run_ffmpeg", run)
    got = await timelapse.read_bucket(lambda: [], "a frame's read", lambda: None, empty="nothing")
    assert got == b"jpeg"


async def test_a_make_heartbeats_until_it_shows_no_progress(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The bucket can stall before the first segment is read (#11870): the make heartbeats
    then too, and stops when nothing goes on for `STALL_S`."""
    now = 0.0
    monkeypatch.setattr(camera_activities, "WAIT_BEAT_S", 0)
    monkeypatch.setattr(camera_activities, "time", SimpleNamespace(monotonic=lambda: now))
    beats = 0

    def count(*_: Any) -> None:
        nonlocal beats
        beats += 1

    env = ActivityEnvironment()
    env.on_heartbeat = count

    async def turns() -> int:
        before = beats
        for _ in range(10):
            await asyncio.sleep(0)
        return beats - before

    async def stalled() -> list[int]:
        nonlocal now
        async with camera_activities._beating() as beat:
            seen = [await turns()]
            now = camera_activities.STALL_S - 1
            beat()
            now += 2
            seen.append(await turns())
            now += camera_activities.STALL_S
            await turns()
            return [*seen, await turns()]

    first, after_progress, stopped = await env.run(stalled)
    assert first > 0 and after_progress > 0 and stopped == 0


async def test_a_read_that_stalls_is_killed_and_tried_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A stalled connection held a make past its heartbeat timeout: the read ends at its
    limit, and the make heartbeats before the next try."""
    monkeypatch.setattr(timelapse, "READ_RETRY_S", (0,))
    monkeypatch.setattr(timelapse, "READ_LIMIT_S", 0.5)
    first = tmp_path / "pid"
    script = tmp_path / "ffmpeg"
    script.write_text(
        f'#!/bin/sh\nif [ ! -e "{first}" ]; then\n'
        f'  echo $$ > "{first}"\n  exec sleep 60\nfi\necho read\n'
    )
    script.chmod(0o755)
    beats: list[bool] = []

    def beat() -> None:
        with pytest.raises(ProcessLookupError):
            os.kill(int(first.read_text()), 0)
        beats.append(True)

    began = time.monotonic()
    got = await timelapse.read_bucket(lambda: [str(script)], "a segment's decode", beat)
    assert got == b"read\n"
    assert beats == [True]
    assert time.monotonic() - began < 30


async def test_a_make_heartbeats_after_each_decoded_segment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One layer change can take several segments, and each decode takes a while (#11757)."""
    log: list[str] = []

    async def run(argv: list[str], what: str) -> bytes:
        if what != "a segment's decode":
            return b"jpeg"
        log.append(argv[argv.index("-i") + 1])
        return bytes(timelapse.THUMB_W * timelapse.THUMB_H)

    monkeypatch.setattr(timelapse, "run_ffmpeg", run)
    # The encoder: the frames it is given are the file.
    encoder = tmp_path / "ffmpeg"
    encoder.write_text("#!/bin/sh\nexec cat\n")
    encoder.chmod(0o755)
    made = bytearray()

    async def sink(chunk: bytes) -> None:
        made.extend(chunk)

    third = timelapse.PARK_WINDOW_MS // 3
    names = ["s0", "s1", "s2"]
    await timelapse.build_timelapse(
        [0],
        [timelapse.Segment(name, i * third, third) for i, name in enumerate(names)],
        lambda segment: segment.name,
        ffmpeg=str(encoder),
        fps=24,
        sink=sink,
        beat=lambda: log.append("beat"),
    )
    assert log[:6] == ["s0", "beat", "s1", "beat", "s2", "beat"]
    assert made == b"jpeg"


async def test_a_timelapse_of_no_footage_fails(
    moto: RecorderSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(timelapse, "READ_RETRY_S", (0, 0))
    activities = CameraActivities(moto, ffmpeg=FFMPEG or "/nonexistent/ffmpeg")
    try:
        segments = [{"name": _name(START), "start_ms": _ms(START), "duration_ms": 4000}]
        with pytest.raises(ApplicationError) as failed:
            await ActivityEnvironment().run(activities.timelapse, _ask(segments))
    finally:
        await activities.aclose()
    assert failed.value.type == "timelapse_failed"
    assert "X-Amz" not in str(failed.value) and PRINTER not in str(failed.value)


async def test_a_make_that_breaks_says_so_and_one_that_is_stopped_does_not(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Core counts the tries that break (`timelapse.go` `brokenTries`), never a recorder's
    stop."""
    activities = CameraActivities(
        recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET)),
        ffmpeg="/nonexistent/ffmpeg",
    )
    segments = [{"name": _name(START), "start_ms": _ms(START), "duration_ms": 4000}]
    ends: list[BaseException] = [OSError("no bucket"), asyncio.CancelledError()]

    async def client() -> None:
        raise ends.pop(0)

    monkeypatch.setattr(activities, "client", client)
    with pytest.raises(ApplicationError) as broke:
        await ActivityEnvironment().run(activities.timelapse, _ask(segments))
    assert broke.value.type == camera_activities.RECORDER_BROKE and not broke.value.non_retryable
    with pytest.raises(asyncio.CancelledError):
        await ActivityEnvironment().run(activities.timelapse, _ask(segments))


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


async def test_a_park_that_comes_late_after_the_layer_change_is_found() -> None:
    """On the H2C the park came 11.0 to 13.4 s after the report's layer change (spec
    2026-11-23 §2); a park 18 s after it, inside the window, is still the frame."""
    seg_ms, park_after_ms, layers_ms = 5000, 18_000, [0, 30_000, 60_000, 90_000]
    segments = [timelapse.Segment(f"s{i:03d}", i * seg_ms, seg_ms) for i in range(24)]
    rng = np.random.default_rng(7331)
    per_segment = seg_ms * timelapse.SAMPLE_FPS // 1000

    def frame(at_ms: int) -> np.ndarray:
        img = np.full((timelapse.THUMB_H, timelapse.THUMB_W), 40, dtype=np.uint8)
        if any(at + park_after_ms <= at_ms < at + park_after_ms + 300 for at in layers_ms):
            img[2:8, 2:8] = 250
        else:
            x, y = rng.integers(16, timelapse.THUMB_W - 8), rng.integers(10, timelapse.THUMB_H - 8)
            img[y : y + 6, x : x + 6] = 250
        return img

    async def decode(segment: timelapse.Segment) -> np.ndarray:
        step = 1000 // timelapse.SAMPLE_FPS
        return np.stack([frame(segment.start_ms + k * step) for k in range(per_segment)])

    picks = await timelapse.choose(layers_ms, segments, timelapse.Thumbs(decode, kept=64))
    assert [p.parked for p in picks] == [True] * len(layers_ms)
    assert all(park_after_ms <= p.at_ms - p.layer_ms < park_after_ms + 300 for p in picks)


@needs_ffmpeg
async def test_the_timelapse_writes_nothing_to_the_recorders_disk(
    moto: RecorderSettings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The recorder's /tmp is small (64 MiB on prod) and full-size frames are about 340 kB
    each, so the frames and the file go through pipes, never a file (#7331)."""
    (tmp_path / "made").mkdir()
    segments = await _upload(moto, _make_segments(tmp_path / "made"))
    shut = tmp_path / "shut"
    shut.mkdir()
    shut.chmod(0o500)
    monkeypatch.setattr(tempfile, "tempdir", str(shut))
    activities = CameraActivities(moto)
    try:
        ask = _ask(segments)
        got = _answer(ask, await ActivityEnvironment().run(activities.timelapse, ask))
    finally:
        await activities.aclose()
        shut.chmod(0o700)
    assert (got["frames"], got["parked"]) == (len(LAYERS_S), len(LAYERS_S) - 1)
    assert list(shut.iterdir()) == []


def test_each_ffmpeg_of_the_timelapse_runs_on_one_thread() -> None:
    """At its default, ffmpeg starts a thread per core: the encode of 60 full-size frames took
    850 MB on a 22-core machine, and 200 MB on one thread (2026-12-14). The recorder's
    controller has 512 MiB."""
    argvs = [
        timelapse.decode_argv("ffmpeg", "https://bucket/seg.mp4"),
        timelapse.frame_argv("ffmpeg", "https://bucket/seg.mp4", 3),
        timelapse.encode_argv("ffmpeg", 30),
    ]
    for argv in argvs:
        pairs = list(itertools.pairwise(argv))
        assert ("-threads", "1") in pairs, argv
