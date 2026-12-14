"""`PrinterStatus` from a LAN report (#3823, plan 2026-10-16, Task 5).

The fixture is **synthetic**, not recorded: no printer was reachable from this branch
(plan Task 7 needs one). It is built from OpenBambuAPI `mqtt.md`'s ``pushall`` report
(https://github.com/Doridian/OpenBambuAPI/blob/main/mqtt.md, read 2026-10-18) and
ha-bambulab's comments on the H2D's ``device.extruder`` and ``device.nozzle`` blocks
(``pybambu/models.py``, read the same day), with the job of the Bambuddy recording
``printer-status.json``. Re-record it from the Task 4 live probe."""

from __future__ import annotations

import copy
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from scadbuddy.bambuddy.models import DrySetting, ExtruderReading, Heater, PrinterSensors
from scadbuddy.printers.lan_models import LanReport
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.status import (
    STALE_AFTER,
    decode_snow,
    extruder_loaded,
    hms_errors,
    printer_sensors,
    rack_units,
    split_temp,
    status_from_report,
)

FIXTURE = Path(__file__).parent / "fixtures" / "lan-report-h2c.json"


@pytest.fixture
def report_h2c() -> LanReport:
    return LanReport.model_validate(json.loads(FIXTURE.read_text(encoding="utf-8")))


def row(**fields: object) -> PrinterRow:
    now = datetime.now(UTC)
    base: dict[str, object] = {
        "id": "p1",
        "serial": "01P00A000000001",
        "name": "H2C",
        "created_at": now,
        "updated_at": now,
    }
    return PrinterRow.model_validate({**base, **fields})


def test_status_maps_trays_and_progress(report_h2c: LanReport) -> None:
    status = status_from_report(row(), report_h2c, now=report_h2c.received_at)
    assert (status.id, status.name, status.connected, status.state) == (0, "H2C", True, "RUNNING")
    assert (status.progress, status.remaining_time) == (55.0, 50)
    assert (status.layer_num, status.total_layers) == (40, 79)
    assert status.subtask_name == "Name_Keychain_Font_Basic_Plate_1"
    assert status.ams_exists is True
    assert [unit.id for unit in status.ams] == [0, 128]
    first = status.ams[0]
    assert (first.humidity, first.temp) == (29, 22.7)
    assert [tray.id for tray in first.tray] == [0, 1]
    tray = first.tray[1]
    assert (tray.tray_color, tray.tray_type, tray.tray_info_idx) == ("000000FF", "PLA", "GFA00")
    assert (tray.tray_sub_brands, tray.remain, tray.state) == ("PLA Basic", 80, 11)
    assert (tray.nozzle_temp_min, tray.nozzle_temp_max) == (190, 240)
    assert status.ams[1].tray[0].remain == -1
    [external] = status.vt_tray
    assert external.id == 254


def test_the_nozzles_and_the_rack(report_h2c: LanReport) -> None:
    status = status_from_report(row(), report_h2c, now=report_h2c.received_at)
    assert [(n.nozzle_type, n.nozzle_diameter) for n in status.nozzles] == [
        ("HS01", "0.4"),
        ("HH01", "0.4"),
    ]
    assert status.active_extruder == 1
    # The two mounted hotends too, as Bambuddy's status lists them: the rack's carriage
    # (id 0) fills the position the report omits while it is mounted (Task 8).
    assert [(slot.id, slot.nozzle_diameter, slot.serial_number) for slot in status.nozzle_rack] == [
        (0, "0.4", "REDACTED"),
        (1, "0.4", "REDACTED"),
        (16, "0.2", "REDACTED-16"),
        (17, "0.6", ""),
    ]
    assert status.nozzle_rack[2].wear == 3


