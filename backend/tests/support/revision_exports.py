"""An exported old revision, made while the app runs."""

from __future__ import annotations

from contextlib import suppress
from pathlib import Path

from scadbuddy.core.paths import DataPaths

_TRIES = 10


def put_revision_export(paths: DataPaths, slug: str) -> Path:
    """An empty export of ``slug``'s revision ``000…``. The running app prunes the exports
    (`prune_revision_exports`) and removes a slug's folder that is empty, which can fall
    between the making of the folder and of the export in it: the make is then tried again."""
    export = paths.model_revision_dir(slug, "0" * 40)
    for _ in range(_TRIES - 1):
        with suppress(FileNotFoundError):
            export.mkdir(parents=True)
            return export
    export.mkdir(parents=True)
    return export
