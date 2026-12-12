"""Presets as files for the native slicer (#3822, plan 2026-10-16 Task 8)."""

import hashlib
import json
import re
import shutil
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
import respx

from scadbuddy.bambuddy.client import BambuddyClient, BambuddyConfig
from scadbuddy.bambuddy.dispatch import SlicePlan, slice_request
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.filament.preset_fork_writes import PresetForkInput, fork_preset
from scadbuddy.filament.preset_writes import PresetEditInput, edit_preset
from scadbuddy.filament.sb_presets import FilamentPresetStore
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.slicing.presets import (
    apply_overrides,
    build_presets,
    native_preset_key,
    needs_bambuddy,
)
from scadbuddy.slicing.profiles import Flat, ProfileError, Profiles, flatten
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import SLICER_PROFILES_DIR, PgPool
from tests.filament.test_preset_writes import _make
from tests.slicing.conftest import PROFILES
from tests.slicing.test_own_presets import SILK, MemoryOwn, _plan

BASE = "https://bambuddy.test"
API = f"{BASE}/api/v1"


@pytest.fixture
async def client() -> AsyncIterator[BambuddyClient]:
    async with BambuddyClient(BambuddyConfig(base_url=BASE, api_key="k")) as client:
        yield client


def test_flatten_child_wins_and_drops_inherits(profiles: Profiles) -> None:
    out = profiles.process("leaf")  # leaf -> mid -> fdm_process_root
    assert out["layer_height"] == "0.16" and out["wall_loops"] == "3" and "inherits" not in out
    assert out["sparse_infill_density"] == "15%" and out["name"] == "leaf"


def test_a_childs_list_replaces_the_parents_whole(profiles: Profiles) -> None:
    # Bambu Studio applies a child's option over its parent's as one value
    # (`config.apply(config_src)`), so a shorter list is not filled from the parent's.
    assert profiles.process("short_list")["outer_wall_speed"] == ["150"]


def test_flatten_refuses_a_loop(profiles: Profiles) -> None:
    with pytest.raises(ProfileError, match=r"loop.*loop_a"):
        profiles.process("loop_a")


def test_flatten_refuses_a_missing_parent(profiles: Profiles) -> None:
    with pytest.raises(ProfileError, match=r"orphan.*no such"):
        profiles.process("orphan")


def test_an_include_applies_between_the_parent_and_the_child(profiles: Profiles) -> None:
    """#4714: Bambu Studio's key is ``include``. The H2C takes its whole G-code from
    the presets it names, so dropping them left fdm_machine_common's generic start,
    which loads no filament, and every plate's slice_info named filament 1."""
    out = profiles.machine("Test Printer with includes")
    start = out["machine_start_gcode"]
    assert isinstance(start, str) and start.startswith(";===== machine: Test Printer")
    assert out["change_filament_gcode"] == "M620 S[next_extruder]A\nT[next_extruder]\n"
    # The child's own option wins over the included one, which wins over the parent's.
    assert out["machine_end_gcode"] == ";child end\n"
    assert out["name"] == "Test Printer with includes" and out["instantiation"] == "true"
    assert out["setting_id"] == "GM_INCLUDES"
    assert "include" not in out and "inherits" not in out


def test_flatten_refuses_a_missing_include(profiles: Profiles) -> None:
    # Bambu Studio only logs "can not find include" and slices without its G-code.
    with pytest.raises(ProfileError, match=r"with_includes includes no_such_process"):
        profiles.process("with_includes")


def test_flatten_refuses_an_include_with_a_parent_of_its_own() -> None:
    # Which of its options differ from the defaults cannot be told from its parent's.
    docs: dict[str, dict[str, Any]] = {
        "root": {"name": "root", "machine_start_gcode": ";root"},
        "template": {"name": "template", "inherits": "root", "machine_start_gcode": ";t"},
        "printer": {"name": "printer", "inherits": "root", "include": ["template"]},
    }
    with pytest.raises(ProfileError, match=r"printer.*template, names inherits"):
        flatten("printer", docs.get)


