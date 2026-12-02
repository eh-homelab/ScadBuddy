"""The prime tower for a print (#3628).

The print dialog can turn Bambu Studio's prime (wipe) tower on or off for one print,
and with it on, "No sparse layers": the tower is printed only on layers that change
filament. Both reach the slicer as process overrides over the template's
``print_settings`` (#770), the channel supports use (#1899).

The keys are Bambu Studio's, from ``src/libslic3r/PrintConfig.cpp``: ``enable_prime_tower``
(coBool, "Enable" under Others → Prime tower) and ``wipe_tower_no_sparse_layers``
(coBool, "No sparse layers (experimental)", a Develop-mode option). Both are single
values in every Bambu process preset (``fdm_process_common.json``: ``"1"`` and ``"0"``),
so they are sent as they are, never shaped per extruder variant. Bambu Studio itself
still turns the tower off for a plate that prints one filament.

A process preset that has no value for one of them (a custom or non-Bambu one) gets it
anyway, with a warning that the slicer may not take it (:func:`prime_tower_warnings`).
"""

from __future__ import annotations

import asyncio
import io
import logging
from collections.abc import AsyncGenerator, Mapping
from contextlib import aclosing
from typing import Protocol

from scadbuddy.bambuddy.client import BambuddyClient, ReadPresetValues, preset_reader
from scadbuddy.bambuddy.filaments import FilamentWarning
from scadbuddy.bambuddy.filaments3mf import read_filaments
from scadbuddy.bambuddy.models import PresetRef, PresetValues
from scadbuddy.bambuddy.prime_tower_choice import PrimeTowerChoice as PrimeTowerChoice
from scadbuddy.core.problems import ApiError

logger = logging.getLogger(__name__)

#: The Bambu Studio process keys a prime tower choice sets. ``frontend/src/lib/primeTower.ts``
#: copies them (``PRIME_TOWER_KEYS``) to strike them in the template's slicer defaults;
#: a key added here goes there too, and both tests pin the list.
PRIME_TOWER_KEYS: tuple[str, ...] = ("enable_prime_tower", "wipe_tower_no_sparse_layers")


def template_keys_dropped(choice: PrimeTowerChoice | None) -> frozenset[str]:
    """The template's ``print_settings`` keys ``choice`` leaves unsent: its "No sparse
    layers" with the tower off, as the dialog strikes it (#3648 review)."""
    if choice is not None and not choice.enabled:
        return frozenset({"wipe_tower_no_sparse_layers"})
    return frozenset()


def not_resliced(choice: PrimeTowerChoice | None) -> list[FilamentWarning]:
    """A sliced 3MF queues as it is (#2671), so a tower choice for it is said not to
    apply rather than silently ignored (#3648 review)."""
    if choice is None:
        return []
    return [
        FilamentWarning(
            kind="prime-tower-not-applied",
            message=(
                "This file is already sliced, so it prints with the prime tower it was "
                "sliced with: the tower chosen here is not applied."
            ),
        )
    ]


def prime_tower_overrides(choice: PrimeTowerChoice | None) -> dict[str, str]:
    """The process overrides ``choice`` asks for: none for no choice, only
    ``enable_prime_tower`` with the tower off."""
    if choice is None:
        return {}
    if not choice.enabled:
        return {"enable_prime_tower": "0"}
    wanted = {"enable_prime_tower": "1"}
    if choice.no_sparse_layers is not None:
        wanted["wipe_tower_no_sparse_layers"] = "1" if choice.no_sparse_layers else "0"
    return wanted


def tower_asked(
    choice: PrimeTowerChoice | None, overrides: Mapping[str, object] | None = None
) -> bool | None:
    """Whether the print turns the tower on (true) or off (false), or leaves it to the
    file and the presets (``None``). The request's ``enable_prime_tower`` override wins
    over ``choice``, as it does at the slice. A list is read by its first value."""
    value = (overrides or {}).get("enable_prime_tower")
    if isinstance(value, list):
        value = value[0] if value else None
    if value is not None:
        return value != "0"
    return None if choice is None else choice.enabled


