"""#6758: the prime tower judged before the slice, by the settings the print chose."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from typing import cast

import pytest
import trimesh

from scadbuddy.bambuddy import send
from scadbuddy.bambuddy import tower_check as tower_check_module
from scadbuddy.bambuddy.prime_tower import PrimeTowerChoice, no_sparse_asked, tower_overrides
from scadbuddy.bambuddy.print_run import PrintRunRequest, check_tower
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.bambuddy.tower_check import chosen_tower, judge_towers, tower_check
from scadbuddy.render.bambu3mf import PROJECT_SETTINGS_NAME, PlateParts, rezipped, write_plates_3mf
from scadbuddy.render.plate import (
    DEFAULT_PLATE,
    EDGE_MARGIN,
    Rect,
    TowerSettings,
    plate_for,
    tower_beside,
    tower_footprint,
    tower_reaches,
)
from scadbuddy.render.split import ColourPart

H2C = plate_for("H2C")
NO_SPARSE = PrimeTowerChoice(enabled=True, no_sparse_layers=True)


def _author_file(
    tmp_path: Path, tower: tuple[str, str], size: tuple[float, float, float] = (30, 30, 20)
) -> bytes:
    """Knitted Cat's shape (#3770): an author's two-colour H2C file, its 30 mm object at
    x 160..190, y 145..175 (or a body of another ``size``, centred there), and its tower
    where the author put it."""
    body = trimesh.creation.box(extents=size)
    eye = trimesh.creation.box(extents=(4, 4, 4))
    plates = [
        PlateParts(
            (ColourPart(1, "Body", "#D3CFB5", body), ColourPart(2, "Eye", "#27272C", eye)), (1, 2)
        )
    ]
    out = tmp_path / "cat.3mf"
    write_plates_3mf(plates, ["#D3CFB5", "#27272C"], out, thumbnails=None, plate=H2C)
    payload = out.read_bytes()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings.update(
        print_settings_id="0.20mm Standard @BBL H2C",
        wipe_tower_x=[tower[0]],
        wipe_tower_y=[tower[1]],
    )
    return rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})


def test_no_sparse_layers_chosen_in_the_dialog_finds_the_keep_out_and_a_free_spot(
    tmp_path: Path,
) -> None:
    """The file's own settings pass the send (#6691), so the send keeps the tower 10 mm
    from the cat. "No sparse layers" chosen in the dialog needs about 100 mm: the send
    moves the file's tower out of that keep-out (``send.Target.no_sparse_layers``), so
    the check, which lays the file out as the send does, finds no conflict there. A place
    the process overrides give stays where they put it, and the check finds the keep-out
    and a free spot."""
    payload = _author_file(tmp_path, ("200", "150"))
    by_file = tower_check(payload, H2C, choice=None, overrides={}, template={}, plates=None)
    assert by_file is not None and by_file.conflicts == []
    sent = tower_check(payload, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=None)
    assert sent is not None and sent.conflicts == []

    near = {"wipe_tower_x": "200", "wipe_tower_y": "150"}
    check = tower_check(payload, H2C, choice=NO_SPARSE, overrides=near, template={}, plates=None)

    assert check is not None
    [conflict] = check.conflicts
    assert (conflict.plate_id, conflict.reason) == (1, "keep-out")
    assert (conflict.x, conflict.y) == (200.0, 150.0)
    assert conflict.move_x is not None and conflict.move_y is not None
    assert check.fix is not None
    assert set(check.fix) == {"wipe_tower_x", "wipe_tower_y"}
    assert [len(values) for values in check.fix.values()] == [1, 1]
    # The fix, sent as process overrides, leaves nothing to refuse.
    fixed = tower_check(
        payload, H2C, choice=NO_SPARSE, overrides=dict(check.fix), template={}, plates=None
    )
    assert fixed is not None and fixed.conflicts == [] and fixed.fix is None


def test_a_free_spot_sent_back_is_never_judged_unreachable(tmp_path: Path) -> None:
    """The prime-tower loop measured on prod on 2026-12-01: the free spot beside a deep
    plate was x 31.032445072, the fix sent it rounded as "31.032", and the check then
    called that tower unreachable and offered 31.032445072 again, for ever. A slice with
    the rounded place completed. The object is 180 x 300 mm and 50.4056 mm tall, so the
    tower goes against the left edge with a brim of 4.032448 mm."""
    payload = _author_file(tmp_path, ("10", "150"), size=(180, 300, 50.4056))

    # The send moves the unreachable tower to the free spot, which then passes.
    laid = tower_check(payload, H2C, choice=None, overrides={}, template={}, plates=None)
    assert laid is not None and laid.conflicts == [] and laid.fix is None

    # The dialog puts it back out of reach: the check offers the free spot, and the fix
    # sent back as process overrides ends the conflict.
    away = {"wipe_tower_x": "10", "wipe_tower_y": "150"}
    check = tower_check(payload, H2C, choice=None, overrides=away, template={}, plates=None)
    assert check is not None and check.fix is not None
    [conflict] = check.conflicts
    assert conflict.reason == "unreachable"
    fixed = tower_check(
        payload, H2C, choice=None, overrides=dict(check.fix), template={}, plates=None
    )
    assert fixed is not None and fixed.conflicts == [] and fixed.fix is None


def test_a_flush_free_spot_is_written_clear_of_the_keep_out() -> None:
    """#9441: objects exactly the "No sparse layers" keep-out from the front strip (where
    `plate.place_on_plate` puts them) get a tower flush with that keep-out. With a
    4.0326 mm auto brim its y is 6.0326; rounded to the nearest, 6.033 is 0.0004 mm into
    the keep-out, so the free spot is written as 6.032, away from the objects."""
    height = 50.4075
    tower = TowerSettings(filaments=2, no_sparse_layers=True)
    footprint = tower_footprint(H2C, height, tower)
    gap = max(footprint.clearance, footprint.rod_gap + footprint.side_scrape)
    low_y = H2C.usable.min_y + EDGE_MARGIN + footprint.size[1] + gap
    objects = Rect(100.0, low_y, 250.0, low_y + 100)
    spot = tower_beside(objects, H2C, height, tower)
    assert spot is not None
    nearest = (float(send._tower_value(spot[0])), float(send._tower_value(spot[1])))
    assert nearest[1] == 6.033
    assert send._tower_on(nearest, footprint, objects)

    written = tower_check_module._free_spot(objects, H2C, height, tower)

    assert written == (nearest[0], 6.032)
    assert tower_reaches(written, H2C, height, tower)
    assert not send._tower_on(written, footprint, objects)


def test_a_conflict_with_no_free_spot_says_so_and_offers_no_fix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9441: when every rounding of the free spot fails (here a spot no extruder
    reaches), the conflict names no move, the check offers no fix, and the dialog says
    there is no free spot."""
    payload = _author_file(tmp_path, ("200", "150"))
    monkeypatch.setattr(tower_check_module, "tower_beside", lambda *_args: (0.0, 0.0))
    near = {"wipe_tower_x": "200", "wipe_tower_y": "150"}

    check = tower_check(payload, H2C, choice=NO_SPARSE, overrides=near, template={}, plates=None)

    assert check is not None and check.fix is None
    [conflict] = check.conflicts
    assert (conflict.reason, conflict.move_x, conflict.move_y) == ("keep-out", None, None)
    assert conflict.message.endswith(
        'No free spot on this plate fits the tower. Turn off "No sparse layers", or move'
        " the objects."
    )