def test_flatten_refuses_a_value_that_is_not_text() -> None:
    docs = {"bad": {"name": "bad", "layer_height": 0.2}}
    with pytest.raises(ProfileError, match=r"bad.*layer_height"):
        flatten("bad", docs.get)


def test_a_missing_preset_is_named(profiles: Profiles) -> None:
    with pytest.raises(ProfileError, match="no process preset nope"):
        profiles.process("nope")


def test_a_ref_resolves_by_setting_id(profiles: Profiles) -> None:
    assert profiles.process("GP_LEAF") == profiles.process("leaf")


def test_kinds_do_not_cross(profiles: Profiles) -> None:
    with pytest.raises(ProfileError, match="no machine preset leaf"):
        profiles.machine("leaf")


def test_version_is_the_images_not_the_profiles(profiles: Profiles) -> None:
    assert profiles.version == "02.08.02.61" and profiles.profile_version == "02.08.00.05"


def test_installed_is_none_without_profiles(tmp_path: Path) -> None:
    assert Profiles.installed(tmp_path) is None


def test_installed_reads_a_tree(profiles: Profiles) -> None:
    installed = Profiles.installed(profiles.root)
    assert installed is not None and installed.process("leaf") == profiles.process("leaf")


def test_apply_overrides_per_extruder() -> None:
    speeds: Flat = {"outer_wall_speed": ["200", "200"]}
    assert apply_overrides(speeds, {"outer_wall_speed": ["150", "200"]}) == {
        "outer_wall_speed": ["150", "200"]
    }
    assert apply_overrides(speeds, {"outer_wall_speed": "150"}) == {
        "outer_wall_speed": ["150", "150"]
    }
    assert apply_overrides({"wall_loops": "2"}, {"wall_loops": "4"}) == {"wall_loops": "4"}
    assert apply_overrides({}, {"brim_width": "5"}) == {"brim_width": "5"}
    assert speeds == {"outer_wall_speed": ["200", "200"]}  # not changed in place


def test_apply_overrides_keeps_positions_a_short_list_does_not_name() -> None:
    assert apply_overrides({"v": ["1", "2", "3"]}, {"v": ["9"]}) == {"v": ["9", "2", "3"]}


async def test_build_presets_gives_one_file_per_slot(profiles: Profiles, plan: SlicePlan) -> None:
    files = await build_presets(plan, profiles, None)
    assert len(files.filaments) == 2 and json.loads(files.process)["layer_height"] == "0.16"
    assert json.loads(files.machine)["printable_height"] == "250"
    first, second = (json.loads(f) for f in files.filaments)
    assert first["name"] == "Test PLA" and first["nozzle_temperature"] == ["210"]
    assert first["filament_id"] == "GFL_TEST"  # from its @base parent
    assert second["filament_type"] == ["PETG"]


async def test_build_presets_never_writes_a_host_side_setting(
    profiles: Profiles, plan: SlicePlan
) -> None:
    """#2998: a plan that skipped request validation still slices with no command, file
    path or print host; custom G-code stays."""
    hostile = plan.model_copy(
        update={
            "process_overrides": {
                "post_process": ["/bin/sh -c 'touch /tmp/pwned'"],
                "Filename_Format": "../../escape.gcode",
                "printhost_apikey": "k",
                "machine_end_gcode": "M84",
                "wall_loops": "4",
            }
        }
    )

    files = await build_presets(hostile, profiles, None)

    process = json.loads(files.process)
    assert "post_process" not in process
    assert "Filename_Format" not in process
    assert "printhost_apikey" not in process
    assert process["machine_end_gcode"] == "M84" and process["wall_loops"] == "4"


async def test_build_presets_writes_the_plate_type(profiles: Profiles, plan: SlicePlan) -> None:
    # The v02.08.02.61 CLI has no plate-type flag: a plate without its own takes the
    # process config's `curr_bed_type` (BambuStudio.cpp, the plate loop's "bed type").
    files = await build_presets(plan, profiles, None)
    assert json.loads(files.process)["curr_bed_type"] == "Textured PEI Plate"


