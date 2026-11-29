"""Issue #88 — the print-option overlay and its scope resolver."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from scadbuddy.bambuddy.models import QueueItemCreate
from scadbuddy.bambuddy.options import (
    BAMBUDDY_DEFAULTS,
    LanCalibrations,
    PrintOptions,
    lan_calibrations,
    resolve,
)
from scadbuddy.printers.lan import project_file_command
from scadbuddy.printers.lan_models import ProjectFile
from tests.bambuddy.conftest import recording


def test_every_option_is_a_field_of_bambuddys_own_queue_item() -> None:
    """The whole point of #88: no ScadBuddy-invented option names."""
    assert set(PrintOptions.model_fields) <= set(QueueItemCreate.model_fields)


def test_the_recorded_defaults_match_bambuddys_own_queue_item_defaults() -> None:
    """``BAMBUDDY_DEFAULTS`` is only ever used to mark a value as non-default, so it
    drifting away from the model it describes would mislead the UI silently."""
    item = QueueItemCreate()
    for name, value in BAMBUDDY_DEFAULTS.queue_fields().items():
        assert getattr(item, name) == value, name
    # And the two it deliberately omits really are null on Bambuddy's side.
    assert item.project_id is None
    assert item.preheat_chamber_target_override is None


def test_an_unset_option_is_not_sent() -> None:
    assert PrintOptions(timelapse=False).queue_fields() == {"timelapse": False}
    assert PrintOptions().is_empty()
    # False is a value, not an absence — the bug this guards against is `if value:`.
    assert not PrintOptions(timelapse=False).is_empty()


def test_a_misspelled_option_is_refused_rather_than_remembered() -> None:
    with pytest.raises(ValidationError):
        PrintOptions.model_validate({"time_lapse": False})


@pytest.mark.parametrize(
    ("field", "value"),
    [("quantity", 0), ("quantity", 1001), ("preheat_chamber_target_override", 66)],
)
def test_the_bounds_are_enforced(field: str, value: int) -> None:
    with pytest.raises(ValidationError):
        PrintOptions.model_validate({field: value})


def test_the_measured_bound_comes_from_bambuddys_own_schema() -> None:
    """``preheat_chamber_target_override``'s 0-65 is Bambuddy's, not invented here.

    Read off the recorded ``PrintQueueItemCreate`` rather than written down, so a Bambuddy
    that widens it reds this test instead of ScadBuddy quietly 422ing a value the user's
    own instance would have taken. ``quantity`` deliberately has no counterpart here:
    Bambuddy declares it unbounded, and 1-1000 is ScadBuddy's own bound mirroring
    ``PrintRunRequest.copies``.
    """
    schema = recording("openapi/scadbuddy-routes.json")
    field = schema["components"]["schemas"]["PrintQueueItemCreate"]["properties"][
        "preheat_chamber_target_override"
    ]
    bounded = next(branch for branch in field["anyOf"] if branch.get("type") == "integer")
    mirrored = PrintOptions.model_fields["preheat_chamber_target_override"].metadata

    assert bounded["minimum"] == 0
    assert bounded["maximum"] == 65
    assert [str(constraint) for constraint in mirrored] == ["Ge(ge=0)", "Le(le=65)"]
    assert (
        "minimum"
        not in schema["components"]["schemas"]["PrintQueueItemCreate"]["properties"]["quantity"]
    )


def test_later_scopes_win_field_by_field() -> None:
    resolved = resolve(
        PrintOptions(timelapse=True, layer_inspect=True),
        PrintOptions(timelapse=False),
        PrintOptions(quantity=2),
    )

    assert resolved.timelapse is False
    assert resolved.layer_inspect is True  # not cleared by the printer scope
    assert resolved.quantity == 2


def test_an_absent_scope_is_skipped() -> None:
    assert resolve(None, PrintOptions(use_ams=False), None).use_ams is False


def test_resolving_nothing_leaves_every_option_to_bambuddy() -> None:
    assert resolve(None, None).is_empty()


# ── #8725: a print over the LAN takes every calibration ─────────────────────────────


def _command(calibrations: LanCalibrations, *, dual_nozzle: bool = True) -> dict[str, object]:
    command: dict[str, object] = project_file_command(
        ProjectFile(
            url="ftp://x.3mf",
            param="p",
            subtask_name="s",
            use_ams=True,
            ams_mapping=[0],
            md5="0" * 32,
            calibrations=calibrations,
            dual_nozzle=dual_nozzle,
        ),
        "1",
    )["print"]
    return command


def test_the_lan_default_is_bambuddys() -> None:
    """Nothing set: bed levelling, flow dynamics and nozzle offset ``auto``, vibration on,
    as Bambuddy's own queue defaults them (`BAMBUDDY_DEFAULTS`)."""
    default = lan_calibrations(PrintOptions())
    assert default == LanCalibrations()
    assert default.model_dump() == {
        name: getattr(BAMBUDDY_DEFAULTS, name) for name in LanCalibrations.model_fields
    }
    assert {
        key: value for key, value in _command(default).items() if "cali" in key or "level" in key
    } == {
        "bed_leveling": False,
        "auto_bed_leveling": 2,
        "flow_cali": False,
        "extrude_cali_flag": 2,
        "extrude_cali_manual_mode": 0,
        "nozzle_offset_cali": 2,
        "vibration_cali": True,
    }


def test_a_remembered_choice_reaches_the_lan_and_the_request_wins() -> None:
    """The run's options are the merged scopes (`send.resolve_print_options`): a
    remembered choice stands where the request sets nothing, and the request's own value
    wins where it does (#6219)."""
    remembered = PrintOptions(flow_cali="on", vibration_cali=False, bed_levelling="off")
    asked = PrintOptions(bed_levelling="on")
    assert lan_calibrations(resolve(remembered, asked)) == LanCalibrations(
        bed_levelling="on", flow_cali="on", nozzle_offset_cali="auto", vibration_cali=False
    )


@pytest.mark.parametrize(("mode", "wire"), [("off", 0), ("on", 1), ("auto", 2)])
def test_each_three_way_value_goes_out_as_bambuddy_sends_it(mode: str, wire: int) -> None:
    """The bool is true only for ``on``; the int carries the three values (Bambuddy's
    ``start_print``, `printers/lan.py` `calibration_fields`)."""
    command = _command(
        LanCalibrations.model_validate(
            {"bed_levelling": mode, "flow_cali": mode, "nozzle_offset_cali": mode}
        )
    )
    assert command["bed_leveling"] is command["flow_cali"] is (mode == "on")
    assert command["auto_bed_leveling"] == command["extrude_cali_flag"] == wire
    assert command["nozzle_offset_cali"] == wire
    assert "bed_levelling" not in command  # the wire spells it with one L


@pytest.mark.parametrize("vibration", [True, False])
def test_vibration_calibration_is_a_bool(vibration: bool) -> None:
    assert _command(LanCalibrations(vibration_cali=vibration))["vibration_cali"] is vibration


def test_a_printer_with_one_nozzle_gets_no_nozzle_offset_calibration() -> None:
    command = _command(LanCalibrations(nozzle_offset_cali="on"), dual_nozzle=False)
    assert command["nozzle_offset_cali"] == 0
