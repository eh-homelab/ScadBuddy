"""Remembered print options — Bambuddy's own queue-item option fields, nothing invented.

Every field here is named exactly as ``PrintQueueItemCreate`` names it, and
:func:`queue_fields` hands the set ones straight to :class:`QueueItemCreate`. A test
asserts the name sets still line up, so a Bambuddy rename shows up as a red test
rather than as a silently dropped option.

**Unset means "let Bambuddy decide".** ScadBuddy never sends Bambuddy a value it was
not given. :data:`BAMBUDDY_DEFAULTS` lets the UI say which of the user's choices differ
from Bambuddy's, and a print over the LAN, which has no Bambuddy to decide, takes its
four calibrations from it when no scope sets them (#8725, `lan_calibrations`).
"""

from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from scadbuddy.bambuddy.models import CalibrationMode, PreheatOverride
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.library.slugs import MAX_MODEL_ID_LENGTH, MODEL_ID_PATTERN

#: The scopes an override can be remembered at, least to most specific. ``request`` is
#: not one of them — it is not remembered. ``model`` is the print's own subject's layer,
#: keyed by its :func:`options_scope`.
OptionScope = Literal["global", "printer", "model"]

_MODEL_ID = re.compile(MODEL_ID_PATTERN)
#: As ``PrintSubject.library`` writes it: no leading zero, so one file has one key.
_LIBRARY_SCOPE = re.compile(r"library:[1-9][0-9]*")


def options_scope(subject: PrintSubject, slug: str | None) -> str | None:
    """What a print's own options and remembered choices are kept under (#1754): an
    output's model id, which every output of the model shares, or a library file's
    subject key ``library:<file id>``. Both live in the one store, the per-model maps
    (``model_print_options``, ``model_print_choices``); a model id is a slug or
    ``builtin:<slug>``, never ``library:``, so the two kinds never meet. ``None`` for
    an output whose model is not known. A print imported onto a model (#4698) takes
    that model's, as its outputs' prints do."""
    if subject.kind == "model":
        return subject.slug
    return slug if subject.kind == "output" else subject.key


def library_options_scope(file_id: int) -> str:
    return PrintSubject.library(file_id).key


def is_options_scope(key: str) -> bool:
    """Whether ``key`` is one :func:`options_scope` could return."""
    return (
        len(key) <= MAX_MODEL_ID_LENGTH and _MODEL_ID.fullmatch(key) is not None
    ) or _LIBRARY_SCOPE.fullmatch(key) is not None


class PrintOptions(BaseModel):
    """A sparse overlay on ``PrintQueueItemCreate``'s option fields.

    ``extra="forbid"`` on purpose: a misspelled option must 422 rather than be
    remembered under a name nothing will ever read.
    """

    model_config = ConfigDict(extra="forbid")

    bed_levelling: CalibrationMode | None = None
    flow_cali: CalibrationMode | None = None
    vibration_cali: bool | None = None
    nozzle_offset_cali: CalibrationMode | None = None
    layer_inspect: bool | None = None
    timelapse: bool | None = None
    use_ams: bool | None = None
    #: 1-1000 is **ScadBuddy's** bound, mirroring ``PrintRunRequest.copies``, which is the
    #: other control for this same value. Bambuddy declares ``quantity`` as a plain
    #: integer with no bound at all.
    quantity: int | None = Field(default=None, ge=1, le=1000)
    manual_start: bool | None = None
    insert_at_top: bool | None = None
    auto_off_after: bool | None = None
    project_id: int | None = None
    preheat_override: PreheatOverride | None = None
    #: 0-65 is **Bambuddy's** own bound, recorded in
    #: ``tests/bambuddy/recordings/openapi/scadbuddy-routes.json`` and asserted against
    #: that recording by ``test_the_measured_bound_comes_from_bambuddys_own_schema``.
    #: Mirrored so a bad value 422s here rather than at Bambuddy.
    preheat_chamber_target_override: int | None = Field(default=None, ge=0, le=65)

    def queue_fields(self) -> dict[str, Any]:
        """The set options, keyed as ``QueueItemCreate`` spells them."""
        return {
            name: value
            for name, value in self.model_dump(mode="python").items()
            if value is not None
        }

    def is_empty(self) -> bool:
        return not self.queue_fields()


#: Bambuddy 1.2.5.5's own ``PrintQueueItemCreate`` defaults, recorded from its
#: ``openapi.json``. ``project_id`` and ``preheat_chamber_target_override`` are absent
#: because Bambuddy's default for both is null — there is no value to show.
BAMBUDDY_DEFAULTS = PrintOptions(
    bed_levelling="auto",
    flow_cali="auto",
    vibration_cali=True,
    nozzle_offset_cali="auto",
    layer_inspect=False,
    timelapse=False,
    use_ams=True,
    quantity=1,
    manual_start=False,
    insert_at_top=False,
    auto_off_after=False,
    preheat_override="inherit",
)


def resolve(*scopes: PrintOptions | None) -> PrintOptions:
    """Merge overlays field by field, later scopes winning.

    An unset field never clears a value an earlier scope set, which is what makes
    "remember timelapse off for this printer" survive a per-model override of something
    else entirely.
    """
    merged: dict[str, Any] = {}
    for scope in scopes:
        if scope is not None:
            merged.update(scope.queue_fields())
    return PrintOptions.model_validate(merged)


class LanCalibrations(BaseModel):
    """The calibrations a print over the LAN sends (#8725, `printers/lan.py`
    `project_file_command`), named as :class:`PrintOptions` names them. The defaults are
    Bambuddy's (:data:`BAMBUDDY_DEFAULTS`). ``auto`` lets the printer decide whether to run
    the step; ``on`` runs it on every print."""

    bed_levelling: CalibrationMode = "auto"
    flow_cali: CalibrationMode = "auto"
    nozzle_offset_cali: CalibrationMode = "auto"
    vibration_cali: bool = True


def lan_calibrations(options: PrintOptions) -> LanCalibrations:
    """The four calibrations of a print over the LAN (#8725): the resolved ``options``
    (the request's, else the remembered choice, #6219), else Bambuddy's default, as
    Bambuddy's own queue would take them."""
    return LanCalibrations.model_validate(
        {
            name: value
            for name in LanCalibrations.model_fields
            if (value := getattr(options, name)) is not None
        }
    )
