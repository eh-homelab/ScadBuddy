"""The event kinds that the print library, uploads and the model repositories' pushes publish
(#11618; `migrations/*_file_events.sql`). Payloads are ids, kinds and statuses, never a file's
name: a flow reads the rest with its tools."""

from __future__ import annotations

from typing import Literal

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Files and links"

COPY_STATUSES = frozenset({"running", "done", "failed"})


class LibraryFileFacts(RowFacts):
    library_file_id: int
    library_folder_id: int | None = None


class LibraryFolderFacts(RowFacts):
    library_folder_id: int
    parent_id: int | None = None


class LibraryFileLinkFacts(RowFacts):
    library_file_id: int
    #: `model:<slug>`, `library:<file id>` or `archive:<archive id>`.
    target: str
    relation: str


class LibraryCopyFacts(RowFacts):
    library_copy_id: str
    direction: str
    status: Literal["running", "done", "failed"] | None = None


class AssetFacts(RowFacts):
    #: The sha256 of its bytes.
    asset_id: str
    asset_kind: Literal["svg", "png", "stl", "3mf", "obj"]


class GitPushFacts(RowFacts):
    #: The repository that is pushed: ScadBuddy keeps the last push of each.
    git_push_id: str


class ModelPartRuleFacts(RowFacts):
    model_part_rule_id: str
    slug: str


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "library_file.changed",
        "When a library file changes",
        LibraryFileFacts,
        area=_AREA,
        about="A file was added to ScadBuddy's print library, renamed, moved, put in the trash or"
        " taken out of it. A copy that a print run made for itself raises none.",
        actions=("created", "updated", "deleted", "restored"),
    ),
    row_event(
        "library_folder.changed",
        "When a library folder changes",
        LibraryFolderFacts,
        area=_AREA,
        about="A folder of the print library was made, renamed, moved or deleted.",
    ),
    row_event(
        "library_file.linked",
        "When a library file is linked",
        LibraryFileLinkFacts,
        area=_AREA,
        about="A library file was linked to a model, another file or a print, or the link was"
        " edited or removed.",
    ),
    row_event(
        "library_copy.changed",
        "When a library copy starts or ends",
        LibraryCopyFacts,
        area=_AREA,
        about="A copy of files between ScadBuddy's library and Bambuddy's started, finished or"
        " failed.",
        actions=("created", "updated"),
        matchable={"status": COPY_STATUSES},
    ),
    row_event(
        "asset.changed",
        "When an upload changes",
        AssetFacts,
        area=_AREA,
        about="A picture or a mesh was uploaded for a model's settings, or an unused one was"
        " cleared away.",
        matchable={"asset_kind": frozenset({"svg", "png", "stl", "3mf", "obj"})},
    ),
    row_event(
        "git_push.changed",
        "When a backup push lands or fails",
        GitPushFacts,
        area=_AREA,
        about="ScadBuddy pushed a repository of its own to its remote, or the push began or"
        " stopped failing: `changed` names `pushed_commit` or `error`.",
        actions=("created", "updated"),
    ),
    row_event(
        "model_part_rule.changed",
        "When a model's parts list changes",
        ModelPartRuleFacts,
        area="Models and renders",
        about="The stock parts that a model needs, such as screws or magnets, changed.",
        subjects={"template": "slug"},
    ),
]