def test_a_printer_without_a_rack_lists_no_rack(report_h2c: LanReport) -> None:
    """An H2D reports its two mounted hotends only: no rack, so no ``nozzle_rack``."""
    nozzle = report_h2c.print["device"]["nozzle"]
    nozzle["info"] = [entry for entry in nozzle["info"] if entry["id"] < 16]
    status = status_from_report(row(), report_h2c, now=report_h2c.received_at)
    assert len(status.nozzles) == 2 and status.nozzle_rack == []


def test_the_bambuddy_id_is_the_link_when_there_is_one(report_h2c: LanReport) -> None:
    status = status_from_report(row(bambuddy_printer_id=4), report_h2c, now=report_h2c.received_at)
    assert status.id == 4


def test_stale_report_is_offline(report_h2c: LanReport) -> None:
    """Review Focus 5: past 90 s without a report the printer is offline."""
    assert timedelta(seconds=90) == STALE_AFTER
    fresh = status_from_report(
        row(), report_h2c, now=report_h2c.received_at + timedelta(seconds=89)
    )
    assert fresh.connected is True
    status = status_from_report(
        row(), report_h2c, now=report_h2c.received_at + timedelta(seconds=91)
    )
    assert status.connected is False


def test_hms_code_formatting() -> None:
    [error] = hms_errors([{"attr": 0x07002200, "code": 0x00020025}])
    assert error.code == error.full_code == "0700220000020025"
    assert error.severity == 2 and error.description is None
    assert hms_errors([{"attr": "x"}, "nope", {"attr": 1}]) == []
    assert hms_errors(None) == []


def test_an_empty_report_is_a_status_all_the_same() -> None:
    report = LanReport(serial="s", received_at=datetime.now(UTC), print={})
    status = status_from_report(row(), report, now=report.received_at)
    assert status.connected is True and status.state is None
    assert status.ams == [] and status.vt_tray == [] and status.nozzles == []


def test_drifted_fields_read_as_unknown() -> None:
    report = LanReport(
        serial="s",
        received_at=datetime.now(UTC),
        print={
            "mc_percent": "n/a",
            "ams": {"ams": [{"id": "x"}, {"id": "1", "tray": "nope"}]},
            "vt_tray": [{"id": "254"}],
            "device": {"nozzle": {"info": "nope"}, "extruder": {"state": "x"}},
        },
    )
    status = status_from_report(row(), report, now=report.received_at)
    assert status.progress is None
    assert [unit.id for unit in status.ams] == [1] and status.ams[0].tray == []
    assert [tray.id for tray in status.vt_tray] == [254]
    assert status.nozzles == [] and status.active_extruder == 0


def test_a_rack_slots_mistyped_filament_reads_as_absent() -> None:
    """#4538: ``fila_id`` and ``color_m`` are kept only as text."""
    report = _lan(
        {
            "device": {
                "nozzle": {
                    "info": [
                        {"id": 16, "diameter": "0.4", "type": "HS01", "fila_id": 7, "color_m": {}},
                        {"id": 17, "diameter": "0.4", "type": "HS01", "fila_id": "GFA00"},
                    ]
                }
            }
        }
    )
    status = status_from_report(row(), report, now=report.received_at)
    assert [(s.filament_id, s.filament_colour) for s in status.nozzle_rack] == [
        ("", ""),
        ("GFA00", ""),
    ]


# --- #4336 review I1, I3: presence bits and the H2 external holders ---------------------


def _lan(print_: dict[str, object]) -> LanReport:
    return LanReport(serial="S", received_at=datetime.now(UTC), print=print_)


def _two_nozzles() -> dict[str, object]:
    return {
        "device": {
            "nozzle": {
                "info": [
                    {"id": 0, "diameter": "0.4", "type": "HS01"},
                    {"id": 1, "diameter": "0.4", "type": "HS01"},
                ]
            }
        }
    }