async def test_a_bed_type_override_wins_over_the_plate_type(
    profiles: Profiles, plan: SlicePlan
) -> None:
    # #2998: an explicit override wins, as `dispatch.slice_request` sends it to Bambuddy.
    asked = plan.model_copy(update={"process_overrides": {"curr_bed_type": "Cool Plate"}})
    files = await build_presets(asked, profiles, None)
    assert json.loads(files.process)["curr_bed_type"] == "Cool Plate"


async def test_build_presets_applies_the_overrides(profiles: Profiles, plan: SlicePlan) -> None:
    overridden = plan.model_copy(
        update={"process_overrides": {"wall_loops": "5", "outer_wall_speed": "120"}}
    )
    process = json.loads((await build_presets(overridden, profiles, None)).process)
    assert process["wall_loops"] == "5" and process["outer_wall_speed"] == ["120", "120"]


async def test_build_presets_writes_a_slots_filament_overrides_into_its_own_file(
    profiles: Profiles, plan: SlicePlan
) -> None:
    """#2799: a filament setting goes into the slot's filament file, the channel the CLI
    honours (a process file's ``nozzle_temperature`` is ignored); the other slot's file,
    and the process, are left as they are."""
    hot = plan.model_copy(update={"filament_overrides": {2: {"nozzle_temperature": "235"}}})
    files = await build_presets(hot, profiles, None)
    first, second = (json.loads(f) for f in files.filaments)
    plain = [json.loads(f) for f in (await build_presets(plan, profiles, None)).filaments]
    assert first == plain[0]
    assert second == {**plain[1], "nozzle_temperature": ["235"]}
    assert "nozzle_temperature" not in json.loads(files.process)


def test_filament_overrides_key_a_native_slice_apart(plan: SlicePlan) -> None:
    """A slot's filament overrides change its file, so they change the key; a plan
    without any keys as it always has."""
    hot = plan.model_copy(update={"filament_overrides": {2: {"nozzle_temperature": "235"}}})
    other = plan.model_copy(update={"filament_overrides": {1: {"nozzle_temperature": "235"}}})
    key, hot_key, other_key = (native_preset_key(p, 1, "02.08.02.61") for p in (plan, hot, other))
    assert hot_key not in (key, other_key)
    assert hot_key.startswith(key.removesuffix("/flatten=2"))


async def test_build_presets_does_not_write_the_colours(
    profiles: Profiles, plan: SlicePlan
) -> None:
    files = await build_presets(plan, profiles, None)
    assert all("#FF0000" not in f.decode() for f in files.filaments)


#: Bambu Studio's print-host fields, as a user's machine preset can carry them, plus
#: names that only contain a credential word.
PRINT_HOST = {
    "print_host": "octopi.local",
    "print_host_webui": "http://octopi.local",
    "printhost_port": "",
    "printhost_authorization_type": "key",
    "printhost_apikey": "k-123",
    "printhost_password": "p-123",
    "printhost_user": "pi",
    "Upload_Token": "t-123",
    "client_secret": "s-123",
}
CREDENTIALS = {"printhost_apikey", "printhost_password", "printhost_user"}
CREDENTIALS |= {"Upload_Token", "client_secret"}


def test_strip_credentials_keeps_the_host_and_drops_every_credential() -> None:
    stripped = strip_credentials({**PRINT_HOST, "layer_height": "0.2"})
    assert not CREDENTIALS & set(stripped)
    assert stripped["print_host"] == "octopi.local"
    assert stripped["printhost_authorization_type"] == "key"
    assert stripped["layer_height"] == "0.2"


def test_strip_credentials_reaches_nested_objects_and_lists() -> None:
    document = {
        "host": {"print_host": "octopi.local", "printhost_apikey": "k-123"},
        "hosts": [{"auth": {"password": "p-123", "user": "pi"}}, "plain", ["x"]],
        "layer_height": "0.2",
    }
    assert strip_credentials(document) == {
        "host": {"print_host": "octopi.local"},
        "hosts": [{"auth": {"user": "pi"}}, "plain", ["x"]],
        "layer_height": "0.2",
    }


