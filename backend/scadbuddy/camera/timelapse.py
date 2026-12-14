"""A print's timelapse (#7331, spec 2026-11-23 §6.5): one frame per layer change, taken from
the recording's segments, encoded as an H.264 MP4.

The frame. A printer with `timelapse` on parks its toolhead at the back of the chamber after
each layer change, for half a second or less in ScadBuddy's recording (spec §2 "Timelapse
parking"). The delay from the report's layer change to the park is not measured, so the
frame is found in the footage. For each layer change the activity samples the window after
it (`PARK_WINDOW_MS`, cut at the next change) at `SAMPLE_FPS` as small grey frames, and keeps
the `STILL_KEPT` stillest of them (each against the frame beside it: the toolhead stops at
the park) and a few frames spread over the window. The park looks the same at every layer
change, so the look is the still frame that is nearest the still frames of the most other
layer changes (`_park_look`, over at most `LOOK_LAYERS` of them). A layer change's frame is
its still frame nearest that look, when it is at most `PARK_CLEAR` of the window's usual
distance from the look; else the layer has no park (a print with `timelapse` off, a pause)
and its frame is the one nearest the layer change.

The work. Only the segments a window covers are decoded (`ffmpeg` reads each over a
presigned GET), and each at most once while it is in `Thumbs`' cache. Each chosen frame is
then read again at full size from its segment, and the frames are encoded with libx264. No
URL reaches a log or an error: ffmpeg's own output is dropped.
"""

from __future__ import annotations

import asyncio
import tempfile
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import numpy as np
import numpy.typing as npt

from scadbuddy.camera.export import ExportFailedError

#: How often a window is sampled; the park lasts 0.1 to 0.5 s (spec §2).
SAMPLE_FPS: Final = 10
#: The sampled frames' size: enough to tell where the toolhead is.
THUMB_W: Final = 64
THUMB_H: Final = 40
#: How long after a layer change the park is looked for, at most.
PARK_WINDOW_MS: Final = 15_000
#: A frame is the park when its distance from the park's look is at most this share of the
#: median distance of its window's frames.
PARK_CLEAR: Final = 0.5
#: How many decoded segments `Thumbs` keeps: a window spans a few.
THUMBS_KEPT: Final = 8
#: The stillest frames of each window that may be its park.
STILL_KEPT: Final = 8
#: The frames of each window kept to measure its usual distance from the park's look.
SPREAD_KEPT: Final = 16
#: The most layer changes the park's look is found from, spread over the print.
LOOK_LAYERS: Final = 60

Frames = npt.NDArray[np.uint8]


@dataclass(frozen=True)
class Segment:
    """One segment of the video: its key's name, and its start and length in ms."""

    name: str
    start_ms: int
    duration_ms: int

    @property
    def end_ms(self) -> int:
        return self.start_ms + self.duration_ms


@dataclass(frozen=True)
class Pick:
    """A layer change's frame: frame ``frame`` of ``segment`` at `SAMPLE_FPS`."""

    layer_ms: int
    segment: Segment
    frame: int
    at_ms: int
    parked: bool


class Thumbs:
    """Each segment's frames at `SAMPLE_FPS` and thumbnail size, decoded once while kept."""

    def __init__(self, decode: Callable[[Segment], Awaitable[Frames]], kept: int = THUMBS_KEPT):
        self._decode = decode
        self._kept = kept
        self._cache: OrderedDict[Segment, Frames] = OrderedDict()

    async def frames(self, segment: Segment) -> Frames:
        if segment in self._cache:
            self._cache.move_to_end(segment)
            return self._cache[segment]
        frames = await self._decode(segment)
        self._cache[segment] = frames
        while len(self._cache) > self._kept:
            self._cache.popitem(last=False)
        return frames


@dataclass
class _Window:
    layer_ms: int
    #: The stillest frames: (segment, frame index, time) and each frame, flat.
    still_where: list[tuple[Segment, int, int]]
    still: npt.NDArray[np.uint8]
    #: Frames spread over the window, flat.
    spread: npt.NDArray[np.uint8]
    #: The frame nearest the layer change.
    nearest: tuple[Segment, int, int]


