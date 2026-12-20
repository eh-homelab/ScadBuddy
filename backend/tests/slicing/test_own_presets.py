"""ScadBuddy's own filament presets on a native run (#7176): offered, resolved and sliced
from ScadBuddy's store, never from Bambuddy; and on Bambuddy's path, sent by their
mirror's Bambuddy id."""

from __future__ import annotations

import json
import re
from collections.abc import Collection
from typing import Any, cast

import psycopg
import pytest

from scadbuddy.bambuddy.catalogue import Catalogue, PresetChoice
from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.bambuddy.resolver import resolve
from scadbuddy.filament.bb_sync_nudge import instance_for
from scadbuddy.filament.models import EffectivePreset
from scadbuddy.filament.sb_presets import UNREAD_INSTANCE
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.slicing.catalogue import catalogue_for
from scadbuddy.slicing.component import configured_instance
from scadbuddy.slicing.own_presets import OwnRow, PresetKind, facts, split_process_values
from scadbuddy.slicing.presets import build_presets, native_preset_key, needs_bambuddy
from scadbuddy.slicing.profiles import ProfileError, Profiles
from tests.slicing.conftest import PROFILES
from tests.slicing.test_bambuddy_local_presets import h2c_choices, tray, tray_plan

H2C = "Bambu Lab H2C 0.4 nozzle"

#: A fetched 3DFP preset: flattened, every option written out, ``inherits`` empty.
SILK: dict[str, Any] = {
    "type": "filament",
    "name": "SUNLU PLA+ Silk (3DFP 35902) @H2C",
    "inherits": "Bambu PLA Basic @BBL H2C",
    "filament_type": ["PLA"],
    "default_filament_colour": ["#C0C0C0"],
    "compatible_printers": [H2C],
    "nozzle_temperature": ["220"],
    "nozzle_temperature_range_low": ["205"],
}

#: A copy of a system process preset, with one value of its own (#9991 Ruling 5).
PROCESS: dict[str, Any] = {
    "name": "Mine",
    "inherits": "0.20mm Standard @BBL H2C",
    "compatible_printers": [H2C],
    "wall_loops": "3",
}


class MemoryOwn:
    """`OwnPresets` in memory."""

    def __init__(
        self,
        docs: dict[int, dict[str, Any]],
        bb: dict[int, int] | None = None,
        kinds: dict[int, PresetKind] | None = None,
    ):
        self.docs = docs
        self.kinds = kinds or {}
        self.bb = bb or {}
        self.asked: list[list[int]] = []

    async def rows(self) -> list[OwnRow]:
        out = []
        for preset_id, doc in self.docs.items():
            filament_type, colour, printers = facts(doc)
            out.append(
                OwnRow(
                    id=preset_id,
                    name=doc["name"],
                    sha256=str(hash(json.dumps(doc, sort_keys=True))),
                    filament_type=filament_type,
                    filament_colour=colour,
                    compatible_printers=printers,
                    bb_preset_id=self.bb.get(preset_id),
                    kind=self.kinds.get(preset_id, "filament"),
                )
            )
        return out

    async def documents(
        self, ids: Collection[int], kind: PresetKind = "filament"
    ) -> dict[int, dict[str, Any]]:
        self.asked.append(sorted(ids))
        return {
            i: self.docs[i] for i in ids if i in self.docs and self.kinds.get(i, "filament") == kind
        }


@pytest.fixture
def own() -> MemoryOwn:
    return MemoryOwn({12: SILK})


def _plan(plan: SlicePlan, ref: str) -> SlicePlan:
    return plan.model_copy(update={"filament_presets": [PresetRef(source="local", id=ref)]})


async def test_a_scadbuddy_preset_slices_from_its_store(own: MemoryOwn, plan: SlicePlan) -> None:
    profiles = Profiles(PROFILES, own=own)
    files = await build_presets(_plan(plan, "sb-12"), profiles, None)
    flat = json.loads(files.filaments[0])
    assert flat["nozzle_temperature"] == ["220"]
    assert flat["nozzle_temperature_range_low"] == ["205"]
    assert flat["name"] == SILK["name"] and "inherits" not in flat
    # Keyed by the file it built: a new version slices again.
    assert set(files.from_bambuddy) == {"filament_1"}
    assert not await needs_bambuddy(_plan(plan, "sb-12"), profiles)
    own.docs[12] = {**SILK, "nozzle_temperature": ["225"]}
    again = await build_presets(_plan(plan, "sb-12"), profiles, None)
    assert again.from_bambuddy != files.from_bambuddy