@respx.mock
async def test_a_local_preset_answer_parses_without_its_credentials(
    client: BambuddyClient,
) -> None:
    """Stripped at parse (`LocalPresetDetail`), so no caller, on the API or the print
    worker, holds the keys past `BambuddyClient.local_preset`."""
    respx.get(f"{API}/local-presets/3").respond(
        200,
        json={
            "id": 3,
            "name": "My Printer",
            "preset_type": "printer",
            "source": "orcaslicer",
            "setting": {
                "type": "machine",
                "printhost_apikey": "k-123",
                "print_host": "octopi.local",
                "extra": {"hosts": [{"name": "octopi", "client_secret": "s-123"}]},
            },
        },
    )
    row = await client.local_preset(3)
    assert row.setting == {
        "type": "machine",
        "print_host": "octopi.local",
        "extra": {"hosts": [{"name": "octopi"}]},
    }
    assert "k-123" not in row.model_dump_json() and "s-123" not in row.model_dump_json()


async def test_a_scadbuddy_presets_credentials_never_reach_a_preset_file(
    profiles: Profiles, plan: SlicePlan
) -> None:
    """A user's own preset may carry print-host keys too: none reaches a slicer file."""
    own = MemoryOwn(
        {12: {"type": "filament", "name": "Mine", "inherits": "Test PLA", **PRINT_HOST}}
    )
    local = plan.model_copy(
        update={
            "filament_presets": [PresetRef(source="local", id="sb-12")],
            "process_overrides": {"api_token": "x"},
        }
    )
    files = await build_presets(local, Profiles(PROFILES, own=own), None)
    for document in (files.machine, files.process, *files.filaments):
        assert not CREDENTIALS & set(json.loads(document))
        assert b"k-123" not in document and b"p-123" not in document
    # #2998: the print host goes too: no setting reaches a slicer that points it at one.
    assert "print_host" not in json.loads(files.filaments[0])
    assert "api_token" not in json.loads(files.process)


def test_a_local_preset_from_bambuddy_keys_apart(plan: SlicePlan) -> None:
    """An edit in Bambuddy rewrites a local preset under the same id, so the key carries
    each such file's digest, after the process's, in slot order."""
    image = native_preset_key(plan, 1, "02.08.02.61")
    filament = native_preset_key(plan, 1, "02.08.02.61", {"filament_2": "ab" * 32})
    edited = native_preset_key(plan, 1, "02.08.02.61", {"filament_2": "cd" * 32})
    assert len({image, filament, edited}) == 3
    assert filament.endswith(
        "/bambuddy-filament_2=" + "ab" * 32 + "/colours=#FF0000,#00FF00/flatten=2"
    )
    every = native_preset_key(
        plan, 1, "02.08.02.61", {"filament_1": "f1", "printer": "m", "process": "p"}
    )
    assert "/bambuddy-process=p/bambuddy-printer=m/bambuddy-filament_1=f1/colours=" in every


async def test_an_orca_cloud_preset_is_refused(profiles: Profiles, plan: SlicePlan) -> None:
    orca = plan.model_copy(update={"process_preset": PresetRef(source="orca_cloud", id="9")})
    with pytest.raises(ProfileError, match="orca_cloud process preset 9"):
        await build_presets(orca, profiles, None)


@respx.mock
async def test_a_cloud_ref_falls_back_to_its_name(
    profiles: Profiles, plan: SlicePlan, client: BambuddyClient
) -> None:
    respx.get(f"{API}/slicer/presets").respond(
        200,
        json={"cloud": {"filament": [{"source": "cloud", "id": "GF_OLD", "name": "Test PETG"}]}},
    )
    respx.get(f"{API}/local-presets/").respond(200, json={})
    renamed = plan.model_copy(update={"filament_presets": [PresetRef(source="cloud", id="GF_OLD")]})
    files = await build_presets(renamed, profiles, client)
    assert json.loads(files.filaments[0])["name"] == "Test PETG"


