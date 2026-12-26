"""A print's timelapse (#7331, spec 2026-11-23 §6.5): one frame per layer change, taken from
the recording's segments, encoded as an H.264 MP4.

The frame. A printer with `timelapse` on parks its toolhead at the back of the chamber after
each layer change, for half a second or less in ScadBuddy's recording (spec §2 "Timelapse
parking"). The delay from the report's layer change to the park varies (11.0 to 13.4 s on
the H2C, measured 2026-12-14, `PARK_WINDOW_MS`), so the frame is found in the footage. For
each layer change the activity samples the window after it (`PARK_WINDOW_MS`, cut at the
next change) at `SAMPLE_FPS` as small grey frames, and keeps
the `STILL_KEPT` stillest of them (each against the frame beside it: the toolhead stops at
the park) and a few frames spread over the window. The park looks the same at every layer
change, so the look is the still frame that is nearest the still frames of the most other
layer changes (`_park_look`, over at most `LOOK_LAYERS` of them). A layer change's frame is
its still frame nearest that look, when it is at most `PARK_CLEAR` of the window's usual
distance from the look; else the layer has no park (a print with `timelapse` off, a pause)
and its frame is the one nearest the layer change.

The work. Only the segments a window covers are decoded (`ffmpeg` reads each over a
presigned GET), and each at most once while it is in `Thumbs`' cache. Each chosen frame is
then read again at full size from its segment and piped into one libx264 encode, whose
fragmented MP4 goes from its stdout to the caller: nothing lands on the recorder's disk. No
URL reaches a log or an error: ffmpeg's own output is dropped.

The progress. A long print's make takes hours, and a rollout or a lost recorder ends the run
that makes it. So each `CHUNK_LAYERS` layer changes' windows, and then their frames, are kept
through `Progress` as they are done, and the next run of the same make takes them from there.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import zipfile
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Final, Protocol

import numpy as np
import numpy.typing as npt

from scadbuddy.camera.export import READ_BYTES, ExportFailedError

#: How often a window is sampled; the park lasts 0.1 to 0.5 s (spec §2).
SAMPLE_FPS: Final = 10
#: The sampled frames' size: enough to tell where the toolhead is.
THUMB_W: Final = 64
THUMB_H: Final = 40
#: How long after a layer change the park is looked for, at most. On the H2C the park came
#: 11.0 to 13.4 s after the report's layer change (12 layers of one print, 2026-12-14:
#: `choose` run on its recording, each pick checked by eye; spec 2026-11-23 §2 "Timelapse
#: parking").
PARK_WINDOW_MS: Final = 25_000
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
#: The seconds before each new try of a read that failed (#11656). Reads that each stall for
#: `READ_LIMIT_S` go on for about 10 minutes: the bucket or the node can stall for minutes
#: (#11757).
READ_RETRY_S: tuple[float, ...] = (1, 5, *(15,) * 12)
#: The longest one ffmpeg read of the bucket may take: ffmpeg has no limit of its own, and a
#: connection that stalled would hold the make for good.
READ_LIMIT_S: float = 30

#: How many layer changes' work is kept at a time: what a run that ends loses at most.
CHUNK_LAYERS: Final = 20

logger = logging.getLogger(__name__)

Frames = npt.NDArray[np.uint8]


class Progress(Protocol):
    """What a make has done, by name, for the next run of the same make. Neither call fails a
    make: work that cannot be read is done again."""

    async def load(self, name: str) -> bytes | None: ...

    async def save(self, name: str, body: bytes) -> None: ...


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


def _pack(windows: Sequence[_Window], segments: Sequence[Segment]) -> bytes:
    """``windows`` as an npz; a segment is its place in ``segments``."""
    place = {segment: i for i, segment in enumerate(segments)}
    arrays: dict[str, npt.NDArray[np.generic]] = {
        "layers": np.asarray([w.layer_ms for w in windows], dtype=np.int64)
    }
    for i, window in enumerate(windows):
        where = [*window.still_where, window.nearest]
        arrays[f"where{i}"] = np.asarray([(place[s], k, at) for s, k, at in where], dtype=np.int64)
        arrays[f"still{i}"] = window.still
        arrays[f"spread{i}"] = window.spread
    out = io.BytesIO()
    np.savez_compressed(out, allow_pickle=False, **arrays)
    return out.getvalue()


def _unpack(body: bytes, segments: Sequence[Segment]) -> list[_Window] | None:
    """The windows `_pack` wrote, or None when ``body`` is not that."""
    windows: list[_Window] = []
    try:
        with np.load(io.BytesIO(body), allow_pickle=False) as arrays:
            for i, layer_ms in enumerate(arrays["layers"].tolist()):
                *still_where, nearest = [
                    (segments[s], k, at) for s, k, at in arrays[f"where{i}"].tolist()
                ]
                still, spread = arrays[f"still{i}"], arrays[f"spread{i}"]
                if still.shape != (len(still_where), THUMB_W * THUMB_H):
                    return None
                windows.append(_Window(layer_ms, still_where, still, spread, nearest))
    except (ValueError, KeyError, IndexError, OSError, EOFError, zipfile.BadZipFile):
        return None
    return windows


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
    progress: Progress | None = None,
) -> list[Pick]:
    """One pick per layer change that has footage after it, in order. The windows kept in
    ``progress`` are not looked at again."""
    ordered = sorted(segments, key=lambda s: s.start_ms)
    times = sorted(set(layers))
    windows: list[_Window] = []
    for first in range(0, len(times), CHUNK_LAYERS):
        name = f"windows-{first // CHUNK_LAYERS}.npz"
        kept = await progress.load(name) if progress else None
        chunk = _unpack(kept, ordered) if kept else None
        if chunk is None:
            chunk = []
            for i in range(first, min(first + CHUNK_LAYERS, len(times))):
                at = times[i]
                end = times[i + 1] if i + 1 < len(times) else at + PARK_WINDOW_MS
                window = await _window(thumbs, ordered, at, min(end, at + PARK_WINDOW_MS))
                if window is not None:
                    chunk.append(window)
                beat()
            if progress:
                await progress.save(name, _pack(chunk, ordered))
        windows += chunk
        beat()
    look = _park_look(windows)
    return [_pick(window, look) for window in windows]


def decode_argv(ffmpeg: str, url: str) -> list[str]:
    """The segment at `SAMPLE_FPS`, thumbnail size, grey, as raw frames on stdout."""
    return [
        ffmpeg,
        *_QUIET,
        *_FROM_BUCKET,
        "-threads",
        "1",
        "-i",
        url,
        "-an",
        "-vf",
        f"fps={SAMPLE_FPS},scale={THUMB_W}:{THUMB_H}:flags=area,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
    ]


def frame_argv(ffmpeg: str, url: str, frame: int) -> list[str]:
    """Frame ``frame`` of the segment at `SAMPLE_FPS`, full size, as a JPEG on stdout."""
    return [
        ffmpeg,
        *_QUIET,
        *_FROM_BUCKET,
        "-threads",
        "1",
        "-i",
        url,
        "-an",
        "-vf",
        f"fps={SAMPLE_FPS},select=eq(n\\,{frame})",
        "-frames:v",
        "1",
        "-c:v",
        "mjpeg",
        "-q:v",
        "2",
        "-f",
        "image2pipe",
        "pipe:1",
    ]


def encode_argv(ffmpeg: str, fps: int) -> list[str]:
    """The JPEGs on stdin as an H.264 MP4 at ``fps`` on stdout, fragmented (``empty_moov``)
    so that it needs no seekable file."""
    return [
        ffmpeg,
        *_QUIET,
        "-protocol_whitelist",
        "pipe",
        "-f",
        "image2pipe",
        "-framerate",
        str(fps),
        "-c:v",
        "mjpeg",
        "-i",
        "pipe:0",
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-f",
        "mp4",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "pipe:1",
    ]


# Each ffmpeg runs on one thread: at its default it starts one per core, and the encode of
# 60 full-size frames then took 850 MB on a 22-core machine, 200 MB on one thread (measured
# 2026-12-14). The recorder's controller has 512 MiB.
_QUIET: Final = ("-hide_banner", "-nostdin", "-nostats", "-loglevel", "error")
_FROM_BUCKET: Final = ("-protocol_whitelist", "file,http,https,tcp,tls")


async def run_ffmpeg(argv: list[str], what: str) -> bytes:
    """Run ffmpeg for at most `READ_LIMIT_S`; its stdout. Raises `ExportFailedError` naming only
    ``what`` and the exit, or the limit."""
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
        async with asyncio.timeout(READ_LIMIT_S):
            out, _ = await process.communicate()
    except TimeoutError:
        raise ExportFailedError(f"ffmpeg took more than {READ_LIMIT_S} s on {what}") from None
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0:
        raise ExportFailedError(f"ffmpeg exited with {process.returncode} on {what}")
    return out


async def read_bucket(
    argv: Callable[[], list[str]],
    what: str,
    beat: Callable[[], None],
    *,
    empty: str | None = None,
) -> bytes:
    """`run_ffmpeg` of a read from the bucket, tried again after each of `READ_RETRY_S`: a long
    print takes thousands of reads. ``argv`` is asked for at each try, so its URL is fresh, and
    ``beat`` is called after each failed one. With ``empty``, a read of no bytes failed, and
    ``empty`` says so."""

    async def read() -> bytes:
        out = await run_ffmpeg(argv(), what)
        if empty is not None and not out:
            raise ExportFailedError(empty)
        return out

    for wait in READ_RETRY_S:
        try:
            return await read()
        except ExportFailedError as failure:
            logger.warning("%s; trying again in %s s", failure, wait)
            beat()
            await asyncio.sleep(wait)
    return await read()


async def build_timelapse(
    layers: Sequence[int],
    segments: Sequence[Segment],
    url_of: Callable[[Segment], str],
    *,
    ffmpeg: str,
    fps: int,
    sink: Callable[[bytes], Awaitable[None]],
    beat: Callable[[], None],
    progress: Progress | None = None,
) -> list[Pick]:
    """Encode the timelapse, handing each piece of the file to ``sink`` in order; its picks.
    What ``progress`` keeps is not read from the segments again.
    `ExportFailedError` when no layer change has footage or ffmpeg fails. Nothing is written
    to the disk: each frame goes from its read's stdout to the encoder's stdin."""

    async def decode(segment: Segment) -> Frames:
        raw = await read_bucket(
            lambda: decode_argv(ffmpeg, url_of(segment)), "a segment's decode", beat
        )
        beat()
        size = THUMB_W * THUMB_H
        count = len(raw) // size
        return np.frombuffer(raw[: count * size], dtype=np.uint8).reshape(count, THUMB_H, THUMB_W)

    picks = await choose(layers, segments, Thumbs(decode), beat, progress)
    if not picks:
        raise ExportFailedError("no layer change has footage after it")
    try:
        encoder = await asyncio.create_subprocess_exec(
            *encode_argv(ffmpeg, fps),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError as error:
        raise ExportFailedError(f"ffmpeg did not start: {type(error).__name__}") from None
    assert encoder.stdin is not None and encoder.stdout is not None
    stdin, stdout = encoder.stdin, encoder.stdout

    async def read_frame(pick: Pick) -> bytes:
        return await read_bucket(
            lambda: frame_argv(ffmpeg, url_of(pick.segment), pick.frame),
            "a frame's read",
            beat,
            empty="ffmpeg read no frame",
        )

    async def read_frames(first: int) -> bytes:
        """The JPEGs of `CHUNK_LAYERS` picks from ``first``, one after the other."""
        chunk = picks[first : first + CHUNK_LAYERS]
        # Named by its picks: a window looked at again may give another frame.
        which = hashlib.sha256(repr([(p.segment.name, p.frame) for p in chunk]).encode())
        name = f"frames-{first // CHUNK_LAYERS}-{which.hexdigest()[:16]}.mjpeg"
        kept = await progress.load(name) if progress else None
        if kept:
            return kept
        jpegs = bytearray()
        for pick in chunk:
            jpegs += await read_frame(pick)
            beat()
        if progress:
            await progress.save(name, bytes(jpegs))
        return bytes(jpegs)

    async def feed() -> None:
        try:
            for first in range(0, len(picks), CHUNK_LAYERS):
                stdin.write(await read_frames(first))
                await stdin.drain()
                beat()
        except (BrokenPipeError, ConnectionResetError):
            raise ExportFailedError("the encode stopped early") from None
        finally:
            stdin.close()

    async def drain() -> int:
        total = 0
        while chunk := await stdout.read(READ_BYTES):
            total += len(chunk)
            await sink(chunk)
        return total

    try:
        _, total = await asyncio.gather(feed(), drain())
        code = await encoder.wait()
    finally:
        if encoder.returncode is None:
            encoder.kill()
            await encoder.wait()
    if code != 0:
        raise ExportFailedError(f"ffmpeg exited with {code} on the encode")
    if total == 0:
        raise ExportFailedError("ffmpeg wrote no timelapse")
    return picks