def test_each_plates_tower_is_judged_for_the_filaments_that_plate_prints(
    tmp_path: Path,
) -> None:
    """#8237: Arrange packed a six-colour dollhouse kit, sizing each plate's tower by
    that plate's colours, as Bambu Studio sizes it (``Print::extruders``). The check
    sized every tower for all six, said it stood on the objects with no free spot, and
    "Re-arrange with room for the tower" never cleared it. A 240 x 300 mm wall in two of
    the six colours leaves room for a two-filament tower only."""
    colours = ["#D3CFB5", "#27272C", "#FF0000", "#00FF00", "#0000FF", "#FFFF00"]
    wall = trimesh.creation.box(extents=(240, 300, 20))
    paper = trimesh.creation.box(extents=(4, 4, 4))
    plates = [
        PlateParts(
            (ColourPart(1, "Wall", colours[0], wall), ColourPart(2, "Paper", colours[1], paper)),
            (1, 2),
        )
    ]
    out = tmp_path / "kit.3mf"
    write_plates_3mf(plates, colours, out, thumbnails=None, plate=H2C, prime_tower=True)

    check = tower_check(out.read_bytes(), H2C, choice=None, overrides={}, template={}, plates=None)

    assert check is not None and check.conflicts == [] and check.fix is None


def test_the_side_scrape_grows_the_tower_the_check_judges(tmp_path: Path) -> None:
    """#8327: Bambu Studio 02.09's side scrape takes the nozzle
    ``prime_tower_side_scrape_wall_gap + prime_tower_side_scrape_length`` (0.2 + 2 mm by
    default) outside the tower, and the slicer grows the tower's hull by that before it
    tests it against the objects (``prime_tower_side_scrape_margin``). A tower whose brim
    ends 1 mm right of the cat's body (x 190) passes with the scrape off, and stands on
    the objects with it on. The free spot offered keeps the scrape clear too."""
    payload = _author_file(tmp_path, ("200", "150"))
    # A 20 mm tall plate draws a 3 mm brim: the brim starts at x 191.
    near = {"wipe_tower_x": "194", "wipe_tower_y": "150"}

    off = tower_check(payload, H2C, choice=None, overrides=near, template={}, plates=None)
    assert off is not None and off.conflicts == []

    scraped = {**near, "prime_tower_side_scrape": "1"}
    check = tower_check(payload, H2C, choice=None, overrides=scraped, template={}, plates=None)
    assert check is not None and check.fix is not None
    [conflict] = check.conflicts
    assert conflict.reason == "on-objects"
    # #9639: the brim is clear of the objects, so the message names the scrape.
    assert conflict.message == (
        "Plate 1: the prime tower's side scrape reaches the objects. Move the prime tower"
        " to a free spot."
    )
    fixed = tower_check(
        payload,
        H2C,
        choice=None,
        overrides={**scraped, **check.fix},
        template={},
        plates=None,
    )
    assert fixed is not None and fixed.conflicts == []

    # The template's print_settings can turn it on too, and a shorter scrape that ends
    # inside the 1 mm gap passes.
    by_template = tower_check(
        payload,
        H2C,
        choice=None,
        overrides=near,
        template={"prime_tower_side_scrape": "1"},
        plates=None,
    )
    assert by_template is not None and len(by_template.conflicts) == 1
    short = {
        **scraped,
        "prime_tower_side_scrape_wall_gap": "0",
        "prime_tower_side_scrape_length": "0.5",
    }
    passes = tower_check(payload, H2C, choice=None, overrides=short, template={}, plates=None)
    assert passes is not None and passes.conflicts == []