async def test_a_cloud_user_preset_without_a_file_is_refused(
    profiles: Profiles, plan: SlicePlan
) -> None:
    user = plan.model_copy(update={"filament_presets": [PresetRef(source="cloud", id="PFUS1")]})
    with pytest.raises(ProfileError, match="cloud filament preset PFUS1"):
        await build_presets(user, profiles, None)


def test_native_preset_key_is_distinct_from_bambuddys(plan: SlicePlan) -> None:
    assert (
        native_preset_key(plan, 1, "02.08.02.61")
        == "native@02.08.02.61/"
        + slice_request(plan, 1).preset_key
        + "/colours=#FF0000,#00FF00/flatten=2"
    )


def test_a_recolour_is_another_native_slice(plan: SlicePlan) -> None:
    """#3962: the colours reach the CLI and change the sliced file, so two plans that
    differ only in them never share a slice; the case of a colour does not matter."""
    swapped = plan.model_copy(update={"filament_colours": ["#00FF00", "#FF0000"]})
    lower = plan.model_copy(update={"filament_colours": ["#ff0000", "#00ff00"]})
    key = native_preset_key(plan, 1, "02.08.02.61")
    assert native_preset_key(swapped, 1, "02.08.02.61") != key
    assert native_preset_key(lower, 1, "02.08.02.61") == key


@pytest.mark.requires_slicer_profiles
def test_the_images_h2c_machine_flattens() -> None:
    profiles = Profiles.installed(SLICER_PROFILES_DIR)
    assert profiles is not None and "printable_height" in profiles.machine(
        "Bambu Lab H2C 0.4 nozzle"
    )
    # Bambuddy's cloud ids are these setting_ids (Profiles' docstring).
    assert profiles.machine("GM041") == profiles.machine("Bambu Lab H2C 0.4 nozzle")
    # Its G-code comes only through `include` (#4714): the H2C's own start, which
    # loads the first filament, not fdm_machine_common's generic one.
    h2c = profiles.machine("Bambu Lab H2C 0.4 nozzle")
    start = h2c["machine_start_gcode"]
    assert isinstance(start, str) and start.startswith(";===== machine: H2C")
    assert "T[initial_no_support_filament_id]" in start
    assert "T[next_filament_id]" in h2c["change_filament_gcode"]
    # VERSION is the image's BAMBU_STUDIO_VERSION, which the weekly bump moves (#8325).
    assert re.fullmatch(r"\d{2}\.\d{2}\.\d{2}\.\d{2}", profiles.version), profiles.version


def test_per_filament_lists_are_cut_to_the_filament_count(profiles: Profiles) -> None:
    # Preset::normalize resizes each per-filament list to filament_diameter's length;
    # Fiberon PA12-CF @BBL H2D's nozzle_temperature_range_low is ["…", "…"] over one
    # filament in v02.08.02.61. The AMS drying options are not resized.
    flat = profiles.filament("Test PA-CF")
    assert flat["nozzle_temperature_range_low"] == ["260"]
    assert flat["filament_dev_ams_drying_time"] == ["8", "12"]


def test_a_per_filament_list_too_short_is_refused(profiles: Profiles) -> None:
    with pytest.raises(ProfileError, match=r"Test Short.*nozzle_temperature_range_low"):
        profiles.filament("Test Short")


@respx.mock
async def test_a_cloud_user_process_takes_bambuddys_values(
    profiles: Profiles, plan: SlicePlan, client: BambuddyClient
) -> None:
    values = respx.get(f"{API}/slicer/preset-values").respond(
        200, json={"resolved": True, "values": {"type": "process", "layer_height": "0.12"}}
    )
    respx.get(f"{API}/slicer/presets").respond(200, json={})
    respx.get(f"{API}/local-presets/").respond(200, json={})
    user = plan.model_copy(update={"process_preset": PresetRef(source="cloud", id="PPUS1")})
    files = await build_presets(user, profiles, client)
    assert json.loads(files.process)["layer_height"] == "0.12"
    assert values.calls.last.request.url.params["source"] == "cloud"
    assert files.from_bambuddy == {"process": hashlib.sha256(files.process).hexdigest()}


