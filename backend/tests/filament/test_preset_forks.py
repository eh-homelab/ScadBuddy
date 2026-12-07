from __future__ import annotations

from scadbuddy.filament.preset_forks import (
    ForkPin,
    conflicts,
    flat,
    fork_changes,
    fork_file,
    merge,
    nested,
    own_of,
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


def test_a_dotted_credential_key_never_merges() -> None:
    base = {"name": "B", "process_overrides": {"wall_loops": "2"}}
    own = {"name": "F", "process_overrides.printhost_user": "u"}
    assert merge(base, own) == {"name": "F", "process_overrides": {"wall_loops": "2"}}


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


def test_flat_and_nested_round_trip() -> None:
    doc = {"name": "F", "process_overrides": {"outer_wall_speed": "200", "wall_loops": ["2"]}}
    assert flat(doc) == {
        "name": "F",
        "process_overrides.outer_wall_speed": "200",
        "process_overrides.wall_loops": ["2"],
    }
    assert nested(flat(doc)) == doc
    assert nested(flat({"name": "F", "process_overrides": {}})) == {"name": "F"}


def test_a_fork_owns_one_process_value() -> None:
    base = {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}}
    own = {"name": "F", "process_overrides.outer_wall_speed": "150"}
    merged = merge(base, own)
    assert merged == {
        "name": "F",
        "process_overrides": {"outer_wall_speed": "150", "bridge_flow": "1"},
    }
    assert own_of(merged, ["name", "process_overrides.outer_wall_speed"]) == {
        "name": "F",
        "process_overrides": {"outer_wall_speed": "150"},
    }


def test_a_base_change_of_another_process_value_is_no_conflict() -> None:
    changes = fork_changes(
        {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}},
        {"name": "B", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "0.9"}},
    )
    assert changes == [{"key": "process_overrides.bridge_flow", "before": "1", "after": "0.9"}]
    assert conflicts(changes, ["name", "process_overrides.outer_wall_speed"]) == []


def test_a_base_change_of_an_owned_process_value_is_a_conflict() -> None:
    changes = fork_changes(
        {"name": "B", "process_overrides": {"outer_wall_speed": "200"}},
        {"name": "B", "process_overrides": {"outer_wall_speed": "180"}},
    )
    assert conflicts(changes, ["name", "process_overrides.outer_wall_speed"]) == [
        "process_overrides.outer_wall_speed"
    ]


def test_a_pull_and_a_rebase_keep_each_process_value_apart() -> None:
    now = {"name": "B", "process_overrides": {"outer_wall_speed": "180", "bridge_flow": "1"}}
    own = {"name": "F", "process_overrides": {"outer_wall_speed": "150", "wall_loops": "3"}}
    assert pulled(now, own, ["process_overrides.outer_wall_speed"]) == (
        {
            "name": "F",
            "process_overrides": {"outer_wall_speed": "180", "bridge_flow": "1", "wall_loops": "3"},
        },
        ("name", "process_overrides.wall_loops"),
    )
    assert rebased_own(
        {"name": "P", "process_overrides": {"outer_wall_speed": "180", "wall_loops": "3"}}, now
    ) == {"name": "P", "process_overrides": {"wall_loops": "3"}}
