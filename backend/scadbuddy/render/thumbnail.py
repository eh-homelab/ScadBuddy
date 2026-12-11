"""The plate cover images Bambu Studio embeds in a 3MF, rendered in pure numpy.

Why a hand-written rasteriser rather than a real renderer: every candidate that
draws through a GL context needs something this image does not have. `pyrender`
wants OSMesa or EGL — an apt tree of its own, and a `libGL` the OpenSCAD base
does not ship; OpenSCAD's own `--render` PNG export needs an offscreen GL
context the headless container has no display for; matplotlib, the path Bambuddy
itself uses server-side, is a 40 MB dependency for one 512x512 image. What is
actually needed is a z-buffer, a dot product and a PNG writer, and numpy plus
stdlib `zlib` already carry all three. That also makes the output a pure
function of the mesh: no driver, no GL implementation, nothing to drift.

Bambu Studio's names and sizes are matched exactly (`bbs_3mf.hpp`'s
`THUMBNAIL_FILE_FORMAT` and friends, `PLATE_THUMBNAIL_SMALL_WIDTH`):
`Metadata/plate_1.png` at 512x512, `Metadata/plate_1_small.png` at 128x128,
`Metadata/top_1.png` and `Metadata/pick_1.png`. `plate_1.png` is the one that
matters downstream — it is the first entry Bambuddy's `ThreeMFParser`
(`services/archive.py::_extract_thumbnail`) looks for on an unsliced upload, and
what becomes a library file's `thumbnail_path`.
"""

from __future__ import annotations

import math
import struct
import time
import zlib
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Literal

import numpy as np
import trimesh

from scadbuddy.render.colours import MIN_PART_ALPHA
from scadbuddy.render.split import ColourPart, painted_pieces

PLATE_PNG_SIZE = 512
PLATE_SMALL_PNG_SIZE = 128

# The lit views are rasterised at 2x and box-filtered down, which is the whole
# of the antialiasing. `pick` is NOT supersampled: it is a lookup table from
# pixel to part, so a blended edge pixel would name a part that is not there.
SUPERSAMPLE = 2

# Where the camera SITS for the lit 3/4 view, relative to the model, in
# OpenSCAD's Z-up millimetres: front, right and above, roughly where Studio
# parks its plate camera. `_basis` is given the direction it LOOKS, which is the
# negation of this.
VIEW_POSITION = (0.45, -0.85, 1.1)

# Fraction of the frame left empty around the model's projected bounds.
MARGIN = 0.08

# Flat shading, one normal per triangle. `AMBIENT` is what a face pointing away
# from the light keeps, so a part's colour stays recognisable everywhere on it —
# the point of this image is which colour goes where, not the lighting.
AMBIENT = 0.42
LIGHT_DIRECTION = (0.35, 0.45, 1.0)

# Upper bound on the candidate pixels one batch of triangle rows may test, so a
# model made of thousands of large triangles cannot turn into a multi-gigabyte
# temporary. The batches change only how much is held at a time: the images are the
# same bytes at any value. Measured on 2026-12-10 (WSL2, numpy from uv.lock, tracemalloc's
# peak of one `render_plate_thumbnails` call, and its time with tracemalloc off), at
# 1 << 22 and then at this value: a sculpt of 741,040 triangles 236 MiB and 10.1 s, then
# 149 MiB and 8.2 s; two spheres of 40,960 triangles 202 MiB and 1.9 s, then 81 MiB and
# 1.6 s; 3,000 overlapping boxes of 20 to 120 mm 463 MiB and 164 s, then 139 MiB and
# 125 s (#10237: the cover redraw was most of what a print's layout held).
BATCH_PIXELS = 1 << 20

# Triangles projected at a time (#2573). An arranged plate is many pieces joined, so
# the plate's triangles all at once were the sum of every piece's; this bounds them.
CHUNK_TRIANGLES = 1 << 18

# The translucent layers a pixel keeps, nearest first (a k-buffer). A pixel behind four
# see-through surfaces drops the ones farther back, so a template's mesh of many
# overlapping translucent faces costs at most this many fragments a pixel.
TRANSLUCENT_LAYERS = 4


@dataclass(frozen=True)
class PlateThumbnails:
    """The four PNGs, named for the `Metadata/` entries they become."""

    plate: bytes
    plate_small: bytes
    top: bytes
    pick: bytes


def _unit(vector: Sequence[float] | np.ndarray) -> np.ndarray:
    array = np.asarray(vector, dtype=np.float64)
    return array / np.linalg.norm(array)


