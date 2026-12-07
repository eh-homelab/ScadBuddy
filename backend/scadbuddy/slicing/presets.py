"""A slice plan's presets as the files the native slicer loads (#3822, spec 2026-10-16
§5): one machine, one process and one filament JSON per slot, each flattened.

Built in an activity, never in a workflow: the files are tens of kilobytes each, and
:class:`PresetFiles` never crosses a history (each is stored as a blob).

Where a preset comes from:

- ``standard`` and ``cloud`` presets are Bambu Studio's own, read from the image's BBL
  tree (:class:`~scadbuddy.slicing.profiles.Profiles`) by id, then by the name
  Bambuddy's catalogue gives the id.
- A process preset that is not in the tree (a cloud user preset, or a ``standard`` one
  this image's Bambu Studio does not ship) takes Bambuddy's flattened values (``GET
  /slicer/preset-values``). Bambuddy's slicer may carry other profiles than the image's
  (02.08.00.06 against 02.08.00.05 on 2026-10-18), so such a slice's key carries a digest
  of the process file it wrote (:attr:`PresetFiles.from_bambuddy`,
  :func:`native_preset_key`), never only the image's version. Bambuddy's values route
  serves no other slot: it answers ``GET /slicer/preset-values?slot=filament`` with
  ``400 "Only the 'process' slot is supported"`` (measured 2026-09-27, and again
  2026-10-18 against the live ``ghcr.io/maziggy/bambuddy:daily@sha256:99684c2f…`` with
  ``source=cloud&id=GFSB00_22``), so a cloud user preset in the printer or filament slot
  is refused.
- A ``local`` filament or process ref ``sb-<id>`` is ScadBuddy's own preset of that
  slot's kind (#7176, #9991, :attr:`Profiles.own`, `slicing/own_presets.py`,
  :func:`own_flat`): its current document, flattened over the tree by its ``inherits``
  (:meth:`Profiles.flatten_over`), so a parent this Bambu Studio lacks refuses it, naming
  the parent, rather than slicing a document that the CLI would fill from its defaults.
  A preset of the other kind is refused as one ScadBuddy does not have. It is never read
  from Bambuddy. Its key carries the built file's digest in the same ``from_bambuddy``
  slot, so a new version slices again.
- Any other ``local`` ref is a Bambuddy local preset, of any slot, and is refused (#7244,
  the owner's decision of 2026-11-23: ScadBuddy owns its presets, and the native slicer
  reads no Bambuddy local preset, from a copy or from Bambuddy). A filament one is
  imported into ScadBuddy's own first (``POST /filament/presets/bambuddy-import``).
- ``orca_cloud`` presets are OrcaSlicer's, not Bambu Studio's, and are refused.

The plate type goes in the process file's ``curr_bed_type``: the v02.08.02.61 CLI has
no plate-type option (``AppRun --help`` lists none), and a plate whose 3MF names no
bed type of its own takes ``curr_bed_type`` from the config the process file is
applied to (``BambuStudio.cpp``'s plate loop, "bed type: %2%, set from global";
https://github.com/bambulab/BambuStudio/blob/v02.08.02.61/src/BambuStudio.cpp).
Measured 2026-10-18 with the worker's argv in the slicer image: MakerWorld's
``2154-plane-launcher-for-lightweight-glider.3mf`` (whose own settings say ``Textured
PEI Plate``), sliced with this module's files for an A1, heats the bed to 35 °C with
``Cool Plate`` and to 65 °C with ``Textured PEI Plate``.
The filament colours are not written: the laid-out 3MF carries them.

A slot's filament settings (:attr:`SlicePlan.filament_overrides`, a filament profile's
nozzle temperature, #2799) are written into that slot's filament file, never the
process file: the CLI takes a filament option from the filament files it loads and
ignores the same key in a process file. Measured 2026-11-01 with the slicer image
``ghcr.io/eh-homelab/scadbuddy-slicer:main@sha256:098ac9e6…`` (Bambu Studio
02.08.02.61), the worker's argv, and this module's files for an A1 (``0.20mm Standard
@BBL A1``, ``Bambu PLA Basic @BBL A1`` in both slots), slicing MakerWorld's
``448-articulated-pumpkin.3mf`` (two filaments, one plate): plain, every print
temperature set under either tool is 220 °C (beside the flush's 240 °C).
``nozzle_temperature`` and ``nozzle_temperature_initial_layer`` at 235 in the process
file change nothing: the sliced ``project_settings.config`` still says
``["220", "220"]``, and the ``M104``/``M109`` lines are the plain slice's. The same two
in slot 2's filament file give ``["220", "235"]``, and every print temperature set
under ``T1`` is 235 °C while ``T0``'s stay 220 °C (spec 2026-10-13 §5, #2799).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Mapping
from typing import Literal

from pydantic import BaseModel, Field

from scadbuddy.bambuddy.catalogue import read_preset_names
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.dispatch import SlicePlan, slice_request
from scadbuddy.bambuddy.models import PresetRef, ProcessValue
from scadbuddy.bambuddy.process_overrides import without_host_side
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.slicing.own_presets import PresetKind, sb_id, split_process_values
from scadbuddy.slicing.profiles import (
    Flat,
    Kind,
    ProfileError,
    ProfileImageError,
    Profiles,
    flatten,
)

Slot = Literal["printer", "process", "filament"]
_KINDS: dict[Slot, Kind] = {"printer": "machine", "process": "process", "filament": "filament"}
#: The kind of ScadBuddy preset each slot reads (#9991); the printer slot reads none.
_OWN_KINDS: dict[Slot, PresetKind] = {"process": "process", "filament": "filament"}


class PresetFiles(BaseModel):
    """The JSON documents a slice loads, in the plan's slot order. Never crosses a
    workflow history."""

    machine: bytes
    process: bytes
    filaments: list[bytes]
    #: The sha256 of each file built from what Bambuddy holds, by slot (``process``: its
    #: flattened values; ``printer`` and ``filament_<n>``, ``n`` the slot from 1: a local
    #: preset's document), for :func:`native_preset_key`. A file the image's tree built
    #: is not in it.
    from_bambuddy: dict[str, str] = Field(default_factory=dict)
    #: The process values of each filament slot's ScadBuddy preset (slot from 1), only
    #: with :attr:`SlicePlan.filament_process_values` on and only a slot that has some.
    #: They are no key of any file here; the prepare applies them to the 3MF (#9992), and
    #: :func:`native_preset_key` keys them.
    filament_process_values: dict[int, dict[str, ProcessValue]] = Field(default_factory=dict)


def _host_safe(document: Flat, where: str) -> Flat:
    """``document`` without print-host credentials (``strip_credentials``) or any other
    host-side setting (``process_overrides.without_host_side``)."""
    return without_host_side(strip_credentials(document), where=where)


def apply_overrides(process: Flat, overrides: Mapping[str, ProcessValue]) -> Flat:
    """``process`` with ``overrides`` written over it, as Bambuddy writes a slice's
    ``process_overrides``: a string over a string; a list over a list position by
    position, the positions it does not name kept (#717); a string over a list sets
    every position.

    A list over a single value is written as it is (#2998: no setting is refused before
    the slice). Bambu Studio's JSON loader joins a list with commas and reads the result
    as the option (``ConfigBase::load_from_json``, Config.cpp, v02.08.02.61), so
    ``["3", "3"]`` reaches a single-value option as ``"3,3"``, which the slicer then
    judges; the print's check warns of it first (``process_overrides.override_warnings``).
    ``/slicer/preset-values`` answers a vector option as a list (measured 2026-10-18 on
    30 cloud and standard process presets, 1330 list values, none of the image's vector
    options a string), so a process built from Bambuddy's values is written the same way.

    A list for an option the preset leaves out is written whole: the preset takes Bambu
    Studio's default there, whose shape this side cannot see, and the override's shape
    is the only one there is."""
    out = dict(process)
    for key, value in overrides.items():
        current = out.get(key)
        if isinstance(value, str):
            out[key] = [value] * len(current) if isinstance(current, list) else value
        elif isinstance(current, list):
            out[key] = [*value, *current[len(value) :]]
        else:
            out[key] = list(value)
    return out


class _Names:
    """Bambuddy's catalogue names, read once and only when a ref needs one."""

    def __init__(self, client: BambuddyClient | None) -> None:
        self._client = client
        self._names: dict[tuple[str, str], str] | None = None

    async def of(self, ref: PresetRef) -> str | None:
        if self._client is None:
            return None
        if self._names is None:
            self._names = await read_preset_names(self._client)
        return self._names.get((ref.source, ref.id))


async def _resolve(
    slot: Slot,
    ref: PresetRef,
    profiles: Profiles,
    client: BambuddyClient | None,
    names: _Names,
) -> tuple[Flat, bool, dict[str, ProcessValue]]:
    """The ``slot`` preset ``ref`` names, whether Bambuddy's values built it, and the
    process values of a ScadBuddy filament preset (:func:`own_flat`)."""
    kind = _KINDS[slot]
    if ref.source == "orca_cloud":
        raise ProfileError(
            f"the native slicer cannot read orca_cloud {slot} preset {ref.id}:"
            " OrcaSlicer's presets are not Bambu Studio's"
        )
    if ref.source in ("standard", "cloud"):
        found = await asyncio.to_thread(profiles.find, kind, ref.id)
        if found is None:
            name = await names.of(ref)
            if name is not None:
                found = await asyncio.to_thread(profiles.find, kind, name)
        if found is not None:
            return await asyncio.to_thread(getattr(profiles, kind), found), False, {}
    if ref.source == "local":
        own_id = sb_id(ref.id)
        if own_id is not None:
            flat, own_values = await own_flat(slot, ref, own_id, profiles)
            return flat, True, own_values
        raise ProfileError(bambuddy_local_refusal(slot, ref.id))
    name = await names.of(ref) or ref.id
    if slot != "process":
        version = await asyncio.to_thread(lambda: profiles.version)
        if client is None:
            raise ProfileError(
                f"the native slicer cannot find {ref.source} {slot} preset {name} among Bambu"
                f" Studio {version}'s by its id: finding it by name needs Bambuddy, and none"
                " is configured"
            )
        raise ProfileError(
            f"the native slicer cannot read {ref.source} {slot} preset {name}: it is not"
            f" one of Bambu Studio {version}'s, and Bambuddy serves only process"
            " preset values"
        )
    if client is None:
        raise ProfileError(
            f"the native slicer cannot read {ref.source} process preset {name}: it needs"
            " Bambuddy, and none is configured"
        )
    values = await client.preset_values(ref)
    if not values.resolved:
        raise ProfileError(
            f"Bambuddy could not read {ref.source} process preset {name}: {values.reason}"
        )
    # Already flattened by Bambuddy's slicer, its parent and includes applied (#4714);
    # flatten() checks every value is text.
    own = {key: value for key, value in values.values.items() if key not in ("inherits", "include")}
    return flatten(name, {name: own}.get), True, {}


def bambuddy_local_refusal(slot: str, preset_id: str) -> str:
    """Why the native slicer refuses Bambuddy local preset ``preset_id`` (#7244)."""
    what = f"the native slicer cannot read Bambuddy local {slot} preset {preset_id}"
    if slot == "filament":
        return (
            f"{what}: ScadBuddy reads only its own filament presets. Import Bambuddy's"
            " presets (Settings, Bambuddy, Imports: Import presets from Bambuddy now),"
            " then choose the imported one"
        )
    return f"{what}: ScadBuddy reads no Bambuddy local preset. Choose one of Bambu Studio's"


async def own_flat(
    slot: Slot, ref: PresetRef, preset_id: int, profiles: Profiles
) -> tuple[Flat, dict[str, ProcessValue]]:
    """A ScadBuddy preset's file (#7176, #9991, `slicing/own_presets.py`): the current
    document of the preset of ``slot``'s kind, flattened over the image's tree by its
    ``inherits`` (the module's docstring), and, for a filament preset, its process values
    (`own_presets.split_process_values`), which the file does not hold (#9992). Never read
    from Bambuddy, with a client or without."""
    what = f"the native slicer cannot read ScadBuddy {slot} preset {ref.id}"
    kind = _OWN_KINDS.get(slot)
    if kind is None:
        raise ProfileError(f"{what}: ScadBuddy's own presets are filament and process presets")
    if profiles.own is None:
        raise ProfileError(f"{what}: this process reads no ScadBuddy presets")
    doc = (await profiles.own.documents([preset_id], kind)).get(preset_id)
    if doc is None:
        raise ProfileError(f"{what}: ScadBuddy has no such {kind} preset")
    if not doc:
        raise ProfileError(f"{what}: it holds no settings")
    name = doc.get("name")
    name = name if isinstance(name, str) and name else ref.id
    process_values: dict[str, ProcessValue] = {}
    if slot == "filament":
        doc, process_values = split_process_values(doc, where=f"ScadBuddy filament preset {name}")
    try:
        flat = await asyncio.to_thread(
            profiles.flatten_over, _KINDS[slot], name, strip_credentials(doc)
        )
        return flat, process_values
    except ProfileImageError:
        raise
    except ProfileError as error:
        version = await asyncio.to_thread(lambda: profiles.version)
        raise ProfileError(
            f"the native slicer cannot read ScadBuddy {slot} preset {name} over Bambu"
            f" Studio {version}'s presets: {error}"
        ) from None


def _document(flat: Flat) -> bytes:
    return json.dumps(flat, indent=4, ensure_ascii=False).encode()


def _digest(document: bytes) -> str:
    return hashlib.sha256(document).hexdigest()


async def needs_bambuddy(plan: SlicePlan, profiles: Profiles) -> bool:
    """Whether building ``plan``'s presets reads Bambuddy: a ref the image's tree does
    not hold by its id that Bambuddy could resolve (by name, or a process preset's
    values). A ref refused either way (``orca_cloud``, any ``local`` one but ScadBuddy's
    own, #7244) does not count."""
    refs: list[tuple[Slot, PresetRef]] = [
        ("printer", plan.printer_preset),
        ("process", plan.process_preset),
        *(("filament", ref) for ref in plan.filament_presets),
    ]
    for slot, ref in refs:
        if ref.source == "orca_cloud":
            continue
        if ref.source in ("standard", "cloud") and (
            await asyncio.to_thread(profiles.find, _KINDS[slot], ref.id) is None
        ):
            return True
        # A `local` ref is ScadBuddy's own, read from its store (#7176), or a Bambuddy
        # local preset, refused (#7244): neither reads Bambuddy.
    return False


async def build_presets(
    plan: SlicePlan, profiles: Profiles, client: BambuddyClient | None
) -> PresetFiles:
    """The files that slice ``plan``: its presets flattened, its process overrides and
    plate type written over the process. ``client`` names refs and reads a preset only
    Bambuddy holds (a process preset's values, a local preset's document); without one,
    only the image's presets resolve."""
    names = _Names(client)
    machine, machine_held, _ = await _resolve(
        "printer", plan.printer_preset, profiles, client, names
    )
    process, process_held, _ = await _resolve(
        "process", plan.process_preset, profiles, client, names
    )
    resolved_filaments = [
        await _resolve("filament", ref, profiles, client, names) for ref in plan.filament_presets
    ]
    # #2799: a slot's filament settings go into its own file, which the CLI honours; the
    # same keys in the process file are ignored (the module's docstring).
    filaments = [
        (apply_overrides(filament, plan.filament_overrides.get(slot, {})), held)
        for slot, (filament, held, _) in enumerate(resolved_filaments, start=1)
    ]
    # #2998: a host-side setting never reaches the slicer, even from a plan whose request
    # skipped validation (one in a workflow's history from before it, say).
    process = apply_overrides(
        process, without_host_side(plan.process_overrides, where="slice plan")
    )
    # A `curr_bed_type` the plan's overrides set wins, as every explicit override does
    # (#2998), and as `dispatch.slice_request` sends it to Bambuddy.
    if plan.bed_type and "curr_bed_type" not in plan.process_overrides:
        process["curr_bed_type"] = plan.bed_type
    # No print-host credential reaches a slicer file, whichever tree or document it came
    # from, nor any setting that acts on the machine that slices: `post_process` would run
    # a command in the slicer's pod (#2998, `process_overrides.HOST_SIDE_KEYS`). A user's
    # own preset may carry one too.
    machine_document = _document(_host_safe(machine, "printer preset"))
    process_document = _document(_host_safe(process, "process preset"))
    filament_documents = [
        _document(_host_safe(filament, "filament preset")) for filament, _ in filaments
    ]
    filament_values = {
        slot: values
        for slot, (_, _, values) in enumerate(resolved_filaments, start=1)
        if plan.filament_process_values and values
    }
    from_bambuddy: dict[str, str] = {}
    if machine_held:
        from_bambuddy["printer"] = _digest(machine_document)
    if process_held:
        from_bambuddy["process"] = _digest(process_document)
    for slot, ((_, held), document) in enumerate(
        zip(filaments, filament_documents, strict=True), start=1
    ):
        if held:
            from_bambuddy[f"filament_{slot}"] = _digest(document)
    return PresetFiles(
        machine=machine_document,
        process=process_document,
        filaments=filament_documents,
        from_bambuddy=from_bambuddy,
        filament_process_values=filament_values,
    )


def with_print_wide(process: bytes, values: Mapping[str, ProcessValue], plan: SlicePlan) -> bytes:
    """``process``, the file :func:`build_presets` made for ``plan``, with the filament
    presets' print-wide process ``values`` written over it (#9992). A key the plan sets
    (its ``process_overrides``, or ``curr_bed_type`` by its plate type) keeps the plan's
    value, and no host-side setting or credential is written."""
    stated = set(plan.process_overrides)
    if plan.bed_type:
        stated.add("curr_bed_type")
    flat = apply_overrides(
        json.loads(process), {key: value for key, value in values.items() if key not in stated}
    )
    return _document(_host_safe(flat, "filament process values"))


#: How :func:`~scadbuddy.slicing.profiles.flatten` reads the image's presets, in every
#: native slice's key: raised when a change to it changes the files a plan slices with.
#: 2 applies ``include`` (#4714).
FLATTEN_REVISION = 2


def native_preset_key(
    plan: SlicePlan,
    plate_id: int,
    version: str,
    from_bambuddy: Mapping[str, str] | None = None,
    filament_values: Mapping[int, Mapping[str, ProcessValue]] | None = None,
) -> str:
    """What makes two native slices the same: Bambuddy's preset key behind the image's
    Bambu Studio version, so a native slice never answers for a Bambuddy one, and a new
    slicer slices again (Ruling C7). ``from_bambuddy`` is
    :attr:`PresetFiles.from_bambuddy`: a file built from what Bambuddy holds is keyed by
    what it held, since the image's version does not say which profiles Bambuddy's
    slicer flattened a process preset's values from, nor what a local preset's document
    is, which an edit in Bambuddy changes under the same id (#4233). The process's digest
    goes first, where it went before the other slots were keyed, so a slice keyed then
    still answers.

    The slots' colours are in it too (#3962): the CLI takes them as ``--filament-colour``,
    which sets each slot's colour in the sliced file and decides whether slots of one
    preset keep the prime tower, so a recolour slices again rather than reuse a file
    that names the old colours. Keys of slices from before then never match, and those
    slices, without the tower, are not reused.

    A slot's filament overrides (#2799) follow, when it has any: they change that slot's
    file, and a plan without them keys as it did before.

    A slot's filament process values (:attr:`PresetFiles.filament_process_values`) follow
    those, each as JSON, when it has any (#9992 Ruling 9): they change the slice but no
    file here, and ``from_bambuddy["process"]`` digests the process file without them, so
    a plan without them keys as it did before. Their segments start with
    :data:`~scadbuddy.slicing.process_values.MERGE_REVISION`, the merge rule's revision.

    :data:`FLATTEN_REVISION` ends it (#4714): the image's version does not change when
    :func:`~scadbuddy.slicing.profiles.flatten` does, and a slice flattened before
    ``include`` was applied carries another machine's G-code, so it is never reused."""
    key = f"native@{version}/" + slice_request(plan, plate_id).preset_key
    held = from_bambuddy or {}
    slots = [
        "process",
        "printer",
        *(f"filament_{n}" for n in range(1, len(plan.filament_presets) + 1)),
    ]
    for slot in slots:
        if slot in held:
            key += f"/bambuddy-{slot}={held[slot]}"
    if plan.filament_colours:
        key += "/colours=" + ",".join(colour.upper() for colour in plan.filament_colours)
    for number, values in sorted(plan.filament_overrides.items()):
        if values:
            # Each value as JSON, as the process overrides are (#2804).
            key += f"/filament_{number}=" + _joined(values)
    merged = {n: v for n, v in sorted((filament_values or {}).items()) if v}
    if merged:
        # Imported here: process_values imports this module.
        from scadbuddy.slicing import process_values as merge_rule

        key += f"/filament_values_rev={merge_rule.MERGE_REVISION}"
    for number, process_values in merged.items():
        key += f"/filament_values_{number}=" + _joined(process_values)
    return key + f"/flatten={FLATTEN_REVISION}"


def _joined(values: Mapping[str, ProcessValue]) -> str:
    """``values`` as a slice key writes them: each key and its JSON value, sorted by key."""
    return ",".join(f"{k}={json.dumps(v)}" for k, v in sorted(values.items()))
