"""Group keys for the history page's stacks: which prints are copies of one another.

At file level, the prints of one output, or of one library file, are a group, and any
other print (an import onto a model) stands alone. At family level, every print of a
template and of the templates that hang from it through ``upstream`` is one group
(`scadbuddy.library.families`), and a library file's prints stay grouped by that file.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Literal

from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.library.families import family_members

GroupBy = Literal["file", "family"]


@dataclass(frozen=True)
class GroupingRow:
    """One linked archive, with what it is a print of."""

    archive_id: int
    subject: str
    output_id: str | None
    #: The output's template, or an imported print's model.
    slug: str | None
    library_file_id: int | None


@dataclass(frozen=True)
class GroupKey:
    kind: Literal["output", "library", "family", "print"]
    by: GroupBy
    id: str


def group_key(row: GroupingRow, by: GroupBy, roots: Mapping[str, str]) -> str:
    if by == "family":
        if row.slug is not None:
            return f"family:{roots.get(row.slug, row.slug)}"
        if row.library_file_id is not None:
            return f"family:library:{row.library_file_id}"
    elif row.output_id is not None:
        return f"file:output:{row.output_id}"
    elif row.library_file_id is not None:
        return f"file:library:{row.library_file_id}"
    return f"print:{row.archive_id}"


def parse_group_key(key: str) -> GroupKey:
    """The group a key names; ``ValueError`` for anything else."""
    head, _, rest = key.partition(":")
    if head == "print" and rest.isdecimal():
        return GroupKey("print", "file", rest)
    if head == "file":
        kind, _, ident = rest.partition(":")
        if kind == "output" and ident:
            return GroupKey("output", "file", ident)
        if kind == "library" and ident.isdecimal():
            return GroupKey("library", "file", ident)
    elif head == "family" and rest:
        if rest.startswith("library:"):
            ident = rest.removeprefix("library:")
            if ident.isdecimal():
                return GroupKey("library", "family", ident)
        else:
            return GroupKey("family", "family", rest)
    raise ValueError(f"{key!r} is not a group key")


def group_subjects(
    key: GroupKey,
    *,
    output_ids_for: Callable[[str], list[str]],
    roots: Mapping[str, str],
    slugs: Iterable[str],
) -> list[PrintSubject] | None:
    """The subjects whose prints a group holds; ``None`` for a ``print:`` key, which the
    caller narrows by archive."""
    if key.kind == "print":
        return None
    if key.kind == "output":
        return [PrintSubject.output(key.id)]
    if key.kind == "library":
        return [PrintSubject(kind="library", id=key.id)]
    subjects: list[PrintSubject] = []
    for slug in sorted(family_members(key.id, roots, slugs)):
        subjects.extend(PrintSubject.output(output_id) for output_id in output_ids_for(slug))
        subjects.append(PrintSubject.model(slug))
    return subjects
