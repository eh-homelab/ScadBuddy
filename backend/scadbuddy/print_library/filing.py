"""Filing a saved output into the native library (plan 2026-10-17-native-print-library,
Task 8, Ruling 8): its ``model.3mf`` goes under a top-level folder named for the
template, tagged with the output so a delete can find the copies nobody moved."""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import status
from psycopg.errors import ForeignKeyViolation

from scadbuddy.core.problems import ApiError
from scadbuddy.library.outputs import OutputMeta, OutputStore, download_filename
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.print_library.store import FolderGoneError, NativeFile
from scadbuddy.store.bambuddy import folder_name


async def file_output(
    native: NativeLibrary, meta: OutputMeta, model_3mf: Path, title: str
) -> NativeFile:
    """The output's copy in the library. Filing makes at most one copy per output
    (#8896): any row that names it, by its ``output_id``, is the answer and nothing is
    uploaded. That is the copy filed here, one the user moved (``filed`` cleared) or put
    in a chosen folder (`put_in_folder`, #4507), or one in the trash (#4120); a moved
    copy stays where the user put it. So the row answered may be moved or trashed, not
    ``filed``: a caller must not assume it is in the template folder or live. A copy is
    filed only when no row names the output, as after its last
    copy is purged from the trash. So an activity retry or a re-save of the output (a
    quote's ``output_id``, #5390) files nothing twice. The upload holds no lock and no
    row connection; the check, the folder and the insert are one short transaction
    (`NativeLibraryStore.file_for_output`), and an attempt that overlapped one that filed
    first releases its own upload."""
    # Lock-free, so it only saves an upload in the common case; `file_for_output`'s
    # locked check is the one that counts.
    existing = await asyncio.to_thread(native.rows.rows_for_output, meta.id)
    if existing:
        return existing[0]
    data = await asyncio.to_thread(model_3mf.open, "rb")
    try:
        row = await native.stage(download_filename(meta), data, None, output_id=meta.id, filed=True)
    finally:
        data.close()
    try:
        filed, inserted = await asyncio.to_thread(
            native.rows.file_for_output, row, folder_name(title)
        )
    except BaseException:
        await native.content.delete(row.blob_key)
        raise
    if not inserted:
        await native.content.delete(row.blob_key)
    return filed


async def put_in_folder(
    native: NativeLibrary, meta: OutputMeta, model_3mf: Path, folder_id: int, stem: str
) -> tuple[NativeFile, bool]:
    """The output's copy in ``folder_id``, a folder chosen at Generate (#4507), and whether
    this call put it there. Not ``filed``: as a file in a Bambuddy folder does, it outlives
    the output. The bytes are staged with no lock held; the check and the insert are one
    transaction under the output's lock (`NativeLibraryStore.put_for_output`), and a call
    that finds a copy already there releases its own upload. A folder deleted meanwhile is
    the 404."""
    # Lock-free, so it only saves an upload in the common case; `put_for_output`'s locked
    # check is the one that counts.
    there = await asyncio.to_thread(native.rows.live_copy_in_folder, meta.id, folder_id)
    if there is not None:
        return there, False
    data = await asyncio.to_thread(model_3mf.open, "rb")
    try:
        row = await native.stage(f"{stem}.3mf", data, folder_id, output_id=meta.id)
    finally:
        data.close()
    try:
        placed, inserted = await asyncio.to_thread(native.rows.put_for_output, row, folder_id, stem)
    except (FolderGoneError, ForeignKeyViolation):
        await native.content.delete(row.blob_key)
        await native.folder(folder_id)  # the 404 naming it
        raise
    except BaseException:
        await native.content.delete(row.blob_key)
        raise
    if not inserted:
        await native.content.delete(row.blob_key)
    return placed, inserted


async def put_saved_in_folder(
    native: NativeLibrary, outputs: OutputStore, meta: OutputMeta, folder_id: int, stem: str
) -> tuple[NativeFile, bool]:
    """`put_in_folder` of the output's 3MF: its model blob through a temporary file
    (#7256, #7257). 404 when it has none. A copy already in the folder answers
    with no download of the 3MF."""
    there = await asyncio.to_thread(native.rows.live_copy_in_folder, meta.id, folder_id)
    if there is not None:
        return there, False
    async with outputs.local_role(meta.id, "model") as model_3mf:
        if model_3mf is None:
            raise _no_3mf(meta)
        return await put_in_folder(native, meta, model_3mf, folder_id, stem)


def _no_3mf(meta: OutputMeta) -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, f"output {meta.id!r} has no 3MF")


async def trash_filed(native: NativeLibrary, output_id: str) -> list[int]:
    """Trash the output's copies still ``filed`` (a move clears it); their ids."""
    filed = await asyncio.to_thread(native.rows.filed_for_output, output_id)
    trashed = await native.trash([f.id for f in filed])
    return [f.id for f in trashed]