def _msd_rows(a: npt.NDArray[np.uint8], b: npt.NDArray[np.uint8]) -> npt.NDArray[np.float32]:
    """The mean squared difference of each row of ``a`` to each row of ``b``."""
    fa = a.astype(np.float32)
    fb = b.astype(np.float32)
    aa = np.einsum("ij,ij->i", fa, fa)[:, None]
    bb = np.einsum("ij,ij->i", fb, fb)[None, :]
    out: npt.NDArray[np.float32] = np.maximum(aa + bb - 2.0 * (fa @ fb.T), 0.0) / fa.shape[1]
    return out


async def _window(
    thumbs: Thumbs, segments: Sequence[Segment], layer_ms: int, end_ms: int
) -> _Window | None:
    where: list[tuple[Segment, int, int]] = []
    rows: list[npt.NDArray[np.uint8]] = []
    motion: list[float] = []
    step = 1000 / SAMPLE_FPS
    for segment in segments:
        if segment.end_ms <= layer_ms or segment.start_ms >= end_ms:
            continue
        frames = await thumbs.frames(segment)
        count = len(frames)
        if count == 0:
            continue
        flat = frames.reshape(count, -1)
        beside = np.full(count, np.inf, dtype=np.float32)
        if count > 1:
            diff = flat[1:].astype(np.float32) - flat[:-1].astype(np.float32)
            moved = np.mean(diff * diff, axis=1)
            beside[1:] = np.minimum(beside[1:], moved)
            beside[:-1] = np.minimum(beside[:-1], moved)
        for k in range(count):
            at = segment.start_ms + round(k * step)
            if layer_ms <= at < end_ms:
                where.append((segment, k, at))
                rows.append(flat[k])
                motion.append(float(beside[k]))
    if not where:
        return None
    frames_flat = np.stack(rows)
    stillest = np.argsort(np.asarray(motion), kind="stable")[:STILL_KEPT]
    spread = np.linspace(0, len(rows) - 1, num=min(SPREAD_KEPT, len(rows))).round().astype(int)
    nearest = min(range(len(where)), key=lambda i: abs(where[i][2] - layer_ms))
    return _Window(
        layer_ms,
        [where[i] for i in stillest],
        frames_flat[stillest],
        frames_flat[spread],
        where[nearest],
    )


def _park_look(windows: Sequence[_Window]) -> npt.NDArray[np.uint8] | None:
    """The still frame nearest the still frames of the most other windows: the median of its
    distances to each other window's nearest still frame is the smallest."""
    if len(windows) < 2:
        return None
    picked = np.linspace(0, len(windows) - 1, num=min(LOOK_LAYERS, len(windows)))
    sample = [windows[i] for i in sorted(set(picked.round().astype(int)))]
    frames = np.concatenate([w.still for w in sample])
    owner = np.concatenate([np.full(len(w.still), i) for i, w in enumerate(sample)])
    distance = _msd_rows(frames, frames)
    best: tuple[float, int] | None = None
    for c in range(len(frames)):
        per_window = [
            float(distance[c, owner == j].min()) for j in range(len(sample)) if j != owner[c]
        ]
        score = float(np.median(per_window))
        if best is None or score < best[0]:
            best = (score, c)
    assert best is not None
    look: npt.NDArray[np.uint8] = frames[best[1]]
    return look


def _pick(window: _Window, look: npt.NDArray[np.uint8] | None) -> Pick:
    if look is not None:
        near = _msd_rows(window.still, look[None, :])[:, 0]
        usual = float(np.median(_msd_rows(window.spread, look[None, :])[:, 0]))
        best = int(np.argmin(near))
        if float(near[best]) <= PARK_CLEAR * usual:
            segment, frame, at = window.still_where[best]
            return Pick(window.layer_ms, segment, frame, at, True)
    segment, frame, at = window.nearest
    return Pick(window.layer_ms, segment, frame, at, False)


