"""Where a finished printer export is kept until its caller reads it (#10194).

On a remote store the file is a blob of kind ``slice`` under a key that names its
output and its sha256 (:func:`export_key`). Nothing holds it, so the content sweep
removes it once it has not been touched for the sweep's grace (`store/content.py`
`sweep_content`), and any replica reads it. On the local store it is a file under the
data volume's cache, and each new export removes the files older than
:data:`LOCAL_MAX_AGE`.

A file is read only by the output and the sha256 its operation answered.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import tempfile
import time
from collections.abc import AsyncGenerator
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel

from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope

if TYPE_CHECKING:
    from scadbuddy.core.components import Core

KIND: Literal["slice"] = "slice"
SCOPE = BlobScope(folder="work")
#: The blob's ``meta`` key that names the output the file was made for.
OUTPUT_META = "printer_export_of"
#: The name of a local file while it is written.
TEMP_PREFIX = ".export-"
#: How much of a local file one read takes.
CHUNK = 1024 * 1024
#: How long the local store keeps an export.
LOCAL_MAX_AGE = timedelta(days=1)


class PrinterExport(BaseModel):
    """A finished printer export: where to read the file and what to save it as."""

    name: str
    url: str
    size: int
    sha256: str


def export_key(output_id: str, sha256: str) -> str:
    return f"printer-export-{output_id}-{sha256}"


def export_url(output_id: str, sha256: str) -> str:
    return f"/api/v1/print/outputs/{output_id}/printer-exports/{sha256}/printer.3mf"


@dataclass(frozen=True)
class ExportFile:
    """A kept export, to stream."""

    chunks: AsyncGenerator[bytes]
    size: int


async def _chunks(path: Path) -> AsyncGenerator[bytes]:
    with await asyncio.to_thread(path.open, "rb") as file:
        while chunk := await asyncio.to_thread(file.read, CHUNK):
            yield chunk


@dataclass(frozen=True)
class ExportFiles:
    content: ContentStore | None
    #: The local store's folder.
    local: Path

    async def keep(self, output_id: str, payload: bytes) -> str:
        """Store ``payload`` for ``output_id`` and answer its sha256. Stored again, it
        is the same object, renewed against its sweep."""
        sha256 = await asyncio.to_thread(lambda: hashlib.sha256(payload).hexdigest())
        if self.content is not None:
            await self.content.put(
                KIND,
                payload,
                name="printer.3mf",
                scope=SCOPE,
                key=export_key(output_id, sha256),
                meta={OUTPUT_META: output_id},
            )
        else:
            await asyncio.to_thread(self._keep_local, output_id, sha256, payload)
        return sha256

    def _path(self, output_id: str, sha256: str) -> Path:
        return self.local / f"{output_id}-{sha256}.3mf"

    def _keep_local(self, output_id: str, sha256: str, payload: bytes) -> None:
        self.local.mkdir(parents=True, exist_ok=True)
        cutoff = time.time() - LOCAL_MAX_AGE.total_seconds()
        for old in self.local.iterdir():
            if old.name.startswith(TEMP_PREFIX):
                # Another export's file, still written.
                continue
            try:
                if old.stat().st_mtime < cutoff:
                    old.unlink()
            except FileNotFoundError:
                # Another export's prune removed it.
                continue
        fd, tmp = tempfile.mkstemp(dir=self.local, prefix=TEMP_PREFIX)
        try:
            with os.fdopen(fd, "wb") as file:
                file.write(payload)
            os.replace(tmp, self._path(output_id, sha256))
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise

    async def open(self, output_id: str, sha256: str) -> ExportFile | None:
        """The file of ``sha256`` made for ``output_id``, to stream, or None when none
        is kept. A blob is read from the store as it is sent, never whole in memory."""
        if self.content is not None:
            stat = await self.content.stat(export_key(output_id, sha256))
            if stat is None or stat.meta.get(OUTPUT_META) != output_id:
                return None
            return ExportFile(self.content.get(stat.ref), stat.ref.size)
        path = self._path(output_id, sha256)
        try:
            size = (await asyncio.to_thread(path.stat)).st_size
        except FileNotFoundError:
            return None
        return ExportFile(_chunks(path), size)

    async def read(self, output_id: str, sha256: str) -> bytes | None:
        """:meth:`open`, read whole."""
        found = await self.open(output_id, sha256)
        if found is None:
            return None
        try:
            return b"".join([chunk async for chunk in found.chunks])
        except FileNotFoundError:
            # The local file went between the stat and the read.
            return None


def export_files(core: Core) -> ExportFiles:
    """This process's export files, read from the state at each call (a test replaces
    the store on it)."""
    return ExportFiles(core.store.content, core.paths.cache / "printer-exports")
