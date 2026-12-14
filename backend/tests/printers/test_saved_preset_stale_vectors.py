"""#10587: `saved_preset_stale` against the shared cases,
`test-fixtures/printers/saved-preset-stale-vectors.json`, which the browser's copy
(`frontend/src/components/printers/savedPresetStale.ts`) is tested against too."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from scadbuddy.printers.ams_slots import SavedSlotPreset, saved_preset_stale

VECTORS = (
    Path(__file__).resolve().parents[3] / "test-fixtures/printers/saved-preset-stale-vectors.json"
)
_DATA: dict[str, Any] = json.loads(VECTORS.read_text())


def test_saved_preset_stale_matches_the_vectors() -> None:
    assert _DATA["cases"]
    for case in _DATA["cases"]:
        saved = None if case["saved"] is None else SavedSlotPreset(**case["saved"])
        assert saved_preset_stale(saved, case["slot"]) is case["stale"], case["name"]