@respx.mock
async def test_a_cloud_user_process_bambuddy_cannot_read_is_refused(
    profiles: Profiles, plan: SlicePlan, client: BambuddyClient
) -> None:
    respx.get(f"{API}/slicer/preset-values").respond(
        200, json={"resolved": False, "values": {}, "reason": "preset_unresolved"}
    )
    respx.get(f"{API}/slicer/presets").respond(200, json={})
    respx.get(f"{API}/local-presets/").respond(200, json={})
    user = plan.model_copy(update={"process_preset": PresetRef(source="cloud", id="PPUS1")})
    with pytest.raises(ProfileError, match=r"cloud process preset PPUS1: preset_unresolved"):
        await build_presets(user, profiles, client)


async def test_a_process_from_the_image_has_no_bambuddy_digest(
    profiles: Profiles, plan: SlicePlan
) -> None:
    assert (await build_presets(plan, profiles, None)).from_bambuddy == {}


def test_a_process_from_bambuddy_keys_apart(plan: SlicePlan) -> None:
    image = native_preset_key(plan, 1, "02.08.02.61")
    bambuddy = native_preset_key(plan, 1, "02.08.02.61", {"process": "ab" * 32})
    other = native_preset_key(plan, 1, "02.08.02.61", {"process": "cd" * 32})
    assert len({image, bambuddy, other}) == 3
    assert bambuddy.startswith("native@02.08.02.61/")
    # The segment a slice keyed before the other slots were keyed (#4233) still has.
    assert "/bambuddy-process=" + "ab" * 32 + "/colours=" in bambuddy


def test_a_list_over_a_scalar_option_is_written_for_the_slicer_to_judge() -> None:
    """#2998: no setting is refused before the slice; the check warns of it instead."""
    assert apply_overrides({"wall_loops": "2"}, {"wall_loops": ["3", "3"]}) == {
        "wall_loops": ["3", "3"]
    }


def test_a_list_over_an_option_the_preset_leaves_out_is_written_whole() -> None:
    assert apply_overrides({}, {"outer_wall_speed": ["150", "150"]}) == {
        "outer_wall_speed": ["150", "150"]
    }


def _tree(tmp_path: Path) -> Path:
    shutil.copytree(PROFILES, tmp_path / "profiles")
    return tmp_path / "profiles"