def test_the_files_own_no_sparse_layers_is_not_what_the_slice_uses(tmp_path: Path) -> None:
    """The slice loads a process preset, whose ``wipe_tower_no_sparse_layers`` replaces
    the file's, and every BBL process preset states "0" (``fdm_process_common.json``).
    Library file 1000001853 states "1"; preview slice job 576 (prod, 2026-12-02) put its
    tower 140 mm from its 50.4 mm objects on X but in their Y band, which "No sparse
    layers" refuses (job 578), and it sliced. So the check judges the option only as the
    print, the template or the overrides set it."""
    payload = _author_file(tmp_path, ("200", "150"))
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings["wipe_tower_no_sparse_layers"] = "1"
    stated = rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})
    near = {"wipe_tower_x": "200", "wipe_tower_y": "150"}

    check = tower_check(stated, H2C, choice=None, overrides=near, template={}, plates=None)
    assert check is not None and check.conflicts == []

    asked = tower_check(stated, H2C, choice=NO_SPARSE, overrides=near, template={}, plates=None)
    assert asked is not None and [c.reason for c in asked.conflicts] == ["keep-out"]


def test_a_tower_on_the_objects_is_said_to_stand_on_them(tmp_path: Path) -> None:
    payload = _author_file(tmp_path, ("200", "150"))
    on = {"wipe_tower_x": "165", "wipe_tower_y": "150"}

    check = tower_check(payload, H2C, choice=None, overrides=on, template={}, plates=None)

    assert check is not None
    [conflict] = check.conflicts
    assert conflict.reason == "on-objects" and (conflict.x, conflict.y) == (165.0, 150.0)
    assert "the prime tower stands on the objects" in conflict.message
    # With the side scrape on too, the brim itself still overlaps: the same message.
    scraped = {**on, "prime_tower_side_scrape": "1"}
    check = tower_check(payload, H2C, choice=None, overrides=scraped, template={}, plates=None)
    assert check is not None
    [conflict] = check.conflicts
    assert "the prime tower stands on the objects" in conflict.message