def test_tray_exist_bits_set_each_trays_presence() -> None:
    """Bambuddy's bit layout (``apply_tray_exist_bits``, ``bambu_mqtt.py:216-330`` at
    ``0d427510``): an AMS tray is bit ``ams_id * 4 + tray``, an AMS-HT bit
    ``16 + (ams_id - 128)``. ``0x10002`` is AMS 0 slot 2 and HT-A."""
    report = _lan(
        {
            "ams": {
                "tray_exist_bits": "10002",
                "ams": [
                    {
                        "id": "0",
                        "tray": [
                            {"id": "0", "tray_type": "PLA", "state": 11},
                            {"id": "1", "tray_type": "PLA", "state": 11},
                        ],
                    },
                    {"id": "128", "tray": [{"id": "0", "tray_type": "PETG", "state": 9}]},
                    {"id": "129", "tray": [{"id": "0", "tray_type": "PETG", "state": 9}]},
                ],
            }
        }
    )
    status = status_from_report(row(), report, now=report.received_at)
    exists = {(unit.id, tray.id): tray.exists for unit in status.ams for tray in unit.tray}
    assert exists == {(0, 0): False, (0, 1): True, (128, 0): True, (129, 0): False}


def test_no_presence_bits_leave_presence_unknown() -> None:
    """A report without the mask, or the printer-off pattern (all zeros with
    ``power_on_flag`` false, Bambuddy #765), says nothing about presence."""
    for ams in (
        {"ams": [{"id": "0", "tray": [{"id": "0", "tray_type": "PLA"}]}]},
        {
            "tray_exist_bits": "0",
            "power_on_flag": False,
            "ams": [{"id": "0", "tray": [{"id": "0", "tray_type": "PLA"}]}],
        },
    ):
        report = _lan({"ams": ams})
        status = status_from_report(row(), report, now=report.received_at)
        assert status.ams[0].tray[0].exists is None


def test_vir_slot_is_both_h2_external_holders() -> None:
    """H2-series: ``vt_tray`` is the one active spool and ``vir_slot`` lists both
    holders (Bambuddy ``bambu_mqtt.py:2323-2349``; ha-bambulab ``models.py:3696``)."""
    report = _lan(
        {
            **_two_nozzles(),
            "vt_tray": {"id": "255", "tray_type": "PETG", "tray_color": "00FF00FF"},
            "vir_slot": [
                {"id": "254", "tray_type": "PLA", "tray_color": "FF0000FF"},
                {"id": "255", "tray_type": "PETG", "tray_color": "00FF00FF"},
            ],
        }
    )
    status = status_from_report(row(), report, now=report.received_at)
    assert [(tray.id, tray.tray_type) for tray in status.vt_tray] == [(254, "PLA"), (255, "PETG")]


def test_a_single_vir_slot_255_is_the_one_holder() -> None:
    """A single-nozzle printer's one holder arrives as 255 in ``vir_slot``; Bambuddy
    reads it as 254 (``bambu_mqtt.py:2327-2333``)."""
    report = _lan({"vir_slot": [{"id": "255", "tray_type": "PLA"}]})
    status = status_from_report(row(), report, now=report.received_at)
    assert [tray.id for tray in status.vt_tray] == [254]


def test_a_holder_id_other_than_254_or_255_is_dropped() -> None:
    """A holder is tray ``id - 254``, so any other id would be a bad tray id (#4377)."""
    reports: list[dict[str, object]] = [
        {"vir_slot": [{"id": "254", "tray_type": "PLA"}, {"id": "7", "tray_type": "PLA"}]},
        {"vt_tray": {"id": "256", "tray_type": "PLA"}},
    ]
    for print_ in reports:
        report = _lan(print_)
        status = status_from_report(row(), report, now=report.received_at)
        assert [tray.id for tray in status.vt_tray] == ([254] if "vir_slot" in print_ else [])


