"""The plate document of an output or a library file, kept in the blob store (#6275).

A document is made from the 3MF it describes and kept under :func:`document_key`, the
3MF's sha256, so the same file has one document and a changed file a new one. Its
meshes are blobs of their own (`render/plate_document.py`). Nothing holds either in
`blob_refs`: both are kinds the sweep collects (`store/content_models.py`
`SWEPT_KINDS`) once no read touched them within the grace, and the next read makes them
again. Go core's area ``plate-documents`` (`tools/go/core/internal/platedocs`) serves
the document, touches it and its meshes at each read, and runs
:data:`PLATE_DOCUMENT_ACTIVITY` on the ``library`` queue when one is not there, so an
output saved before documents existed gets its document on its first read.

Every failure of the activity is a non-retryable `ApplicationError` whose ``type`` is
one of :data:`OUTPUT_NOT_FOUND`, :data:`OUTPUT_HAS_NO_MODEL`, :data:`FILE_NOT_FOUND`,
:data:`UNREADABLE_3MF` or :data:`STORE_NOT_CONFIGURED`.
"""

from __future__ import annotations

import asyncio
import json
import tempfile
import zipfile
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import aclosing, asynccontextmanager
from pathlib import Path
from typing import Any, Final

from pydantic import BaseModel, model_validator
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.library.outputs import OutputNotFoundError, OutputStore
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.render.objects3mf import UnreadableObjectsError
from scadbuddy.render.plate_document import DOCUMENT_KIND, MESH_KIND, read_document
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope

PLATE_DOCUMENT_ACTIVITY: Final = "plate_document_make"
#: The version of what :func:`read_document` makes from a file. Raise it when a change
#: makes a kept document wrong: the key changes, so every file gets a new one. Go core's
#: `platedocs.DocumentKeyPrefix` names the same version.
DOCUMENT_VERSION: Final = 1

OUTPUT_NOT_FOUND: Final = "output_not_found"
OUTPUT_HAS_NO_MODEL: Final = "output_has_no_model"
FILE_NOT_FOUND: Final = "library_file_not_found"
UNREADABLE_3MF: Final = "unreadable_3mf"
#: The outputs have no blob store to keep a document in.
STORE_NOT_CONFIGURED: Final = "store_not_configured"


def document_key(sha256: str) -> str:
    """The key of the document of the 3MF whose sha256 is ``sha256``."""
    return f"{DOCUMENT_KIND}-v{DOCUMENT_VERSION}-{sha256}"


class MakeInput(BaseModel):
    """Exactly one source: an output's model, or a native library file."""

    output_id: str | None = None
    library_file_id: int | None = None

    @model_validator(mode="after")
    def _one_source(self) -> MakeInput:
        if (self.output_id is None) == (self.library_file_id is None):
            raise ValueError("give exactly one of output_id and library_file_id")
        return self


class MakeOutput(BaseModel):
    #: The document's blob key (:func:`document_key`).
    key: str


def _refused(type_: str, message: str) -> ApplicationError:
    return ApplicationError(message, type=type_, non_retryable=True)


async def _whole(content: ContentStore, key: str) -> bool:
    """Whether the document ``key`` and every mesh it names are in the store."""
    stat = await content.stat(key)
    if stat is None:
        return False
    parts = json.loads(await content.read(stat.ref))["parts"].values()
    for name in {part["mesh"]["name"] for part in parts}:
        if await content.stat(name) is None:
            return False
    return True


async def keep_document(content: ContentStore, sha256: str, source: Path) -> str:
    """The key of the document of ``source``, a 3MF whose sha256 is ``sha256``: made and
    kept in ``content`` first unless it and its meshes are there. `UnreadableObjectsError`
    for a file whose objects cannot be read."""
    key = document_key(sha256)
    if await _whole(content, key):
        return key

    def read() -> Any:
        with source.open("rb") as file:
            return read_document(file)

    try:
        made = await asyncio.to_thread(read)
    except zipfile.BadZipFile as error:
        raise UnreadableObjectsError("the file is not a 3MF package") from error
    # The meshes first: a document is kept only once everything it names is.
    for name, data in made.meshes.items():
        await content.put(MESH_KIND, data, name=name, scope=BlobScope())
    body = made.document.model_dump_json().encode()
    await content.put(DOCUMENT_KIND, body, name=key, scope=BlobScope(), key=key)
    return key


@asynccontextmanager
async def _spooled(content: ContentStore, key: str) -> AsyncIterator[Path | None]:
    """Blob ``key`` in a temporary file of ``content``'s spool; None when it is gone."""
    stat = await content.stat(key)
    if stat is None:
        yield None
        return
    content.spool.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=content.spool, suffix=".3mf")
    path = Path(name)
    try:
        with open(descriptor, "wb") as handle:
            async with aclosing(content.get(stat.ref)) as chunks:
                async for chunk in chunks:
                    await asyncio.to_thread(handle.write, chunk)
        yield path
    finally:
        path.unlink(missing_ok=True)


async def make_document(
    body: MakeInput,
    outputs: OutputStore,
    native: Callable[[], Awaitable[NativeLibrary | None]],
) -> MakeOutput:
    """The document of the output or library file ``body`` names, kept first when it
    is not there (:func:`keep_document`)."""
    try:
        if body.output_id is not None:
            async with outputs.read_role(body.output_id, "model") as read:
                if read.path is None or read.sha256 is None:
                    try:
                        await asyncio.to_thread(outputs.get, body.output_id)
                    except OutputNotFoundError:
                        raise _refused(
                            OUTPUT_NOT_FOUND, f"no output with id {body.output_id!r}"
                        ) from None
                    raise _refused(OUTPUT_HAS_NO_MODEL, "the output has no model file")
                content = outputs.bytes.content if outputs.bytes is not None else None
                if content is None:
                    raise _refused(STORE_NOT_CONFIGURED, "the outputs have no blob store")
                return MakeOutput(key=await keep_document(content, read.sha256, read.path))
        file_id = body.library_file_id
        assert file_id is not None
        library = await native()
        found = (
            await asyncio.to_thread(library.rows.file, file_id)
            if library is not None and is_native_id(file_id)
            else None
        )
        if library is None or found is None:
            raise _refused(FILE_NOT_FOUND, f"no library file with id {file_id}")
        async with _spooled(library.content, found.blob_key) as path:
            if path is None:
                raise _refused(FILE_NOT_FOUND, f"library file {file_id} has no bytes")
            return MakeOutput(key=await keep_document(library.content, found.sha256, path))
    except UnreadableObjectsError as error:
        raise _refused(UNREADABLE_3MF, str(error)) from error


def plate_document_activity(
    outputs: Callable[[], OutputStore],
    native: Callable[[], Awaitable[NativeLibrary | None]],
) -> Callable[..., Any]:
    """``plate_document_make`` for the ``library`` worker (`main._library_activities`)."""

    @activity.defn(name=PLATE_DOCUMENT_ACTIVITY)
    async def plate_document_make(body: MakeInput) -> MakeOutput:
        return await make_document(body, outputs(), native)

    return plate_document_make
