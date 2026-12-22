"""What the intake worker's invoice read shares with core (#8774): the activity's name,
its input and result, its failure types, and the body of core's
``POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read``.
`test-fixtures/inventory/invoice-text-wire.json` holds a body of each, which the Python
and the Go tests load. It imports no database or app code."""

from __future__ import annotations

from typing import Final

from pydantic import BaseModel, ConfigDict, Field

from scadbuddy.intake_worker.pdf_text import MAX_PDF_PAGES, PDF_REFUSALS
from scadbuddy.intake_worker.wire import SHA256_PATTERN

#: Runs on the intake worker's queue (`wire.DEFAULT_CHECK_QUEUE`).
INVOICE_TEXT_ACTIVITY: Final = "invoice_text_read"
#: Core's CRUD area of the read. Not in `wire.INTAKE_AREAS`: the worker starts against a
#: core that lacks it, and its read is then ``invoice_files_unserved``.
INVOICE_FILES_AREA: Final = "invoice-files"
UUID_PATTERN: Final = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
#: The ``type`` of each `ApplicationError` the activity raises, all non-retryable: the
#: child's refusals of the file (`pdf_text.PDF_REFUSALS`), then the read's.
INVOICE_TEXT_FAILURES: Final[tuple[str, ...]] = (
    *PDF_REFUSALS,
    "file_changed",
    "store_not_s3",
    "invoice_files_unserved",
)


class InvoiceTextAsk(BaseModel):
    """The activity's input: the invoice, and the SHA-256 (hex) of the file to read."""

    model_config = ConfigDict(extra="forbid")

    #: A lowercase UUID: it is a part of the read's path.
    invoice_id: str = Field(pattern=UUID_PATTERN)
    sha256: str = Field(pattern=SHA256_PATTERN)


class InvoiceFileRead(BaseModel):
    """Core's answer to the read: a presigned GET of the invoice's blob (the file itself, or a
    piece that holds it at ``entry``). The URL's query carries its signature: never log it."""

    model_config = ConfigDict(extra="forbid")

    url: str
    size: int = Field(ge=1)
    sha256: str = Field(pattern=SHA256_PATTERN)
    media_type: str
    #: The zip entry that holds the file when the blob is a piece (the API keeps an invoice's
    #: file so, `orders/attachments.py` `keep_file`); None when the blob is the file itself.
    #: The URL, size and SHA-256 are the blob's either way.
    entry: str | None = Field(default=None, min_length=1, max_length=255)


class InvoiceText(BaseModel):
    """The activity's result: each page's text, in page order."""

    model_config = ConfigDict(extra="forbid")

    pages: list[str] = Field(min_length=1, max_length=MAX_PDF_PAGES)
