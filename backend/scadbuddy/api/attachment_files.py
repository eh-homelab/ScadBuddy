"""A `file` parameter's value that names an entity attachment (#9280).

A file parameter takes an asset id, a sample name or the template's own default
(`library/assets.py` `file_assets`). The API also takes the id of a file attached to an
entity, as ``GET /entities/{ref}/attachments`` lists it, and turns it into an asset id
before anything checks or keeps the value: the attachment's bytes are read from the
blob store, put in the asset store (`api/assets.py` `store_asset`, content-addressed)
and the value becomes that asset's id. A render key, a preset, an output and the
render worker see that asset id, not the attachment id.

An attachment id is a UUID (`entity_attachments.id`, `orders/attachments.py`
`run_attachment_id`). An asset id is 64 hex digits and a sample name ends in the
extension of a kind it accepts, so the three forms never collide.

Only ScadBuddy's own attachments are read (`entity_attachments` rows, `source`
``store``): never a print archive's Bambuddy file, and never the assistant's staging
images (``ai_attachments``). An id that no row has, or a row whose entity the
attachment routes would not read (`entities/problems.py` `readable`), gets the same
answer as an unknown upload (`AssetUnavailableError`), so the answer does not say
whether the attachment exists.

No ``from __future__ import annotations``: FastAPI reads the dependency annotations at
runtime (``api/components.py``).
"""

import asyncio
import re
from collections.abc import Mapping
from typing import Annotated

from fastapi import Depends

from scadbuddy.api.deps import AppState, StateDep
from scadbuddy.core.problems import ApiError
from scadbuddy.entities.component import ENTITIES
from scadbuddy.entities.problems import readable
from scadbuddy.library.assets import (
    MAX_ASSET_BYTES,
    AssetMeta,
    AssetRejectedError,
    AssetUnavailableError,
    sniff,
)
from scadbuddy.orders import attachments
from scadbuddy.render.schema import CustomizerSchema, Parameter, ParamValue

#: An attachment's id as the attachment routes list it: a lower-case UUID.
ATTACHMENT_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def is_attachment_id(value: object) -> bool:
    return isinstance(value, str) and ATTACHMENT_ID_RE.fullmatch(value) is not None


class AttachmentFiles:
    """Turns each `file` value that names an attachment into an asset id."""

    def __init__(self, state: AppState) -> None:
        self.state = state

    async def resolve(
        self, slug: str, schema: CustomizerSchema, params: Mapping[str, ParamValue]
    ) -> dict[str, ParamValue]:
        """``params`` with each `file` parameter's attachment id replaced by the id of an
        asset of the same bytes. Raises `AssetUnavailableError` for an attachment that
        cannot be read, and ValueError for a file the parameter does not accept: a route
        answers both with 422. A problem of the asset store (`store_asset`) is its own
        `ApiError`."""
        resolved = dict(params)
        for parameter in schema.parameters:
            value = params.get(parameter.name)
            if parameter.type == "file" and isinstance(value, str) and is_attachment_id(value):
                resolved[parameter.name] = (await self._asset(slug, parameter, value)).id
        return resolved

    async def _asset(self, slug: str, parameter: Parameter, attachment_id: str) -> AssetMeta:
        entities = self.state.components.get(ENTITIES)
        found = await asyncio.to_thread(entities.attachments.get, attachment_id)
        if found is None or not _readable(found[0].entity):
            raise AssetUnavailableError(parameter.name, attachment_id)
        attachment, key = found
        if attachment.size_bytes > MAX_ASSET_BYTES:
            raise ValueError(
                f"parameter {parameter.name!r} takes a file of at most {MAX_ASSET_BYTES}"
                f" bytes; attachment {attachment_id} is {attachment.size_bytes} bytes"
            )
        data = await attachments.read_blob(self.state.store.blobs, key)
        if data is None:
            raise AssetUnavailableError(parameter.name, attachment_id)
        try:
            kind = await asyncio.to_thread(sniff, data)
        except AssetRejectedError:
            kind = None
        if kind not in parameter.accept:
            raise ValueError(
                f"parameter {parameter.name!r} accepts {', '.join(parameter.accept)}; "
                f"attachment {attachment_id} is not one of them"
            )
        # Here, not at the top: `api/assets.py` imports `api/models.py`, which imports
        # this module.
        from scadbuddy.api.assets import store_asset

        return await store_asset(
            slug, data, attachment.filename, assets=self.state.assets, state=self.state
        )


def _readable(entity: str) -> bool:
    """Whether the attachment routes would read a file of ``entity``."""
    try:
        readable(entity)
    except ApiError:
        return False
    return True


def get_attachment_files(state: StateDep) -> AttachmentFiles:
    return AttachmentFiles(state)


AttachmentFilesDep = Annotated[AttachmentFiles, Depends(get_attachment_files)]