def _basis(
    forward: Sequence[float], vertical_up: Sequence[float] | None = None
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Right, up and forward for a camera looking along `forward`.

    World up is Z, except for a view straight down or up it, which would make the
    cross product degenerate; that one takes `vertical_up` as up. Left out, it is the
    limit of a front view tilted over the model: +Y looking down (the named top view,
    the model's back at the top of the image), -Y looking up (the named bottom view,
    its front at the top), so a view just short of straight down or up frames the
    same way (#2153).
    """
    ahead = _unit(forward)
    if vertical_up is None:
        vertical_up = (0.0, 1.0 if ahead[2] <= 0 else -1.0, 0.0)
    world_up = (
        np.asarray(vertical_up, dtype=np.float64)
        if abs(ahead[2]) > 0.999
        else np.array([0.0, 0.0, 1.0])
    )
    right = _unit(np.cross(ahead, world_up))
    up = np.cross(right, ahead)
    return right, up, ahead


def _rasterise(
    parts: Sequence[ColourPart],
    forward: Sequence[float],
    size: int,
    *,
    shaded: bool,
    colours: Sequence[tuple[int, int, int]],
    look: _Look | None = None,
    alphas: Sequence[int] | None = None,
) -> np.ndarray:
    """A size x size x 4 uint8 RGBA image of `parts`, transparent behind them.

    Orthographic rather than perspective on purpose: this image is read as "which
    colour is which part", and perspective on a plate-sized object adds
    foreshortening without adding information. `look` frames it on another point
    than the bounding box's centre, closer in, or with another up for a vertical view.
    `alphas` is each part's alpha byte: a part below 255 is blended over what is behind
    it. Left out, every part is opaque.
    """
    right, up, ahead = _basis(forward) if look is None else _basis(forward, look.vertical_up)

    bounds = np.array([part.mesh.bounds for part in parts])
    low = bounds[:, 0, :].min(axis=0)
    high = bounds[:, 1, :].max(axis=0)
    centre = (low + high) / 2
    if look is not None:
        centre = np.array(
            [c if t is None else t for c, t in zip(centre, look.target, strict=True)],
            dtype=np.float64,
        )

    # Every corner of the model's AABB, projected: what has to fit in the frame
    # is the extent of the PROJECTION, not of the box.
    corners = np.array(np.meshgrid(*zip(low, high, strict=True))).reshape(3, -1).T - centre
    span = float(np.abs(corners @ np.column_stack((right, up))).max()) * 2
    scale = (size * (1 - 2 * MARGIN)) / span if span > 0 else 1.0
    if look is not None:
        scale *= look.zoom

    light = _unit(np.asarray(LIGHT_DIRECTION) @ np.array([right, up, -ahead]))

    canvas = _Canvas(size)
    # Owner, 2026-11-14 — a translucent part (`ColourPart.alpha`) is drawn after every
    # opaque one and blended over it (`_Canvas.blend`), as the browser's viewer draws it.
    drawn = [
        (part, rgb, 255 if alphas is None else alphas[index])
        for index, (part, rgb) in enumerate(zip(parts, colours, strict=True))
    ]
    drawn.sort(key=lambda entry: entry[2] < 255)
    for part, rgb, alpha in drawn:
        base = np.asarray(rgb, dtype=np.float64) / 255
        vertices = np.asarray(part.mesh.vertices, dtype=np.float64)
        faces = np.asarray(part.mesh.faces)
        # A chunk at a time (#2573): an arranged plate joins every copy of a colour
        # into one part, so a whole part's triangles, normals and fragments at once
        # were the sum of every piece on the plate.
        for start in range(0, len(faces), CHUNK_TRIANGLES):
            corners = vertices[faces[start : start + CHUNK_TRIANGLES]]
            normals = _normals(corners) if shaded or alpha < 255 else None
            if alpha < 255:
                # Only its faces toward the camera, as the viewer's single-sided
                # material draws it: one layer of the part over what is behind it.
                assert normals is not None
                corners, normals = corners[normals @ ahead < 0], normals[normals @ ahead < 0]
            if shaded:
                assert normals is not None
                lit = AMBIENT + (1 - AMBIENT) * np.clip(normals @ light, 0.0, 1.0)
            else:
                lit = np.ones(len(corners))
            moved = corners - centre
            screen = np.stack(
                (
                    size / 2 + (moved @ right) * scale,
                    size / 2 - (moved @ up) * scale,
                    moved @ ahead,
                ),
                axis=-1,
            )
            if alpha < 255:
                # Never below the floor: an alpha of 0 would leave nothing to divide by.
                canvas.blend(screen, base * lit[:, None], max(alpha, MIN_PART_ALPHA))
            else:
                canvas.draw(screen, base * lit[:, None])
    return canvas.image()


def _normals(corners: np.ndarray) -> np.ndarray:
    """Each triangle's unit normal, zero for a degenerate one, computed from the
    triangles' winding for one chunk rather than cached on the mesh, where it (and the
    triangles it is made from) would outlive the render. It never reads the
    ``face_normals`` a loaded mesh carries; the two agree for the meshes ScadBuddy
    writes (#2853)."""
    normals, valid = trimesh.triangles.normals(corners)
    if valid.all():
        return np.asarray(normals, dtype=np.float64)
    padded = np.zeros((len(corners), 3), dtype=np.float64)
    padded[valid] = normals
    return padded


class _Canvas:
    """A depth buffer and the colour of what is nearest in each pixel, drawn into a
    batch of triangles at a time.

    Rasterising one triangle per Python iteration is the obvious shape and costs
    ~140 us a triangle almost regardless of the triangle's size — numpy call
    overhead, not pixels — which puts an 80k-face model at half a minute for
    three views. So fragments are generated for many triangles at once
    (`_fragments` scans every pixel row of thousands of triangles in one set of
    numpy calls, testing only the pixels near each row's span), and each batch is resolved
    into the buffer before the next is made: only the nearest fragment of each pixel
    is kept, so memory follows the batch (:data:`BATCH_PIXELS`), never the mesh
    (#2573). Of equally deep fragments the one drawn last wins, so the image stays a
    pure function of the mesh.

    There is no backface cull. It would halve the work on a closed part, but this
    also renders the open split mesh (`UNCOLOURED_WARNING` in `render.jobs`),
    where culling punches holes straight through the model.
    """

    def __init__(self, size: int) -> None:
        self.size = size
        self.depth = np.full(size * size, np.inf)
        self.colour = np.zeros((size * size, 3), dtype=np.uint8)
        #: Translucent fragments in front of the opaque ones: pixel, depth, colour (8-bit)
        #: and alpha byte. At most :data:`TRANSLUCENT_LAYERS` a pixel once pruned, plus
        #: what arrived since the last prune, which never passes :data:`BATCH_PIXELS`
        #: and one batch.
        self.layers: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = []
        self._unpruned = 0

    def draw(self, triangles: np.ndarray, colours: np.ndarray) -> None:
        for pixels, depth, owner in _fragments(triangles, self.size):
            # Pixel by pixel, nearest first: the first of each pixel is its nearest,
            # the last-listed of equally deep ones, as a later batch beats an earlier.
            order = np.lexsort((-np.arange(len(pixels)), depth, pixels))
            pixels, depth, owner = pixels[order], depth[order], owner[order]
            first = np.ones(len(pixels), dtype=bool)
            first[1:] = pixels[1:] != pixels[:-1]
            pixels, depth, owner = pixels[first], depth[first], owner[first]
            nearer = depth <= self.depth[pixels]
            pixels, owner = pixels[nearer], owner[nearer]
            self.depth[pixels] = depth[nearer]
            self.colour[pixels] = np.rint(np.clip(colours[owner], 0, 1) * 255).astype(np.uint8)

    def blend(self, triangles: np.ndarray, colours: np.ndarray, alpha: int) -> None:
        """Keeps the fragments of a translucent part (``alpha``, its byte) that are in
        front of the opaque ones, all of which are drawn first; :meth:`image` blends
        them. Each pixel keeps only its :data:`TRANSLUCENT_LAYERS` nearest, pruned
        whenever :data:`BATCH_PIXELS` fragments have arrived, so memory is bounded by
        the image, never by the mesh."""
        for pixels, depth, owner in _fragments(triangles, self.size):
            front = depth < self.depth[pixels]
            count = int(front.sum())
            self.layers.append(
                (
                    pixels[front],
                    depth[front].astype(np.float32),
                    np.rint(np.clip(colours[owner[front]], 0, 1) * 255).astype(np.uint8),
                    np.full(count, alpha, dtype=np.uint8),
                )
            )
            self._unpruned += count
            if self._unpruned > BATCH_PIXELS:
                self._prune()

    def _prune(self) -> None:
        """Every kept fragment as one set, by pixel and nearest first, each pixel's
        :data:`TRANSLUCENT_LAYERS` nearest only."""
        pixels = np.concatenate([layer[0] for layer in self.layers])
        depth = np.concatenate([layer[1] for layer in self.layers])
        colour = np.concatenate([layer[2] for layer in self.layers])
        alpha = np.concatenate([layer[3] for layer in self.layers])
        self._unpruned = 0
        if len(pixels) == 0:
            self.layers = [(pixels, depth, colour, alpha)]
            return
        order = np.lexsort((depth, pixels))
        pixels = pixels[order]
        starts = np.flatnonzero(np.r_[True, pixels[1:] != pixels[:-1]])
        rank = np.arange(len(pixels)) - np.repeat(starts, np.diff(np.r_[starts, len(pixels)]))
        nearest = rank < TRANSLUCENT_LAYERS
        kept = order[nearest]
        self.layers = [(pixels[nearest], depth[kept], colour[kept], alpha[kept])]

    def image(self) -> np.ndarray:
        image = np.zeros((self.size * self.size, 4), dtype=np.uint8)
        image[:, :3] = self.colour
        image[np.isfinite(self.depth), 3] = 255
        if self.layers:
            self._prune()
            self._composite(image)
        return image.reshape(self.size, self.size, 4)

    def _composite(self, image: np.ndarray) -> None:
        """The kept translucent fragments over the opaque image (``over``): a
        fragment's colour counts by its alpha and by what lets through every fragment
        in front of it, the product of their (1 - alpha). :meth:`_prune` has sorted
        them by pixel, nearest first."""
        ((pixels, _, colour_bytes, alpha_bytes),) = self.layers
        if len(pixels) == 0:
            return
        colour = colour_bytes.astype(np.float64) / 255
        alpha = alpha_bytes.astype(np.float64) / 255
        starts = np.flatnonzero(np.r_[True, pixels[1:] != pixels[:-1]])
        # What the fragments in front of each one let through: a cumulative product
        # within its pixel, as sums of logs (each alpha is below 1).
        logs = np.log1p(-alpha)
        running = np.cumsum(logs)
        before = np.repeat(running[starts] - logs[starts], np.diff(np.r_[starts, len(pixels)]))
        in_front = np.exp(running - logs - before)
        lit = np.add.reduceat(colour * (alpha * in_front)[:, None], starts, axis=0)
        through = np.exp(np.add.reduceat(logs, starts))
        targets = pixels[starts]
        behind = image[targets, 3].astype(np.float64) / 255
        premultiplied = (
            lit + (image[targets, :3].astype(np.float64) / 255) * (behind * through)[:, None]
        )
        covered = 1 - (1 - behind) * through
        image[targets, :3] = np.rint(np.clip(premultiplied / covered[:, None], 0, 1) * 255)
        image[targets, 3] = np.rint(covered * 255)


def _fragments(
    triangles: np.ndarray, size: int
) -> Iterator[tuple[np.ndarray, np.ndarray, np.ndarray]]:
    """Covered pixel index, depth and triangle index, at most :data:`BATCH_PIXELS`
    candidate pixels a batch (one triangle's row is never split).

    A vectorised scanline (#3789): each pixel row a triangle crosses is tested only
    from just left of where the triangle starts on that row to just right of where it
    ends, not across the triangle's whole bounding box. An OpenSCAD mesh is mostly
    long thin triangles, whose boxes are mostly empty. Each candidate gets the exact
    barycentric test, so the margin only costs a few pixels a row.

    The order the fragments come in breaks depth ties (the last one wins, `_Canvas`).
    It is triangle by triangle, then row, then column, with the triangles ordered by
    their pixel bounding box rounded up to a power of two on each axis, then by index:
    the order the block rasteriser this replaces drew them in, so the images are the
    same bytes it drew.
    """
    xs, ys = triangles[..., 0], triangles[..., 1]
    x0 = np.clip(np.floor(_least(xs)), 0, size).astype(np.int64)
    x1 = np.clip(np.ceil(_most(xs)) + 1, 0, size).astype(np.int64)
    y0 = np.clip(np.floor(_least(ys)), 0, size).astype(np.int64)
    y1 = np.clip(np.ceil(_most(ys)) + 1, 0, size).astype(np.int64)
    width = x1 - x0
    height = y1 - y0

    ax, bx, cx = xs.T
    ay, by, cy = ys.T
    area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)

    live = np.flatnonzero((width > 0) & (height > 0) & (area != 0))
    if len(live) == 0:
        return

    block_w = 1 << np.ceil(np.log2(width[live])).astype(np.int64)
    block_h = 1 << np.ceil(np.log2(height[live])).astype(np.int64)
    order = live[np.argsort(block_w * (size + 1) + block_h, kind="stable")]

    # A row costs about 330 B at `_rows`' peak and a candidate about 80 B at
    # `_span_fragments`', so a run takes a sixteenth as many rows as a batch takes
    # candidates. Measured with tracemalloc on 2026-11-18 on an idle WSL2 machine with
    # numpy 2.5.4 (uv.lock), by calling `_rows` and `_span_fragments` alone on 20,000
    # seeded triangles at 1024 px. With a `BATCH_PIXELS` of 1 << 22 a 123,572-face
    # keychain's cover then peaked at 145 MiB: 187 MiB with a quarter, 151 MiB with the
    # whole-box rasteriser this replaced (the peak of one `render_plate_thumbnails`
    # call; the table is in PR #6631). `BATCH_PIXELS` has the peaks at its value.
    for start, stop in _runs(height[order], BATCH_PIXELS // 16):
        rows = _rows(triangles, order[start:stop], (x0, x1, y0, y1), area)
        for first, last in _runs(rows.count, BATCH_PIXELS):
            yield _span_fragments(rows, first, last, size)


def _runs(counts: np.ndarray, limit: int) -> Iterator[tuple[int, int]]:
    """Consecutive ``[start, stop)`` runs of ``counts`` that each sum to at most
    ``limit``, or hold one item when that one alone is more."""
    total = np.cumsum(counts)
    start = 0
    while start < len(counts):
        before = int(total[start - 1]) if start else 0
        stop = max(start + 1, int(np.searchsorted(total, before + limit, side="right")))
        yield start, stop
        start = stop


@dataclass(frozen=True)
class _Rows:
    """One entry per pixel row of each triangle of a batch, in drawing order: where
    its candidates start and how many there are, and the triangle's terms that are
    the same along the row."""

    owner: np.ndarray
    y: np.ndarray
    start: np.ndarray
    count: np.ndarray
    ax: np.ndarray
    ay: np.ndarray
    az: np.ndarray
    by_ay: np.ndarray
    cy_ay: np.ndarray
    bz_az: np.ndarray
    cz_az: np.ndarray
    #: ``(bx - ax) * (py - ay)`` and ``(py - ay) * (cx - ax)``: the halves of the two
    #: barycentric numerators that only the row's centre line changes.
    row_c: np.ndarray
    row_b: np.ndarray
    denominator: np.ndarray


def _rows(
    triangles: np.ndarray,
    batch: np.ndarray,
    box: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray],
    area: np.ndarray,
) -> _Rows:
    x0, x1, y0, y1 = (bound[batch] for bound in box)
    heights = y1 - y0
    local = np.repeat(np.arange(len(batch)), heights)
    y = y0[local] + (np.arange(len(local)) - np.repeat(np.cumsum(heights) - heights, heights))
    py = y + 0.5

    corner = triangles[batch][local]
    vx, vy = corner[..., 0], corner[..., 1]
    # Where the row's centre line crosses each edge, the line held inside the
    # triangle's height so a row past a vertex still gets the pixels around it.
    line = np.clip(py, _least(vy), _most(vy))[:, None]
    nx, ny = np.roll(vx, -1, axis=1), np.roll(vy, -1, axis=1)
    rise = ny - vy
    with np.errstate(divide="ignore", invalid="ignore"):
        along = (line - vy) / rise
    crosses = (rise != 0) & (along >= -1e-9) & (along <= 1 + 1e-9)
    at = vx + along * (nx - vx)
    low = _least(np.where(crosses, at, np.inf))
    high = _most(np.where(crosses, at, -np.inf))
    # A pixel's centre is at x + 0.5. One pixel of margin each side covers rounding;
    # the exact test decides, and the box keeps every candidate one the box had.
    start = np.maximum(x0[local], np.floor(low - 0.5).astype(np.int64) - 1)
    stop = np.minimum(x1[local], np.ceil(high - 0.5).astype(np.int64) + 2)

    (ax, ay, az), (bx, by, bz), (cx, cy, cz) = corner.transpose(1, 2, 0)
    return _Rows(
        owner=batch[local],
        y=y,
        start=start,
        count=np.maximum(stop - start, 0),
        ax=ax,
        ay=ay,
        az=az,
        by_ay=by - ay,
        cy_ay=cy - ay,
        bz_az=bz - az,
        cz_az=cz - az,
        row_c=(bx - ax) * (py - ay),
        row_b=(py - ay) * (cx - ax),
        denominator=area[batch][local],
    )


def _least(columns: np.ndarray) -> np.ndarray:
    """Each row's smallest of its three values: elementwise, as numpy's ``min(axis=1)``
    over three columns is several times slower."""
    least: np.ndarray = np.minimum(np.minimum(columns[:, 0], columns[:, 1]), columns[:, 2])
    return least


def _most(columns: np.ndarray) -> np.ndarray:
    most: np.ndarray = np.maximum(np.maximum(columns[:, 0], columns[:, 1]), columns[:, 2])
    return most


def _span_fragments(
    rows: _Rows, first: int, last: int, size: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """The covered pixels of rows ``first`` to ``last``: barycentric coverage and
    depth, each an operation for operation the same arithmetic as a whole-box test,
    so the same pixels pass and the same depths come out."""
    count = rows.count[first:last]
    row = np.repeat(np.arange(first, last), count)
    offset = np.cumsum(count) - count
    x = rows.start[row] + (np.arange(len(row)) - np.repeat(offset, count))
    px = x + 0.5
    ax = rows.ax[row]
    denominator = rows.denominator[row]
    # Barycentric weights of C and of B. Their signs flip together with the
    # signed area, so the inside test holds for either winding.
    wc = (rows.row_c[row] - rows.by_ay[row] * (px - ax)) / denominator
    wb = ((px - ax) * rows.cy_ay[row] - rows.row_b[row]) / denominator
    inside = (wc >= 0) & (wb >= 0) & (wc + wb <= 1)
    row, x, wc, wb = row[inside], x[inside], wc[inside], wb[inside]
    depth = rows.az[row] + wb * rows.bz_az[row] + wc * rows.cz_az[row]
    return rows.y[row] * size + x, depth, rows.owner[row]


def _downsample(image: np.ndarray, size: int) -> np.ndarray:
    """Box filter to `size`. Averaging alpha too is what feathers the silhouette.

    Colour is averaged premultiplied by alpha, then divided back out: a
    transparent sample has no colour, so averaging its (0, 0, 0) straight in
    would darken every edge pixel, and compositing darkens it again (#117).
    """
    step = image.shape[0] // size
    if step == 1:
        return image
    blocks = image.reshape(size, step, size, step, 4).astype(np.float64)
    alpha = blocks[..., 3:4] / 255.0
    mean_alpha = alpha.mean(axis=(1, 3))
    mean_colour = (blocks[..., :3] * alpha).mean(axis=(1, 3))
    colour = np.divide(
        mean_colour, mean_alpha, out=np.zeros_like(mean_colour), where=mean_alpha > 0
    )
    return np.rint(np.concatenate((colour, mean_alpha * 255.0), axis=-1)).astype(np.uint8)


def encode_png(image: np.ndarray) -> bytes:
    """An 8-bit RGBA PNG. Filter type 0 on every row: these are flat-shaded
    facets, so a predictor buys little and costs reproducibility."""
    height, width, _ = image.shape
    rows = np.hstack((np.zeros((height, 1), dtype=np.uint8), image.reshape(height, width * 4)))

    def chunk(kind: bytes, payload: bytes) -> bytes:
        body = kind + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body))

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows.tobytes(), 9))
        + chunk(b"IEND", b"")
    )


