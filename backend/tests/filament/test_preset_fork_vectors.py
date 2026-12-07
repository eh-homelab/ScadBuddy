"""The fork rules' vectors, which Go core's copy reads too (#9990): each case written
here by Python's own functions, so Go merges and compares as Python does.

`UPDATE_PRESET_FORK_VECTORS=1 uv run --frozen pytest
tests/filament/test_preset_fork_vectors.py` writes the file again. Without the variable,
the test checks that the file is what these functions write."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from scadbuddy.filament.preset_forks import (
    clean,
    conflicts,
    flat,
    fork_changes,
    merge,
    pulled,
    rebased_own,
)

FILE = Path(__file__).parents[1] / "fixtures" / "preset-fork-vectors.json"

# name, at_pin, now, own, take_base
BEHIND: list[tuple[str, dict[str, Any], dict[str, Any], dict[str, Any], list[str]]] = [
    (
        "a value changes",
        {"name": "B", "a": "1", "b": "1"},
        {"name": "B", "a": "2", "b": "1"},
        {"name": "F", "a": "9"},
        [],
    ),
    (
        "a list changes length",
        {"name": "B", "t": ["220"]},
        {"name": "B", "t": ["220", "230"]},
        {"name": "F", "t": ["250"]},
        [],
    ),
    (
        "the base removes a key",
        {"name": "B", "a": "1", "b": "1"},
        {"name": "B", "a": "1"},
        {"name": "F"},
        [],
    ),
    (
        "the base removes a key the fork sets",
        {"name": "B", "a": "1", "b": "1"},
        {"name": "B", "a": "1"},
        {"name": "F", "b": "5"},
        [],
    ),
    (
        "the fork sets the base's value",
        {"name": "B", "a": "1"},
        {"name": "B", "a": "2"},
        {"name": "F", "a": "2"},
        [],
    ),
    (
        "a credential key",
        {"name": "B", "printhost_apikey": "old", "a": "1"},
        {"name": "B", "printhost_apikey": "new", "a": "2"},
        {"name": "F", "print_host": "h", "printhost_password": "p"},
        [],
    ),
    (
        "the base renames itself",
        {"name": "B", "a": "1"},
        {"name": "B2", "a": "1"},
        {"name": "F"},
        [],
    ),
    (
        "keys beyond ASCII sort by code point",
        {"name": "B", "é": "1", "z": "1", "Z": "1"},
        {"name": "B", "é": "2", "z": "2", "Z": "2"},
        {"name": "F", "é": "9"},
        [],
    ),
    (
        "nothing changed",
        {"name": "B", "a": "1"},
        {"name": "B", "a": "1"},
        {"name": "F", "a": "9"},
        [],
    ),
    (
        "take the base's for one of two conflicts",
        {"name": "B", "a": "1", "b": "1"},
        {"name": "B", "a": "2", "b": "2"},
        {"name": "F", "a": "9", "b": "9"},
        ["a"],
    ),
    (
        "a credential key nested in a value",
        {"name": "B", "a": "1", "o": {"printhost_apikey": "x", "k": "1"}, "l": [{"password": "p"}]},
        {"name": "B", "a": "2", "o": {"printhost_apikey": "y", "k": "2"}, "l": [{"password": "q"}]},
        {"name": "F", "o": {"printhost_apikey": "z", "k": "9"}},
        [],
    ),
    (
        "the base sets a key to null",
        {"name": "B", "a": "1", "b": "1"},
        {"name": "B", "a": None, "b": "1"},
        {"name": "F", "a": "9"},
        [],
    ),
    (
        "the base drops a key the pin held as null",
        {"name": "B", "a": None, "b": "1"},
        {"name": "B", "b": "1"},
        {"name": "F", "a": "9"},
        [],
    ),
    (
        "the fork holds null for a key the base changes",
        {"name": "B", "a": "1"},
        {"name": "B", "a": "2"},
        {"name": "F", "a": None},
        [],
    ),
    (
        "take the base's for name",
        {"name": "B", "a": "1"},
        {"name": "B", "a": "2"},
        {"name": "F", "a": "9"},
        ["name"],
    ),
    (
        "take the base's for a key the fork does not own",
        {"name": "B", "a": "1", "b": "1"},
        {"name": "B", "a": "2", "b": "2"},
        {"name": "F", "a": "9"},
        ["b", "x"],
    ),
    (
        "the base changes a process value the fork does not own",
        {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}},
        {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "0.9"}},
        {"name": "F", "process_overrides": {"outer_wall_speed": "150"}},
        [],
    ),
    (
        "the base changes a process value the fork owns",
        {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}},
        {"name": "B", "process_overrides": {"outer_wall_speed": "180", "bridge_flow": "1"}},
        {"name": "F", "process_overrides": {"outer_wall_speed": "150", "wall_loops": "3"}},
        [],
    ),
    (
        "take the base's for a process value",
        {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}},
        {"name": "B", "process_overrides": {"outer_wall_speed": "180", "bridge_flow": "1"}},
        {"name": "F", "process_overrides": {"outer_wall_speed": "150", "wall_loops": "3"}},
        ["process_overrides.outer_wall_speed"],
    ),
    (
        "the base drops its process values",
        {"name": "B", "a": "1", "process_overrides": {"outer_wall_speed": "200"}},
        {"name": "B", "a": "1"},
        {"name": "F", "process_overrides": {"bridge_flow": "0.9"}},
        [],
    ),
    (
        "a credential key among the process values",
        {"name": "B", "process_overrides": {"printhost_apikey": "x", "wall_loops": "2"}},
        {"name": "B", "process_overrides": {"printhost_apikey": "y", "wall_loops": "3"}},
        {"name": "F", "process_overrides": {"printhost_password": "p", "wall_loops": "4"}},
        [],
    ),
]


def _behind(
    name: str,
    at_pin: dict[str, Any],
    now: dict[str, Any],
    own: dict[str, Any],
    take_base: list[str],
) -> dict[str, Any]:
    changes = fork_changes(at_pin, now)
    merged, own_keys = pulled(now, own, take_base)
    return {
        "name": name,
        "at_pin": at_pin,
        "now": now,
        "own": own,
        "take_base": take_base,
        "changes": changes,
        "conflicts": conflicts(changes, sorted({*flat(clean(own)), "name"})),
        "pulled": merged,
        "pulled_own_keys": list(own_keys),
    }


def _chain() -> dict[str, Any]:
    whole: dict[str, Any] = {"name": "Root", "a": "1", "b": "1", "c": "1"}
    owns: list[dict[str, Any]] = [
        {"name": "One", "a": "2"},
        {"name": "Two", "b": "3"},
        {"name": "Three", "a": "4", "d": "5", "_scadbuddy": {"base": "sb-3"}},
    ]
    merged = whole
    for own in owns:
        merged = merge(merged, own)
    return {"name": "a chain of 4", "whole": whole, "owns": owns, "merged": merged}


def _dotted_credential_chain() -> dict[str, Any]:
    whole: dict[str, Any] = {"name": "B", "process_overrides": {"wall_loops": "2"}}
    owns: list[dict[str, Any]] = [{"name": "F", "process_overrides.printhost_user": "u"}]
    merged = whole
    for own in owns:
        merged = merge(merged, own)
    return {
        "name": "a dotted credential key in an own is dropped",
        "whole": whole,
        "owns": owns,
        "merged": merged,
    }


REBASES: list[tuple[str, dict[str, Any], dict[str, Any]]] = [
    ("keys only the base has join", {"name": "P", "a": "1"}, {"name": "B", "a": "1", "b": "2"}),
    (
        "a key equal to the base's is not own",
        {"name": "P", "a": "1", "b": "2", "c": ["1", "2"]},
        {"name": "B", "a": "1", "b": "3", "c": ["1", "2"]},
    ),
    (
        "a process value equal to the base's is not own",
        {"name": "P", "process_overrides": {"outer_wall_speed": "180", "wall_loops": "3"}},
        {"name": "B", "process_overrides": {"outer_wall_speed": "180", "bridge_flow": "1"}},
    ),
]


def build() -> dict[str, Any]:
    return {
        "behind": [_behind(*case) for case in BEHIND],
        "chains": [_chain(), _dotted_credential_chain()],
        "rebases": [
            {"name": n, "doc": d, "base": b, "own": rebased_own(d, b)} for n, d, b in REBASES
        ],
    }


def _text() -> str:
    return json.dumps(build(), indent=2, ensure_ascii=False) + "\n"


def main() -> None:
    FILE.write_text(_text(), encoding="utf-8")


def test_the_vectors_are_pythons() -> None:
    if os.environ.get("UPDATE_PRESET_FORK_VECTORS"):
        main()
    assert FILE.read_text(encoding="utf-8") == _text()


if __name__ == "__main__":
    main()
