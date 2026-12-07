"""The rules of a filament preset fork: a fork pins a base preset at a version and owns
some keys; every other key reads through from the base. These are pure functions over
preset documents (key to value). The vectors in
`backend/tests/fixtures/preset-fork-vectors.json` are written by these functions, so Go
applies the same rules."""

from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final, TypedDict

from scadbuddy.core.credentials import strip_credentials
from scadbuddy.slicing.own_presets import sb_ref

HEADER_KEY: Final = "_scadbuddy"
NAME: Final = "name"
MAX_DEPTH: Final = 4


@dataclass(frozen=True)
class ForkPin:
    """The base a fork follows and the keys it owns (sorted, unique, holding `NAME`)."""

    base_id: int
    base_version: int
    own_keys: tuple[str, ...]

    @staticmethod
    def of(base_id: int, base_version: int, keys: Iterable[str]) -> ForkPin:
        return ForkPin(base_id, base_version, tuple(sorted({*keys, NAME})))


class KeyChange(TypedDict):
    key: str
    before: Any
    after: Any


def clean(doc: Mapping[str, Any]) -> dict[str, Any]:
    """`doc` without credential keys and without the fork header."""
    return {k: v for k, v in strip_credentials(doc).items() if k != HEADER_KEY}


def merge(base: Mapping[str, Any], own: Mapping[str, Any]) -> dict[str, Any]:
    return clean(base) | clean(own)


def own_of(merged: Mapping[str, Any], own_keys: Iterable[str]) -> dict[str, Any]:
    keys = set(own_keys)
    return {k: v for k, v in merged.items() if k in keys}


def fork_changes(at_pin: Mapping[str, Any], now: Mapping[str, Any]) -> list[KeyChange]:
    """The keys that differ between the base at the pin and the base now, less `NAME`
    (the rule of `profile_fetch._changed_keys`)."""
    a, b = clean(at_pin), clean(now)
    return [
        {"key": k, "before": a.get(k), "after": b.get(k)}
        for k in sorted(k for k in {*a, *b} if a.get(k) != b.get(k))
        if k != NAME
    ]


def conflicts(changes: Sequence[KeyChange], own_keys: Iterable[str]) -> list[str]:
    keys = set(own_keys)
    return sorted(c["key"] for c in changes if c["key"] in keys)


def pulled(
    now: Mapping[str, Any], own: Mapping[str, Any], take_base: Collection[str]
) -> tuple[dict[str, Any], tuple[str, ...]]:
    """The fork after a pull: its own keys less `take_base`, over the base now. Returns
    the merged document and the new own keys."""
    kept = {k: v for k, v in clean(own).items() if k not in take_base or k == NAME}
    return merge(now, kept), tuple(sorted({*kept, NAME}))


def rebased_own(doc: Mapping[str, Any], base: Mapping[str, Any]) -> dict[str, Any]:
    """The own keys of `doc` over `base`: `NAME` and each key the base lacks or holds
    with another value."""
    d, b = clean(doc), clean(base)
    return {k: v for k, v in d.items() if k == NAME or k not in b or b[k] != v}


def fork_file(merged: Mapping[str, Any], pin: ForkPin, base_commit: str) -> dict[str, Any]:
    return own_of(merged, pin.own_keys) | {
        HEADER_KEY: {
            "base": sb_ref(pin.base_id),
            "base_version": pin.base_version,
            "base_commit": base_commit,
        }
    }