def _process(plan: SlicePlan, ref: str) -> SlicePlan:
    return plan.model_copy(update={"process_preset": PresetRef(source="local", id=ref)})


def _process_own(doc: dict[str, Any] = PROCESS) -> MemoryOwn:
    return MemoryOwn({7: doc}, kinds={7: "process"})


async def test_a_scadbuddy_process_preset_slices_over_its_system_parent(plan: SlicePlan) -> None:
    profiles = Profiles(PROFILES, own=_process_own())
    files = await build_presets(_process(plan, "sb-7"), profiles, None)
    flat = json.loads(files.process)
    assert flat == profiles.process("0.20mm Standard @BBL H2C") | {
        "name": "Mine",
        "wall_loops": "3",
        "curr_bed_type": plan.bed_type,
    }
    assert "inherits" not in flat
    assert "process" in files.from_bambuddy
    assert not await needs_bambuddy(_process(plan, "sb-7"), profiles)


async def test_a_new_process_version_slices_again(plan: SlicePlan) -> None:
    """A new version's file is keyed by its digest, so the next print never reuses the
    old version's slice (#9991 Review Focus 5)."""
    own = _process_own()
    profiles = Profiles(PROFILES, own=own)
    process = _process(plan, "sb-7")
    files = await build_presets(process, profiles, None)
    own.docs[7] = {**PROCESS, "wall_loops": "4"}
    again = await build_presets(process, profiles, None)
    assert again.from_bambuddy["process"] != files.from_bambuddy["process"]
    version = profiles.version
    assert native_preset_key(process, 1, version, again.from_bambuddy) != native_preset_key(
        process, 1, version, files.from_bambuddy
    )


async def test_a_process_preset_in_a_filament_slot_is_refused(plan: SlicePlan) -> None:
    """Each slot reads its own kind (#9991 Review Focus 4)."""
    profiles = Profiles(PROFILES, own=_process_own())
    with pytest.raises(ProfileError, match=r"ScadBuddy has no such filament preset"):
        await build_presets(_plan(plan, "sb-7"), profiles, None)


async def test_a_filament_preset_in_the_process_slot_is_refused(
    own: MemoryOwn, plan: SlicePlan
) -> None:
    profiles = Profiles(PROFILES, own=own)
    with pytest.raises(ProfileError, match=r"ScadBuddy has no such process preset"):
        await build_presets(_process(plan, "sb-12"), profiles, None)


async def test_the_printer_slot_reads_no_scadbuddy_preset(own: MemoryOwn, plan: SlicePlan) -> None:
    printer = plan.model_copy(update={"printer_preset": PresetRef(source="local", id="sb-12")})
    with pytest.raises(ProfileError, match=r"are filament and process presets"):
        await build_presets(printer, Profiles(PROFILES, own=own), None)


async def test_a_scadbuddy_preset_that_is_gone_is_refused(plan: SlicePlan) -> None:
    profiles = Profiles(PROFILES, own=MemoryOwn({}))
    with pytest.raises(ProfileError, match=r"ScadBuddy filament preset sb-9: ScadBuddy has no"):
        await build_presets(_plan(plan, "sb-9"), profiles, None)
    with pytest.raises(ProfileError, match=r"reads no ScadBuddy presets"):
        await build_presets(_plan(plan, "sb-9"), Profiles(PROFILES), None)


