"""`family_roots` and `family_members`: a template's family is the chain of `upstream`
links it hangs from, ended at the root."""

from __future__ import annotations

from scadbuddy.library.families import family_members, family_roots


def test_a_template_with_no_upstream_is_its_own_root() -> None:
    roots = family_roots({})
    assert roots == {}
    assert roots.get("solo", "solo") == "solo"


def test_copies_of_copies_share_the_root() -> None:
    assert family_roots({"c": "b", "b": "a"}) == {"a": "a", "b": "a", "c": "a"}


def test_a_deleted_upstream_still_roots_its_copies() -> None:
    roots = family_roots({"b": "gone", "c": "gone"})
    assert roots["b"] == "gone"
    assert roots["c"] == "gone"
    assert roots["gone"] == "gone"


def test_a_cycle_ends_at_its_smallest_id() -> None:
    assert family_roots({"a": "b", "b": "a"}) == {"a": "a", "b": "a"}


def test_a_cycle_with_a_tail_groups_the_tail_with_the_cycle() -> None:
    roots = family_roots({"z": "c", "c": "b", "b": "a", "a": "c"})
    assert set(roots.values()) == {"a"}


def test_a_self_upstream_is_its_own_root() -> None:
    assert family_roots({"a": "a"}) == {"a": "a"}


def test_a_builtin_upstream_is_a_root() -> None:
    roots = family_roots({"mine": "builtin:box"})
    assert roots["mine"] == "builtin:box"
    assert roots["builtin:box"] == "builtin:box"


def test_family_members_are_the_slugs_that_share_the_root() -> None:
    roots = family_roots({"b": "a", "c": "b", "x": "y"})
    assert family_members("a", roots, ["a", "b", "c", "x", "y", "solo"]) == {"a", "b", "c"}
    assert family_members("solo", roots, ["solo", "a"]) == {"solo"}