def _pick_colours(count: int) -> list[tuple[int, int, int]]:
    """One flat colour per part, its 1-based index in the low channels.

    Studio reads this image as a pixel -> object lookup, so the colours only have
    to be distinct from each other and from the transparent background. Encoding
    the index keeps the mapping readable rather than arbitrary.
    """
    return [(0, (index >> 8) & 0xFF, index & 0xFF) for index in range(1, count + 1)]


def _part_colours(parts: Sequence[ColourPart]) -> list[tuple[int, int, int]]:
    return [
        (int(part.colour[1:3], 16), int(part.colour[3:5], 16), int(part.colour[5:7], 16))
        for part in parts
    ]


def render_plate_thumbnails(parts: Sequence[ColourPart]) -> PlateThumbnails:
    if not parts:
        raise ValueError("a plate thumbnail needs at least one colour part")
    # Drawn in the colours they print, painting included (#3956); the pick map stays one
    # colour per part, as it names the parts, and opaque: it is a lookup, not a picture.
    drawn = painted_pieces(parts)
    colours = _part_colours(drawn)
    alphas = [part.alpha for part in drawn]
    supersampled = PLATE_PNG_SIZE * SUPERSAMPLE
    looking = tuple(-axis for axis in VIEW_POSITION)
    lit = _rasterise(drawn, looking, supersampled, shaded=True, colours=colours, alphas=alphas)
    top = _rasterise(
        drawn, (0.0, 0.0, -1.0), supersampled, shaded=True, colours=colours, alphas=alphas
    )
    pick = _rasterise(
        parts, (0.0, 0.0, -1.0), PLATE_PNG_SIZE, shaded=False, colours=_pick_colours(len(parts))
    )
    return PlateThumbnails(
        plate=encode_png(_downsample(lit, PLATE_PNG_SIZE)),
        plate_small=encode_png(_downsample(lit, PLATE_SMALL_PNG_SIZE)),
        top=encode_png(_downsample(top, PLATE_PNG_SIZE)),
        pick=encode_png(pick),
    )