def test_a_presence_bit_an_ams_4_shares_with_an_ams_ht_vetoes_neither() -> None:
    """AMS 4 tray 0 and HT-A are both bit 16 (#4377): with both reported, the bit says
    nothing about either, while the unshared bits still apply."""
    report = _lan(
        {
            "ams": {
                "tray_exist_bits": "0",
                "power_on_flag": True,
                "ams": [
                    {
                        "id": "4",
                        "tray": [
                            {"id": "0", "tray_type": "PLA", "state": 11},
                            {"id": "2", "tray_type": "PLA", "state": 11},
                        ],
                    },
                    {"id": "128", "tray": [{"id": "0", "tray_type": "PETG", "state": 11}]},
                ],
            }
        }
    )
    status = status_from_report(row(), report, now=report.received_at)
    exists = {(unit.id, tray.id): tray.exists for unit in status.ams for tray in unit.tray}
    assert exists == {(4, 0): None, (4, 2): False, (128, 0): None}


RECORDED = Path(__file__).parent / "fixtures" / "lan-report-h2c-idle.json"


@pytest.fixture
def recorded_h2c() -> LanReport:
    data = json.loads(RECORDED.read_text(encoding="utf-8"))
    data.pop("firmware")
    return LanReport.model_validate(data)


def test_a_recorded_h2c_report(recorded_h2c: LanReport) -> None:
    """The live H2C (firmware 01.02.00.00, 2026-10-24): four AMS 2 Pro on the Filament
    Track Switch's inlets (``info`` 11002E03 is A, 10002E03 B), an AMS-HT, and the rack."""
    status = status_from_report(row(), recorded_h2c, now=recorded_h2c.received_at)
    assert status.state == "FINISH"
    assert [unit.id for unit in status.ams] == [0, 1, 2, 3, 128]
    assert all(tray.exists for unit in status.ams for tray in unit.tray)
    assert status.ams[1].tray[1].tray_color == "FEC600FF"
    assert [tray.id for tray in status.vt_tray] == [254, 255]
    assert status.fila_switch is not None and status.fila_switch.installed
    assert status.ams_extruder_map == {}
    assert status.ams_switch_inlet == {"0": "A", "1": "B", "2": "B", "3": "A", "128": "A"}
    assert [slot.id for slot in status.nozzle_rack] == [0, 1, 16, 17, 20, 21, 18]
    first = status.nozzle_rack[2]
    assert (first.nozzle_type, first.nozzle_diameter) == ("HS00", "0.2")
    assert (first.filament_id, first.filament_colour) == ("GFA00", "EC008CFF")


def test_a_unit_on_a_fixed_extruder_is_mapped_and_has_no_inlet(recorded_h2c: LanReport) -> None:
    data = recorded_h2c.print
    del data["device"]["fila_switch"]
    data["ams"]["ams"][0]["info"] = "10001003"
    status = status_from_report(row(), recorded_h2c, now=recorded_h2c.received_at)
    assert status.fila_switch is None
    # Unit 1 still says 0xE ("not fixed"), and with no switch that names nothing.
    assert status.ams_extruder_map == {"0": 0}
    assert status.ams_switch_inlet == {}


def test_an_inlet_other_than_a_or_b_is_unknown(recorded_h2c: LanReport) -> None:
    from scadbuddy.bambuddy.extruders import extruder_of

    recorded_h2c.print["ams"]["ams"][0]["info"] = "12002E03"  # inlet nibble 2
    status = status_from_report(row(), recorded_h2c, now=recorded_h2c.received_at)
    assert "0" not in status.ams_switch_inlet and "0" not in status.ams_extruder_map
    assert extruder_of(0, 0, status) is None


def test_an_info_that_is_not_hex_text_reads_as_absent(recorded_h2c: LanReport) -> None:
    data = recorded_h2c.print
    data["ams"]["ams"][0]["info"] = 1003
    data["ams"]["ams"][1]["info"] = "zz"
    status = status_from_report(row(), recorded_h2c, now=recorded_h2c.received_at)
    assert set(status.ams_switch_inlet) == {"2", "3", "128"}


