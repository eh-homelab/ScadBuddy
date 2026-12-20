"""#10852: a camera still's signed URL (`camera/still_url.py`), held to the vectors that core's
Go copy reads (`tools/go/core/internal/stillurl/stillurl_test.go`).

`UPDATE_STILL_URL_VECTORS=1 uv run --frozen pytest tests/camera/test_still_url.py` writes
`tests/fixtures/still-url-vectors.json` again. Without the variable, the test checks that the
file is what this module makes. The KEK in the file is a test value."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from scadbuddy.camera.still_url import (
    STILL_URL_LIFE_S,
    sign_still_url,
    still_url_key,
    still_url_mac,
)
from scadbuddy.core.secrets import Kek

FIXTURE = Path(__file__).parents[1] / "fixtures" / "still-url-vectors.json"
UPDATE_ENV = "UPDATE_STILL_URL_VECTORS"
KEK = bytes(range(32))
CASES: list[dict[str, Any]] = [
    {
        "printer": "3f1c3a52-6a43-4d2b-9a3e-0d2f4f0b8c11",
        "name": "camera_still-" + "ab" * 32,
        "expiry": 1795001200,
    },
    {
        "printer": "0c6a1e2f-7b3d-4e9a-8f15-2d4b6c8e0a13",
        "name": "camera_still-" + "0f" * 32,
        "expiry": 1795000001,
    },
]


def _doc() -> dict[str, Any]:
    key = still_url_key(Kek(id="test", key=KEK))
    return {
        "_comment": (
            "#10852: camera still signed URLs (backend/scadbuddy/camera/still_url.py,"
            " tools/go/core/internal/stillurl). kek is the KEK and key the HKDF-SHA256 of it"
            " under scadbuddy:camera:still-url:v1, both hex; written by"
            " backend/tests/camera/test_still_url.py (UPDATE_STILL_URL_VECTORS=1)."
        ),
        "kek": KEK.hex(),
        "key": key.hex(),
        "life_s": STILL_URL_LIFE_S,
        "good": [
            {
                **case,
                "url": sign_still_url(key, case["printer"], case["name"], case["expiry"]),
            }
            for case in CASES
        ],
    }


def test_the_vectors_are_what_python_makes() -> None:
    text = json.dumps(_doc(), indent=2) + "\n"
    if os.environ.get(UPDATE_ENV):
        FIXTURE.write_text(text)
    assert FIXTURE.exists(), f"run with {UPDATE_ENV}=1 to write {FIXTURE}"
    assert json.loads(FIXTURE.read_text()) == json.loads(text), (
        f"{FIXTURE.name} is not what Python makes; run with {UPDATE_ENV}=1"
    )


def test_the_mac_names_the_printer_the_still_and_the_expiry() -> None:
    key = still_url_key(Kek(id="test", key=KEK))
    one = still_url_mac(key, "p", "n", "1")
    assert one != still_url_mac(key, "q", "n", "1")
    assert one != still_url_mac(key, "p", "m", "1")
    assert one != still_url_mac(key, "p", "n", "2")
    assert one != still_url_mac(bytes(32), "p", "n", "1")