def test_a_listed_file_missing_is_a_profile_error(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    (root / "BBL/process/mid.json").unlink()
    with pytest.raises(ProfileError, match=r"process/mid\.json"):
        Profiles(root).process("leaf")


def test_a_corrupt_file_is_a_profile_error(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    (root / "BBL/filament/Test PLA.json").write_text("{not json")
    with pytest.raises(ProfileError, match=r"filament/Test PLA\.json"):
        Profiles(root).filament("Test PLA")


def test_a_corrupt_vendor_file_is_a_profile_error(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    (root / "BBL.json").write_text("")
    with pytest.raises(ProfileError, match=r"BBL\.json"):
        Profiles(root).machine("GM_TEST")


@respx.mock
async def test_a_list_override_applies_over_bambuddys_vector_values(
    profiles: Profiles, plan: SlicePlan, client: BambuddyClient
) -> None:
    # The shape measured 2026-10-18: Bambuddy's preset-values answers a vector option as
    # a list (0.20mm Standard @BBL H2C's outer_wall_speed, one value per variant).
    respx.get(f"{API}/slicer/preset-values").respond(
        200,
        json={
            "resolved": True,
            "values": {
                "type": "process",
                "outer_wall_speed": ["200", "500", "500", "200", "500"],
                "wall_loops": "2",
            },
        },
    )
    respx.get(f"{API}/slicer/presets").respond(200, json={})
    respx.get(f"{API}/local-presets/").respond(200, json={})
    user = plan.model_copy(
        update={
            "process_preset": PresetRef(source="cloud", id="PPUS1"),
            "process_overrides": {
                "outer_wall_speed": ["150", "500", "500", "150", "500"],
                "wall_loops": "3",
            },
        }
    )
    process = json.loads((await build_presets(user, profiles, client)).process)
    assert process["outer_wall_speed"] == ["150", "500", "500", "150", "500"]
    assert process["wall_loops"] == "3"


@pytest.mark.parametrize(
    ("vendor", "where"),
    [
        ({"version": "1", "process_list": [{"sub_path": "process/leaf.json"}]}, "process_list"),
        ({"version": "1", "process_list": [{"name": "leaf"}]}, "process_list"),
        ({"version": "1", "process_list": "leaf"}, "process_list"),
    ],
)
def test_a_malformed_vendor_entry_is_a_profile_error(
    tmp_path: Path, vendor: dict[str, object], where: str
) -> None:
    root = _tree(tmp_path)
    (root / "BBL.json").write_text(json.dumps(vendor))
    with pytest.raises(ProfileError, match=rf"BBL\.json.*{where}"):
        Profiles(root).process("leaf")


def test_a_vendor_file_without_a_version_is_a_profile_error(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    (root / "BBL.json").write_text(json.dumps({"process_list": []}))
    with pytest.raises(ProfileError, match=r"BBL\.json.*version"):
        assert Profiles(root).profile_version


async def test_only_a_preset_outside_the_tree_needs_bambuddy(
    profiles: Profiles, plan: SlicePlan
) -> None:
    assert not await needs_bambuddy(plan, profiles)
    unknown = plan.model_copy(update={"filament_presets": [PresetRef(source="cloud", id="GF?")]})
    assert await needs_bambuddy(unknown, profiles)
    # A Bambuddy local preset of any slot is refused, never read (#7244).
    for slot in ("printer_preset", "process_preset"):
        local = plan.model_copy(update={slot: PresetRef(source="local", id="3")})
        assert not await needs_bambuddy(local, profiles)
    # Refused with or without Bambuddy: opening one would change nothing.
    orca = plan.model_copy(update={"printer_preset": PresetRef(source="orca_cloud", id="3")})
    assert not await needs_bambuddy(orca, profiles)


async def test_a_name_lookup_with_no_bambuddy_says_so(profiles: Profiles, plan: SlicePlan) -> None:
    unknown = plan.model_copy(update={"filament_presets": [PresetRef(source="cloud", id="GF?")]})
    with pytest.raises(ProfileError, match="needs Bambuddy, and none is configured"):
        await build_presets(unknown, profiles, None)


@pytest.mark.requires_postgres
async def test_a_forks_filament_file_equals_the_whole_preset_it_replaces(
    plan: SlicePlan, pg_pool: PgPool, tmp_path: Path
) -> None:
    """#9990: a fork's stored document, as `fork_preset` and an edit write it, is the
    base's under its own keys, so it slices as the whole preset that holds the same
    values, its name aside."""
    base = {
        "type": "filament",
        "name": "Base",
        "inherits": "Test PLA",
        "nozzle_temperature": ["215"],
        "filament_flow_ratio": ["0.98"],
    }
    whole = {**base, "name": "Whole", "nozzle_temperature": ["230"]}
    blobs = LocalBlobStore(tmp_path / "blobs")
    off = StoredSettings()
    base_id = await _make(pg_pool, blobs, base)
    forked = await fork_preset(
        pg_pool,
        blobs,
        off,
        PresetForkInput(preset_id=base_id, name="Fork", actor="ann", idempotency_key="f"),
    )
    await edit_preset(
        pg_pool,
        blobs,
        off,
        PresetEditInput(
            preset_id=forked.preset_id,
            expected_version=1,
            set={"nozzle_temperature": ["230"]},
            actor="ann",
            idempotency_key="e",
        ),
    )
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    row = store.get(forked.preset_id)
    assert row is not None
    fork = await store.read(row.blob_key)
    assert fork is not None
    profiles = Profiles(PROFILES, own=MemoryOwn({1: whole, 2: fork}))
    files = {}
    for ref in ("sb-1", "sb-2"):
        local = plan.model_copy(update={"filament_presets": [PresetRef(source="local", id=ref)]})
        files[ref] = json.loads((await build_presets(local, profiles, None)).filaments[0])

    assert files["sb-1"].pop("name") == "Whole"
    assert files["sb-2"].pop("name") == "Fork"
    assert files["sb-1"] == files["sb-2"]
    assert files["sb-2"]["nozzle_temperature"] == ["230"]


def _with_values(values: Any) -> dict[str, Any]:
    return {**SILK, "process_overrides": values}


async def test_an_own_filament_file_holds_no_process_values(plan: SlicePlan) -> None:
    """The values never reach a Bambu Studio filament file as a key (#9992)."""
    own = MemoryOwn({12: _with_values({"wall_loops": "4", "outer_wall_speed": ["120"]})})
    on = _plan(plan, "sb-12").model_copy(update={"filament_process_values": True})
    for built in (on, _plan(plan, "sb-12")):
        files = await build_presets(built, Profiles(PROFILES, own=own), None)
        assert "process_overrides" not in json.loads(files.filaments[0])
        assert "wall_loops" not in json.loads(files.filaments[0])


async def test_the_files_carry_each_slots_values_when_on(plan: SlicePlan) -> None:
    own = MemoryOwn({12: _with_values({"wall_loops": "4"}), 13: SILK | {"name": "Plain"}})
    refs = [PresetRef(source="local", id="sb-13"), PresetRef(source="local", id="sb-12")]
    on = plan.model_copy(update={"filament_presets": refs, "filament_process_values": True})
    files = await build_presets(on, Profiles(PROFILES, own=own), None)
    assert files.filament_process_values == {2: {"wall_loops": "4"}}


async def test_the_files_carry_none_when_off(plan: SlicePlan) -> None:
    own = MemoryOwn({12: _with_values({"wall_loops": "4"})})
    files = await build_presets(_plan(plan, "sb-12"), Profiles(PROFILES, own=own), None)
    assert files.filament_process_values == {}


async def test_a_changed_process_value_changes_the_key(plan: SlicePlan) -> None:
    own = MemoryOwn({12: _with_values({"wall_loops": "4"})})
    profiles = Profiles(PROFILES, own=own)
    on = _plan(plan, "sb-12").model_copy(update={"filament_process_values": True})
    first = await build_presets(on, profiles, None)
    own.docs[12] = _with_values({"wall_loops": "5"})
    second = await build_presets(on, profiles, None)
    version = profiles.version

    def key(files: Any) -> str:
        return native_preset_key(on, 1, version, files.from_bambuddy, files.filament_process_values)

    assert key(first) != key(second)
    assert "/filament_values_1=wall_loops=" + json.dumps("4") + "/flatten=" in key(first)


def test_a_plan_without_values_keys_as_before(plan: SlicePlan) -> None:
    literal = (
        "native@02.08.02.61/standard:Test Printer 0.4 nozzle/standard:leaf/"
        "cloud:GF_PLA,standard:Test PETG/plate1/Textured PEI Plate/"
        "colours=#FF0000,#00FF00/flatten=2"
    )
    assert native_preset_key(plan, 1, "02.08.02.61") == literal
    assert native_preset_key(plan, 1, "02.08.02.61", None, {}) == literal
    assert native_preset_key(plan, 1, "02.08.02.61", None, {1: {}}) == literal


def test_the_merge_rule_revision_is_in_a_key_with_values_only(
    plan: SlicePlan, monkeypatch: pytest.MonkeyPatch
) -> None:
    from scadbuddy.slicing import process_values

    values = {1: {"outer_wall_acceleration": "0"}}
    before = native_preset_key(plan, 1, "02.08.02.61", None, values)
    without = native_preset_key(plan, 1, "02.08.02.61")
    monkeypatch.setattr(process_values, "MERGE_REVISION", process_values.MERGE_REVISION + 1)
    assert native_preset_key(plan, 1, "02.08.02.61", None, values) != before
    assert native_preset_key(plan, 1, "02.08.02.61") == without