REINSERT = Path(__file__).parent / "fixtures" / "lan-tray-reinsert-h2c.json"


def test_a_spool_pulled_and_pushed_back(recorded_h2c: LanReport) -> None:
    """AMS 1 slot 1 pulled and pushed back on the live H2C: its presence bit (5) follows
    the spool at once, and the tray stays bare until the RFID read finishes ~20 s later."""
    seen: list[tuple[bool | None, str | None]] = []
    for step in json.loads(REINSERT.read_text(encoding="utf-8"))["steps"]:
        data = recorded_h2c.print
        data["ams"]["tray_exist_bits"] = step["tray_exist_bits"]
        data["ams"]["ams"][1]["tray"][1] = step["ams_1_tray_1"]
        tray = status_from_report(row(), recorded_h2c, now=recorded_h2c.received_at).ams[1].tray[1]
        seen.append((tray.exists, tray.tray_type))
    assert seen[0] == (True, "PLA") and seen[1] == (False, None)
    assert (True, None) in seen[2:]
    assert seen[-1] == (True, "PLA")


# --- #7276: tray_now, the AMS state and each tray's K -----------------------------------


def _with_print(report: LanReport, **fields: object) -> LanReport:
    return report.model_copy(update={"print": {**report.print, **fields}})


def test_tray_now_and_the_ams_state(report_h2c: LanReport) -> None:
    """``print.ams.tray_now`` and the high byte of ``print.ams_status`` (Bambuddy
    ``bambu_mqtt.py`` L2819-L2831, L3644-L3655)."""
    ams = {**report_h2c.print["ams"], "tray_now": "2"}
    report = _with_print(report_h2c, ams=ams, ams_status=0x0100)
    status = status_from_report(row(), report, now=report.received_at)
    assert status.tray_now == 2
    assert status.ams_status_main == 1


def test_a_report_without_ams_status_says_nothing_of_the_ams(report_h2c: LanReport) -> None:
    status = status_from_report(row(), report_h2c, now=report_h2c.received_at)
    assert status.ams_status_main is None
    report = _with_print(report_h2c, ams_status="idle")
    assert status_from_report(row(), report, now=report.received_at).ams_status_main is None
    report = _with_print(report_h2c, ams_status=-1)
    assert status_from_report(row(), report, now=report.received_at).ams_status_main is None


def test_a_numeric_string_ams_status_reads_as_a_number(report_h2c: LanReport) -> None:
    """Other report numbers (``tray_now``) may come as strings; ``ams_status`` reads alike."""
    report = _with_print(report_h2c, ams_status="768")
    assert status_from_report(row(), report, now=report.received_at).ams_status_main == 3


def test_each_extruders_loaded_slot_from_snow(report_h2c: LanReport) -> None:
    """P40: ``device.extruder.info[].snow`` is ``ams_id << 8 | slot``: the recorded H2C
    feeds AMS-A slot 1 (``tray_now`` 1) and HT-A on the other extruder."""
    status = status_from_report(row(), report_h2c, now=report_h2c.received_at)
    assert status.tray_now == 1
    assert status.extruder_loaded == [(0, 1), (128, 0)]


def test_the_idle_h2c_has_nothing_loaded() -> None:
    """The recorded idle H2C: 0xFFFF and 0xFEFF with ``tray_now`` 255."""
    idle = json.loads((FIXTURE.parent / "lan-report-h2c-idle.json").read_text("utf-8"))["print"]
    assert extruder_loaded(idle) == [None, None]


@pytest.mark.parametrize(
    ("snow", "slot"),
    [
        (0x0003, (0, 3)),
        (0x0302, (3, 2)),
        (0x8000, (128, 0)),
        (0x8700, (135, 0)),
        (0x2003, None),  # a unit the report gives no rack type
        ("257", (1, 1)),
        (0xFFFF, None),
        (0xFEFF, None),
        (0xFE00, None),
        (0xFF01, None),
        (0x0400, None),
        (-1, None),
        (True, None),
        ("x", None),
        (None, None),
        (1.5, None),
    ],
)
def test_snow_decodes_an_ams_or_ams_ht_slot_only(snow: object, slot: object) -> None:
    assert decode_snow(snow) == slot


