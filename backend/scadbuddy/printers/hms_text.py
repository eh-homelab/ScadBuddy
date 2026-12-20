"""Bambu's own text for a printer's HMS code (#9457), from the tables Bambu Studio ships.

The image copies Bambu Studio's English tables, `resources/hms/hms_en_<type>.json` of the
release pinned by the Dockerfile's `BAMBU_STUDIO_VERSION`, into
`<slicer_profiles_dir>/hms/` (the `slicer-dist` stage). Nothing is fetched: a Bambu Studio
bump brings new tables. Each table holds `data.device_hms.en` (16-digit HMS codes) and
`data.device_error.en` (8-digit print errors), each entry `{ecode, intro}`. A table is per
printer type, and Bambu Studio picks it by the first three characters of the printer's
serial (`HMSQuery::get_dev_id_type`,
https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/HMS.cpp). The
types' texts for one code differ (measured on v02.09.02.62's tables, 2026-12-19), so no
table answers for another type. A table may list a code with an empty `intro` (the 31B
table's `0500060000020005`, same measurement); such a code is listed with no text.

The module and severity words follow ha-bambulab's `HMS_MODULES` and
`HMS_SEVERITY_LEVELS` (`pybambu/const.py`, and `get_HMS_module`: the top byte of the
code's `attr`, https://github.com/greghesp/ha-bambulab/blob/dfb704542749f231c20342ff5c458dada1d65335/custom_components/bambu_lab/pybambu/const.py).
"""

from __future__ import annotations

import json
import logging
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

#: The top byte of a 16-digit code's `attr`, in words (ha-bambulab `HMS_MODULES`).
MODULES = {
    0x03: "Motion controller",
    0x05: "Mainboard",
    0x07: "AMS",
    0x08: "Toolhead",
    0x0C: "Camera",
}

#: An HMS severity in words (ha-bambulab `HMS_SEVERITY_LEVELS`).
SEVERITIES = {1: "fatal", 2: "serious", 3: "common", 4: "info"}

_HEX = re.compile(r"[0-9A-F]+")
_TYPE = re.compile(r"[0-9A-Z]{3}")


def plain_code(code: str) -> str:
    """A code as the tables write it: upper case, with no ``HMS_`` and no ``_``."""
    return code.strip().upper().removeprefix("HMS_").replace("_", "")


def module_of(code: str) -> str | None:
    """The module a 16-digit HMS code names, in words; ``None`` for any other code."""
    text = plain_code(code)
    if len(text) != 16 or not _HEX.fullmatch(text):
        return None
    return MODULES.get(int(text[:2], 16))


def severity_word(severity: int | None) -> str | None:
    return SEVERITIES.get(severity) if severity is not None else None


@dataclass(frozen=True)
class HmsEntry:
    """A code the printer type's table lists; ``text`` is ``None`` when its text is empty."""

    text: str | None


class HmsTexts:
    """The tables under ``root`` (`Settings.slicer_profiles_dir`), each read once, when
    first asked for. A missing or unreadable table answers no code."""

    def __init__(self, root: Path) -> None:
        self._dir = root / "hms"
        self._tables: dict[str, dict[str, str]] = {}
        self._lock = threading.Lock()

    def has_table(self, serial: str) -> bool:
        """Whether a readable table with entries exists for the serial's printer type, so
        that `lookup` answering ``None`` means the table does not list the code."""
        kind = _kind(serial)
        return kind is not None and bool(self._table(kind))

    def lookup(self, serial: str, code: str) -> HmsEntry | None:
        """The code's entry in the table for the serial's printer type, or ``None``."""
        kind = _kind(serial)
        if kind is None:
            return None
        table = self._table(kind)
        text = table.get(plain_code(code))
        if text is None:
            return None
        return HmsEntry(text=text.strip() or None)

    def _table(self, kind: str) -> dict[str, str]:
        with self._lock:
            table = self._tables.get(kind)
            if table is None:
                table = self._tables[kind] = self._read(kind)
            return table

    def _read(self, kind: str) -> dict[str, str]:
        path = self._dir / f"hms_en_{kind}.json"
        if not path.is_file():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8")).get("data")
        except (OSError, ValueError, AttributeError):
            logger.warning("HMS table unreadable", extra={"printer_type": kind})
            return {}
        table: dict[str, str] = {}
        for section in ("device_hms", "device_error"):
            for entry in _entries(data, section):
                code, intro = entry.get("ecode"), entry.get("intro")
                if isinstance(code, str) and isinstance(intro, str):
                    table[plain_code(code)] = intro
        return table


def _kind(serial: str) -> str | None:
    kind = serial.strip().upper()[:3]
    return kind if _TYPE.fullmatch(kind) else None


def _entries(data: Any, section: str) -> list[dict[str, Any]]:
    block = data.get(section) if isinstance(data, dict) else None
    entries = block.get("en") if isinstance(block, dict) else None
    return [e for e in entries if isinstance(e, dict)] if isinstance(entries, list) else []


_SHARED: dict[Path, HmsTexts] = {}
_SHARED_LOCK = threading.Lock()


def hms_texts(root: Path) -> HmsTexts:
    """The process's one `HmsTexts` for ``root``, so a table is read once per process."""
    with _SHARED_LOCK:
        texts = _SHARED.get(root)
        if texts is None:
            texts = _SHARED[root] = HmsTexts(root)
        return texts