async def test_the_catalogue_lists_a_preset_once(own: MemoryOwn) -> None:
    """A ScadBuddy preset with a Bambuddy id (its mirror, or its origin) is one row, its
    ``sb-`` ref: no row of the Bambuddy id."""
    own.bb[12] = 7
    profiles = Profiles(PROFILES, own=own)
    catalogue = await catalogue_for(None, native=profiles)
    local = [row for row in catalogue.filament if row.ref.source == "local"]
    assert [
        (row.ref.id, row.name, row.filament_type, row.compatible_printers) for row in local
    ] == [("sb-12", SILK["name"], "PLA", [H2C])]
    ref = PresetRef(source="local", id="sb-12")
    assert catalogue.native_ref(ref, "filament") == ref


async def test_a_scadbuddy_presets_row_carries_its_filament_id() -> None:
    """Its flattened ``filament_id``: its own, else its parent's, as a slot configure sends
    it (#7276, R-7276-15)."""
    own = MemoryOwn({12: SILK, 13: {**SILK, "name": "Own id", "filament_id": "GFL99"}})
    catalogue = await catalogue_for(None, native=Profiles(PROFILES, own=own))
    local = {row.ref.id: row.filament_id for row in catalogue.filament if row.ref.source == "local"}
    assert local == {"sb-12": "GFA00", "sb-13": "GFL99"}


async def test_a_local_ref_to_an_adopted_id_resolves_to_its_scadbuddy_preset(
    own: MemoryOwn,
) -> None:
    """A Bambuddy id a ScadBuddy preset holds still resolves: a remembered override and a
    binding not yet adopted both slice the ScadBuddy preset that holds it."""
    own.bb[12] = 7
    catalogue = await catalogue_for(None, native=Profiles(PROFILES, own=own))
    seven, sb = PresetRef(source="local", id="7"), PresetRef(source="local", id="sb-12")
    assert catalogue.native_ref(seven, "filament") == sb
    override = resolve(
        tray(), tray_plan(), h2c_choices(filament_overrides={1: seven}), catalogue, {}
    )
    assert override.errors == [] and override.filament_presets == [sb]
    binding = EffectivePreset(
        printer_model="H2C",
        nozzle_diameter="0.4",
        slicer_filament="7",
        slicer_filament_name=None,
        overridden=False,
    )
    bound = resolve(tray(16), tray_plan(), h2c_choices(), catalogue, {16: [binding]})
    assert bound.errors == [] and bound.filament_presets == [sb]


async def test_an_own_process_named_like_a_system_preset_does_not_offer_it() -> None:
    """The name joins no standard ref's offer: a `standard` ref to a system preset this
    tree lacks stays unresolved, though a ScadBuddy preset carries its name (#10057)."""
    system = "0.08mm High Quality @BBL H2C"
    catalogue = await catalogue_for(
        None, native=Profiles(PROFILES, own=_process_own({**PROCESS, "name": system}))
    )
    assert [row.ref.id for row in catalogue.process if row.name == system] == ["sb-7"]
    assert catalogue.native_ref(PresetRef(source="standard", id=system), "process") is None


async def test_an_own_filament_named_like_a_system_preset_does_not_offer_it() -> None:
    """The filament side of the same rule (#10067): a `standard` ref to a system filament
    preset this tree lacks stays unresolved, though a ScadBuddy filament preset carries
    its name."""
    system = "Bambu PLA Matte @BBL H2C"
    catalogue = await catalogue_for(
        None, native=Profiles(PROFILES, own=MemoryOwn({12: {**SILK, "name": system}}))
    )
    assert [row.ref.id for row in catalogue.filament if row.name == system] == ["sb-12"]
    assert catalogue.native_ref(PresetRef(source="standard", id=system), "filament") is None


async def test_a_scadbuddy_preset_that_does_not_flatten_is_not_offered() -> None:
    """Nor does its Bambuddy id fall back to Bambuddy's preset (#7244)."""
    own = MemoryOwn({12: {**SILK, "inherits": "No such parent"}}, bb={12: 7})
    catalogue = await catalogue_for(None, native=Profiles(PROFILES, own=own))
    assert not [row for row in catalogue.filament if row.ref.source == "local"]
    assert catalogue.native_ref(PresetRef(source="local", id="7"), "filament") is None


