"""The editable project 3MF, filed into a project's Bambuddy folder on Generate (#317).

Generate with a project chosen uploads the output's 3MF into that project's folder
straight away, through the same library-copy cache a print uses (#316): the copy is
keyed by (folder, target), so a later print on the same printer reuses this file and the
folder ends up with it and its slice, not two copies.

No printer has been chosen at Generate time, so the target is the best guess at the
print to come: the printer and nozzle the project last printed on (Postgres, written by
every print into a project), else what the print dialog remembers for this model, else
the Settings printer or pipeline, else the fallback plate.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Mapping
from typing import Self

from pydantic import BaseModel, model_validator

from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.extruders import (
    _offered_sides,
    nozzle_stats_for,
    slicer_volume_types,
)
from scadbuddy.bambuddy.models import NozzleChoice
from scadbuddy.bambuddy.nozzle_plan import NozzlePlan, one_side_map
from scadbuddy.bambuddy.projects import folder_for, require_destination_folder
from scadbuddy.bambuddy.send import Target, attach_edit_link, ensure_copy, target_for
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import Catalogue, ModelNotFoundError
from scadbuddy.library.libraries import LibraryError, model_search_path
from scadbuddy.library.outputs import OutputFiles, OutputMeta, OutputStore
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.render.schema import ParamValue, load_cached_schema, source_sha256

logger = logging.getLogger(__name__)

#: How many changed params the file name spells out before it stops.
SUMMARY_PARAMS = 3
#: A generous cap well inside the 255 UTF-16 code units a FAT32/exFAT name may take
#: (a character outside the BMP, such as an emoji, takes two), leaving room for
#: `` (H2D)`` or `` (12)`` and the extension. Counted in those units, not characters.
STEM_MAX_UTF16_UNITS = 120
#: What Bambuddy refuses in a print file name (``utils/filename.py``: the printer's SD
#: card is FAT32/exFAT), plus control characters.
_UNSAFE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


#: Bambuddy's file manager, which a file filed into a folder of no project is shown in.
LIBRARY_PAGE = "/files"


class ProjectFileRequest(BaseModel):
    """A project, or a library folder of no project (#3651): exactly one."""

    project_id: int | None = None
    folder_id: int | None = None

    @model_validator(mode="after")
    def _one_destination(self) -> Self:
        if (self.project_id is None) == (self.folder_id is None):
            raise ValueError("name one: project_id or folder_id")
        return self


class ProjectFile(BaseModel):
    """Where the project file is, and whether this call put it there."""

    #: ``None`` when it was filed into a library folder of no project (#3651).
    project_id: int | None
    folder_id: int
    library_file_id: int
    #: The name the library holds it under.
    filename: str
    #: ``False`` when the project already had this output's file for this target.
    created: bool
    #: The project's page in Bambuddy, which lists the folder's files; ``None`` when it
    #: was filed into ScadBuddy's own library (#4507).
    bambuddy_url: str | None
    #: The "Edit in ScadBuddy" link noted on the file, when one was attached (#80).
    edit_url: str | None = None


def _clean(text: str) -> str:
    return " ".join(_UNSAFE.sub("-", text).split())


def _within_utf16_units(text: str, limit: int) -> str:
    """The longest prefix of ``text`` that is at most ``limit`` UTF-16 code units, never
    ending halfway through a surrogate pair."""
    units = 0
    for index, char in enumerate(text):
        units += 2 if ord(char) > 0xFFFF else 1
        if units > limit:
            return text[:index]
    return text


def _value_text(name: str, value: ParamValue) -> str:
    if isinstance(value, bool):
        return name if value else f"no {name}"
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


def project_stem(
    template: str,
    params: Mapping[str, ParamValue],
    defaults: Mapping[str, ParamValue | None],
    *,
    name: str | None = None,
) -> str:
    """``Name sign — Reagan``: the template and the values that differ from its defaults.

    In the schema's order, at most :data:`SUMMARY_PARAMS` of them. With none changed it
    is the output's own name if it has one, else the template alone. Characters a print
    file name may not carry become ``-``, and a trailing dot or space is dropped.
    """
    changed = [
        _value_text(key, params[key])
        for key, default in defaults.items()
        if key in params and params[key] != default
    ]
    summary = ", ".join(changed[:SUMMARY_PARAMS]) + ("…" if len(changed) > SUMMARY_PARAMS else "")
    if not summary and name:
        summary = name
    stem = _clean(template) or "ScadBuddy"
    if summary.strip():
        stem = f"{stem} — {_clean(summary)}"
    return _within_utf16_units(stem, STEM_MAX_UTF16_UNITS).rstrip(" .") or "ScadBuddy"


async def generate_target(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
    project_id: int | None,
) -> Target:
    """What the project file is laid out for at Generate time, before any printer is
    chosen: the project's last print, else the model's remembered printer and nozzle,
    else the Settings default (:func:`target_for`, which ends at the fallback plate).

    With a printer and nozzle it also states which of the printer's sides has that
    nozzle now (#834), as the print does, so a print on the same printer and nozzles
    reuses this file. An unreadable status states nothing, as the print's does.

    It states each side's flow too (#484): the model's remembered flows, else Standard,
    since a project remembers only the printer, the size and the nozzle plan its last
    print used. That plan (#2166), when there was one, also gives the sides offered and
    the Manual map, so a print in the same spools reuses this file."""
    remembered = await uploads.project_target(project_id) if project_id is not None else None
    nozzles: list[NozzleChoice] = []
    if remembered is not None:
        printer_id: int | None = remembered.printer_id
        nozzle = remembered.nozzle_diameter
        if nozzle is not None:
            nozzles = [NozzleChoice.model_validate({"size": nozzle})]
    else:
        choices = settings.model_print_choices.get(meta.slug)
        printer_id = (choices.printer_id if choices else None) or settings.printer_id
        nozzles = list(choices.nozzles) if choices else []
        nozzle = nozzles[0].size if nozzles else None
    stats = None
    plan = (
        NozzlePlan.model_validate(remembered.nozzle_plan)
        if remembered is not None and remembered.nozzle_plan is not None
        else None
    )
    filament_map = None
    if printer_id is not None and nozzles:
        try:
            status = await client.printer_status(printer_id)
            filaments = len(meta.colors)
            if plan is not None:
                stats = plan.nozzle_stats(nozzles)
                # Never pinned (#3955 review): the plates are not known here, and a
                # pinned file of more than one cannot be sliced by plate.
                filament_map = plan.stated_map(filaments, one_plate=False)
            else:
                sides = _offered_sides(status, nozzles)
                stats = nozzle_stats_for(sides, nozzles) if sides is not None else None
                filament_map = one_side_map(sides, nozzles, filaments)
        except (ApiError, ValueError):
            logger.info("printer status unreadable; no nozzle is known")
            stats, filament_map = None, None
    return await target_for(
        client,
        settings,
        printer_id=printer_id,
        nozzle_diameter=nozzle,
        nozzle_stats=stats,
        nozzle_volume_type=slicer_volume_types(nozzles) if nozzles else None,
        filament_map=filament_map,
    )


async def file_into_project(
    client: BambuddyClient,
    store: OutputFiles,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
    project_id: int | None,
    *,
    stem: str,
    folder_id: int | None = None,
) -> ProjectFile:
    """Put this output's 3MF in the project's folder, or in the library folder chosen
    instead of a project (#3651), once per (folder, target).

    The folder is created and linked if the project has none (:func:`folder_for`). The
    edit link is noted on a new file, and on a reused one that carries none: an earlier
    run recorded the upload and stopped before the note, and the retry finds the file
    reused (#8473). A reused file that carries a link keeps it.
    """
    if project_id is not None:
        folder_id = await folder_for(client, project_id)
    elif folder_id is not None:
        await require_destination_folder(client, folder_id, settings.library_folder_id)
    if folder_id is None:
        raise ApiError(400, "file it into a project or a library folder")
    target = await generate_target(client, uploads, meta, settings, project_id)
    ensured = await ensure_copy(
        client, store, uploads, meta, settings, target=target, folder_id=folder_id, stem=stem
    )
    link = await attach_edit_link(
        client, ensured.library_file_id, meta, settings, if_missing=not ensured.created
    )
    return ProjectFile(
        project_id=project_id,
        folder_id=folder_id,
        library_file_id=ensured.library_file_id,
        filename=ensured.filename,
        created=ensured.created,
        bambuddy_url=client.config.web_url(
            f"/projects/{project_id}" if project_id is not None else LIBRARY_PAGE
        ),
        edit_url=link,
    )


def cached_defaults(paths: DataPaths, slug: str) -> dict[str, ParamValue | None]:
    """The model's param defaults from its cached schema, or ``{}`` when the renderer
    would not use that cache entry (:func:`load_cached_schema`: another source, cache
    version, schema format or set of library pins).

    Only read: a name hangs on them, so neither openscad nor a library fetch (which may
    clone) is run for them; a pinned checkout missing from the volume means no defaults.
    Every render of the live model caches the schema.
    """
    try:
        source = paths.model_source(slug).read_text(encoding="utf-8")
        schema = load_cached_schema(
            paths.model_schema_cache(slug),
            source_sha256(source),
            library_path=model_search_path(paths, slug),
        )
    except (OSError, ValueError, LibraryError):
        return {}
    if schema is None:
        return {}
    return {param.name: param.initial for param in schema.parameters}


def _output_stem(meta: OutputMeta, outputs: OutputStore, catalogue: Catalogue) -> str:
    params = outputs.params(meta.id)
    try:
        template = catalogue.record(meta.slug).name
    except ModelNotFoundError:
        return project_stem(meta.slug, params, {}, name=meta.name)
    defaults = cached_defaults(outputs.paths, meta.slug)
    return project_stem(template, params, defaults, name=meta.name)


async def output_stem(meta: OutputMeta, outputs: OutputStore, catalogue: Catalogue) -> str:
    """The name a project file of this output goes by (#317): the template's name and
    the params that differ from its defaults (`project_stem`).

    Naming never fails what it names: when the model, its params or its cached schema
    cannot be read, the name falls back to the slug and the output's own name.
    """
    try:
        return await asyncio.to_thread(_output_stem, meta, outputs, catalogue)
    except Exception:
        logger.warning("could not name the project file; using a plain name", exc_info=True)
        return project_stem(meta.slug, {}, {}, name=meta.name)