@pytest.mark.parametrize(
    "info",
    [
        None,
        [],
        [{"id": 0, "snow": 1}],
        [{"id": 0, "snow": 1}, {"id": 1}],
        [{"id": 0, "snow": 1}, {"id": "x", "snow": 2}],
    ],
)
def test_fewer_than_two_extruders_snow_reads_as_none_reported(info: object) -> None:
    """Bambuddy reads ``snow`` only from a two-extruder report (``bambu_mqtt.py`` L3551)."""
    assert extruder_loaded({"device": {"extruder": {"info": info}}}) == []


def test_each_tray_carries_its_cali_idx_and_k() -> None:
    report = _lan(
        {
            **_two_nozzles(),
            "ams": {
                "ams": [{"id": "0", "tray": [{"id": "0", "cali_idx": 3, "k": "0.025"}]}],
                "tray_now": "0",
            },
            "vt_tray": {"id": "254", "cali_idx": "-1", "k": 0.02},
        }
    )
    status = status_from_report(row(), report, now=report.received_at)
    tray = status.ams[0].tray[0]
    assert (tray.cali_idx, tray.k) == (3, 0.025)
    assert (status.vt_tray[0].cali_idx, status.vt_tray[0].k) == (-1, 0.02)


def test_a_mistyped_cali_idx_or_k_reads_as_absent() -> None:
    report = _lan({**_two_nozzles(), "vt_tray": {"id": "254", "cali_idx": "x", "k": None}})
    holder = status_from_report(row(), report, now=report.received_at).vt_tray[0]
    assert (holder.cali_idx, holder.k) == (None, None)


def test_each_units_drying_humidity_and_temperature(recorded_h2c: LanReport) -> None:
    """#9252: the HT-A of the live H2C drying TPU on 2026-12-01 (firmware 01.03.00.00)."""
    data = copy.deepcopy(recorded_h2c.print)
    [ht] = [unit for unit in data["ams"]["ams"] if unit["id"] == "128"]
    ht.update(
        dry_time=137,
        dry_setting={"dry_duration": 18, "dry_filament": "TPU", "dry_temperature": 75},
        dry_sf_reason=[6],
        humidity="4",
        humidity_raw="7",
        temp="75.5",
    )
    report = recorded_h2c.model_copy(update={"print": data})
    status = status_from_report(row(), report, now=report.received_at)
    units = {unit.id: unit for unit in status.ams}
    drying = units[128]
    assert (drying.dry_time, drying.humidity, drying.humidity_level, drying.temp) == (
        137,
        7,
        4,
        75.5,
    )
    assert drying.dry_setting == DrySetting(dry_filament="TPU", dry_temperature=75, dry_duration=18)
    assert drying.dry_sf_reason == [6]
    # The other units send "" and -1: no drying job.
    idle = units[0]
    assert (idle.dry_time, idle.dry_setting, idle.dry_sf_reason) == (0, None, [])
    assert (idle.humidity, idle.humidity_level, idle.temp) == (29, 3, 26.1)


def test_mistyped_drying_fields_read_as_absent() -> None:
    report = _lan(
        {
            "ams": {
                "ams": [
                    {
                        "id": "0",
                        "dry_setting": "TPU",
                        "dry_sf_reason": ["x", 6, True],
                        "humidity": "high",
                    },
                    {"id": "1", "dry_setting": {"dry_temperature": "hot"}, "dry_sf_reason": 6},
                ]
            }
        }
    )
    first, second = status_from_report(row(), report, now=report.received_at).ams
    assert (first.dry_setting, first.dry_sf_reason, first.humidity_level) == (None, [6], None)
    assert (second.dry_setting, second.dry_sf_reason) == (None, [])