# ── named views (#252) ───────────────────────────────────────────────────────

#: The version of how :func:`render_view` draws. A done job's view ETag hashes it
#: (`api/jobs.py` `get_job_view`), so raise it with any change to the drawing, or
#: browsers keep the old PNG for the view's whole `max-age` and revalidate it as current.
VIEW_RENDERER_VERSION = 1

#: The edge a named view may be asked for; it is rasterised at SUPERSAMPLE times it.
MIN_VIEW_SIZE = 64
MAX_VIEW_SIZE = 1024

#: The direction each named view LOOKS, in OpenSCAD's Z-up millimetres. "front"
#: stands at -Y looking +Y, as OpenSCAD's own front view does; "iso" is the plate
#: cover's 3/4 view.
ViewName = Literal["iso", "front", "back", "left", "right", "top", "bottom"]
VIEW_DIRECTIONS: dict[ViewName, tuple[float, float, float]] = {
    "iso": (-VIEW_POSITION[0], -VIEW_POSITION[1], -VIEW_POSITION[2]),
    "front": (0.0, 1.0, 0.0),
    "back": (0.0, -1.0, 0.0),
    "left": (1.0, 0.0, 0.0),
    "right": (-1.0, 0.0, 0.0),
    "top": (0.0, 0.0, -1.0),
    "bottom": (0.0, 0.0, 1.0),
}


