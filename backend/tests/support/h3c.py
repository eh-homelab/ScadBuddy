"""The live H3C (#10333), for a test: its AMS-3H and nine hotends as it reported them, and a
plate the pinned Bambu Studio sliced for it."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from typing import Any

FIXTURES = Path(__file__).resolve().parents[1] / "printers" / "fixtures"
#: `tests/printers/test_status.py`'s: prod's unit 32 on 2026-12-13, type 6 (AMS-3H).
AMS_3H_INFO = "240002006"
#: The H3C 0.4 preset's rack keys (Bambu Studio v02.09.02.65, ``Bambu Lab H3C.json``).
H3C_SETTINGS: dict[str, Any] = {
    "extruder_max_nozzle_count": ["9"],
    "physical_extruder_map": ["0"],
}


def hotends(**types: str) -> list[dict[str, Any]]:
    """``device.nozzle.info`` in the shape of the prod report of 2026-12-13
    (``tools/go/core/internal/rackusage/testdata/h3c-nozzle.json``): nine hotends of 0.4 mm
    Standard, the TPU one in position 8 and position 4's on the carriage (id 0).
    ``types`` replaces one place's code and size: ``p5="HH01 0.4"``."""
    info = []
    for place in range(9):
        code, size = types.get(f"p{place + 1}", "HT01 0.4" if place == 7 else "HS01 0.4").split()
        info.append(
            {
                "id": 0 if place == 3 else 16 + place,
                "addr_id": place,
                "sn": f"H3C-SN-{place + 1}",
                "type": code,
                "diameter": float(size),
                "stat": 160,
                "wear": 0.0,
                "color_m": "FFFFFFFF",
                "fila_id": "GFA20",
            }
        )
    return info


def h3c_state(state: dict[str, Any], **types: str) -> None:
    """Make a report's ``print`` block the H3C's: its hotends, and the AMS-3H alone."""
    state["device"] = {**state.get("device", {}), "nozzle": {"info": hotends(**types)}}
    state["ams"] = {
        "tray_exist_bits": f"{0x1FF << 28:x}",
        "ams": [
            {
                "id": "32",
                "info": AMS_3H_INFO,
                "tray": [
                    {
                        "id": str(slot),
                        "tray_type": "PLA",
                        "tray_color": "F5547CFF",
                        "tray_info_idx": "GFA20",
                        "state": 27,
                    }
                    for slot in range(9)
                ],
            }
        ],
    }
    state["vir_slot"] = []
    state.pop("vt_tray", None)


def h3c_3mf(slice_info: str | None = None, **settings: Any) -> bytes:
    """A two-colour plate for the 0.4 mm preset, from the pinned Bambu Studio's CLI on
    2026-12-24 with one High Flow hotend stated: filament 1 is sliced for 0.4 mm Standard
    and filament 2 for 0.4 mm High Flow."""
    if slice_info is None:
        slice_info = (FIXTURES / "slice-info-h3c.config").read_text(encoding="utf-8")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr(
            "Metadata/project_settings.config",
            json.dumps(
                {
                    "filament_colour": ["#FF6AC1", "#1F6FEB"],
                    "filament_type": ["PLA", "PLA"],
                    **H3C_SETTINGS,
                    **settings,
                }
            ),
        )
        archive.writestr("Metadata/slice_info.config", slice_info)
        archive.writestr("Metadata/plate_1.gcode", "; G-code\n" * 2000)
    return out.getvalue()
