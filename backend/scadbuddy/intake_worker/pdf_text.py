"""The text layer of an invoice PDF (#8774), read by PDFium (pypdfium2). It runs only in the
intake sandbox's confined child (`child.py` with kind ``pdf_text``), never in a process that
holds a database secret (#5295, #5296).

`extract` checks the magic ``%PDF-`` first, refuses an encrypted file, more than
`MAX_PDF_PAGES` pages and more than `MAX_TEXT_BYTES` of UTF-8 text, and answers each page's
text (`normalise`). A file with no text on any page (a scan) is refused as ``no_text``.
Each refusal is `Refused` with a code of `PDF_REFUSALS`. It imports ``pypdfium2`` inside
`extract`, so the child loads PDFium under its address-space cap.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Final, Literal, get_args

PdfRefusal = Literal[
    "not_a_pdf", "encrypted", "no_text", "too_many_pages", "too_much_text", "unreadable"
]
#: The codes a refused PDF carries: `InvoiceText`'s failure types for the file itself.
PDF_REFUSALS: Final[tuple[PdfRefusal, ...]] = get_args(PdfRefusal)
#: The most pages an invoice may have.
MAX_PDF_PAGES: Final = 50
#: The most text, in UTF-8 bytes, of all pages together.
MAX_TEXT_BYTES: Final = 512 * 1024
MAGIC: Final = b"%PDF-"
#: C0 control characters but tab and newline, and DEL. JSON escapes each as ``\\u00XX``, so
#: without them a page's verdict is at most twice its text (`runner.MAX_TEXT_VERDICT_BYTES`).
_CONTROL: Final = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


class Refused(Exception):  # noqa: N818  (a verdict on the file, not an error)
    def __init__(self, reason: PdfRefusal) -> None:
        super().__init__(reason)
        self.reason: PdfRefusal = reason


def normalise(text: str) -> str:
    """A page's text: ``\\r\\n`` and ``\\r`` made ``\\n``, other control characters but tab
    dropped, the ends stripped."""
    return _CONTROL.sub("", text.replace("\r\n", "\n").replace("\r", "\n")).strip()


def extract(path: Path) -> list[str]:
    """Each page's text (`normalise`), or `Refused`."""
    with path.open("rb") as file:
        if file.read(len(MAGIC)) != MAGIC:
            raise Refused("not_a_pdf")
    import pypdfium2
    import pypdfium2.raw as pdfium_c

    try:
        document = pypdfium2.PdfDocument(path)
    except pypdfium2.PdfiumError as error:
        if error.err_code == pdfium_c.FPDF_ERR_PASSWORD:
            raise Refused("encrypted") from None
        raise Refused("unreadable") from None
    try:
        if len(document) > MAX_PDF_PAGES:
            raise Refused("too_many_pages")
        pages: list[str] = []
        taken = 0
        for index in range(len(document)):
            try:
                page = document[index]
                textpage = page.get_textpage()
                raw = textpage.get_text_bounded()
            except pypdfium2.PdfiumError:
                raise Refused("unreadable") from None
            text = normalise(raw)
            taken += len(text.encode("utf-8"))
            if taken > MAX_TEXT_BYTES:
                raise Refused("too_much_text")
            pages.append(text)
        if not any(pages):
            raise Refused("no_text")
        return pages
    finally:
        document.close()