# ── an explicit camera (#830) ────────────────────────────────────────────────

#: The named views as angles, in degrees. Azimuth turns around +Z from the front
#: (0: standing at -Y, looking +Y), counter-clockwise seen from above, so 90 is the
#: right side (+X), 180 the back and -90 (or 270) the left; elevation is above the
#: XY plane, 90 straight down from above. A camera that gives only one angle keeps
#: the named view's other one.
VIEW_ANGLES: dict[ViewName, tuple[float, float]] = {
    "iso": (
        math.degrees(math.atan2(VIEW_POSITION[0], -VIEW_POSITION[1])),
        math.degrees(math.atan2(VIEW_POSITION[2], math.hypot(VIEW_POSITION[0], VIEW_POSITION[1]))),
    ),
    "front": (0.0, 0.0),
    "back": (180.0, 0.0),
    "left": (-90.0, 0.0),
    "right": (90.0, 0.0),
    "top": (0.0, 90.0),
    "bottom": (0.0, -90.0),
}

MAX_AZIMUTH = 360.0
MAX_ELEVATION = 90.0
#: How far in a view may come; 1 frames the whole model around the target.
MAX_ZOOM = 64.0


@dataclass(frozen=True)
class Camera:
    """Where a view stands and what it frames, beyond its name.

    ``azimuth`` and ``elevation`` replace the named view's angles (:data:`VIEW_ANGLES`);
    either left out keeps the named view's. ``zoom`` magnifies the fitted frame (2 shows
    half the width). ``target`` is the point, in model mm, the view centres on, each
    coordinate left out taken from the bounding box's centre; at zoom 1 the frame
    still holds the whole model around it. The view is orthographic, so distance
    from the model changes nothing but the framing, which is ``zoom``.
    """

    azimuth: float | None = None
    elevation: float | None = None
    zoom: float = 1.0
    target: tuple[float | None, float | None, float | None] = (None, None, None)

    def check(self) -> None:
        """ValueError naming what is out of range."""
        if self.azimuth is not None and not -MAX_AZIMUTH <= self.azimuth <= MAX_AZIMUTH:
            raise ValueError(
                f"azimuth must be between {-MAX_AZIMUTH:g} and {MAX_AZIMUTH:g} degrees"
            )
        if self.elevation is not None and not -MAX_ELEVATION <= self.elevation <= MAX_ELEVATION:
            raise ValueError(
                f"elevation must be between {-MAX_ELEVATION:g} and {MAX_ELEVATION:g} degrees"
            )
        if not 1.0 <= self.zoom <= MAX_ZOOM:
            raise ValueError(f"zoom must be between 1 and {MAX_ZOOM:g}")
        if any(t is not None and not math.isfinite(t) for t in self.target):
            raise ValueError("the target must be a finite point")


