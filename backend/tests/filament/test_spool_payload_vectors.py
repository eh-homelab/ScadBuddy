"""#8648: `labels.py` `spool_payload` against the shared vectors,
`test-fixtures/filament/spool-payload-vectors.json`, which the browser's copy
(`frontend/src/components/filament/labelSheet.ts` `spoolPayload`,
`spoolPayloadVectors.test.ts`) is tested against too, so the labels file and the browser's
label sheet write the same QR payload."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.filament.labels import spool_payload

VECTORS = Path(__file__).resolve().parents[3] / "test-fixtures/filament/spool-payload-vectors.json"
_CASES: list[dict[str, Any]] = json.loads(VECTORS.read_text())["cases"]


@pytest.mark.parametrize("case", _CASES, ids=[case["name"] for case in _CASES])
def test_the_spool_payload_matches_the_vector(case: dict[str, Any]) -> None:
    assert spool_payload(case["base"], case["id"], case["number"]) == case["payload"]
