"""#5571: slicer settings per filament slot, as a request takes them, as a run keys
them and as the laid-out 3MF carries them."""

from __future__ import annotations

import io
import json
import re
import struct
import time
import zipfile
from collections.abc import Callable
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET
from xml.sax.saxutils import quoteattr

import pytest
import trimesh
from pydantic import ValidationError

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.part_settings import (
    PartSettings,
    inexact_part_settings,
    overrides_of,
    process_part_settings,
    unknown_slots,
)
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.bambuddy.runs import run_key
from scadbuddy.bambuddy.send import (
    PART_SETTINGS_AS_IS,
    PART_SETTINGS_UNWRITABLE,
    Target,
    _laid_out_for,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.render import bambu3mf
from scadbuddy.render.bambu3mf import (
    MAX_MODEL_SETTINGS_BYTES,
    MODEL_SETTINGS_NAME,
    PROJECT_SETTINGS_NAME,
    ROOT_MODEL_NAME,
    PartSettingsUnwritableError,
    layout_of,
    part_settings_slots,
    plate_volumes,
    printed_part_slots,
    rezipped,
    set_part_defaults,
    set_part_settings,
    slot_volumes,
    takes_part_defaults,
    with_part_defaults,
    with_part_settings,
    with_plate_settings,
    write_bambu_3mf,
)
from scadbuddy.render.plate import plate_for
from scadbuddy.render.split import ColourPart, Paint
from tests.support.fixtures import makerworld_path
from tests.support.part_settings import model_settings, part_values, two_colours


def body(**extra: Any) -> dict[str, Any]:
    return {
        "printer_id": 1,
        "filament_plan": {"slots": [{"slot_id": 1, "spool_id": 9}]},
        "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
        **extra,
    }


def test_each_setting_is_written_as_the_slicer_stores_it() -> None:
    settings = PartSettings(
        top_shell_layers=8,
        bottom_shell_layers=4,
        wall_loops=3,
        sparse_infill_density=25,
        sparse_infill_pattern="gyroid",
        ironing_type="top",
    )
    assert settings.metadata() == (
        ("bottom_shell_layers", "4"),
        ("ironing_type", "top"),
        ("sparse_infill_density", "25%"),
        ("sparse_infill_pattern", "gyroid"),
        ("top_shell_layers", "8"),
        ("wall_loops", "3"),
    )


@pytest.mark.parametrize(
    "settings",
    [
        {"top_shell_layers": -1},
        {"top_shell_layers": 1001},
        {"wall_loops": 1001},
        {"sparse_infill_density": 101},
        {"sparse_infill_pattern": "rectilinear"},
        {"ironing_type": "all"},
        {"infill_wall_overlap": "15%"},
    ],
)
def test_any_key_or_value_is_taken(settings: dict[str, Any]) -> None:
    """#2998: no key, value or range is refused; the slicer judges each."""
    request = PrintRunRequest.model_validate(body(part_settings={"2": settings}))

    assert request.part_settings is not None
    assert request.part_settings[2].model_dump(exclude_none=True) == settings


def test_a_value_that_is_no_setting_at_all_is_refused() -> None:
    with pytest.raises(ValidationError):
        PrintRunRequest.model_validate(body(part_settings={"2": {"wall_loops": {"a": 1}}}))


def test_the_process_values_are_read_as_the_settings_take_them() -> None:
    """#5627: a preset's strings (a vector option a list), the density with its ``%``; a
    whole number of the four numeric keys is a number, any other value its string (#2998:
    no bounds), and a value of another shape or left out is not read."""
    read = process_part_settings(
        {
            "top_shell_layers": " 5 ",
            "bottom_shell_layers": "1001",
            "wall_loops": ["3", "3"],
            "sparse_infill_density": "15%",
            "sparse_infill_pattern": "gyroid",
            "ironing_type": 4,
        }
    )

    assert read.model_dump(exclude_none=True) == {
        "top_shell_layers": 5,
        "bottom_shell_layers": 1001,
        "wall_loops": 3,
        "sparse_infill_density": 15,
        "sparse_infill_pattern": "gyroid",
    }
    assert process_part_settings({}) == PartSettings()


@pytest.mark.parametrize(
    ("density", "read"),
    [
        ("15.5%", 16),
        ("15.4%", 15),
        ("0.5%", 1),
        ("99.5%", 100),
        ("100.5%", 101),
        # Not a whole number: kept as the preset's text (#2998).
        ("x%", "x"),
        ("1e30%", "1e30"),
    ],
)
def test_a_fractional_preset_density_is_rounded_to_a_whole_percent(
    density: str, read: int | str
) -> None:
    """#5627 review: Bambu Studio's density may carry a fraction; the control takes whole
    percents, so it opens on the nearest, half up, not empty."""
    assert process_part_settings({"sparse_infill_density": density}).sparse_infill_density == read


def test_a_rounded_density_is_named_inexact() -> None:
    """#5627 review: 15.5% opens the control on 16, and 16 is still a change."""
    assert inexact_part_settings({"sparse_infill_density": "15.5%"}) == ["sparse_infill_density"]
    assert inexact_part_settings({"sparse_infill_density": ["15%"]}) == []
    assert inexact_part_settings({"sparse_infill_density": "1e30%"}) == []
    assert inexact_part_settings({}) == []


def test_slot_zero_is_refused() -> None:
    with pytest.raises(ValidationError):
        PrintRunRequest.model_validate(body(part_settings={"0": {"wall_loops": 3}}))


def test_part_settings_are_part_of_the_key_only_when_they_set_something() -> None:
    plain = PrintRunRequest.model_validate(body())
    empty = PrintRunRequest.model_validate(body(part_settings={}))
    unset = PrintRunRequest.model_validate(body(part_settings={"2": {}}))
    eight = PrintRunRequest.model_validate(body(part_settings={"2": {"top_shell_layers": 8}}))
    nine = PrintRunRequest.model_validate(body(part_settings={"2": {"top_shell_layers": 9}}))
    assert empty.part_settings is None and unset.part_settings is None
    key = run_key("a" * 32, plain)
    assert run_key("a" * 32, empty) == key
    assert run_key("a" * 32, unset) == key
    assert len({key, run_key("a" * 32, eight), run_key("a" * 32, nine)}) == 3


def test_overrides_are_in_slot_order_and_unknown_slots_are_named() -> None:
    request = PrintRunRequest.model_validate(
        body(part_settings={"3": {"wall_loops": 4}, "1": {"top_shell_layers": 6}})
    )
    assert overrides_of(request.part_settings) == (
        (1, (("top_shell_layers", "6"),)),
        (3, (("wall_loops", "4"),)),
    )
    assert unknown_slots(request.part_settings, {1, 2}) == [3]
    assert unknown_slots(request.part_settings, {1, 3}) == []


def test_a_copy_with_part_settings_keys_apart_from_one_without() -> None:
    plate = plate_for("H2C")
    plain = Target(plate, "0.4", colours=("#FFFFFF", "#800080"))
    eight = Target(
        plate, "0.4", colours=("#FFFFFF", "#800080"), part_settings=((2, (("wall_loops", "3"),)),)
    )
    # Without settings the key is the one copies were recorded under before #5571.
    assert "&parts:" not in plain.key
    assert plain.key != eight.key
    # The uncoloured key a project's Generate file is found by carries them too.
    assert plain.uncoloured_key != eight.uncoloured_key
    assert eight.key.startswith(eight.uncoloured_key)


SETTINGS = """<?xml version="1.0" encoding="UTF-8"?>
<config>
 <object id="4">
  <metadata key="name" value="m"/>
  <metadata key="extruder" value="2"/>
  <part id="1" subtype="normal_part">
   <metadata key="name" value="Color 1"/>
   <metadata key="extruder" value="1"/>
   <metadata key="wall_loops" value="5"/>
  </part>
  <part id="2" subtype="normal_part">
   <metadata key="name" value="Color 2"/>
  </part>
  <part id="3" subtype="negative_part">
   <metadata key="name" value="Negative part"/>
   <metadata key="extruder" value="1"/>
  </part>
 </object>
 <plate>
  <metadata key="plater_id" value="1"/>
 </plate>
</config>
"""


def test_each_printed_part_of_a_slot_gets_its_settings() -> None:
    written = set_part_settings(
        SETTINGS,
        (
            (1, (("top_shell_layers", "8"), ("wall_loops", "3"))),
            (2, (("ironing_type", "top"),)),
        ),
    )
    assert written == SETTINGS.replace(
        '   <metadata key="wall_loops" value="5"/>\n  </part>',
        '   <metadata key="top_shell_layers" value="8"/>\n'
        '   <metadata key="wall_loops" value="3"/>\n  </part>',
    ).replace(
        '   <metadata key="name" value="Color 2"/>\n  </part>',
        # No extruder of its own: the object's, slot 2.
        '   <metadata key="name" value="Color 2"/>\n'
        '   <metadata key="ironing_type" value="top"/>\n  </part>',
    )


@pytest.mark.parametrize("key", ["a&b", "a<b", 'a"b'])
def test_a_key_that_needs_escaping_is_replaced_again(key: str) -> None:
    # #2998 review: no key is refused, so one `quoteattr` escapes is matched as written.
    once = set_part_settings(SETTINGS, ((1, ((key, "1"),)),))
    value = '2"'
    twice = set_part_settings(once, ((1, ((key, value),)),))
    assert twice.count(quoteattr(key)) == 1
    assert f"<metadata key={quoteattr(key)} value={quoteattr(value)}/>" in twice
    assert printed_part_slots(twice) == {1, 2}


def test_a_slot_no_part_prints_with_changes_nothing() -> None:
    assert set_part_settings(SETTINGS, ((7, (("wall_loops", "3"),)),)) == SETTINGS


def test_only_the_slots_printed_parts_are_made_in_count() -> None:
    # Slot 1 and the object's slot 2; the negative part's slot 1 adds nothing.
    # A slot only painted on a part's faces (the file has 3 filaments, say) is no
    # part's, so it is not among them (#5571 review).
    assert printed_part_slots(SETTINGS) == {1, 2}


SELF_CLOSING = """<config>
 <object id="4">
  <metadata key="extruder" value="2"/>
  <part id="1" subtype="normal_part"/>
  <part id="2" subtype="normal_part">
   <metadata key="extruder" value="1"/>
  </part>
 </object>
</config>
"""


def test_a_self_closing_part_takes_its_settings_and_leaves_the_next_part_alone() -> None:
    assert printed_part_slots(SELF_CLOSING) == {1, 2}
    written = set_part_settings(SELF_CLOSING, ((2, (("wall_loops", "3"),)),))
    assert written == SELF_CLOSING.replace(
        '  <part id="1" subtype="normal_part"/>',
        '  <part id="1" subtype="normal_part">\n'
        '   <metadata key="wall_loops" value="3"/>\n'
        "  </part>",
    )
    # Slot 1's part keeps its own body; the self-closing one is not swallowed into it.
    written = set_part_settings(SELF_CLOSING, ((1, (("wall_loops", "4"),)),))
    assert written == SELF_CLOSING.replace(
        '   <metadata key="extruder" value="1"/>\n  </part>',
        '   <metadata key="extruder" value="1"/>\n'
        '   <metadata key="wall_loops" value="4"/>\n  </part>',
    )


def test_the_laid_out_copy_carries_the_settings_and_nothing_else_changes(
    tmp_path: Path,
) -> None:
    payload = two_colours(tmp_path)
    plate = plate_for("H2C")
    plain = _laid_out_for(payload, Target(plate, "0.4"))
    parts = _laid_out_for(
        payload, Target(plate, "0.4", part_settings=((2, (("top_shell_layers", "8"),)),))
    )
    settings = model_settings(parts)
    assert settings == model_settings(plain).replace(
        '   <metadata key="extruder" value="2"/>\n  </part>',
        '   <metadata key="extruder" value="2"/>\n'
        '   <metadata key="top_shell_layers" value="8"/>\n  </part>',
    )
    with zipfile.ZipFile(io.BytesIO(plain)) as a, zipfile.ZipFile(io.BytesIO(parts)) as b:
        for name in a.namelist():
            if name != MODEL_SETTINGS_NAME:
                assert a.read(name) == b.read(name), name
    assert with_part_settings(plain, None) == plain


def without_project_settings(payload: bytes) -> bytes:
    """``payload`` with no ``project_settings.config``: ``layout_of`` says ``as_is``."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload)) as source, zipfile.ZipFile(out, "w") as copy:
        for info in source.infolist():
            if info.filename != PROJECT_SETTINGS_NAME:
                copy.writestr(info, source.read(info.filename))
    return out.getvalue()


def test_a_file_that_prints_as_it_is_refuses_part_settings(tmp_path: Path) -> None:
    """#5571 review: nothing is written into an ``as_is`` file, so a target with settings
    per part is refused rather than laid out under a key that names them."""
    payload = without_project_settings(two_colours(tmp_path))
    assert layout_of(payload) == "as_is"
    plate = plate_for("H2C")
    assert _laid_out_for(payload, Target(plate, "0.4")) == payload
    with pytest.raises(ApiError) as refused:
        _laid_out_for(payload, Target(plate, "0.4", part_settings=((2, (("wall_loops", "3"),)),)))
    assert refused.value.status == 422
    assert refused.value.detail == PART_SETTINGS_AS_IS


# ── #5628: a library file's parts; #5637: one pass over the archive ─────────────────


def author_two_colours(tmp_path: Path, model_settings: str | None = None) -> bytes:
    """:func:`two_colours` as its author saved it in Bambu Studio (a real process
    preset, so ``layout_of`` says ``author``), its ``model_settings.config`` replaced by
    ``model_settings`` when given."""
    payload = two_colours(tmp_path)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings["print_settings_id"] = "0.20mm Standard @BBL H2C"
    changed = {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()}
    if model_settings is not None:
        changed[MODEL_SETTINGS_NAME] = model_settings.encode()
    return rezipped(payload, changed)


def without_model_settings(payload: bytes) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload)) as source, zipfile.ZipFile(out, "w") as copy:
        for info in source.infolist():
            if info.filename != MODEL_SETTINGS_NAME:
                copy.writestr(info, source.read(info.filename))
    return out.getvalue()


def test_the_layout_and_the_parts_are_read_in_one_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5637: the run's check opens the 3MF once for its layout and its parts' slots."""
    payload = author_two_colours(tmp_path)
    assert layout_of(payload) == "author"
    opened: list[object] = []
    real = zipfile.ZipFile

    def counted(*args: Any, **kwargs: Any) -> zipfile.ZipFile:
        opened.append(args[0])
        return real(*args, **kwargs)

    monkeypatch.setattr(zipfile, "ZipFile", counted)
    assert part_settings_slots(payload) == {1, 2}
    assert len(opened) == 1


def test_a_file_nothing_can_be_written_into_has_no_slots(tmp_path: Path) -> None:
    payload = two_colours(tmp_path)
    assert part_settings_slots(payload) == {1, 2}
    # `as_is`: the run refuses it (PART_SETTINGS_AS_IS).
    assert part_settings_slots(without_project_settings(payload)) is None
    assert part_settings_slots(b"not a zip") is None
    # No model_settings.config: no part carries settings, so every slot is unknown.
    assert part_settings_slots(without_model_settings(payload)) == set()


def test_an_authors_file_keeps_its_layout_and_its_parts_take_the_settings(
    tmp_path: Path,
) -> None:
    """#5628: an author's file is not re-placed; only its parts of the slot change."""
    payload = author_two_colours(tmp_path)
    plate = plate_for("H2C")
    target = Target(plate, "0.4", part_settings=((2, (("top_shell_layers", "8"),)),))

    laid = _laid_out_for(payload, target)
    plain = _laid_out_for(payload, Target(plate, "0.4"))

    assert layout_of(laid) == "author"
    assert part_values(model_settings(laid), "top_shell_layers") == [(1, []), (2, ["8"])]
    with zipfile.ZipFile(io.BytesIO(plain)) as a, zipfile.ZipFile(io.BytesIO(laid)) as b:
        for name in a.namelist():
            if name != MODEL_SETTINGS_NAME:
                assert a.read(name) == b.read(name), name


def test_the_requests_setting_replaces_the_parts_own_per_key(tmp_path: Path) -> None:
    """#5628: a Bambu Studio file can set a key on a part already; the request's value
    replaces it, and the part's other keys stay."""
    own = model_settings(author_two_colours(tmp_path)).replace(
        '   <metadata key="extruder" value="2"/>\n',
        '   <metadata key="extruder" value="2"/>\n'
        '   <metadata key="top_shell_layers" value="3"/>\n'
        '   <metadata key="wall_loops" value="2"/>\n',
    )
    payload = author_two_colours(tmp_path, own)
    target = Target(plate_for("H2C"), "0.4", part_settings=((2, (("top_shell_layers", "8"),)),))

    written = model_settings(_laid_out_for(payload, target))

    assert part_values(written, "top_shell_layers") == [(1, []), (2, ["8"])]
    assert part_values(written, "wall_loops") == [(1, []), (2, ["2"])]


@pytest.mark.requires_fixtures
@pytest.mark.parametrize(
    "name",
    [
        # Colours by object: each part takes its object's extruder.
        "400-blaubeere-fur-spielzeug-kaufladen-deko-blaubeere.3mf",
        # 47 parts with their own extruders, painted, and object-wide process keys.
        "2069-fidget-cubes-mc-edition.3mf",
        # Painted, one part.
        "2167-pumpkin-fidget-twist.3mf",
        # ScadBuddy's own writer, saved in the library.
        "411-broccoli.3mf",
    ],
)
def test_a_real_library_files_parts_take_their_slots_settings(name: str) -> None:
    """#5628 on MakerWorld files (Git LFS): every printed part of each slot carries that
    slot's setting once, and nothing but ``model_settings.config`` differs from the copy
    laid out without them."""
    payload = makerworld_path(name).read_bytes()
    slots = part_settings_slots(payload)
    assert slots
    overrides = tuple((slot, (("top_shell_layers", str(10 + slot)),)) for slot in sorted(slots))
    plate = plate_for("H2C")

    laid = _laid_out_for(payload, Target(plate, "0.4", part_settings=overrides))
    plain = _laid_out_for(payload, Target(plate, "0.4"))

    assert layout_of(laid) == layout_of(plain)
    parts = part_values(model_settings(laid), "top_shell_layers")
    assert parts
    assert all(values == [str(10 + (slot or 0))] for slot, values in parts), parts
    with zipfile.ZipFile(io.BytesIO(plain)) as a, zipfile.ZipFile(io.BytesIO(laid)) as b:
        assert a.namelist() == b.namelist()
        for entry in a.namelist():
            if entry != MODEL_SETTINGS_NAME:
                assert a.read(entry) == b.read(entry), entry


# ── #5628 review: an untrusted model_settings.config costs linear time, or is refused ──

#: Many tags opened and never closed, in a comment so the file is still well-formed XML:
#: the patterns of #5571 scanned to the end from each one, quadratic in the file.
UNCLOSED = "<part " * 150_000 + "<object " * 150_000 + "<part id='1'>" * 50_000


def _crafted(where: str) -> str:
    """A well-formed config whose one real part is slot 1's, with :data:`UNCLOSED` in a
    comment at the top level (``top``) or inside the object (``object``)."""
    junk = f"<!-- {UNCLOSED} -->"
    return (
        "<config>\n"
        + (junk if where == "top" else "")
        + '<object id="1">\n  <metadata key="extruder" value="1"/>\n'
        + (junk if where == "object" else "")
        + '  <part id="1" subtype="normal_part">\n'
        + '   <metadata key="name" value="a"/>\n  </part>\n</object>\n</config>\n'
    )


@pytest.mark.parametrize("where", ["top", "object"])
def test_many_unclosed_tags_are_read_and_written_in_linear_time(where: str) -> None:
    """At the top level the real part is written. Inside the object the ``<object``
    openings stop the object's pattern before its ``</object>``, so its part is not
    written, and the check after the write refuses it: never a copy without them."""
    text = _crafted(where)
    assert len(text) < MAX_MODEL_SETTINGS_BYTES
    started = time.monotonic()

    slots = printed_part_slots(text)
    try:
        written: str | None = set_part_settings(text, ((1, (("wall_loops", "3"),)),))
    except PartSettingsUnwritableError:
        written = None

    assert time.monotonic() - started < 5, "the patterns are not linear"
    assert slots == {1}
    if where == "top":
        assert written is not None
        assert written.count('<metadata key="wall_loops" value="3"/>') == 1
    else:
        assert written is None


def test_unclosed_tags_that_are_not_xml_are_refused_at_once() -> None:
    text = "<config><object id='1'>" + "<part " * 300_000
    started = time.monotonic()
    with pytest.raises(PartSettingsUnwritableError):
        printed_part_slots(text)
    with pytest.raises(PartSettingsUnwritableError):
        set_part_settings(text, ((1, (("wall_loops", "3"),)),))
    assert time.monotonic() - started < 5


def test_a_config_past_its_cap_or_with_a_doctype_takes_no_settings(tmp_path: Path) -> None:
    """Past :data:`MAX_MODEL_SETTINGS_BYTES` (read in chunks, never whole), with a
    DOCTYPE (an entity bomb), not UTF-8 or not XML: the slots are refused, so the run
    says why (#5646), and ``_laid_out_for`` refuses with the same 422."""
    padded = SETTINGS.replace("<config>", "<config>" + " " * MAX_MODEL_SETTINGS_BYTES)
    bomb = '<?xml version="1.0"?>\n<!DOCTYPE c [<!ENTITY a "aaaa">]>\n' + SETTINGS.split("\n", 1)[1]
    plate = plate_for("H2C")
    payloads = [author_two_colours(tmp_path, config) for config in (padded, bomb, "<config>")]
    not_utf8 = rezipped(author_two_colours(tmp_path), {MODEL_SETTINGS_NAME: b"<config>\xff"})
    for payload in [*payloads, not_utf8]:
        with pytest.raises(PartSettingsUnwritableError):
            part_settings_slots(payload)
        with pytest.raises(PartSettingsUnwritableError):
            with_part_settings(payload, ((2, (("wall_loops", "3"),)),))
        with pytest.raises(ApiError) as refused:
            _laid_out_for(
                payload, Target(plate, "0.4", part_settings=((2, (("wall_loops", "3"),)),))
            )
        assert (refused.value.status, refused.value.detail) == (422, PART_SETTINGS_UNWRITABLE)
    for config in (padded, bomb):
        with pytest.raises(PartSettingsUnwritableError):
            printed_part_slots(config)


def test_a_part_the_writer_cannot_read_is_refused_not_left_without_its_settings() -> None:
    """ElementTree reads a single-quoted ``extruder``; the writer's patterns do not. The
    check after the write refuses it, so no copy's key names settings its bytes lack."""
    text = (
        '<config>\n <object id="1">\n  <part id="1" subtype="normal_part">\n'
        "   <metadata key='extruder' value='2'/>\n  </part>\n </object>\n</config>\n"
    )
    assert printed_part_slots(text) == {2}
    with pytest.raises(PartSettingsUnwritableError):
        set_part_settings(text, ((2, (("wall_loops", "3"),)),))


def test_an_objects_extruder_after_its_parts_is_its_slot() -> None:
    """#5646: ElementTree takes an object's ``extruder`` from any of its own
    ``<metadata>`` children, before its parts or after, and so does the writer."""
    text = (
        '<config>\n <object id="1">\n  <part id="1" subtype="normal_part">\n'
        '   <metadata key="name" value="a"/>\n  </part>\n'
        '  <metadata key="extruder" value="2"/>\n </object>\n</config>\n'
    )
    assert printed_part_slots(text) == {2}
    written = set_part_settings(text, ((2, (("wall_loops", "3"),)),))
    assert part_values(written, "wall_loops") == [(2, ["3"])]


def test_a_part_the_writer_reads_as_another_slot_is_refused() -> None:
    """#5646: the writer reads the first ``extruder`` tag in the text, a comment's too;
    ElementTree skips the comment. The first object's part is slot 1's, but the writer
    reads it as slot 2's, so the check after the write refuses the part that took slot
    2's settings, rather than slicing it with them."""
    text = (
        '<config>\n <object id="1">\n  <!-- <metadata key="extruder" value="2"/> -->\n'
        '  <metadata key="extruder" value="1"/>\n'
        '  <part id="1" subtype="normal_part">\n   <metadata key="name" value="a"/>\n'
        '  </part>\n </object>\n <object id="2">\n  <metadata key="extruder" value="2"/>\n'
        '  <part id="2" subtype="normal_part">\n   <metadata key="name" value="b"/>\n'
        "  </part>\n </object>\n</config>\n"
    )
    assert printed_part_slots(text) == {1, 2}
    with pytest.raises(PartSettingsUnwritableError):
        set_part_settings(text, ((2, (("wall_loops", "3"),)),))


def test_a_nested_object_with_a_part_outside_any_object_is_refused() -> None:
    """#5656 (the review of PR #5657): a nested object counts its part twice in the walk
    object by object, and a part outside any object counts once in document order only.
    Together the two counts match, and the old check zipped the written part ``a`` with
    the old part ``b`` and passed. The check now compares the walk with the document
    order part by part and refuses the file."""

    from scadbuddy.render.bambu3mf import _check_written

    text = (
        '<config><object id="1"><metadata key="extruder" value="2"/>'
        '<object id="2"><part id="a" subtype="normal_part">'
        '<metadata key="wall_loops" value="3"/></part></object></object>'
        '<part id="b" subtype="normal_part"><metadata key="wall_loops" value="3"/></part>'
        "</config>"
    )
    with pytest.raises(PartSettingsUnwritableError, match="exactly one object"):
        _check_written(ET.fromstring(text), ET.fromstring(text), {2: (("wall_loops", "3"),)})


# ── #9992: a slot's defaults, and each slot's printed volume ────────────────────────

DEFAULTED = """<config>
 <object id="4">
  <metadata key="extruder" value="1"/>
  <metadata key="seam_position" value="aligned"/>
  <part id="1" subtype="normal_part">
   <metadata key="outer_wall_speed" value="40"/>
  </part>
  <part id="2" subtype="normal_part"/>
  <part id="3" subtype="normal_part">
   <metadata key="extruder" value="2"/>
  </part>
  <part id="4" subtype="negative_part"/>
 </object>
</config>
"""


def test_part_defaults_fill_only_unset_keys() -> None:
    written = set_part_defaults(
        DEFAULTED, ((1, (("outer_wall_speed", "60"), ("wall_loops", "3"))),)
    )

    # Part 1 keeps its own speed; its sibling of the slot gets both defaults.
    assert part_values(written, "outer_wall_speed") == [(1, ["40"]), (1, ["60"]), (2, [])]
    assert part_values(written, "wall_loops") == [(1, ["3"]), (1, ["3"]), (2, [])]


def test_an_objects_own_value_beats_the_default() -> None:
    written = set_part_defaults(DEFAULTED, ((1, (("seam_position", "rear"), ("wall_loops", "3"))),))

    assert part_values(written, "seam_position") == [(1, []), (1, []), (2, [])]
    assert 'value="aligned"' in written
    assert part_values(written, "wall_loops")[0] == (1, ["3"])


def test_skipped_keys_are_not_written() -> None:
    written = set_part_defaults(
        DEFAULTED, ((1, (("outer_wall_speed", "60"), ("wall_loops", "3"))),), skip={"wall_loops"}
    )

    assert part_values(written, "wall_loops") == [(1, []), (1, []), (2, [])]
    assert part_values(written, "outer_wall_speed")[1] == (1, ["60"])


def test_defaults_go_only_to_the_slots_parts() -> None:
    written = set_part_defaults(DEFAULTED, ((2, (("wall_loops", "3"),)),))

    # Only part 3 prints in slot 2; the negative part of the object takes nothing.
    assert part_values(written, "wall_loops") == [(1, []), (1, []), (2, ["3"])]
    assert written.count('key="wall_loops"') == 1
    assert set_part_defaults(DEFAULTED, ((7, (("wall_loops", "3"),)),)) == DEFAULTED
    assert set_part_defaults(DEFAULTED, ()) == DEFAULTED


def test_a_copy_takes_part_defaults_and_nothing_else_changes(tmp_path: Path) -> None:
    payload = two_colours(tmp_path)

    written = with_part_defaults(payload, ((2, (("wall_loops", "4"),)),))

    assert part_values(model_settings(written), "wall_loops") == [(1, []), (2, ["4"])]
    assert with_part_defaults(payload, ()) == payload
    assert with_part_defaults(without_model_settings(payload), ((2, (("wall_loops", "4"),)),)) == (
        without_model_settings(payload)
    )
    with pytest.raises(PartSettingsUnwritableError):
        with_part_defaults(b"not a zip", ((2, (("wall_loops", "4"),)),))


def test_an_archive_declared_past_the_cap_is_not_rezipped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The rezip inflates each entry it does not copy raw, so the entries' declared sizes
    are summed against the archive's cap before any is."""
    payload = two_colours(tmp_path)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        declared = sum(info.file_size for info in archive.infolist())
    monkeypatch.setattr(bambu3mf, "MAX_UNCOMPRESSED_BYTES", declared - 1)

    with pytest.raises(PartSettingsUnwritableError, match="inflates past"):
        with_part_defaults(payload, ((2, (("wall_loops", "4"),)),))
    with pytest.raises(PartSettingsUnwritableError, match="inflates past"):
        with_part_settings(payload, ((2, (("wall_loops", "4"),)),))
    with pytest.raises(PartSettingsUnwritableError, match="inflates past"):
        with_plate_settings(payload, (("bed_type", "Textured PEI Plate"),))

    monkeypatch.setattr(bambu3mf, "MAX_UNCOMPRESSED_BYTES", declared)
    assert part_values(
        model_settings(with_part_defaults(payload, ((2, (("wall_loops", "4"),)),))), "wall_loops"
    ) == [(1, []), (2, ["4"])]


def test_slot_volumes_sum_each_slots_parts(tmp_path: Path) -> None:
    payload = two_colours(tmp_path)

    expected = {1: 40 * 40 * 4, 2: 20 * 20 * 6}
    assert slot_volumes(payload, 1) == pytest.approx(expected, abs=1e-6)
    assert slot_volumes(payload, None) == pytest.approx(expected, abs=1e-6)
    assert slot_volumes(payload, 2) == {}


def test_two_parts_of_a_slot_add_up(tmp_path: Path) -> None:
    payload = two_colours(tmp_path)
    settings = model_settings(payload).replace(
        'key="extruder" value="2"', 'key="extruder" value="1"'
    )

    together = rezipped(payload, {MODEL_SETTINGS_NAME: settings.encode()})

    assert slot_volumes(together, 1) == pytest.approx({1: 6400 + 2400}, abs=1e-6)


def _painted(tmp_path: Path) -> bytes:
    """Slot 1 a box with one face painted in slot 2's filament, and slot 2 a box."""
    box = trimesh.creation.box((10, 10, 10))
    codes = ("8",) + ("",) * (len(box.faces) - 1)
    out = tmp_path / "painted.3mf"
    write_bambu_3mf(
        [
            ColourPart(1, "Color 1", "#FF0000", box, Paint(codes, ("#FF0000", "#00FF00"))),
            ColourPart(2, "Color 2", "#00FF00", trimesh.creation.box((5, 5, 5))),
        ],
        out,
        thumbnails=None,
    )
    return out.read_bytes()


def test_slot_volumes_of_a_painted_file_is_none(tmp_path: Path) -> None:
    assert slot_volumes(_painted(tmp_path), 1) is None


def test_plate_volumes_tell_a_painted_part(tmp_path: Path) -> None:
    assert plate_volumes(_painted(tmp_path), 1) == bambu3mf.PlateVolumes(None, painted=True)
    plain = plate_volumes(two_colours(tmp_path), 1)
    assert not plain.painted
    assert plain.volumes == pytest.approx({1: 40 * 40 * 4, 2: 20 * 20 * 6}, abs=1e-6)
    assert plate_volumes(b"not a zip", None) == bambu3mf.PlateVolumes(
        None, painted=False, settings=False
    )
    assert not plate_volumes(without_model_settings(two_colours(tmp_path)), 1).settings


def test_plate_volumes_past_the_triangle_cap_scan_for_painting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The parse stops at the cap before it reads every part, so the model entries'
    bytes are scanned for a painted triangle instead."""
    monkeypatch.setattr(bambu3mf, "MAX_VOLUME_TRIANGLES", 5)

    assert plate_volumes(_painted(tmp_path), 1) == bambu3mf.PlateVolumes(None, painted=True)
    assert plate_volumes(two_colours(tmp_path), 1) == bambu3mf.PlateVolumes(None, painted=False)


def test_the_painting_scan_finds_an_attribute_split_across_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(bambu3mf, "MAX_VOLUME_TRIANGLES", 5)
    payload = _painted(tmp_path)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        entry = next(
            archive.read(name)
            for name in archive.namelist()
            if name.endswith(".model") and b'paint_color="8"' in archive.read(name)
        )
    # A read ends inside the attribute's name.
    monkeypatch.setattr(bambu3mf, "_CHUNK", entry.index(b'paint_color="8"') + 4)

    assert plate_volumes(payload, 1).painted


def _respelled(payload: bytes) -> bytes:
    """``payload`` with its painted attribute spelled as XML also allows (single quotes,
    blanks around ``=``) and its first mesh entry named with no ``.model`` suffix."""
    old, new = "3D/Objects/object_1.model", "3D/Objects/object_1.mesh"
    buffer = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as archive,
        zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as out,
    ):
        for info in archive.infolist():
            data = archive.read(info)
            if info.filename == ROOT_MODEL_NAME:
                data = data.replace(f"/{old}".encode(), f"/{new}".encode())
            data = data.replace(b'paint_color="8"', b"paint_color = '8'")
            out.writestr(new if info.filename == old else info.filename, data)
    return buffer.getvalue()


def test_the_painting_scan_reads_every_spelling_and_every_mesh_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9992 review M4: the scan finds a painted attribute in single quotes with blanks
    around ``=``, in an entry a component names by any name."""
    monkeypatch.setattr(bambu3mf, "MAX_VOLUME_TRIANGLES", 5)
    payload = _respelled(_painted(tmp_path))

    assert plate_volumes(payload, 1).painted
    assert not plate_volumes(_respelled(two_colours(tmp_path)), 1).painted


def uninflatable(payload: bytes, name: str, how: str) -> bytes:
    """``payload`` with entry ``name`` made one :mod:`zipfile` cannot inflate: an unknown
    compression method or the encrypted flag in its central directory record, or a
    deflate stream that starts with a reserved block type."""
    data = bytearray(payload)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        info = archive.getinfo(name)
        start = archive.start_dir
    if how == "corrupt":
        name_length, extra_length = struct.unpack_from("<HH", data, info.header_offset + 26)
        data[info.header_offset + 30 + name_length + extra_length] = 0xFF
        return bytes(data)
    at = start
    while data[at : at + 4] == b"PK\x01\x02":
        lengths = struct.unpack_from("<HHH", data, at + 28)
        if data[at + 46 : at + 46 + lengths[0]].decode() == name:
            if how == "method":
                struct.pack_into("<H", data, at + 10, 99)
            else:
                flags = struct.unpack_from("<H", data, at + 8)[0]
                struct.pack_into("<H", data, at + 8, flags | 0x1)
            return bytes(data)
        at += 46 + sum(lengths)
    raise AssertionError(f"{name} is not in the central directory")


#: The ways :func:`uninflatable` breaks an entry.
UNINFLATABLE = ("method", "encrypted", "corrupt")


@pytest.mark.parametrize("how", UNINFLATABLE)
@pytest.mark.parametrize("name", ["3D/Objects/object_1.model", MODEL_SETTINGS_NAME])
def test_an_entry_that_cannot_be_inflated_counts_as_painted(
    tmp_path: Path, name: str, how: str
) -> None:
    """#9992 review M3: :mod:`zipfile`'s other errors fail closed, as painted, rather than
    escaping the slice's prepare or the check."""
    payload = uninflatable(two_colours(tmp_path), name, how)

    assert plate_volumes(payload, 1) == bambu3mf.PlateVolumes(None, painted=True)


def test_a_file_that_takes_part_defaults(tmp_path: Path) -> None:
    """#9992 review M9: what the check reads before it lays a slot's per-part values."""
    payload = two_colours(tmp_path)
    defaults = ((2, (("wall_loops", "4"),)),)
    nested = _edited(
        payload,
        settings=lambda text: text.replace(
            '  <part id="1"', '  <object id="9">\n   <part id="7"/>\n  </object>\n  <part id="1"', 1
        ),
    )

    assert takes_part_defaults(payload, defaults)
    assert not takes_part_defaults(without_model_settings(payload), defaults)
    assert not takes_part_defaults(nested, defaults)
    assert not takes_part_defaults(b"not a zip", defaults)
    # #9992 review M3: an uninflatable `model_settings.config`, as `plate_volumes` reads it.
    for how in UNINFLATABLE:
        assert not takes_part_defaults(uninflatable(payload, MODEL_SETTINGS_NAME, how), defaults)


@pytest.mark.parametrize("how", UNINFLATABLE)
def test_the_checks_plate_read_keeps_a_copy_it_cannot_inflate(tmp_path: Path, how: str) -> None:
    """#9992 review M3: the check's read of a copy (`print_run._plate_read`) whose
    `model_settings.config` cannot be inflated answers painted and takes no part value,
    as the slice skips them, rather than raising into a 500."""
    payload = uninflatable(two_colours(tmp_path), MODEL_SETTINGS_NAME, how)
    defaults = ((2, (("wall_loops", "4"),)),)

    read, takes = print_run._plate_read(payload, 1, defaults, frozenset())

    assert read == bambu3mf.PlateVolumes(None, painted=True)
    assert not takes


def test_slot_volumes_of_a_file_without_settings_or_a_zip_is_none(tmp_path: Path) -> None:
    payload = two_colours(tmp_path)

    assert slot_volumes(without_model_settings(payload), 1) is None
    assert slot_volumes(b"not a zip", None) is None


def _edited(
    payload: bytes,
    *,
    root: Callable[[str], str] = lambda text: text,
    settings: Callable[[str], str] = lambda text: text,
) -> bytes:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        old_root = archive.read(ROOT_MODEL_NAME).decode()
    return rezipped(
        payload,
        {
            ROOT_MODEL_NAME: root(old_root).encode(),
            MODEL_SETTINGS_NAME: settings(model_settings(payload)).encode(),
        },
    )


CUBES = {1: 40 * 40 * 4, 2: 20 * 20 * 6}


def test_a_components_scale_scales_its_volume(tmp_path: Path) -> None:
    scaled = _edited(
        two_colours(tmp_path),
        root=lambda text: re.sub(
            r'(objectid="2"[^>]*transform=")[^"]*', r"\g<1>2 0 0 0 2 0 0 0 2 0 0 0", text
        ),
    )

    assert slot_volumes(scaled, 1) == pytest.approx({1: CUBES[1], 2: CUBES[2] * 8}, abs=1e-6)


def test_a_build_items_scale_scales_every_part(tmp_path: Path) -> None:
    resized = _edited(
        two_colours(tmp_path),
        root=lambda text: re.sub(
            r'(<item [^>]*transform=")[^"]*', r"\g<1>2 0 0 0 2 0 0 0 2 128 128 2", text
        ),
    )

    assert slot_volumes(resized, None) == pytest.approx(
        {1: CUBES[1] * 8, 2: CUBES[2] * 8}, abs=1e-6
    )


def test_each_instance_of_an_object_counts(tmp_path: Path) -> None:
    twice = _edited(
        two_colours(tmp_path),
        settings=lambda text: text.replace(
            "  </model_instance>\n",
            "  </model_instance>\n  <model_instance>\n"
            '   <metadata key="object_id" value="3"/>\n'
            '   <metadata key="instance_id" value="1"/>\n  </model_instance>\n',
        ),
    )

    assert slot_volumes(twice, 1) == pytest.approx({1: CUBES[1] * 2, 2: CUBES[2] * 2}, abs=1e-6)


def _two_plates(tmp_path: Path) -> bytes:
    """Slot 1's cube is object 3 on plate 1, slot 2's cube object 4 on plate 2."""

    def root(text: str) -> str:
        second = re.search(r"    <component[^>]*objectid=\"2\"[^>]*/>\n", text)
        assert second is not None
        text = text.replace(second.group(0), "")
        return text.replace(
            "  </object>\n </resources>",
            f'  </object>\n  <object id="4" type="model">\n   <components>\n{second.group(0)}'
            "   </components>\n  </object>\n </resources>",
        )

    def settings(text: str) -> str:
        part = re.search(r'  <part id="2".*?</part>\n', text, re.DOTALL)
        assert part is not None
        text = text.replace(part.group(0), "").replace(
            " </object>\n <plate>",
            f' </object>\n <object id="4">\n  <metadata key="extruder" value="2"/>\n'
            f"{part.group(0)} </object>\n <plate>",
        )
        return text.replace(
            "</plate>\n",
            "</plate>\n <plate>\n"
            '  <metadata key="plater_id" value="2"/>\n'
            "  <model_instance>\n"
            '   <metadata key="object_id" value="4"/>\n'
            "  </model_instance>\n </plate>\n",
        )

    return _edited(two_colours(tmp_path), root=root, settings=settings)


def test_a_plates_volumes_are_its_objects(tmp_path: Path) -> None:
    payload = _two_plates(tmp_path)

    assert slot_volumes(payload, 1) == pytest.approx({1: CUBES[1]}, abs=1e-6)
    assert slot_volumes(payload, 2) == pytest.approx({2: CUBES[2]}, abs=1e-6)
    assert slot_volumes(payload, None) == pytest.approx(CUBES, abs=1e-6)


def test_the_triangle_cap_leaves_no_volumes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = two_colours(tmp_path)
    monkeypatch.setattr(bambu3mf, "MAX_VOLUME_TRIANGLES", 12)

    assert slot_volumes(payload, 1) is None

    monkeypatch.setattr(bambu3mf, "MAX_VOLUME_TRIANGLES", 24)
    assert slot_volumes(payload, 1) == pytest.approx(CUBES, abs=1e-6)


def test_a_part_in_the_root_model_is_read_without_a_path(tmp_path: Path) -> None:
    payload = two_colours(tmp_path)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        meshes = {
            number: re.search(
                r"<mesh>.*</mesh>",
                archive.read(f"3D/Objects/object_{number}.model").decode(),
                re.DOTALL,
            )
            for number in (1, 2)
        }

    def root(text: str) -> str:
        text = re.sub(r' p:path="[^"]*"', "", text)
        objects = "".join(
            f'  <object id="{number}" type="model">\n   {found.group(0)}\n  </object>\n'
            for number, found in meshes.items()
            if found is not None
        )
        return text.replace('  <object id="3"', objects + '  <object id="3"', 1)

    inline = _edited(payload, root=root)

    assert slot_volumes(inline, 1) == pytest.approx(CUBES, abs=1e-6)


def test_a_nested_object_has_no_volumes(tmp_path: Path) -> None:
    nested = _edited(
        two_colours(tmp_path),
        settings=lambda text: text.replace(
            '  <part id="1"', '  <object id="9">\n   <part id="7"/>\n  </object>\n  <part id="1"', 1
        ),
    )

    assert slot_volumes(nested, 1) is None


def test_a_single_quoted_key_is_read_as_stated() -> None:
    quoted = DEFAULTED.replace(
        '<metadata key="outer_wall_speed" value="40"/>',
        "<metadata key='outer_wall_speed' value='40'/>",
    )

    written = set_part_defaults(quoted, ((1, (("outer_wall_speed", "60"),)),))

    assert part_values(written, "outer_wall_speed") == [(1, ["40"]), (1, ["60"]), (2, [])]