def first_value(value: object) -> object:
    """A setting's value, a list read by its first value."""
    if isinstance(value, list):
        return value[0] if value else None
    return value


def setting_flag(value: object) -> bool | None:
    """A coBool setting's value, ``None`` when it is not stated."""
    value = first_value(value)
    if value is None:
        return None
    return str(value) not in ("0", "false", "False")


def no_sparse_asked(
    choice: PrimeTowerChoice | None,
    overrides: Mapping[str, object],
    template: Mapping[str, object],
) -> bool:
    """Whether the slice compacts the prime tower with "No sparse layers", which is when
    the slicer keeps that option's keep-out and rod band round it.

    The option is the template's ``print_settings``, then the print's ``choice``, then
    its process ``overrides``, as the slice lays them over each other (#2998: an
    explicit override wins), and off when none of them states it. The file's own
    ``wipe_tower_no_sparse_layers`` is never read: the slice loads a process preset with
    ``--load-settings``, and a loaded process replaces every key of the file's
    (``update_full_config`` with ``update_all`` in ``src/BambuStudio.cpp`` at
    v02.08.02.61), and every BBL process preset states ``"0"``
    (``fdm_process_common.json``). Preview slice 576 of library file 1000001853 (prod,
    2026-12-02) states ``"1"`` and sliced a tower that the option refuses (slice 578).

    The slicer then compacts the tower, and checks its clearance, only with
    ``timelapse_type`` not smooth (``"1"``), ``enable_wrapping_detection`` off
    (``wipe_tower_sparse_layers_skipped`` in ``src/libslic3r/GCode/WipeTower.cpp``) and
    ``print_sequence`` by layer (``Print::compacted_wipe_tower_clearance_valid`` in
    ``src/libslic3r/Print.cpp``), all at v02.08.02.61. Those keys are read from the same
    layers; one the process preset alone sets is not known here, and leaves the option
    as asked."""
    tower = tower_asked(choice, overrides)
    if tower is None:
        tower = setting_flag(template.get("enable_prime_tower"))
    if tower is False:
        return False
    asked = setting_flag(template.get("wipe_tower_no_sparse_layers")) or False
    if choice is not None and choice.no_sparse_layers is not None:
        asked = choice.no_sparse_layers
    stated = setting_flag(overrides.get("wipe_tower_no_sparse_layers"))
    if not (stated if stated is not None else asked):
        return False

    def last(key: str) -> object:
        value = first_value(overrides.get(key))
        return value if value is not None else first_value(template.get(key))

    return (
        str(last("timelapse_type")) != "1"
        and setting_flag(last("enable_wrapping_detection")) is not True
        and str(last("print_sequence")) != "by object"
    )


class TowerRequest(Protocol):
    """What a print asks of the tower: ``PrintRunRequest``, and ``AnalysisRequest``,
    which carries the run's own (``api/accepted_fixes.py`` ``analysis_request``)."""

    @property
    def prime_tower(self) -> PrimeTowerChoice | None: ...

    @property
    def print_sequence(self) -> str | None: ...

    def overrides(self) -> Mapping[str, object]: ...


def tower_overrides(request: TowerRequest) -> dict[str, object]:
    """The request's process overrides over its ``print_sequence`` shorthand, as the slice
    gets them: the keys that decide the tower the slice builds (``print_run.check_tower``,
    and the copy laid out for the run, ``send.Target.no_sparse_layers``)."""
    shorthand = {} if request.print_sequence is None else {"print_sequence": request.print_sequence}
    return {**shorthand, **request.overrides()}


def slice_no_sparse(request: TowerRequest, template: Mapping[str, object]) -> bool:
    """:func:`no_sparse_asked` for ``request`` over the template's ``print_settings``
    (``template``): what the send lays the copy out with (``print_run.plan_run``), and
    what plate fit (SB4001) judges, so the two cannot disagree."""
    return no_sparse_asked(request.prime_tower, tower_overrides(request), template)


