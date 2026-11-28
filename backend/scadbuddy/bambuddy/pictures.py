"""The picture of each queued or working job on /prints (#3742): its row in the Prints
list (#3745).

A job's picture is the file it prints, as the printer prints it (#8618). A queue item
shows Bambuddy's thumbnail of its own library file, else of its archive, through
ScadBuddy's farm proxy (`api/farm.py`), whoever queued it: an item ScadBuddy queued
holds the sliced file, whose plate image is drawn in the spools the print chose (its
per-print copy's covers are redrawn in them, `send._recoloured_covers`, #6170), where
the output's thumbnail keeps the design's colours. A printer's job shows Bambuddy's
cover of it. A job ScadBuddy queued or started (``scadbuddy``, #3741) shows ScadBuddy's
own picture where Bambuddy has none to show: the sliced file a LAN start printed, from
the library that serves (`api/library_print.py`), else (no slice recorded) its output's
thumbnail (the viewer's capture, or plate 1's cover for an arranged output), or its
library file's. The URLs are built from fields the polled read already has, so a poll
asks Bambuddy nothing more. Each image is a request of its own, keyed by the file it
shows, which the browser can cache. ``None`` is no picture: the page shows a
placeholder.
"""

from __future__ import annotations

from urllib.parse import quote, urlencode

from scadbuddy.bambuddy.models import QueueItem
from scadbuddy.bambuddy.print_links import ScadBuddyJob

#: The farm's image proxy (`api/farm.py`).
FARM = "/api/v1/farm"
#: The library that serves (`api/library_print.py`).
LIBRARY = "/api/v1/print/library"


def scadbuddy_picture(job: ScadBuddyJob, plate: int | None = None) -> str | None:
    """ScadBuddy's own picture of its job. With the sliced file it prints (#8618), that
    file's image of ``plate`` (plate 1 when none is recorded), and the file's thumbnail
    when the plate has none. Without one, the output's thumbnail, else the library
    file's; for plate 2 or later it is that plate's image, and the thumbnail when the
    plate has none (#7939)."""
    if job.sliced_library_file_id is not None:
        return (
            f"{LIBRARY}/{job.sliced_library_file_id}/plates/{plate or 1}/thumbnail"
            "?cover_if_missing=true"
        )
    picture = (
        "thumbnail"
        if plate is None or plate < 2
        else f"plates/{plate}/thumbnail?cover_if_missing=true"
    )
    if job.output_id is not None:
        return f"/api/v1/outputs/{quote(job.output_id, safe='')}/{picture}"
    if job.library_file_id is not None:
        return f"{LIBRARY}/{job.library_file_id}/{picture}"
    return None


def bambuddy_item_picture(item: QueueItem, plate: int | None) -> str | None:
    """Bambuddy's thumbnail of the queue item's library file, else of its archive, where
    Bambuddy has one. For plate 2 or later it is that plate's image, not the cover, which
    is plate 1's (#7458); the farm serves the cover when Bambuddy has no image of the
    plate."""
    picture = "thumbnail" if plate is None or plate < 2 else f"plates/{plate}/thumbnail"
    if item.library_file_id is not None and item.library_file_thumbnail:
        return f"{FARM}/library/{item.library_file_id}/{picture}"
    if item.archive_id is not None and item.archive_thumbnail and not item.archive_deleted:
        return f"{FARM}/archives/{item.archive_id}/{picture}"
    return None


def queue_item_picture(item: QueueItem, job: ScadBuddyJob | None) -> str | None:
    """A queued item's picture, of the plate it prints: Bambuddy's of its own file
    (`bambuddy_item_picture`) whoever queued it, since ScadBuddy's item holds the sliced
    file (#8618); else, for ScadBuddy's own job, ScadBuddy's picture of it."""
    picture = bambuddy_item_picture(item, item.plate_id)
    if picture is None and job is not None:
        picture = scadbuddy_picture(job, item.plate_id)
    return picture


def printer_cover(printer_id: int, archive_id: int | None, job_name: str | None) -> str:
    """Bambuddy's cover of the job a printer prints, keyed for the browser's cache.

    The job's archive keys it: Bambuddy makes one archive per print and its status names
    it while the job runs or is paused (``current_archive_id``, maziggy/bambuddy f9080d1
    ``backend/app/api/routes/printers.py`` lines 730-748), so the browser's copy of one
    print's cover is never shown for another. That holds only for this key. Job names
    repeat (every keychain variant prints as ``Name_Keychain_Font_Basic_Plate_1``), and
    the status carries nothing else per job (``PrinterStatus`` at f9080d1,
    ``backend/app/schemas/printer.py`` from line 347: ``subtask_name``, ``gcode_file``,
    ``current_archive_id`` and the per-plate ``current_plate_id``). So with no archive the
    name keys the URL, which changes only when the job's name does: a card that stays
    on the page keeps one job's cover for the next job of the same name, until the page
    loads again. The route lets no browser keep such a cover (`api/farm.py`
    `get_printer_cover`), so a load always asks again. With neither, nothing keys it."""
    url = f"{FARM}/printers/{printer_id}/cover"
    if archive_id is not None:
        return f"{url}?{urlencode({'archive': archive_id})}"
    return f"{url}?{urlencode({'job': job_name})}" if job_name else url
