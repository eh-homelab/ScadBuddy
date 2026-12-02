from __future__ import annotations

import pytest

from scadbuddy.bambuddy.print_groups import (
    GroupingRow,
    group_key,
    group_subjects,
    parse_group_key,
)
from scadbuddy.bambuddy.subject import PrintSubject


def row(archive_id: int, **fields: object) -> GroupingRow:
    base: dict[str, object] = {
        "subject": "output:x",
        "output_id": None,
        "slug": None,
        "library_file_id": None,
    }
    return GroupingRow(archive_id=archive_id, **{**base, **fields})  # type: ignore[arg-type]


def test_same_file_groups_by_output_and_by_library_file() -> None:
    a = row(1, output_id="o1", slug="sign")
    b = row(2, output_id="o1", slug="sign")
    c = row(3, output_id="o2", slug="sign")
    lib = row(4, library_file_id=7, subject="library:7")
    assert group_key(a, "file", {}) == group_key(b, "file", {}) == "file:output:o1"
    assert group_key(c, "file", {}) == "file:output:o2"
    assert group_key(lib, "file", {}) == "file:library:7"


def test_a_model_import_stands_alone_at_file_level() -> None:
    imported = row(9, subject="model:sign", slug="sign")
    assert group_key(imported, "file", {}) == "print:9"


def test_family_groups_every_output_of_the_lineage() -> None:
    roots = {"copy": "root", "root": "root"}
    keys = {
        group_key(row(1, output_id="o1", slug="root"), "family", roots),
        group_key(row(2, output_id="o2", slug="copy"), "family", roots),
        group_key(row(3, subject="model:copy", slug="copy"), "family", roots),
        group_key(row(4, output_id="o3", slug="alone"), "family", roots),
    }
    assert keys == {"family:root", "family:alone"}
    key = parse_group_key("family:root")
    subjects = group_subjects(
        key,
        output_ids_for={"root": ["o1"], "copy": ["o2"], "alone": ["o3"]}.__getitem__,
        roots=roots,
        slugs=["root", "copy", "alone"],
    )
    assert subjects == [
        PrintSubject.output("o2"),
        PrintSubject.model("copy"),
        PrintSubject.output("o1"),
        PrintSubject.model("root"),
    ]


def test_library_prints_group_by_file_at_family_level() -> None:
    lib = row(4, library_file_id=7, subject="library:7")
    assert group_key(lib, "family", {}) == "family:library:7"
    assert group_subjects(
        parse_group_key("family:library:7"), output_ids_for=lambda s: [], roots={}, slugs=[]
    ) == [PrintSubject.library(7)]
    assert (
        group_subjects(parse_group_key("print:5"), output_ids_for=lambda s: [], roots={}, slugs=[])
        is None
    )


@pytest.mark.parametrize(
    ("key", "kind", "by", "ident"),
    [
        ("file:output:abc", "output", "file", "abc"),
        ("file:library:12", "library", "file", "12"),
        ("print:35", "print", "file", "35"),
        ("family:root-1", "family", "family", "root-1"),
        ("family:builtin:box", "family", "family", "builtin:box"),
        ("family:library:12", "library", "family", "12"),
    ],
)
def test_parse_group_key_round_trips(key: str, kind: str, by: str, ident: str) -> None:
    parsed = parse_group_key(key)
    assert (parsed.kind, parsed.by, parsed.id) == (kind, by, ident)


@pytest.mark.parametrize(
    "key", ["", "file:", "family:", "file:model:x", "print:abc", "file:library:x"]
)
def test_parse_group_key_rejects_others(key: str) -> None:
    with pytest.raises(ValueError):
        parse_group_key(key)
