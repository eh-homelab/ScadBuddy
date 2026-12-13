"""A printer's trays as its report shows them, and the cleaners of their RFID keys (plan
2026-10-18 D1; what is left of the spool overlay, which #6262 Task 12 removed). The SB
inventory reads them (`filament/inventory.py`, `filament/spools.py`).

A spool is told by the AMS tray's ``tray_uuid`` and ``tag_uid``, the RFID fields of each
``ams.ams[].tray[]`` entry and of ``vt_tray`` (Doridian/OpenBambuAPI ``mqtt.md`` at
``cc383a2c``, the ``pushing.pushall`` example; ha-bambulab ``pybambu/models.py``
``AMSTray.tag_uid``/``tray_uuid`` at ``0e027ff1``; both read 2026-10-18). An untagged
spool reports all zeros (16 for ``tag_uid``, 32 for ``tray_uuid``: the same
``mqtt.md`` example, and Bambuddy clears an empty slot to those values,
``backend/app/services/bambu_mqtt.py:343-344`` at maziggy/bambuddy ``0d427510``), which
the cleaners turn into ``None``.

Keys are normalised as Bambuddy normalises them (``backend/app/utils/tag_normalization.py``
at ``0d427510``): hex digits only, upper case, a ``tag_uid`` cut to its last 16 digits
and a ``tray_uuid`` to its first 32. ``tray_uuid`` is the reliable key; ``tag_uid`` is a
fallback, since readers report a tag in different forms (Bambuddy fuzzy-matches it,
``spool_tag_matcher.py:438-497``; this never does, so a tag read in another form makes
no match rather than a wrong one). The one other form it knows is a phone's 4-byte MIFARE
UID, which :func:`clean_tag_uid` turns into the AMS's ``<uid>00000100`` (#8042).

A tray's ``state`` is a bitfield (ha-bambulab ``pybambu/const.py:321-328`` at
``0e027ff1``, ``AMSTrayStateFlags``: SPOOL 0x01, METADATA 0x02, MOTION 0x04, STEADY
0x08, RFID 0x10; ``utils.py`` ``ams_tray_spool_loaded`` reads it) that changes as the
AMS feeds and scans, so :func:`tray_fingerprint` leaves it out.
"""

from __future__ import annotations

from typing import Final

from pydantic import BaseModel

#: What the AMS reports after a 4-byte MIFARE UID (#8042): every `bambu_mifare` tag on prod
#: ends with it (38 of 38, read 2026-11-26), and a phone's 4-byte read of the same tag is
#: the UID alone (6 of 6 phone and Spool Scanner reads matched their AMS row this way).
MIFARE_UID_SUFFIX: Final = "00000100"


def _hex(value: str | None) -> str:
    return "".join(ch for ch in (value or "") if ch in "0123456789abcdefABCDEF").upper()


def _key(text: str) -> str | None:
    return None if not text or set(text) == {"0"} else text


def clean_tag_uid(value: str | None) -> str | None:
    """A ``tag_uid`` as stored: its last 16 hex digits, or ``None`` for none or zeros. A
    4-byte UID (8 hex digits) is stored in the AMS's form, the UID and then
    :data:`MIFARE_UID_SUFFIX`, so a phone's read and the AMS's name one tag (#8042). The
    browser's copy is `frontend/src/lib/tagUid.ts`; both are held to
    `test-fixtures/filament/tag-uid-vectors.json`."""
    hex_digits = _hex(value)[-16:]
    if _key(hex_digits) is None:
        return None
    return hex_digits + MIFARE_UID_SUFFIX if len(hex_digits) == 8 else hex_digits


def clean_tray_uuid(value: str | None) -> str | None:
    """A ``tray_uuid`` as stored: its first 32 hex digits, or ``None`` for none or zeros."""
    return _key(_hex(value)[:32])


def tray_fingerprint(material: str | None, colour: str | None) -> str:
    """``material|RRGGBB``: what the tray shows, so the native dialog remembers a "no" to
    its question only until it changes (`bambuddy/trays.py` `tray_questions`). Never the
    tray's ``state``, which changes as the AMS feeds; whether the tray is filled at all is
    a check of its own. The SB inventory's own, alpha kept, is `filament/inventory.py`
    `tray_fingerprint`."""
    return f"{(material or '').strip().upper()}|{_hex(colour)[:6]}"


class SeenTray(BaseModel):
    """One tray as a printer's report shows it."""

    ams_id: int
    tray_id: int
    tray_uuid: str | None = None
    tag_uid: str | None = None
    material: str | None = None
    colour: str | None = None
    tray_info_idx: str | None = None
    #: The tray's ``tray_color`` as ``#RRGGBBAA``, alpha kept (#6262, spec §5.1), for
    #: the SB tray fingerprint (`filament/inventory.py`); ``colour`` stays ``#RRGGBB``
    #: for the slicer and the colour match.
    rgba: str | None = None
    #: The AMS's remaining percent for a tray with RFID keys that sent it (`seen_trays`);
    #: ``None`` for any other tray.
    remain: int | None = None
    #: The type the report gives the tray's unit (`AmsUnit.ams_type`), with which a rack
    #: AMS's tray is shown (`trays.tray_label`); ``None`` when it gives none.
    ams_type: int | None = None

    @property
    def fingerprint(self) -> str:
        return tray_fingerprint(self.material, self.colour)
