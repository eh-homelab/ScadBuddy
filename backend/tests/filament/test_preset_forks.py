from __future__ import annotations

from scadbuddy.filament.preset_forks import (
    ForkPin,
    conflicts,
    fork_changes,
    fork_file,
    merge,
    pulled,
    rebased_own,
)


def test_the_fork_wins_over_the_base_and_the_header_never_merges() -> None:
    assert merge({"a": "1", "b": "2", "_scadbuddy": {"x": 1}}, {"b": "3", "name": "F"}) == {
        "a": "1",
        "b": "3",
        "name": "F",
    }


def test_a_credential_key_never_merges() -> None:
    assert "printhost_apikey" not in merge(
        {"printhost_apikey": "k"}, {"name": "F", "print_host": "h"}
    )


def test_name_is_never_a_change() -> None:
    assert fork_changes({"name": "Old", "a": "1"}, {"name": "New", "a": "1"}) == []


def test_a_conflict_is_a_changed_key_the_fork_owns() -> None:
    changes = fork_changes({"a": "1", "b": "1"}, {"a": "2", "b": "2"})
    assert conflicts(changes, ("b", "name")) == ["b"]


def test_a_pull_keeps_a_conflict_unless_it_is_taken() -> None:
    assert pulled({"a": "2", "b": "2"}, {"name": "F", "b": "9"}, []) == (
        {"a": "2", "b": "9", "name": "F"},
        ("b", "name"),
    )
    assert pulled({"a": "2", "b": "2"}, {"name": "F", "b": "9"}, ["b"]) == (
        {"a": "2", "b": "2", "name": "F"},
        ("name",),
    )


def test_a_rebase_owns_what_differs_and_name() -> None:
    assert rebased_own(
        {"name": "P", "a": "1", "b": "2", "c": "3"}, {"name": "B", "a": "1", "b": "9"}
    ) == {
        "name": "P",
        "b": "2",
        "c": "3",
    }


def test_the_file_holds_the_own_keys_and_the_header() -> None:
    pin = ForkPin.of(151, 4, ["b"])
    assert fork_file({"a": "1", "b": "2", "name": "F"}, pin, "c0ffee") == {
        "b": "2",
        "name": "F",
        "_scadbuddy": {"base": "sb-151", "base_version": 4, "base_commit": "c0ffee"},
    }


def test_a_pin_always_owns_name_once() -> None:
    assert ForkPin.of(1, 1, ["z", "name", "z"]).own_keys == ("name", "z")


def test_a_credential_key_is_never_a_change() -> None:
    assert fork_changes(
        {"name": "B", "printhost_apikey": "old", "a": "1"},
        {"name": "B", "printhost_apikey": "new", "a": "2"},
    ) == [{"key": "a", "before": "1", "after": "2"}]
