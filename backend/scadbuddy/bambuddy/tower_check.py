"""The prime tower judged before a slice (#6758, #3770 P3).

The send moves an author's tower that stands on its objects, or that an extruder cannot
reach (:func:`~scadbuddy.bambuddy.send.towers_within_reach`, #6691). It judges the tower
at the file's own size and with the print's "No sparse layers"
(:func:`~scadbuddy.bambuddy.prime_tower.no_sparse_asked`). The print dialog can choose
another size: a rib wall off, another width. Then the slicer can still refuse the plate
with "Object conflicts were detected" (#6734). This module judges the tower by the
settings the print chose, on the file as the send lays it out, with the same parts the
send uses (:func:`~scadbuddy.render.plate.tower_footprint`,
:func:`~scadbuddy.render.plate.tower_beside`, ``send._tower_on``). The dialog's check
and the agent's ``print_output`` read the answer, and the fix is a generic process
override, ``wipe_tower_x``/``wipe_tower_y`` (#2998), one value per plate as Bambu Studio
stores them. The slicer's CLI writes each key of the process preset over the file's
(``update_full_config`` in ``src/BambuStudio.cpp`` at v02.08.02.61,
https://github.com/bambulab/BambuStudio/blob/v02.08.02.61/src/BambuStudio.cpp#L3132-L3194),
so those two keys replace the file's tower places.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import io
import logging
import math
import threading
import zipfile
from collections import OrderedDict
from collections.abc import Mapping, Sequence
from functools import partial
from typing import Literal

from pydantic import BaseModel, Field

from scadbuddy.bambuddy.errors import LAYOUT_BUSY_PROBLEM, PLATE_FIT_PROBLEM
from scadbuddy.bambuddy.layout_child import LayoutChildFailedError
from scadbuddy.bambuddy.prime_tower import (
    PrimeTowerChoice,
    first_value,
    no_sparse_asked,
    setting_flag,
    tower_asked,
)
from scadbuddy.bambuddy.send import (
    LayoutRefusedError,
    Target,
    _laid_out_for,
    _refusing,
    _source_bed,
    _tower_on,
    _tower_value,
    checks_in_child,
    file_tower,
    laid_out_for,
    plate_filaments,
    written_spot,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span, traced_thread
from scadbuddy.render.bambu3mf import (
    layout_of,
    plate_origin,
    read_project_settings,
    stated_tower_off,
)
from scadbuddy.render.objects3mf import UnreadableObjectsError, plate_boxes
from scadbuddy.render.plate import (
    SIDE_SCRAPE_LENGTH,
    SIDE_SCRAPE_WALL_GAP,
    PlateGeometry,
    Rect,
    TowerSettings,
    tower_beside,
    tower_footprint,
    tower_reaches,
)

logger = logging.getLogger(__name__)

#: Why a tower conflicts: it overlaps the objects (with its brim), it stands inside the
#: "No sparse layers" keep-out of them, or not every extruder reaches it.
ConflictReason = Literal["on-objects", "keep-out", "unreachable"]

#: The process keys the fix writes. Bambu Studio's per-plate ``coFloats``.
TOWER_PLACE_KEYS: tuple[str, str] = ("wipe_tower_x", "wipe_tower_y")


#: The files laid out for a check, kept by the payload's sha256, the printer's plate
#: (``plate_for`` its model), ``tower_on`` and ``no_sparse_layers``. The dialog checks on
#: every setting change, and a layout (a replate or an author's layout, then a rezip) is
#: the same for the same key (#6796). At most ``LAID_OUT_KEPT`` files and
#: ``LAID_OUT_BYTES`` in all, the least recently used first out. The checks run in
#: threads (``asyncio.to_thread``), so a lock guards it.
_LaidOutKey = tuple[str, PlateGeometry, bool, bool]
_LAID_OUT: OrderedDict[_LaidOutKey, bytes] = OrderedDict()
_LAID_OUT_LOCK = threading.Lock()
LAID_OUT_KEPT = 8
LAID_OUT_BYTES = 64 * 1024 * 1024


def _keep_laid_out(key: _LaidOutKey, laid: bytes) -> None:
    """Keep ``laid`` under ``key``, dropping the least recently used past the bounds. A
    file larger than ``LAID_OUT_BYTES`` alone is not kept."""
    if len(laid) > LAID_OUT_BYTES:
        return
    with _LAID_OUT_LOCK:
        _LAID_OUT[key] = laid
        _LAID_OUT.move_to_end(key)
        total = sum(len(kept) for kept in _LAID_OUT.values())
        while len(_LAID_OUT) > LAID_OUT_KEPT or total > LAID_OUT_BYTES:
            _, dropped = _LAID_OUT.popitem(last=False)
            total -= len(dropped)


def forget_laid_out() -> None:
    """Drop every kept laid-out file."""
    with _LAID_OUT_LOCK:
        _LAID_OUT.clear()


def _laid_out(
    payload: bytes, plate: PlateGeometry, tower_on: bool, no_sparse_layers: bool
) -> bytes:
    """``send._laid_out_for`` for the check, kept by :data:`_LAID_OUT`. The check sets
    only ``plate``, ``tower_on`` and ``no_sparse_layers`` of the target."""
    with span("tower_check.layout") as current:
        key = (hashlib.sha256(payload).hexdigest(), plate, tower_on, no_sparse_layers)
        with _LAID_OUT_LOCK:
            kept = _LAID_OUT.get(key)
            if kept is not None:
                _LAID_OUT.move_to_end(key)
        current.set_attribute("scadbuddy.cache.hit", kept is not None)
        if kept is not None:
            return kept
        laid = _laid_out_for(
            payload, Target(plate, tower_on=tower_on, no_sparse_layers=no_sparse_layers)
        )
        _keep_laid_out(key, laid)
        return laid


class TowerConflict(BaseModel):
    """One plate whose prime tower the slicer would refuse."""

    plate_id: int
    reason: ConflictReason
    #: The tower's ``wipe_tower_x``/``_y`` now.
    x: float
    y: float
    #: A free spot for it (:func:`~scadbuddy.render.plate.tower_beside`, as the fix
    #: writes it), or ``None`` when no edge of the plate has room.
    move_x: float | None = None
    move_y: float | None = None
    message: str


class TowerCheck(BaseModel):
    """The prime tower on each plate the print slices, judged before the slice."""

    conflicts: list[TowerConflict] = Field(default_factory=list)
    #: The process overrides that move each conflicting tower to its free spot and keep
    #: the other plates' towers where they are: ``wipe_tower_x`` and ``wipe_tower_y``, one
    #: value per plate. ``None`` when no tower conflicts or none can move.
    fix: dict[str, list[str]] | None = None


def _width(value: object) -> float | None:
    try:
        width = float(str(first_value(value)))
    except ValueError:
        return None
    return width if math.isfinite(width) and width > 0 else None


def _number(value: object) -> float | None:
    try:
        number = float(str(first_value(value)))
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def _side_scrape(layers: Sequence[Mapping[str, object]]) -> float:
    """How far the side scrape takes the nozzle outside the tower, mm, as the last of
    ``layers`` that states each key sets it: ``prime_tower_side_scrape_wall_gap`` +
    ``prime_tower_side_scrape_length`` with ``prime_tower_side_scrape`` on, else 0
    (``prime_tower_side_scrape_margin``, ``src/libslic3r/GCode/WipeTower.cpp`` at
    v02.09.02.62, #8327). A key no layer states is Bambu Studio's default."""
    on = False
    gap, length = SIDE_SCRAPE_WALL_GAP, SIDE_SCRAPE_LENGTH
    for layer in layers:
        flag = setting_flag(layer.get("prime_tower_side_scrape"))
        on = flag if flag is not None else on
        stated_gap = _number(layer.get("prime_tower_side_scrape_wall_gap"))
        gap = stated_gap if stated_gap is not None else gap
        stated_length = _number(layer.get("prime_tower_side_scrape_length"))
        length = stated_length if stated_length is not None else length
    return max(0.0, gap + length) if on else 0.0


def chosen_tower(
    stated: TowerSettings,
    choice: PrimeTowerChoice | None,
    overrides: Mapping[str, object],
    template: Mapping[str, object],
) -> TowerSettings:
    """The tower the slice builds: ``stated`` (the file's, ``send.file_tower``) with the
    template's ``print_settings`` over it, then the print's ``choice``, then its process
    overrides, as the slice lays them over each other (#2998: an explicit override wins).

    "No sparse layers" is :func:`~scadbuddy.bambuddy.prime_tower.no_sparse_asked`, never
    the file's own value. The side scrape (:func:`_side_scrape`) is the template's and the
    overrides', never the file's: the slice's process preset replaces the file's keys."""
    no_sparse = no_sparse_asked(choice, overrides, template)
    rib_wall = stated.rib_wall
    width = stated.width
    for layer in (template, overrides):
        rib = setting_flag(layer.get("prime_tower_rib_wall"))
        rib_wall = rib if rib is not None else rib_wall
        width = _width(layer.get("prime_tower_width")) or width
    return dataclasses.replace(
        stated,
        no_sparse_layers=no_sparse,
        rib_wall=rib_wall,
        width=width,
        side_scrape=_side_scrape((template, overrides)),
    )


def _places(
    settings: Mapping[str, object],
    overrides: Mapping[str, object],
    template: Mapping[str, object],
) -> list[tuple[float, float]] | None:
    """Each plate's ``wipe_tower_x``/``_y``: the file's, with the template's
    ``print_settings`` over them, then the overrides', as :func:`chosen_tower` layers the
    other tower keys (#6796). A layer shorter than the file reads past its end as its
    first value, as Bambu Studio's ``get_at`` does. ``None`` when the file states no
    tower place."""
    xs, ys = settings.get("wipe_tower_x"), settings.get("wipe_tower_y")
    if not isinstance(xs, list) or not isinstance(ys, list) or len(xs) != len(ys) or not xs:
        return None
    try:
        places = [(float(x), float(y)) for x, y in zip(xs, ys, strict=True)]
        for layer in (template, overrides):
            for axis, key in enumerate(TOWER_PLACE_KEYS):
                given = layer.get(key)
                if given is None:
                    continue
                values = [float(str(v)) for v in (given if isinstance(given, list) else [given])]
                if not values:
                    continue
                for index, place in enumerate(places):
                    value = values[index] if index < len(values) else values[0]
                    places[index] = (value, place[1]) if axis == 0 else (place[0], value)
    except (TypeError, ValueError):
        return None
    return places


def _message(
    plate_id: int,
    reason: ConflictReason,
    keep_out: float,
    move: object,
    *,
    in_band: bool,
    scrape_only: bool = False,
) -> str:
    """The conflict said for a person. ``in_band``: a keep-out conflict only because tall
    objects share the tower's rod band (``TowerFootprint.rod_gap``). ``scrape_only``: an
    on-objects conflict only because the side scrape's ring (``TowerFootprint.side_scrape``)
    reaches the objects, the tower with its brim clear of them (#9639)."""
    keep_out_text = (
        "the prime tower is level on Y with objects too tall to pass under the gantry rod with"
        ' "No sparse layers"'
        if in_band
        else f'the prime tower is closer to the objects than the {keep_out:.0f} mm "No sparse'
        ' layers" needs'
    )
    what = {
        "on-objects": "the prime tower's side scrape reaches the objects"
        if scrape_only
        else "the prime tower stands on the objects",
        "keep-out": keep_out_text,
        "unreachable": "the prime tower is where not every extruder reaches",
    }[reason]
    fix = (
        "Move the prime tower to a free spot."
        if move is not None
        else 'No free spot on this plate fits the tower. Turn off "No sparse layers", or'
        " move the objects."
    )
    return f"Plate {plate_id}: {what}. {fix}"


def _free_spot(
    objects: Rect, plate: PlateGeometry, height: float, tower: TowerSettings
) -> tuple[float, float] | None:
    """:func:`~scadbuddy.render.plate.tower_beside`'s spot as the fix writes it
    (:func:`~scadbuddy.bambuddy.send.written_spot`), or ``None`` when no rounding of it
    passes the tests :func:`judge_towers` judges a tower by. The fix sent back is judged
    again, so a spot that failed would be offered for ever (2026-12-01: x 31.032445072,
    sent as 31.032)."""
    spot = tower_beside(objects, plate, height, tower)
    if spot is None:
        return None
    return written_spot(spot, plate, height, tower, objects)


def judge_towers(
    laid_out: bytes,
    plate: PlateGeometry,
    asked: TowerSettings | None,
    overrides: Mapping[str, object],
    plates: Sequence[int] | None,
    template: Mapping[str, object] | None = None,
) -> TowerCheck:
    """Each tower of ``laid_out`` (a file as the send lays it out for ``plate``), judged
    as :func:`~scadbuddy.bambuddy.send.towers_within_reach` judges one, but at the size
    and keep-out ``asked`` gives (``None``: the file's own size, ``send.file_tower``, with
    "No sparse layers" off), for the filaments each plate prints with
    (``send.plate_filaments``, #8237), and at
    the place ``overrides`` give over the ``template``'s ``print_settings``. Only
    ``plates`` (``None``: all) are judged. A file whose objects, project settings or tower
    places cannot be read has no conflicts: the slicer then says why."""
    try:
        with zipfile.ZipFile(io.BytesIO(laid_out)) as archive:
            settings = read_project_settings(archive)
    except (KeyError, zipfile.BadZipFile, ValueError):
        return TowerCheck()
    if not isinstance(settings, dict):
        return TowerCheck()
    places = _places(settings, overrides, template or {})
    bed = _source_bed(settings)
    if places is None or bed is None:
        return TowerCheck()
    stated = asked or file_tower(settings)
    try:
        with span("tower_check.plate_boxes"):
            read = plate_boxes(laid_out)
    except UnreadableObjectsError:
        return TowerCheck()
    filaments = plate_filaments(laid_out)
    source = PlateGeometry(
        model=None, size=bed, usable=Rect(0, 0, *bed), exclusions=(), extruders=1, height=0
    )
    moved = list(places)
    conflicts: list[TowerConflict] = []
    for index, place in enumerate(places, start=1):
        if index > read.count or index not in read.boxes:
            continue
        if plates is not None and index not in plates:
            continue
        tower = dataclasses.replace(stated, filaments=filaments.get(index, stated.filaments))
        low, high = read.boxes[index]
        height = float(high[2] - low[2])
        ox, oy = plate_origin(index, read.count, source)
        objects = Rect(
            float(low[0] - ox), float(low[1] - oy), float(high[0] - ox), float(high[1] - oy)
        )
        footprint = tower_footprint(plate, height, tower)
        reason: ConflictReason
        no_band = dataclasses.replace(footprint, rod_gap=0.0)
        if not tower_reaches(place, plate, height, tower):
            reason = "unreachable"
        elif _tower_on(place, dataclasses.replace(no_band, keep_out=0.0), objects):
            reason = "on-objects"
        elif _tower_on(place, footprint, objects):
            reason = "keep-out"
        else:
            continue
        in_band = reason == "keep-out" and not _tower_on(place, no_band, objects)
        scrape_only = reason == "on-objects" and not _tower_on(
            place, dataclasses.replace(no_band, keep_out=0.0, side_scrape=0.0), objects
        )
        spot = _free_spot(objects, plate, height, tower)
        if spot is not None:
            moved[index - 1] = spot
        conflicts.append(
            TowerConflict(
                plate_id=index,
                reason=reason,
                x=place[0],
                y=place[1],
                move_x=spot[0] if spot is not None else None,
                move_y=spot[1] if spot is not None else None,
                message=_message(
                    index,
                    reason,
                    footprint.keep_out,
                    spot,
                    in_band=in_band,
                    scrape_only=scrape_only,
                ),
            )
        )
    fix = (
        {
            "wipe_tower_x": [_tower_value(x) for x, _ in moved],
            "wipe_tower_y": [_tower_value(y) for _, y in moved],
        }
        if moved != places
        else None
    )
    return TowerCheck(conflicts=conflicts, fix=fix)


def tower_target(
    payload: bytes,
    plate: PlateGeometry,
    *,
    choice: PrimeTowerChoice | None,
    overrides: Mapping[str, object],
    template: Mapping[str, object],
) -> Target | None:
    """What the tower check lays ``payload`` out for: ``plate``, with room for the
    tower when the print turns on a tower the file states off, and the print's "No
    sparse layers". ``None`` when there is no tower to judge: no printer chosen, the
    print turns the tower off (or leaves off a file that states it off), or the file is
    printed as it is."""
    if plate.model is None or layout_of(payload) == "as_is":
        return None
    asked = tower_asked(choice, overrides)
    if asked is None and setting_flag(template.get("enable_prime_tower")) is False:
        asked = False
    stated_off = stated_tower_off(payload)
    if asked is False or (asked is None and stated_off):
        return None
    return Target(
        plate,
        tower_on=stated_off and asked is True,
        no_sparse_layers=no_sparse_asked(choice, overrides, template),
    )


def tower_check(
    payload: bytes,
    plate: PlateGeometry,
    *,
    choice: PrimeTowerChoice | None,
    overrides: Mapping[str, object],
    template: Mapping[str, object],
    plates: Sequence[int] | None,
) -> TowerCheck | None:
    """The prime tower of the file ``payload`` for a print on ``plate`` with the chosen
    tower (``choice``, the request's process ``overrides`` and the template's
    ``print_settings``), judged before the slice. The file is laid out as the send lays
    it out (``send._laid_out_for``), so a tower the send moves is judged where it goes.

    ``None`` when there is no tower to judge (:func:`tower_target`), or the file does
    not fit the plate (the plate-fit check says that). A file whose layout raises is
    `send.LayoutRefusedError` (#10311), which the print check says as an error.
    Blocking, with the layout in the caller's thread; :func:`tower_checked` runs the
    layout where the process's layouts run."""
    target = tower_target(payload, plate, choice=choice, overrides=overrides, template=template)
    if target is None:
        return None
    try:
        laid = _refusing(_laid_out, payload, plate, target.tower_on, target.no_sparse_layers)
    except LayoutRefusedError:
        raise  # the file cannot be laid out: the run would end the same way
    except ApiError:
        return None  # it does not fit: the plate-fit check and the run say why
    return _judged(
        laid, plate, choice=choice, overrides=overrides, template=template, plates=plates
    )


class TowerLayoutBusyError(Exception):
    """The server did not end the layout a tower check reads: it was too busy
    (`bambuddy/layout_child.py` `LAYOUT_BUSY_PROBLEM`), or the layout's process gave no
    answer or could not be started. Nothing was judged, and a later check may judge
    it."""


async def tower_checked(
    payload: bytes,
    plate: PlateGeometry,
    *,
    choice: PrimeTowerChoice | None,
    overrides: Mapping[str, object],
    template: Mapping[str, object],
    plates: Sequence[int] | None,
) -> TowerCheck | None:
    """:func:`tower_check` off the event loop, with the layout where the process's
    layouts run (#10249): in a process whose layouts are set (`send.use_layouts`, the
    API's `bambuddy/layout_child.py` `ChildLayouts`) a file that is not small
    (`send.checks_in_child`) is laid out in a child process, which callers of the same
    file, plate and tower room share and which the process keeps as a file; the
    judgement then reads that file in a thread. Any other layout runs in a thread, kept
    by :data:`_LAID_OUT`.

    A layout that does not fit the plate, and one the server stopped (a file too large
    for it to lay out), judge nothing, as in :func:`tower_check`: the plate-fit check
    and the run say why. A file whose layout raises is `send.LayoutRefusedError`
    (#10311), as in :func:`tower_check`. `TowerLayoutBusyError` when the server was too
    busy to end the layout, or the layout's process gave no answer or could not be
    started."""
    target = await traced_thread(
        "tower_check.target",
        partial(
            tower_target, payload, plate, choice=choice, overrides=overrides, template=template
        ),
    )
    if target is None:
        return None
    try:
        if await asyncio.to_thread(checks_in_child, payload):
            with span("tower_check.layout") as current:
                current.set_attribute("scadbuddy.layout.child", True)
                laid = await laid_out_for(payload, target)
        else:
            laid = await asyncio.to_thread(
                _refusing, _laid_out, payload, plate, target.tower_on, target.no_sparse_layers
            )
    except LayoutRefusedError:
        raise  # the file cannot be laid out: the run would end the same way
    except (LayoutChildFailedError, OSError) as failed:
        # The child gave no answer, or could not be started (no memory or process for
        # it): nothing was laid out and a retry may succeed, as for a busy server.
        logger.warning("a tower check's layout child failed: %s", type(failed).__name__)
        raise TowerLayoutBusyError(str(failed)) from None
    except ApiError as refused:
        if refused.type == LAYOUT_BUSY_PROBLEM:
            raise TowerLayoutBusyError(refused.detail) from None
        if refused.type != PLATE_FIT_PROBLEM:
            logger.warning("a tower check's layout was refused: %s", refused.detail)
        return None  # the plate-fit check and the run say why
    except (LayoutChildFailedError, OSError) as failed:
        logger.warning("a tower check's layout child failed: %s", failed)
        raise TowerLayoutBusyError(str(failed)) from failed
    return await traced_thread(
        "tower_check.judge",
        partial(
            _judged,
            laid,
            plate,
            choice=choice,
            overrides=overrides,
            template=template,
            plates=plates,
        ),
    )


def _judged(
    laid: bytes,
    plate: PlateGeometry,
    *,
    choice: PrimeTowerChoice | None,
    overrides: Mapping[str, object],
    template: Mapping[str, object],
    plates: Sequence[int] | None,
) -> TowerCheck | None:
    """The towers of the laid-out file ``laid``, judged for the chosen tower."""
    try:
        with zipfile.ZipFile(io.BytesIO(laid)) as archive:
            settings = read_project_settings(archive)
    except (KeyError, ValueError):
        return None  # as judge_towers: the slicer says why it refuses the file (#6813)
    if not isinstance(settings, dict):
        return None
    return judge_towers(
        laid,
        plate,
        chosen_tower(file_tower(settings), choice, overrides, template),
        overrides,
        plates,
        template,
    )
