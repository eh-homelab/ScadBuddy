"""`GET /api/v1/codes/{code}` (#6955): what a typed code (`L-12`, `S-142`, `T-4`, `I-9`, `K-3`,
`U-2`) names. A label's QR opens `/x/<code>`, which asks this. Any other text names the one thing
whose property value equals it (#8470, `codes/resolve.py` `resolve_value`)."""

from __future__ import annotations

import asyncio
import re
from typing import Annotated

from fastapi import APIRouter, status

from scadbuddy.api.components import component_dep
from scadbuddy.codes.parse import parse_code
from scadbuddy.codes.resolve import Resolved, resolve, resolve_value
from scadbuddy.core.problems import ApiError
from scadbuddy.rows.component import ROWS, Rows

router = APIRouter(prefix="/codes", tags=["codes"])

RowsDep = Annotated[Rows, component_dep(ROWS)]


#: A text with a typed code's shape that names no row is never compared with a property value
#: (#8372 D11; Go's `codes/resolve.go` `typedShape`).
_TYPED_SHAPE = re.compile(r"^\s*[a-z]-?[0-9]+\s*$", re.IGNORECASE)


def _resolve(rows: Rows, text: str) -> Resolved | None:
    code = parse_code(text)
    if code is None and (_TYPED_SHAPE.match(text) or text.strip().lower().startswith("scadbuddy:")):
        return None
    rows.pool.open(wait=False)
    with rows.pool.connection() as conn:
        return resolve_value(conn, text) if code is None else resolve(conn, code)


@router.get(
    "/{code}",
    response_model=Resolved,
    summary="Resolve a typed code",
    description=(
        "`L-<n>` is a location, `S-<n>` a spool, `T-<n>` a spool type (`kind` "
        "`spool_type`), `I-<n>` an item, `K-<n>` an item kind (`kind` "
        "`item_kind`, `id` the kind's text id) and `U-<n>` an inventory unit (`kind` "
        "`unit`; a spool's unit answers its spool's `S-<n>`, and its `U-<n>` names "
        "nothing; archived once it is retired, scrapped, sold or ended), in any case, "
        "with or without the dash. "
        "An archived thing still resolves, with `archived` set. Any other text of at least "
        "4 characters names the one spool, spool type, location, item or item kind whose "
        "property value (a text, or one text of a list) equals it in any case; 8 to 14 "
        "digits compare as a GTIN-14. A live match wins over archived ones. 404 with `code` "
        "`code_unknown` for a typed code with an unknown prefix or no row, and for a text "
        "that no thing, or more than one, has as a property value."
    ),
)
async def get_code(rows: RowsDep, code: str) -> Resolved:
    found = await asyncio.to_thread(_resolve, rows, code)
    if found is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, f"no thing has the code {code!r}", code="code_unknown"
        )
    return found
