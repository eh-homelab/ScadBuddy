"""A process preset's values from the image's BBL profiles (#3818 tier A Task 3): what
the dialog's override checks (filament profiles, supports, the prime tower) read on a
native run, in place of Bambuddy's ``GET /slicer/preset-values``.

The values are the preset flattened as the native slicer flattens it
(:meth:`~scadbuddy.slicing.profiles.Profiles.process`), in the shape Bambuddy's answer has
(a string, or a list of strings for a vector option: ``slicing/presets.py``
``apply_overrides``, measured 2026-10-18), so every caller reads either one the same way.
A ScadBuddy process preset (a ``local`` ref ``sb-<id>`` the catalogue offers, #9991) is
its document flattened over the tree, as the slice flattens it (``slicing/presets.py``
``own_flat``). A preset the native catalogue does not offer is unresolved, never an
error, as Bambuddy's unresolved answers are (#717, #1899): any other ``local`` ref (a
Bambuddy local preset, which the native slicer refuses, #7244, or a ScadBuddy preset the
catalogue does not offer as a process), an ``orca_cloud`` ref, a cloud user preset, a
base preset, or anything not a process.
"""

from __future__ import annotations

import asyncio

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.bambuddy.client import BambuddyClient, ReadPresetValues, read_once
from scadbuddy.bambuddy.models import NOT_IN_PROFILES, PresetRef, PresetValues
from scadbuddy.slicing.catalogue import native_catalogue, with_own
from scadbuddy.slicing.own_presets import sb_id
from scadbuddy.slicing.presets import own_flat
from scadbuddy.slicing.profiles import Flat, ProfileError, ProfileImageError, Profiles

__all__ = ["NOT_IN_PROFILES", "native_values", "values_for"]


def native_values(profiles: Profiles) -> ReadPresetValues:
    """A reader of process presets' values from ``profiles``, each preset flattened at
    most once by whoever shares it (as :func:`~scadbuddy.bambuddy.client.read_once`).
    ScadBuddy's own presets are listed at most once per reader, at its first ``sb-`` ref."""
    read: dict[tuple[str, str], PresetValues] = {}
    with_own_presets: list[Catalogue] = []

    async def values(ref: PresetRef) -> PresetValues:
        own_id = sb_id(ref.id) if ref.source == "local" else None
        if ref.source == "local" and own_id is None:
            return PresetValues(resolved=False, reason=NOT_IN_PROFILES)
        catalogue = await asyncio.to_thread(native_catalogue, profiles)
        if own_id is not None:
            # ScadBuddy's own presets are read only for a ref to one of them.
            if not with_own_presets:
                with_own_presets.append(await with_own(catalogue, profiles))
            catalogue = with_own_presets[0]
        native = catalogue.native_ref(ref, "process")
        if native is None:
            return PresetValues(resolved=False, reason=NOT_IN_PROFILES)
        key = (native.source, native.id)
        if key not in read:
            try:
                flat: Flat = (
                    (await own_flat("process", native, own_id, profiles))[0]
                    if own_id is not None
                    else await asyncio.to_thread(profiles.process, native.id)
                )
            except ProfileError as error:
                if isinstance(error, ProfileImageError):
                    # The image's defect, not the plan's (Task 12 review N-b): never said
                    # to be a preset Bambu Studio lacks.
                    raise
                return PresetValues(resolved=False, reason=NOT_IN_PROFILES)
            read[key] = PresetValues(resolved=True, values=flat)
        return read[key]

    return values


def values_for(client: BambuddyClient | None, *, native: Profiles | None) -> ReadPresetValues:
    """The reader a run's override checks share: the image's profiles when ``native`` is
    given (no Bambuddy call), else Bambuddy's, each preset read once."""
    if native is not None:
        return native_values(native)
    if client is None:
        raise ValueError("reading preset values needs a Bambuddy client or the native profiles")
    return read_once(client)