async def test_a_spool_naming_a_scadbuddy_preset_resolves_natively(own: MemoryOwn) -> None:
    preset = EffectivePreset(
        printer_model="H2C",
        nozzle_diameter="0.4",
        slicer_filament="sb-12",
        slicer_filament_name=SILK["name"],
        overridden=False,
    )
    resolved = resolve(
        tray(16),
        tray_plan(),
        h2c_choices(),
        await catalogue_for(None, native=Profiles(PROFILES, own=own)),
        {16: [preset]},
    )
    assert resolved.errors == []
    assert resolved.filament_presets == [PresetRef(source="local", id="sb-12")]


def test_bambuddys_path_takes_the_mirrors_id() -> None:
    """Bambuddy's catalogue knows the preset by its mirror's local id only."""
    mirrored = PresetChoice(
        ref=PresetRef(source="local", id="141"),
        name=SILK["name"],
        filament_type="PLA",
        compatible_printers=[H2C],
    )
    catalogue = Catalogue(printer=[], process=[], filament=[mirrored])

    def preset(bambuddy_id: str | None) -> EffectivePreset:
        return EffectivePreset(
            printer_model="H2C",
            nozzle_diameter="0.4",
            slicer_filament="sb-12",
            slicer_filament_name=None,
            overridden=False,
            bambuddy_id=bambuddy_id,
        )

    assert preset("141").for_bambuddy() == "141"
    assert preset(None).for_bambuddy() is None
    resolved = resolve(tray(16), tray_plan(), h2c_choices(), catalogue, {16: [preset("141")]})
    assert resolved.filament_presets == [PresetRef(source="local", id="141")]
    other = EffectivePreset(
        printer_model="H2C",
        nozzle_diameter="0.4",
        slicer_filament="GFSA00",
        slicer_filament_name=None,
        overridden=False,
    )
    assert other.for_bambuddy() == "GFSA00"


def test_split_process_values_drops_reserved_keys() -> None:
    """The values a slice may use: a host-side key, a credential, a part's structure and
    the feature filaments are dropped, as for every other process value."""
    values = {
        "outer_wall_speed": "150",
        "wall_loops": ["3"],
        "post_process": "/bin/sh",
        "printhost_apikey": "s",
        "extruder": "2",
        "wall_filament": "2",
        "sparse_infill_filament": "2",
        "solid_infill_filament": "2",
    }

    doc, kept = split_process_values({**SILK, "process_overrides": values}, where="sb-12")

    assert doc == SILK
    assert kept == {"outer_wall_speed": "150", "wall_loops": ["3"]}
    assert split_process_values(SILK, where="sb-12") == (SILK, {})


@pytest.mark.parametrize(
    "values",
    [
        {"wall_loops": {"a": "3"}},
        {"wall_loops": 3},
        {"wall_loops": ["3", 4]},
        ["wall_loops"],
    ],
    ids=["map value", "number", "list with a number", "not a map"],
)
def test_split_process_values_refuses_a_map_value(values: Any) -> None:
    with pytest.raises(ProfileError, match="sb-12"):
        split_process_values({**SILK, "process_overrides": values}, where="sb-12")


class _Settings:
    """A settings store whose ``read`` answers ``url`` or raises ``fails``."""

    def __init__(self, url: str | None = None, fails: Exception | None = None) -> None:
        self.url, self.fails = url, fails

    def read(self, names: Collection[str]) -> dict[str, Any]:
        assert set(names) == {"bambuddy_url"}
        if self.fails is not None:
            raise self.fails
        return {"bambuddy_url": self.url}


def test_a_failed_bambuddy_url_read_keeps_the_catalogue_but_no_recorded_id() -> None:
    """#8215, #11080: the own-presets catalogue reads the configured Bambuddy at each list.
    A failed read is not a failed catalogue, and not no Bambuddy either: it is an
    instance no recorded one matches."""
    store = cast(SettingsStore, _Settings(fails=psycopg.OperationalError("down")))
    assert configured_instance(store) == UNREAD_INSTANCE
    assert re.fullmatch("[0-9a-f]{12}", UNREAD_INSTANCE) is None
    assert configured_instance(cast(SettingsStore, _Settings())) is None
    url = "http://bambuddy.test:8000"
    assert configured_instance(cast(SettingsStore, _Settings(url))) == instance_for(url)