def test_the_recorded_h2cs_sensors(recorded_h2c: LanReport) -> None:
    sensors = printer_sensors(recorded_h2c.print)
    assert sensors.bed == Heater(temp=29) and sensors.chamber == Heater(temp=29)
    assert [(e.id, e.heater, e.slot_now, e.slot_previous, e.stat) for e in sensors.extruders] == [
        (0, Heater(temp=35), None, (128, 0), 0),
        (1, Heater(temp=31), None, None, 0),
    ]
    assert (sensors.switch_in, sensors.switch_out, sensors.switch_stat) == ([-1, -1], [0, 0], 0)
    assert (sensors.hw_switch_state, sensors.airduct_mode) == (0, 0)
    assert [(fan.key, fan.value) for fan in sensors.fans] == [
        ("cooling_fan_speed", "0"),
        ("big_fan1_speed", "0"),
        ("big_fan2_speed", "0"),
        ("heatbreak_fan_speed", "0"),
    ]
    assert [(light.key, light.value) for light in sensors.lights] == [
        ("chamber_light", "on"),
        ("work_light", "flashing"),
        ("chamber_light2", "on"),
    ]
    assert (sensors.tray_tar, sensors.ams_exist_bits) == (255, "1f")
    status = status_from_report(row(), recorded_h2c, now=recorded_h2c.received_at)
    assert status.sensors == sensors
    # Read by the AMS view only: a dump of the status leaves them out.
    assert "sensors" not in status.model_dump()


@pytest.mark.parametrize(
    ("packed", "heater"),
    [
        (9175088, Heater(temp=48, target=140)),
        (2752554, Heater(temp=42, target=42)),
        (35, Heater(temp=35)),
        (0, Heater(temp=0)),
        (-1, None),
        (True, None),
        ("35", None),
        (35.5, None),
        (None, None),
    ],
)
def test_a_packed_temperature_is_its_target_above_its_current(
    packed: object, heater: Heater | None
) -> None:
    """The printing H2C's report: ``nozzle_temper`` 48 and ``nozzle_target_temper`` 140
    beside extruder 1's 9175088; ``bed_temper`` and ``bed_target_temper`` 42 beside
    2752554 (`split_temp`)."""
    assert split_temp(packed) == heater


def test_an_empty_report_has_no_sensors() -> None:
    assert printer_sensors({}) == PrinterSensors()


def test_mistyped_sensors_read_as_absent() -> None:
    sensors = printer_sensors(
        {
            "device": {
                "bed": {"info": "hot"},
                "ctc": {"info": {"temp": "32"}},
                "fila_switch": {"in": "x", "out": [0, "y", 1], "stat": "z"},
                "airduct": {"modeCur": None},
                "extruder": {"info": [{"id": 0, "temp": "38", "snow": "x"}]},
            },
            "hw_switch_state": True,
            "cooling_fan_speed": None,
            "big_fan1_speed": "7",
            "lights_report": [{"node": "chamber_light"}, "on", {"node": 1, "mode": "on"}],
            "ams": {"tray_tar": "x", "ams_exist_bits": 31},
        }
    )
    assert (sensors.bed, sensors.chamber) == (None, None)
    assert sensors.extruders == [ExtruderReading(id=0, heater=Heater())]
    assert (sensors.switch_in, sensors.switch_out, sensors.switch_stat) == ([], [0, 1], None)
    assert (sensors.hw_switch_state, sensors.airduct_mode) == (None, None)
    assert [(fan.key, fan.value) for fan in sensors.fans] == [("big_fan1_speed", "7")]
    assert sensors.lights == []
    assert (sensors.tray_tar, sensors.ams_exist_bits) == (None, None)