@dataclass(frozen=True)
class _Look:
    #: Up for a view straight down or up; None for the named view's own (`_basis`).
    vertical_up: tuple[float, float, float] | None
    zoom: float
    target: tuple[float | None, float | None, float | None]


def _snap(value: float) -> float:
    # cos(90 deg) is 6e-17, not 0: snapped, the axis-aligned angles draw exactly
    # what the named views do. `+ 0.0` turns -0.0 into 0.0.
    return (0.0 if abs(value) < 1e-12 else value) + 0.0


def _aim(view: ViewName, camera: Camera | None) -> tuple[tuple[float, float, float], _Look | None]:
    """The direction ``view`` through ``camera`` looks, and how it frames."""
    if view not in VIEW_DIRECTIONS:
        raise ValueError(f"unknown view {view!r}")
    if camera is None:
        return VIEW_DIRECTIONS[view], None
    camera.check()
    if camera.azimuth is None and camera.elevation is None:
        return VIEW_DIRECTIONS[view], _Look(None, camera.zoom, camera.target)
    named_azimuth, named_elevation = VIEW_ANGLES[view]
    azimuth = math.radians(named_azimuth if camera.azimuth is None else camera.azimuth)
    elevation = math.radians(named_elevation if camera.elevation is None else camera.elevation)
    # It stands at `position` from the target and looks back along it. Looking
    # straight down, the image's up is away from where it stands; straight up, toward
    # it: each the limit of the Z-up framing as the view tilts that far, so a camera
    # just past `_basis`'s threshold frames as one just short of it (#2153).
    position = (
        math.sin(azimuth) * math.cos(elevation),
        -math.cos(azimuth) * math.cos(elevation),
        math.sin(elevation),
    )
    forward = (_snap(-position[0]), _snap(-position[1]), _snap(-position[2]))
    away = -1.0 if elevation < 0 else 1.0
    vertical_up = (_snap(-away * math.sin(azimuth)), _snap(away * math.cos(azimuth)), 0.0)
    return forward, _Look(vertical_up, camera.zoom, camera.target)


