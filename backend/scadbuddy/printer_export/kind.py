"""The printer export's operation kind by name (#10194), for the route and the kind's
module, neither of which imports the other."""

from __future__ import annotations

PRINTER_EXPORT_KIND = "printer_export"


def printer_export_subject(output_id: str) -> str:
    return f"printer_export:{output_id}"