def test_the_templates_tower_place_is_judged_under_the_overrides(tmp_path: Path) -> None:
    """#6796: a template's `print_settings` that place the tower are what the slice
    uses, so the check judges the tower there. The request's overrides win over them."""
    payload = _author_file(tmp_path, ("200", "150"))
    on = {"wipe_tower_x": "165", "wipe_tower_y": "150"}

    check = tower_check(payload, H2C, choice=None, overrides={}, template=on, plates=None)

    assert check is not None
    [conflict] = check.conflicts
    assert conflict.reason == "on-objects" and (conflict.x, conflict.y) == (165.0, 150.0)
    away = {"wipe_tower_x": "200", "wipe_tower_y": "150"}
    moved = tower_check(payload, H2C, choice=None, overrides=away, template=on, plates=None)
    assert moved is not None and moved.conflicts == []


def test_only_the_plates_printed_are_judged(tmp_path: Path) -> None:
    payload = _author_file(tmp_path, ("200", "150"))
    check = tower_check(payload, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=[2])
    assert check is not None and check.conflicts == [] and check.fix is None


def test_no_tower_or_no_printer_has_nothing_to_judge(tmp_path: Path) -> None:
    payload = _author_file(tmp_path, ("165", "150"))
    off = PrimeTowerChoice(enabled=False)
    assert tower_check(payload, H2C, choice=off, overrides={}, template={}, plates=None) is None
    assert (
        tower_check(
            payload,
            H2C,
            choice=None,
            overrides={"enable_prime_tower": "0"},
            template={},
            plates=None,
        )
        is None
    )
    assert (
        tower_check(
            payload,
            H2C,
            choice=None,
            overrides={},
            template={"enable_prime_tower": "0"},
            plates=None,
        )
        is None
    )
    assert (
        tower_check(payload, DEFAULT_PLATE, choice=None, overrides={}, template={}, plates=None)
        is None
    )


def _without_settings(payload: bytes) -> bytes:
    """``payload`` with no project settings, as an author's file may come."""
    out = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as source,
        zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target,
    ):
        for name in source.namelist():
            if name != PROJECT_SETTINGS_NAME:
                target.writestr(name, source.read(name))
    return out.getvalue()


def test_a_file_whose_settings_cannot_be_read_has_no_conflicts(tmp_path: Path) -> None:
    """No project settings, settings that are not JSON, or no zip at all: the check says
    nothing, and the slicer says why it refuses the file."""
    payload = _author_file(tmp_path, ("165", "150"))
    unreadable = [
        _without_settings(payload),
        rezipped(payload, {PROJECT_SETTINGS_NAME: b"not json"}),
        b"not a zip",
    ]
    for laid_out in unreadable:
        check = judge_towers(laid_out, H2C, None, {}, None)
        assert check.conflicts == [] and check.fix is None