async def choose(
    layers: Sequence[int],
    segments: Sequence[Segment],
    thumbs: Thumbs,
    beat: Callable[[], None] = lambda: None,
) -> list[Pick]:
    """One pick per layer change that has footage after it, in order."""
    ordered = sorted(segments, key=lambda s: s.start_ms)
    times = sorted(set(layers))
    windows: list[_Window] = []
    for i, at in enumerate(times):
        end = times[i + 1] if i + 1 < len(times) else at + PARK_WINDOW_MS
        window = await _window(thumbs, ordered, at, min(end, at + PARK_WINDOW_MS))
        if window is not None:
            windows.append(window)
        beat()
    look = _park_look(windows)
    return [_pick(window, look) for window in windows]


def decode_argv(ffmpeg: str, url: str) -> list[str]:
    """The segment at `SAMPLE_FPS`, thumbnail size, grey, as raw frames on stdout."""
    return [
        ffmpeg,
        *_QUIET,
        "-i",
        url,
        "-an",
        "-vf",
        f"fps={SAMPLE_FPS},scale={THUMB_W}:{THUMB_H}:flags=area,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
    ]


def frame_argv(ffmpeg: str, url: str, frame: int, out: Path) -> list[str]:
    """Frame ``frame`` of the segment at `SAMPLE_FPS`, full size, as a JPEG."""
    return [
        ffmpeg,
        *_QUIET,
        "-i",
        url,
        "-an",
        "-vf",
        f"fps={SAMPLE_FPS},select=eq(n\\,{frame})",
        "-frames:v",
        "1",
        "-q:v",
        "2",
        "-y",
        str(out),
    ]


def encode_argv(ffmpeg: str, folder: Path, fps: int, out: Path) -> list[str]:
    """The frames ``folder/%06d.jpg`` as an H.264 MP4 at ``fps``."""
    return [
        ffmpeg,
        *_QUIET,
        "-framerate",
        str(fps),
        "-i",
        str(folder / "%06d.jpg"),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        "-y",
        str(out),
    ]


_QUIET: Final = (
    "-hide_banner",
    "-nostdin",
    "-nostats",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "file,http,https,tcp,tls",
)


async def run_ffmpeg(argv: list[str], what: str) -> bytes:
    """Run ffmpeg; its stdout. Raises `ExportFailedError` naming only ``what`` and the exit."""
    try:
        process = await asyncio.create_subprocess_exec(
            *argv,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError as error:
        raise ExportFailedError(f"ffmpeg did not start: {type(error).__name__}") from None
    try:
        out, _ = await process.communicate()
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0:
        raise ExportFailedError(f"ffmpeg exited with {process.returncode} on {what}")
    return out


async def build_timelapse(
    layers: Sequence[int],
    segments: Sequence[Segment],
    url_of: Callable[[Segment], str],
    *,
    ffmpeg: str,
    fps: int,
    out: Path,
    beat: Callable[[], None],
) -> list[Pick]:
    """Write the timelapse to ``out``; its picks. `ExportFailedError` when no layer change has
    footage or ffmpeg fails."""

    async def decode(segment: Segment) -> Frames:
        raw = await run_ffmpeg(decode_argv(ffmpeg, url_of(segment)), "a segment's decode")
        size = THUMB_W * THUMB_H
        count = len(raw) // size
        return np.frombuffer(raw[: count * size], dtype=np.uint8).reshape(count, THUMB_H, THUMB_W)

    picks = await choose(layers, segments, Thumbs(decode), beat)
    if not picks:
        raise ExportFailedError("no layer change has footage after it")
    with tempfile.TemporaryDirectory(prefix="camera-timelapse-") as folder:
        frames = Path(folder)
        for number, pick in enumerate(picks, start=1):
            target = frames / f"{number:06d}.jpg"
            await run_ffmpeg(
                frame_argv(ffmpeg, url_of(pick.segment), pick.frame, target), "a frame's read"
            )
            if not target.exists():
                raise ExportFailedError("ffmpeg wrote no frame")
            beat()
        await run_ffmpeg(encode_argv(ffmpeg, frames, fps, out), "the encode")
    return picks