def render_view(
    parts: Sequence[ColourPart],
    view: ViewName,
    size: int = PLATE_PNG_SIZE,
    camera: Camera | None = None,
) -> bytes:
    """One view of ``parts`` as a shaded, antialiased RGBA PNG: the plate cover's
    rasteriser pointed along :data:`VIEW_DIRECTIONS`, or ``camera``'s angles, so a
    client -- or a vision model -- can check the geometry from more than one side."""
    if not parts:
        raise ValueError("a view needs at least one colour part")
    parts = painted_pieces(parts)
    forward, look = _aim(view, camera)
    if not MIN_VIEW_SIZE <= size <= MAX_VIEW_SIZE:
        raise ValueError(f"size must be between {MIN_VIEW_SIZE} and {MAX_VIEW_SIZE}")
    image = _rasterise(
        parts,
        forward,
        size * SUPERSAMPLE,
        shaded=True,
        colours=_part_colours(parts),
        look=look,
        alphas=[part.alpha for part in parts],
    )
    return encode_png(_downsample(image, size))


# ── per-colour breakdown (#252) ───────────────────────────────────────────────

#: A breakdown tile's edge, by default and at most.
BREAKDOWN_TILE_SIZE = 256
MAX_BREAKDOWN_TILE_SIZE = 512
#: More tiles than four AMS units have slots says the model is not a print, and the
#: image would be a mosaic nobody can read.
MAX_BREAKDOWN_COLOURS = 16
#: What every other colour is drawn in on a tile: a flat light grey, so the tile's
#: own colour stands out wherever it is and the model's shape stays readable.
GHOST_COLOUR = (215, 215, 215)


