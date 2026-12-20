"""The answers of the entity property history routes (`api/entity_properties.py`
`get_entity_property_history` and `get_property_schema_history`), written for Go core's
copy of them, area `entity-property-history` (#8206): it seeds the same rows, asks the same
paths and must answer the same status and bytes (`tools/go/core/internal/entityhistory`).

The file also lists `entities/registry.py` `KINDS`, which Go's `store.EntityKindNames` must
equal. Each row's `old`, `new` and `actor` are jsonb text as the row stores it.

`UPDATE_ENTITY_HISTORY_VECTORS=1 uv run --frozen pytest tests/api/test_entity_history_vectors.py`
writes the file again. Without the variable, the test checks that the file is what the
Python routes answer."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from scadbuddy.entities.registry import KINDS
from tests.api.test_settings_runtime import _state

FILE = Path(__file__).parents[1] / "fixtures" / "entity-history-vectors.json"
UPDATE = os.environ.get("UPDATE_ENTITY_HISTORY_VECTORS") == "1"

SPOOL = "a1d6c5f0-55a4-4c8e-9d2b-3c0a6f1e7b01"
MERGED = "b2e7d6a1-66b5-4d9f-8e3c-4d1b7a2f8c02"
BROWSER = '{"kind": "browser"}'
AGENT = '{"kind": "agent", "principal": "user:1", "session": "s-1", "run_id": "r-1"}'

ENTITIES = [{"id": MERGED, "kind": "spool", "ref": "kept"}]

_BASE = {"entity_id": SPOOL, "kind": "spool", "ref": "s1", "source": "manual"}
HISTORY: list[dict[str, Any]] = [
    {
        **_BASE,
        "event_seq": 1,
        "key": "colour",
        "op": "set",
        "old": None,
        "new": '"Gold"',
        "at": "2026-12-01T10:00:00+00:00",
        "actor": BROWSER,
    },
    {
        **_BASE,
        "event_seq": 2,
        "key": "colour",
        "op": "set",
        "old": '"Gold"',
        "new": '"Rot \\u00e9 \\ud83d\\ude00 <&> \\u0001 \\"q\\" /"',
        "at": "2026-12-01T10:00:00.5+00:00",
        "actor": AGENT,
    },
    {
        **_BASE,
        "event_seq": 3,
        "key": "weight",
        "op": "set",
        "old": None,
        "new": "[1.0, 1e20, 1.23456789012345678901, 1E-7, -0, 0.1, 12345678901234567890123,"
        " 0.00001, 0.000001, 100.50, 2.5e-10, 12345678901234567.5, 1e-300]",
        "at": "2026-12-01T12:00:00.123456+02:00",
        "actor": BROWSER,
    },
    {
        **_BASE,
        "event_seq": 4,
        "key": "notes",
        "op": "set",
        "old": None,
        "new": '{"b": 1, "a": {"zz": true, "y": null}, "aa": []}',
        "at": "2026-12-02T00:00:00+00:00",
        "actor": '{"session": "s-2", "kind": "provider"}',
    },
    {
        **_BASE,
        "event_seq": 5,
        "key": "colour",
        "op": "remove",
        "old": '"Rot"',
        "new": None,
        "source": None,
        "at": "2026-12-03T00:00:00+00:00",
        "actor": BROWSER,
    },
    # A merge renamed the entity: its rows keep the old ref and name the entity by id.
    {
        "entity_id": MERGED,
        "kind": "spool",
        "ref": "gone",
        "source": "import",
        "event_seq": 6,
        "key": "colour",
        "op": "set",
        "old": None,
        "new": '"Blue"',
        "at": "2026-12-04T00:00:00+00:00",
        "actor": BROWSER,
    },
    {
        "entity_id": MERGED,
        "kind": "spool",
        "ref": "kept",
        "source": None,
        "event_seq": 7,
        "key": "colour",
        "op": "set",
        "old": '"Blue"',
        "new": '"Green"',
        "at": "2026-12-05T00:00:00+00:00",
        "actor": BROWSER,
    },
    {
        "entity_id": "c3f8e7b2-77c6-4ea0-9f4d-5e2c8b3a9d03",
        "kind": "task",
        "ref": "t-1",
        "source": None,
        "event_seq": 8,
        "key": "station",
        "op": "set",
        "old": None,
        "new": '"bench"',
        "at": "2026-12-06T00:00:00+00:00",
        "actor": BROWSER,
    },
    {
        "entity_id": "d4a9f8c3-88d7-4fb1-8a5e-6f3d9c4b0e04",
        "kind": "spool",
        "ref": "a\nb",
        "source": None,
        "event_seq": 9,
        "key": "colour",
        "op": "set",
        "old": None,
        "new": '"Line"',
        "at": "2026-12-07T00:00:00+00:00",
        "actor": BROWSER,
    },
]

SCHEMA_HISTORY: list[dict[str, Any]] = [
    {
        "event_seq": 1,
        "owner": "kind:printer",
        "old": None,
        "new": '{"type": "object"}',
        "at": "2026-12-01T00:00:00+00:00",
        "actor": BROWSER,
    },
    {
        "event_seq": 2,
        "owner": "kind:printer",
        "old": '{"type": "object"}',
        "new": '{"type": "object", "properties": {"bed": {"type": "number", "maximum": 1.50}}}',
        "at": "2026-12-02T00:00:00.000001+00:00",
        "actor": AGENT,
    },
    {
        "event_seq": 3,
        "owner": "kind:spool",
        "old": None,
        "new": '{"type": "object"}',
        "at": "2026-12-03T00:00:00+00:00",
        "actor": BROWSER,
    },
]

_P = "/api/v1/entities/{}/properties/history"
_S = "/api/v1/entity-kinds/{}/property-schema/history"
PATHS = [
    _P.format("spool:s1"),
    _P.format("spool:s1") + "?key=colour",
    _P.format("spool:s1") + "?key=",
    _P.format("spool:s1") + "?key=nope&key=weight",
    _P.format("spool:s1") + "?limit=2",
    _P.format("spool:s1") + "?limit=1&limit=3",
    _P.format("spool:s1") + "?limit=0",
    _P.format("spool:s1") + "?limit=501",
    _P.format("spool:s1") + "?limit=abc",
    _P.format("nope") + "?limit=0",
    _P.format("spool:kept"),
    _P.format("spool:kept") + "?key=colour&limit=1",
    _P.format("spool:gone"),
    _P.format("spool:none"),
    _P.format("task:t-1"),
    _P.format("spool:a%0Ab"),
    _P.format("nope"),
    _P.format("spool:"),
    _P.format("Spool:s1"),
    _P.format("spool:a%00b"),
    _P.format("nope_kind:1"),
    _S.format("printer"),
    _S.format("printer") + "?limit=1",
    _S.format("printer") + "?limit=0",
    _S.format("spool"),
    _S.format("order"),
    _S.format("item"),
    _S.format("item") + "?limit=501",
    _S.format("Nope"),
    _S.format("caf%C3%A9"),
    _S.format("it's"),
]


def _seed(client: TestClient) -> None:
    with _state(client).refs.pool.connection() as conn:
        for e in ENTITIES:
            conn.execute(
                "INSERT INTO entities (id, kind, ref) VALUES (%s, %s, %s)",
                (e["id"], e["kind"], e["ref"]),
            )
        for h in HISTORY:
            conn.execute(
                "INSERT INTO entity_property_history (event_seq, entity_id, kind, ref, key, op,"
                " old, new, source, at, actor) VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb,"
                " %s::jsonb, %s, %s, %s::jsonb)",
                (
                    h["event_seq"],
                    h["entity_id"],
                    h["kind"],
                    h["ref"],
                    h["key"],
                    h["op"],
                    h["old"],
                    h["new"],
                    h["source"],
                    h["at"],
                    h["actor"],
                ),
            )
        for s in SCHEMA_HISTORY:
            conn.execute(
                "INSERT INTO entity_property_schema_history (event_seq, owner, old, new, at,"
                " actor) VALUES (%s, %s, %s::jsonb, %s::jsonb, %s, %s::jsonb)",
                (s["event_seq"], s["owner"], s["old"], s["new"], s["at"], s["actor"]),
            )


def test_the_entity_history_vectors_are_what_python_answers(client: TestClient) -> None:
    _seed(client)
    cases = []
    for path in PATHS:
        got = client.get(path)
        cases.append({"path": path, "status": got.status_code, "body": got.text})
    vectors = {
        "kinds": sorted(KINDS),
        "entities": ENTITIES,
        "history": HISTORY,
        "schema_history": SCHEMA_HISTORY,
        "cases": cases,
    }
    text = json.dumps(vectors, indent=1, ensure_ascii=False) + "\n"
    if UPDATE:
        FILE.write_text(text, encoding="utf-8")
    assert FILE.read_text(encoding="utf-8") == text
