"""The store's value types (spec 2026-09-27 §6.2). `Scope` is `BlobScope` here:
`bambuddy.errors.Scope` already names Bambuddy's API-key scopes."""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Any, BinaryIO, Literal

from pydantic import BaseModel

BlobKind = Literal[
    "piece",
    "snapshot",
    "asset",
    "font",
    "slice",
    "library",
    "workspace",
    "media",
    "output",
    "tag_dump",
    "scan_image",
    # #8684: one deployed build's hashed frontend assets (`store/frontend_assets.py`).
    "frontend",
    #: fleetd's session files (#8612): a transcript chunk and a whole file, which core stores
    #: at readable keys, one prefix per session (`fleet/sessions/<session>/…`), never
    #: content keys, and which no sweep collects (`tools/go/core/internal/fleet/files.go`).
    "fleet_transcript",
    "fleet_file",
    #: A part of a fleet machine's recorded shell (#11495), which core stores at
    #: `fleet/shells/<shell>/…` (`tools/go/core/internal/fleet/shell_record.go`), as those.
    "fleet_shell",
    "webhook",
    #: A mesh repair's repaired file (#10217, `workflows/mesh_repair.py` `REPAIRED_KIND`).
    "repaired",
    #: A file laid out for a printer, which the print workers keep for each other (#10278,
    #: `bambuddy/shared_layouts.py`), written by core (`tools/go/core/internal/blobstore`
    #: `LayoutKind`).
    "layout",
    #: A printer's camera still (#9925), a JPEG core keeps from the recorders' `camera_still`
    #: (`tools/go/core/internal/printrecordings` `still.go`).
    "camera_still",
    #: A plate document and a part's mesh in one (#6275, `render/plate_document.py`):
    #: a cache of a 3MF, which a read makes again when the sweep took it.
    "plate_document",
    "plate_mesh",
]
#: What a put stores: bytes, or a seekable file read from its start, which is hashed and
#: uploaded a chunk at a time rather than held whole (#503).
BlobData = bytes | BinaryIO
_CHUNK = 1 << 20


def content_index_key(kind: BlobKind, sha256: str) -> str:
    """The content-addressed index key of ``kind``'s object of ``sha256``: the key
    `ContentStore.put` gives a put that names none."""
    return f"{kind}-{sha256}"


def blob_digest(data: BlobData) -> tuple[str, int]:
    """``data``'s sha256 and size, a file read a chunk at a time and left at its start.
    Blocking: call it from a thread."""
    if isinstance(data, bytes):
        return hashlib.sha256(data).hexdigest(), len(data)
    data.seek(0)
    digest, size = hashlib.sha256(), 0
    while chunk := data.read(_CHUNK):
        digest.update(chunk)
        size += len(chunk)
    data.seek(0)
    return digest.hexdigest(), size


#: Kinds whose life the sweep decides: pieces, slices, the agent's sealed workspace
#: files (#4789, held `(ai_session_file, <workspace>/<path>)`), listing media and
#: snapshots (a cache of git, held only by a published storefront listing, #5282), a
#: saved output's bytes (#7256, held `(output, <output_id>)`) and a Bambu tag's raw dump
#: (#7958, a service's upload through core's area `blobs`, `tools/go/core/internal/blobstore`)
#: and a code scan's photo (#8155, held `(code_scan, <scan id>)` by core's
#: `tools/go/core/internal/scan` until the scan is deleted; a paired device's upload of
#: either kind is held `(device_call, <call id>)` by `tools/go/core/internal/devices`, #8244,
#: until the call's retention deletes the call, #8251)
#: and a printer's camera still (#9925, held `(camera_still, <camera_stills id>)` by core's
#: `tools/go/core/internal/printrecordings` until its row is pruned)
#: and a payment webhook delivery's sealed body and headers (#8675, held
#: `(payment_webhook_delivery, <delivery id>)` until the retention prune deletes its row)
#: by `blob_refs` and grace. A plate document and its meshes (#6275) are held by nothing:
#: Go core's `platedocs` touches them at each read, and a read makes them again once the
#: sweep took them (`library/plate_documents.py`). A print worker's layout (#10278) is held
#: by nothing: its row goes once no worker read it for the grace
#: (`tools/go/core/internal/blobstore` `readLayout` marks a read).
#: Assets have `AssetStore.sweep`; fonts and library files are skipped here:
#: `print_library/sweep.py` `sweep_library` purges their trash and collects the blobs no
#: row names.
SWEPT_KINDS: tuple[BlobKind, ...] = (
    "piece",
    "snapshot",
    "slice",
    "workspace",
    "media",
    "output",
    "tag_dump",
    "scan_image",
    "webhook",
    "repaired",
    "layout",
    "camera_still",
    "plate_document",
    "plate_mesh",
)


class BlobScope(BaseModel):
    #: None for what belongs to no template (fonts).
    slug: str | None = None
    #: The template's display name, which names its Bambuddy folder.
    title: str | None = None
    folder: Literal["work", "output"] = "work"
    #: With `folder="output"`: the project whose folder receives the file (#317).
    project_id: int | None = None


class BlobRef(BaseModel):
    sha256: str
    kind: BlobKind
    backend: str
    backend_id: str
    size: int


class BlobStat(BaseModel):
    key: str
    ref: BlobRef
    slug: str | None
    meta: dict[str, Any]
    touched_at: datetime


class StoreUsage(BaseModel):
    """What the store holds against its caps; Settings shows it (spec §10)."""

    backend: str
    count: int
    bytes: int
    max_count: int
    max_total_bytes: int
    #: Bytes per kind.
    by_kind: dict[str, int]


class StoreFullError(Exception):
    """A put would take the store past SCADBUDDY_STORE_MAX_TOTAL_BYTES / _MAX_COUNT.

    The caps are checked, not reserved: they are soft by one blob per concurrent put."""


class BlobCorruptError(Exception):
    """The backend returned bytes whose sha256 is not the one recorded."""


class BlobMissingError(KeyError):
    """The backend no longer has the object (deleted behind ScadBuddy's back)."""


class RefusedDeleteError(RuntimeError):
    """A delete aimed at a file outside a ScadBuddy `Work/` folder (spec §6.3). Raised
    by the Bambuddy backend (Task 4); here so `sweep_content` can catch it per key."""


class ReuseLostError(LookupError):
    """A put meant to reuse an existing object, but by the time its row was written no
    row named that object any more: a concurrent put or delete freed it (and may be
    removing it). The caller uploads its own copy."""