def file_tower_overrides(
    stated_off: bool, choice: PrimeTowerChoice | None, overrides: Mapping[str, object] | None
) -> dict[str, str]:
    """The process override that keeps a file's stated tower off (#3770). The slicer
    slices with a process preset that replaces the file's own ``enable_prime_tower``, so
    a file that states it off (``bambu3mf.stated_tower_off``: an Arrange packed with no
    room for a tower) gets ``"0"`` here, unless the print itself says on or off
    (:func:`tower_asked`)."""
    if stated_off and tower_asked(choice, overrides) is None:
        return {"enable_prime_tower": "0"}
    return {}


def tower_wanted(
    choice: PrimeTowerChoice | None, overrides: Mapping[str, object] | None = None
) -> dict[str, str]:
    """What ``choice`` sets that the request's ``process_overrides`` (#2998) leave to
    it: a tower key the request sets wins at the slice and is judged as an override
    (``override_warnings``), and ``enable_prime_tower`` overridden to ``"0"`` leaves no
    tower to judge."""
    overrides = overrides or {}
    if overrides.get("enable_prime_tower") == "0":
        return {}
    return {
        key: value for key, value in prime_tower_overrides(choice).items() if key not in overrides
    }


async def prime_tower_warnings(
    client: BambuddyClient | None,
    process: PresetRef | None,
    choice: PrimeTowerChoice | None,
    *,
    read: ReadPresetValues | None = None,
    overrides: Mapping[str, object] | None = None,
) -> list[FilamentWarning]:
    """A warning naming each setting ``choice`` sends that the process preset has no
    value for, as supports warn (#1899). Never refuses, and the setting still goes.
    A key the request's ``overrides`` set is not ``choice``'s (:func:`tower_wanted`).

    Nothing is said when the preset cannot be read: both keys are single values, so
    there is no shape to get wrong, and every Bambu preset has them."""
    wanted = tower_wanted(choice, overrides)
    if not wanted or process is None:
        return []
    try:
        answer = await preset_reader(client, read)(process)
    except ApiError:
        return []
    if not answer.resolved:
        return []
    missing = [key for key in wanted if key not in answer.values]
    if not missing:
        return []
    effects = "; ".join(f"{key} ({_UNKNOWN_EFFECT[key][wanted[key] == '1']})" for key in missing)
    return [
        FilamentWarning(
            kind="prime-tower-unconfirmed",
            message=(
                "The process preset has no value for these, so they are sent anyway, and a "
                f"slicer that does not know one prints as if it were not: {effects}."
            ),
        )
    ]


#: What a slicer that does not know a key prints instead, by whether it was asked on.
_UNKNOWN_EFFECT: dict[str, tuple[str, str]] = {
    "enable_prime_tower": ("the tower may still be printed", "no tower may be printed"),
    "wipe_tower_no_sparse_layers": (
        "the tower may skip layers with no filament change",
        "the tower keeps its sparse layers",
    ),
}


#: The start of Bambu Studio's refusal of a plate whose objects collide: its CLI's
#: ``cli_errors`` for ``CLI_OBJECT_COLLISION_IN_LAYER_PRINT`` (-64) and
#: ``CLI_OBJECT_COLLISION_IN_SEQ_PRINT`` (-63, "... when using print-by-object mode"),
#: which ``print->validate`` gives for a prime tower on an object or objects that
#: overlap (``src/BambuStudio.cpp`` at v02.08.02.61, lines 163-164 and 6994-7007). The
#: plate fails: the slicer writes no file.
OBJECT_CONFLICT_TEXT = "Object conflicts were detected"
_BY_OBJECT_TEXT = "print-by-object"


def object_conflict_warning(failure: str | None, plate_id: int) -> FilamentWarning | None:
    """One ``object-conflict`` warning for ``plate_id`` when a slice's ``failure`` is
    Bambu Studio's "Object conflicts were detected" (#6732, #3770 P4), else ``None``.
    The native slicer and Bambuddy's both pass the CLI's text on in their failure, so
    the text is matched, never a return code that only the native worker keeps."""
    if not failure or OBJECT_CONFLICT_TEXT.casefold() not in failure.casefold():
        return None
    if _BY_OBJECT_TEXT in failure.casefold():
        fix = "Move the objects further apart, as a print by object needs room round each."
        what = "objects too close together for a print by object"
    else:
        fix = "Move the prime tower clear of the objects, or move the objects apart."
        what = "the prime tower stands on an object, or objects overlap"
    return FilamentWarning(
        kind="object-conflict",
        plate_id=plate_id,
        message=f"Plate {plate_id}: the slicer found {what}. {fix}",
    )


