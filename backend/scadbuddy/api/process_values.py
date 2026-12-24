"""``/api/v1/print/process-values`` — every value of the process preset a print resolves
to (#2998): what the print dialog's "Slicer settings" editor lists, and what the agent's
``get_process_values`` reads, so any Bambu Studio key can be found and set by name.

Read only. On ``slicer_backend`` ``native`` the image's BBL profiles answer (no Bambuddy
call, ``slicing/values.py``); otherwise Bambuddy's ``GET /slicer/preset-values``. Bambu
Studio's option definitions (labels, sections, types) are compiled into its binary and
are not in the image; Go core's area ``settings-catalogue``
(``GET /api/v1/print/settings-catalogue``, #6273) serves them, read from Bambu Studio's
source, so this answer is the keys and values alone.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, Field

from scadbuddy.api.deps import SettingsStoreDep
from scadbuddy.bambuddy.choices import DroppedOwnProcess, dropped_own_processes
from scadbuddy.bambuddy.client import maybe_client
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.bambuddy.process_overrides import without_host_side
from scadbuddy.bambuddy.resolver import PrintChoices, process_preset_for, resolver_model
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.core.problems import ApiError
from scadbuddy.slicing.catalogue import catalogue_for
from scadbuddy.slicing.component import SlicingDep
from scadbuddy.slicing.part_keys import PART_KEYS
from scadbuddy.slicing.values import values_for

router = APIRouter(prefix="/print/process-values", tags=["print"])


class ProcessValuesRequest(BaseModel):
    #: The print dialog's choices, which decide the process preset.
    choices: PrintChoices
    #: The model whose process preset it is (`ChoicesView.printer_model`); omitted, the
    #: H2C's, as for any model `resolver.PRINTER_MODELS` does not hold.
    printer_model: str | None = Field(default=None, max_length=64)


class ProcessValues(BaseModel):
    #: The process preset the choices resolve to; ``None`` when none does.
    process: PresetRef | None = None
    #: Whether its values were read. ``False`` with ``reason`` and no values when they
    #: could not be: never an error, as filament profiles' previews answer.
    resolved: bool = False
    reason: str | None = None
    #: Every key of the flattened preset with its value: a string, or a list of strings
    #: for a per-extruder-variant option.
    values: dict[str, Any] = Field(default_factory=dict)
    #: The keys Bambu Studio takes per part (``slicing/part_keys.py`` ``PART_KEYS``,
    #: #10024): the only keys a print's ``part_settings`` may set. Given whether or not
    #: the values were read.
    part_keys: list[str] = Field(default_factory=lambda: sorted(PART_KEYS))
    #: On ``native``, ScadBuddy's own process presets the slicer does not offer, with why
    #: (#10020), which a process preset's page shows; empty on Bambuddy's path.
    own_process_presets_dropped: list[DroppedOwnProcess] = Field(default_factory=list)


@router.post(
    "",
    response_model=ProcessValues,
    summary="Every value of the process preset these choices resolve to",
)
async def process_values(
    body: ProcessValuesRequest, store: SettingsStoreDep, slicing: SlicingDep
) -> ProcessValues:
    """The resolved process preset's every key and value, flattened over its
    ``inherits:`` chain: the settings a print's ``process_overrides`` (#2998) can set, with
    the value each prints with when none is set. Any other Bambu Studio key may be set
    too; the slicer judges it."""
    settings = store.load()
    native = slicing.profiles if settings.slicer_backend == "native" else None
    async with maybe_client(settings, native=native is not None) as reach:
        try:
            catalogue = await catalogue_for(reach, native=native)
        except ApiError as error:
            return ProcessValues(reason=f"the presets could not be read: {error.detail}")
        dropped = dropped_own_processes(catalogue)
        process = process_preset_for(body.choices, catalogue, resolver_model(body.printer_model))
        if process is None:
            return ProcessValues(
                reason="no process preset resolves for these choices",
                own_process_presets_dropped=dropped,
            )
        try:
            answer = await values_for(reach, native=native)(process)
        except ApiError as error:
            return ProcessValues(
                process=process,
                reason=f"the read failed: {error.detail}",
                own_process_presets_dropped=dropped,
            )
    # As every other preset read (#6291 review): no print-host credential and no
    # host-side setting reaches the browser.
    values = without_host_side(strip_credentials(answer.values), where="process_values")
    return ProcessValues(
        process=process,
        resolved=answer.resolved,
        reason=answer.reason,
        values=values,
        own_process_presets_dropped=dropped,
    )