@dataclass(frozen=True)
class ColourBreakdown:
    png: bytes
    #: The tiles' colours, row by row: tile i shows where colours[i] goes.
    colours: list[str]
    columns: int


def breakdown_colours(parts: Sequence[ColourPart], order: Sequence[str] = ()) -> list[str]:
    """The distinct colours: those in ``order`` first (a job's ``colors``, extruder
    order, spec §7), then any other in the order the parts carry them."""
    present = [part.colour for part in parts]
    seen = [colour for colour in dict.fromkeys(c.upper() for c in order) if colour in present]
    for colour in present:
        if colour not in seen:
            seen.append(colour)
    return seen


def render_colour_breakdown(
    parts: Sequence[ColourPart],
    view: ViewName = "iso",
    size: int = BREAKDOWN_TILE_SIZE,
    order: Sequence[str] = (),
    *,
    deadline: float | None = None,
    camera: Camera | None = None,
) -> ColourBreakdown:
    """One tile per colour, in a near-square grid: the whole model from ``view``, with
    that colour's parts in their colour and every other part in :data:`GHOST_COLOUR`.
    Every tile is framed on the whole model, so they line up, and hidden faces stay
    hidden: a colour buried inside another shows as little or nothing, which is
    itself worth seeing before a print.

    ``deadline`` (a :func:`time.monotonic` value) is checked before each tile, and
    TimeoutError raised past it: a caller's timeout cannot stop the worker thread
    this runs in, so this stops itself within one tile of it (review of #750).
    ``camera`` turns and frames every tile as :func:`render_view`'s does."""
    if not parts:
        raise ValueError("a breakdown needs at least one colour part")
    parts = painted_pieces(parts)
    forward, look = _aim(view, camera)
    if not MIN_VIEW_SIZE <= size <= MAX_BREAKDOWN_TILE_SIZE:
        raise ValueError(f"size must be between {MIN_VIEW_SIZE} and {MAX_BREAKDOWN_TILE_SIZE}")
    colours = breakdown_colours(parts, order)
    if len(colours) > MAX_BREAKDOWN_COLOURS:
        raise ValueError(
            f"{len(colours)} colours is more than a breakdown draws ({MAX_BREAKDOWN_COLOURS})"
        )
    actual = _part_colours(parts)
    columns = math.ceil(math.sqrt(len(colours)))
    rows = math.ceil(len(colours) / columns)
    sheet = np.zeros((rows * size, columns * size, 4), dtype=np.uint8)
    for index, colour in enumerate(colours):
        if deadline is not None and time.monotonic() > deadline:
            raise TimeoutError(f"the breakdown stopped after {index} of {len(colours)} tiles")
        tinted = [
            rgb if part.colour == colour else GHOST_COLOUR
            for part, rgb in zip(parts, actual, strict=True)
        ]
        lit = _rasterise(parts, forward, size * SUPERSAMPLE, shaded=True, colours=tinted, look=look)
        row, column = divmod(index, columns)
        sheet[row * size : (row + 1) * size, column * size : (column + 1) * size] = _downsample(
            lit, size
        )
    return ColourBreakdown(png=encode_png(sheet), colours=colours, columns=columns)