def test_unreadable_settings_in_the_laid_out_file_have_nothing_to_judge(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6813: settings the laid-out file holds that cannot be read (not JSON, not an
    object, or gone) leave the check silent, as `judge_towers` is, not failing the dialog."""
    payload = _author_file(tmp_path, ("200", "150"))
    for laid in (
        rezipped(payload, {PROJECT_SETTINGS_NAME: b"not json"}),
        rezipped(payload, {PROJECT_SETTINGS_NAME: b"[1, 2]"}),
        _without_settings(payload),
    ):
        monkeypatch.setattr(tower_check_module, "_laid_out_for", lambda _p, _t, b=laid: b)
        tower_check_module.forget_laid_out()
        check = tower_check(payload, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=None)
        assert check is None


def test_a_second_check_of_the_same_file_and_printer_does_not_lay_it_out_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6796: the dialog checks on every setting change. The laid-out file is kept by
    the payload's digest and the printer, so only a new file or printer lays it out."""
    payload = _author_file(tmp_path, ("200", "150"))
    real = send._laid_out_for  # tower_check calls it by the name it imports
    calls: list[str | None] = []

    def counted(given: bytes, target: object) -> bytes:
        calls.append(target.plate.model)  # type: ignore[attr-defined]
        return real(given, target)  # type: ignore[arg-type]

    monkeypatch.setattr(tower_check_module, "_laid_out_for", counted)

    first = tower_check(payload, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=None)
    again = tower_check(payload, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=None)
    assert first == again and len(calls) == 1
    tower_check(payload, plate_for("H2D"), choice=NO_SPARSE, overrides={}, template={}, plates=None)
    assert calls == [H2C.model, plate_for("H2D").model]
    other = _author_file(tmp_path, ("190", "150"))
    tower_check(other, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=None)
    assert len(calls) == 3


def test_the_check_lays_out_the_repaired_file_when_the_print_repairs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10166: the repair can move an object's box, and the send centres each object by
    it. The check passes the print's choice to the layout, and keeps the two layouts
    apart."""
    payload = _author_file(tmp_path, ("200", "150"))
    real = send._laid_out_for
    repairs: list[bool] = []

    def counted(given: bytes, target: send.Target) -> bytes:
        repairs.append(target.repair)
        return real(given, target)

    monkeypatch.setattr(tower_check_module, "_laid_out_for", counted)
    tower_check_module.forget_laid_out()

    for repair in (False, True, True, False):
        tower_check(
            payload, H2C, choice=NO_SPARSE, overrides={}, template={}, plates=None, repair=repair
        )

    assert repairs == [False, True]


def test_the_laid_out_files_kept_are_bounded(tmp_path: Path) -> None:
    """The cache keeps at most `LAID_OUT_KEPT` files and `LAID_OUT_BYTES` in all."""
    for n in range(tower_check_module.LAID_OUT_KEPT + 3):
        tower_check_module._keep_laid_out((str(n), H2C, False, False, False), b"x")
    assert len(tower_check_module._LAID_OUT) == tower_check_module.LAID_OUT_KEPT
    big = b"x" * (tower_check_module.LAID_OUT_BYTES // 2 + 1)
    tower_check_module._keep_laid_out(("a", H2C, False, False, False), big)
    tower_check_module._keep_laid_out(("b", H2C, False, False, False), big)
    assert list(tower_check_module._LAID_OUT) == [("b", H2C, False, False, False)]
    tower_check_module._keep_laid_out(("c", H2C, False, False, False), big + big)
    assert ("c", H2C, False, False, False) not in tower_check_module._LAID_OUT


def test_an_explicit_override_wins_over_the_choice_and_the_template() -> None:
    stated = TowerSettings(filaments=3)
    assert chosen_tower(stated, NO_SPARSE, {}, {}).no_sparse_layers
    assert not chosen_tower(
        stated, NO_SPARSE, {"wipe_tower_no_sparse_layers": "0"}, {}
    ).no_sparse_layers
    assert chosen_tower(stated, None, {}, {"wipe_tower_no_sparse_layers": "1"}).no_sparse_layers
    walls = chosen_tower(stated, None, {"prime_tower_rib_wall": "0", "prime_tower_width": "50"}, {})
    assert (walls.rib_wall, walls.width, walls.filaments) == (False, 50.0, 3)
    assert chosen_tower(stated, None, {}, {}).side_scrape == 0.0
    on = {"prime_tower_side_scrape": "1"}
    assert chosen_tower(stated, None, on, {}).side_scrape == pytest.approx(2.2)
    assert chosen_tower(stated, None, {"prime_tower_side_scrape": "0"}, on).side_scrape == 0.0
    longer = {"prime_tower_side_scrape_length": "5", "prime_tower_side_scrape_wall_gap": "1"}
    assert chosen_tower(stated, None, on, longer).side_scrape == pytest.approx(6.0)
    # A wall gap below zero can cut the scrape to nothing, never below.
    inside = {"prime_tower_side_scrape_length": "1", "prime_tower_side_scrape_wall_gap": "-2"}
    assert chosen_tower(stated, None, {**on, **inside}, {}).side_scrape == 0.0


class _Source:
    """The little of a `PrintSource` that `check_tower` reads."""

    def __init__(self, payload: bytes, *, sliced: bool = False) -> None:
        self.payload = payload
        self.is_sliced = sliced
        self.print_settings: dict[str, str] = {}

    async def fetched_3mf(self, client: object) -> bytes:
        return self.payload


def _request(**fields: object) -> PrintRunRequest:
    return PrintRunRequest.model_validate(
        {
            "filament_plan": {"slots": [{"slot_id": 1, "spool_id": 9}]},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
            **fields,
        }
    )


async def test_the_check_judges_the_tower_the_request_chooses(tmp_path: Path) -> None:
    """The dialog's check (`PrintCheck.prime_tower`) and the agent read this: the
    request's `prime_tower` and `process_overrides`, on the printer's plate."""
    source = cast(PrintSource, _Source(_author_file(tmp_path, ("200", "150"))))
    chosen = _request(
        prime_tower={"enabled": True, "no_sparse_layers": True},
        process_overrides={"wipe_tower_x": "200", "wipe_tower_y": "150"},
    )

    check = await check_tower(None, source, chosen, "H2C")

    assert check is not None and [c.reason for c in check.conflicts] == ["keep-out"]
    assert check.fix is not None
    moved = _request(
        prime_tower={"enabled": True, "no_sparse_layers": True}, process_overrides=check.fix
    )
    again = await check_tower(None, source, moved, "H2C")
    assert again is not None and again.conflicts == []
    assert await check_tower(None, source, chosen, None) is None
    sliced = cast(PrintSource, _Source(b"", sliced=True))
    assert await check_tower(None, sliced, chosen, "H2C") is None


@pytest.mark.parametrize(
    ("choice", "overrides", "template", "compacted"),
    [
        # Off unless something the slice loads turns it on; the file is never read.
        (None, {}, {}, False),
        (NO_SPARSE, {}, {}, True),
        (None, {}, {"wipe_tower_no_sparse_layers": "1"}, True),
        (NO_SPARSE, {"wipe_tower_no_sparse_layers": "0"}, {}, False),
        # The slicer compacts no tower with a smooth timelapse, clumping detection or by
        # object (`wipe_tower_sparse_layers_skipped`, `compacted_wipe_tower_clearance_valid`).
        (NO_SPARSE, {"timelapse_type": "1"}, {}, False),
        (NO_SPARSE, {"timelapse_type": "0"}, {}, True),
        (NO_SPARSE, {"enable_wrapping_detection": "1"}, {}, False),
        (NO_SPARSE, {}, {"print_sequence": "by object"}, False),
        (NO_SPARSE, {"print_sequence": "by layer"}, {"print_sequence": "by object"}, True),
    ],
)
def test_no_sparse_layers_is_what_the_slice_compacts(
    choice: PrimeTowerChoice | None,
    overrides: dict[str, str],
    template: dict[str, str],
    compacted: bool,
) -> None:
    assert no_sparse_asked(choice, overrides, template) is compacted


def test_the_requests_print_sequence_reaches_the_tower_keys() -> None:
    """``print_sequence`` is a shorthand beside the process overrides; the slice gets it
    as one, so a by-object print compacts no tower."""
    tower = {"enabled": True, "no_sparse_layers": True}
    by_layer = _request(prime_tower=tower)
    by_object = _request(prime_tower=tower, print_sequence="by object")
    assert no_sparse_asked(by_layer.prime_tower, tower_overrides(by_layer), {})
    assert not no_sparse_asked(by_object.prime_tower, tower_overrides(by_object), {})
