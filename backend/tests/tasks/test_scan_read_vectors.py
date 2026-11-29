"""#8550: the code and kind rule of an answer's scan fields (`tasks/answer_check.py`) against
the shared vectors, `test-fixtures/flows/scan-read-vectors.json`, which the browser's
on-device check (`frontend/src/lib/scanRead.ts`, `scanRead.test.ts`) is tested against too.
A case the browser decides alone (an old `scadbuddy:spool:<uuid>` label, which holds no
code) is `only: client`. An archived row is refused at the lookup, after this rule."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.codes.parse import format_code, parse_code
from scadbuddy.codes.resolve import PREFIXES
from scadbuddy.tasks.answer_check import _accepts
from scadbuddy.tasks.widgets import scan_fields

VECTORS = Path(__file__).resolve().parents[3] / "test-fixtures/flows/scan-read-vectors.json"
_CASES: list[dict[str, Any]] = json.loads(VECTORS.read_text())["cases"]
_CODED = [
    case
    for case in _CASES
    if case.get("only") != "client" and case["read"] is not None and "code" in case["read"]
]


@pytest.mark.parametrize("case", _CODED, ids=lambda case: f"{case['text']!r} {case['expects']}")
def test_the_server_decides_each_code_as_the_browser(case: dict[str, Any]) -> None:
    schema = {
        "type": "object",
        "properties": {"f": {"type": "string", "x-sb-widget": "scan", "expects": case["expects"]}},
    }
    expects = scan_fields(schema)["f"]
    code = parse_code(case["read"]["code"])
    assert code is not None
    lookup = PREFIXES[code.prefix]
    assert lookup.kind == case["read"]["kind"]
    assert _accepts(expects, lookup.kind, code) is case["accepts"]


@pytest.mark.parametrize(
    "case",
    [case for case in _CODED if "/" not in case["text"]],
    ids=lambda case: repr(case["text"]),
)
def test_the_server_folds_a_typed_code_as_the_browser(case: dict[str, Any]) -> None:
    code = parse_code(case["text"])
    assert code is not None
    assert format_code(code.prefix, code.number) == case["read"]["code"]