#: A sliced file past this is not read for its prime tower, as the dialog bounds it.
MAX_SLICED_BYTES = 128 * 1024 * 1024


class SlicedFiles(Protocol):
    """The reads :func:`tower_dropped` makes; ``BambuddyClient`` is one."""

    def download_library_file(self, file_id: int) -> AsyncGenerator[bytes]: ...

    async def preset_values(self, ref: PresetRef) -> PresetValues: ...


async def tower_dropped(
    client: SlicedFiles,
    *,
    sliced: int,
    plate_id: int,
    process: PresetRef,
    process_overrides: Mapping[str, object],
) -> list[FilamentWarning]:
    """Say so when Bambuddy's slice of ``plate_id`` came back with no prime tower that
    was asked for, on a plate printing two or more filaments (#3962). Bambu Studio's CLI
    turns the tower off when every slot's preset has one name, and per-slot presets
    (``slot_presets``) are what keeps it; this is how a slot that kept the shared one
    shows. A warning, never a refusal, and it never raises: an unread file says nothing.

    Asked for means ``enable_prime_tower`` ``"1"`` among the plan's process overrides,
    or none at all, the slice's value not its system parent's
    (:attr:`SlicedProfile.prime_tower_changed`) and ``process``'s own value ``"1"``: a
    user preset that turns the tower off differs from its parent too (#4648), so the
    preset is read, and one that cannot be read says nothing. A plate asked to print no
    tower is not read."""
    asked = process_overrides.get("enable_prime_tower")
    if asked == "0":
        return []
    try:
        data = bytearray()
        async with aclosing(client.download_library_file(sliced)) as chunks:
            async for chunk in chunks:
                data += chunk
                if len(data) > MAX_SLICED_BYTES:
                    return []
        read = await asyncio.to_thread(read_filaments, io.BytesIO(bytes(data)), sliced=True)
    except Exception as error:
        logger.info(
            "the sliced file's prime tower could not be read",
            extra={"library_file_id": sliced, "error": type(error).__name__},
        )
        return []
    profile = read.profile
    if profile is None or profile.prime_tower is not False:
        return []
    if asked != "1" and not profile.prime_tower_changed:
        return []
    plate = read.sliced.get(plate_id)
    if plate is None and len(read.sliced) == 1:
        plate = next(iter(read.sliced.values()))
    filaments = len({filament.slot_id for filament in plate or []})
    if filaments < 2:
        return []
    if asked != "1" and not await _process_tower_on(client, process):
        return []
    return [
        FilamentWarning(
            kind="prime-tower-not-applied",
            message=(
                f"Bambuddy's slicer dropped the prime tower from plate {plate_id}, which"
                f" prints {filaments} filaments: the tower was asked for, and the sliced"
                " file has none. Its slicer usually does this when the filament slots"
                " share one preset."
            ),
        )
    ]


async def _process_tower_on(client: SlicedFiles, process: PresetRef) -> bool:
    """Whether ``process``'s own ``enable_prime_tower`` is ``"1"``; ``False`` when it
    cannot be read. A second Bambuddy call (``GET /slicer/preset-values``, scope
    ``MANAGE_LIBRARY``), made only for a tower dropped with no override: a key without
    that scope, or a sidecar that cannot flatten the preset, says nothing rather than a
    warning that may be false (#4648)."""
    try:
        answer = await client.preset_values(process)
    except Exception as error:
        logger.info(
            "the process preset's prime tower could not be read",
            extra={"source": process.source, "error": type(error).__name__},
        )
        return False
    value = answer.values.get("enable_prime_tower")
    if isinstance(value, list):
        value = value[0] if value else None
    return answer.resolved and value == "1"
