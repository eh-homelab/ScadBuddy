"""The text layer of an invoice PDF, read by PDFium (#8774): each page's text, and the
refusals of a file that is not a PDF, is encrypted, has no text or is past its caps."""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from PIL import Image
from reportlab.lib.pdfencrypt import StandardEncryption
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

from scadbuddy.intake_worker.pdf_text import (
    MAX_PDF_PAGES,
    MAX_TEXT_BYTES,
    Refused,
    extract,
    normalise,
)


def pdf_with(
    folder: Path,
    pages: list[str],
    *,
    encrypt: StandardEncryption | None = None,
    font_size: float = 12,
    line_step: float = 14,
) -> Path:
    """A PDF with one page per text, each line of the text drawn on a line of its own."""
    path = folder / "invoice.pdf"
    pdf = canvas.Canvas(str(path), encrypt=encrypt)
    for text in pages:
        pdf.setFont("Helvetica", font_size)
        for number, line in enumerate(text.split("\n")):
            pdf.drawString(10, 780 - line_step * number, line)
        pdf.showPage()
    pdf.save()
    return path


def pdf_with_image_only(folder: Path) -> Path:
    path = folder / "scan.pdf"
    image = io.BytesIO()
    Image.new("RGB", (32, 32), (200, 40, 40)).save(image, format="PNG")
    image.seek(0)
    pdf = canvas.Canvas(str(path))
    pdf.drawImage(ImageReader(image), 72, 600, width=128, height=128)
    pdf.showPage()
    pdf.save()
    return path


def refusal(path: Path) -> str:
    with pytest.raises(Refused) as refused:
        extract(path)
    return refused.value.reason


def test_text_comes_back_per_page(tmp_path: Path) -> None:
    pages = ["Order BBLUS0000FIXTURE1", "A06-R0-1.75-1000-SPL"]
    assert extract(pdf_with(tmp_path, pages)) == pages


def test_lines_come_back_split_by_newlines(tmp_path: Path) -> None:
    assert extract(pdf_with(tmp_path, ["Order\nTotal 12.00"])) == ["Order\nTotal 12.00"]


def test_non_ascii_text_comes_back(tmp_path: Path) -> None:
    assert extract(pdf_with(tmp_path, ["Café Größe £12 €3"])) == ["Café Größe £12 €3"]


def test_a_pdf_with_no_text_is_no_text(tmp_path: Path) -> None:
    assert refusal(pdf_with_image_only(tmp_path)) == "no_text"


def test_too_many_pages_is_refused(tmp_path: Path) -> None:
    assert refusal(pdf_with(tmp_path, ["page"] * (MAX_PDF_PAGES + 1))) == "too_many_pages"


def test_the_most_pages_are_read(tmp_path: Path) -> None:
    assert len(extract(pdf_with(tmp_path, ["page"] * MAX_PDF_PAGES))) == MAX_PDF_PAGES


def test_text_past_its_cap_is_refused(tmp_path: Path) -> None:
    line = "x" * 1000
    page = "\n".join([line] * 250)  # about 250 kB a page
    pages = [page] * (MAX_TEXT_BYTES // len(page) + 1)
    assert refusal(pdf_with(tmp_path, pages, font_size=1, line_step=3)) == "too_much_text"


def test_bytes_that_are_not_a_pdf_are_refused(tmp_path: Path) -> None:
    path = tmp_path / "invoice.pdf"
    path.write_bytes(b"PK\x03\x04" + b"\x00" * 64)
    assert refusal(path) == "not_a_pdf"


def test_an_empty_file_is_not_a_pdf(tmp_path: Path) -> None:
    path = tmp_path / "invoice.pdf"
    path.write_bytes(b"")
    assert refusal(path) == "not_a_pdf"


def test_an_encrypted_pdf_is_refused(tmp_path: Path) -> None:
    locked = StandardEncryption("user-secret", ownerPassword="owner-secret")
    assert refusal(pdf_with(tmp_path, ["Order"], encrypt=locked)) == "encrypted"


def test_a_pdf_that_pdfium_cannot_open_is_unreadable(tmp_path: Path) -> None:
    path = tmp_path / "invoice.pdf"
    path.write_bytes(b"%PDF-1.7\n" + b"\xff" * 256)
    assert refusal(path) == "unreadable"


def test_normalise_keeps_newlines_and_tabs_and_drops_other_control_characters() -> None:
    assert normalise("  a\r\nb\rc\td\x02e\x00f\x7f  \r\n") == "a\nb\nc\tdef"