def test_the_ams_3h_presence_bits_are_its_global_trays() -> None:
    """#10306: a rack AMS keeps slot ``k``'s presence at its type's global tray, the AMS-3H's
    ``28 + k``. Prod's H3C on 2026-12-13: its unit 32's ``info`` ``240002006`` (type 6) and
    ``15f0000000``, slots 0-4, 6 and 8 holding a spool. Slot 1 had no type and state 27,
    and read as empty before."""
    trays = [{"id": str(k), "tray_type": "", "state": 27 if k in (1, 3) else 0} for k in range(9)]
    unit = {"id": "32", "info": "240002006", "tray": trays}
    report = _lan({"ams": {"tray_exist_bits": "15f0000000", "ams": [unit]}})
    status = status_from_report(row(), report, now=report.received_at)
    exists = {tray.id: tray.exists for unit in status.ams for tray in unit.tray}
    assert exists == {k: k in (0, 1, 2, 3, 4, 6, 8) for k in range(9)}
    assert [unit.ams_type for unit in status.ams] == [6]


def test_a_presence_bit_a_rack_shares_with_an_ams_7_vetoes_neither() -> None:
    """#10354: an AMS 7's trays 0-3 are bits 28-31 (``ams_id * 4 + tray``), which are also
    the AMS-3H's slots 0-3 (``28 + k``). With both reported, a shared bit says nothing about
    either tray, while the rack's own slots 4-8 (bits 32-36) still take their bits."""
    ams_7 = {"id": "7", "tray": [{"id": str(k), "tray_type": "PLA", "state": 11} for k in range(4)]}
    trays = [{"id": str(k), "tray_type": "", "state": 27} for k in range(9)]
    rack = {"id": "32", "info": "240002006", "tray": trays}
    report = _lan({"ams": {"tray_exist_bits": "15f0000000", "ams": [ams_7, rack]}})
    status = status_from_report(row(), report, now=report.received_at)
    exists = {(unit.id, tray.id): tray.exists for unit in status.ams for tray in unit.tray}
    assert exists == {
        **{(7, k): None for k in range(4)},
        **{(32, k): None for k in range(4)},
        **{(32, k): k in (4, 6, 8) for k in range(4, 9)},
    }


def test_a_unit_without_a_rack_type_takes_no_rack_bits() -> None:
    """The bits follow the reported type, not the id: unit 32 with no ``info`` is no rack."""
    trays = [{"id": "1", "tray_type": "", "state": 27}]
    report = _lan({"ams": {"tray_exist_bits": "15f0000000", "ams": [{"id": "32", "tray": trays}]}})
    status = status_from_report(row(), report, now=report.received_at)
    assert [(unit.ams_type, unit.tray[0].exists) for unit in status.ams] == [(None, None)]


def test_a_fixed_unit_keeps_its_own_bits_whatever_its_type() -> None:
    """The review of #10337: an id 0-15 or 128-135 tells its bits by the id alone, so a rack
    type on it does not move them to the rack's global trays."""
    trays = [{"id": str(k), "tray_type": "", "state": 27} for k in range(4)]
    unit = {"id": "1", "info": "240002006", "tray": trays}
    report = _lan({"ams": {"tray_exist_bits": "30", "ams": [unit]}})
    status = status_from_report(row(), report, now=report.received_at)
    assert [tray.exists for tray in status.ams[0].tray] == [True, True, False, False]


@pytest.mark.parametrize(("snow", "slot"), [(0x2003, (32, 3)), (0x2008, (32, 8)), (0x2803, None)])
def test_snow_decodes_a_slot_of_a_reported_rack_as_it_is(snow: int, slot: object) -> None:
    assert decode_snow(snow, racks={32}) == slot


def test_the_rack_units_are_the_units_whose_info_gives_a_rack_type() -> None:
    units = [
        {"id": "32", "info": "240002006"},
        {"id": "0", "info": "10001"},
        {"id": "33", "info": "7"},
        {"id": "34"},
    ]
    assert rack_units({"ams": {"ams": units}}) == {32, 33}
