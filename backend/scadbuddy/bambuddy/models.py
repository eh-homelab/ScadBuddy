"""Bambuddy wire shapes, recorded from a live 1.2.5.5 (see tests/bambuddy/recordings/).

Every model ignores unknown fields: Bambuddy's responses carry far more than
ScadBuddy needs and grow between releases. Ids are integers throughout — that is
Bambuddy's own OpenAPI, not a guess.
"""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from typing import Any, Literal, overload

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidatorFunctionWrapHandler,
    field_serializer,
    field_validator,
)
from pydantic.json_schema import SkipJsonSchema

from scadbuddy.core.credentials import strip_credentials

PresetSource = Literal["orca_cloud", "cloud", "local", "standard"]
SliceStatus = Literal["pending", "running", "completed", "failed"]
#: ``bed_levelling``, ``flow_cali`` and ``nozzle_offset_cali`` on the queue route.
CalibrationMode = Literal["off", "on", "auto"]
PreheatOverride = Literal["inherit", "on", "off"]


#: A Bambu printer serial, as the registry stores one (`printers.models.PrinterCreate`).
_SERIAL = re.compile(r"[0-9A-Z]{8,32}")


@overload
def as_utc(value: datetime) -> datetime: ...
@overload
def as_utc(value: None) -> None: ...
@overload
def as_utc(value: datetime | None) -> datetime | None: ...
def as_utc(value: datetime | None) -> datetime | None:
    """A Bambuddy time as an aware one: a naive time reads as UTC, which is what
    Bambuddy writes (`BambuddyModel` applies it to every time field)."""
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=UTC)


class BambuddyModel(BaseModel):
    model_config = ConfigDict(extra="ignore")

    @field_validator("*")
    @classmethod
    def _naive_as_utc(cls, value: Any) -> Any:
        """Every Bambuddy time is UTC but naive on the wire (an archive's ``started_at``
        is ``2026-11-28T16:40:57.990768``, measured on prod 2026-11-28, #8654). It is
        made aware here, once for every model, so every route that relays one sends
        its zone, and a browser does not read it as local time."""
        return as_utc(value) if isinstance(value, datetime) else value


class BambuddyRequest(BambuddyModel):
    """A body ScadBuddy sends to Bambuddy. Its times are read aware like any model's, and
    go out naive UTC, as Bambuddy's columns store them (#8654): the mirror of the base
    validator, so a request body added later with a time field sends it the same way."""

    @field_serializer("*")
    def _naive_utc_out(self, value: Any) -> Any:
        if isinstance(value, datetime):
            return value.astimezone(UTC).replace(tzinfo=None)
        return value


class PresetRef(BambuddyModel):
    """A slicer preset, identified by tier and id (``{"source":"cloud","id":"GM041"}``)."""

    source: PresetSource
    id: str


#: One process setting's value as a process preset stores it: a string, or a list of
#: strings for a per-extruder-variant option (#717).
ProcessValue = str | list[str]


class Preset(PresetRef):
    name: str | None = None
    filament_type: str | None = None
    filament_colour: str | None = None
    compatible_printers: list[str] | None = None


class PresetTier(BambuddyModel):
    printer: list[Preset] = Field(default_factory=list)
    process: list[Preset] = Field(default_factory=list)
    filament: list[Preset] = Field(default_factory=list)


class PresetCatalogue(BambuddyModel):
    """``GET /api/v1/slicer/presets`` — one tier per source, plus their auth status."""

    cloud: PresetTier = Field(default_factory=PresetTier)
    standard: PresetTier = Field(default_factory=PresetTier)
    local: PresetTier = Field(default_factory=PresetTier)
    orca_cloud: PresetTier = Field(default_factory=PresetTier)
    cloud_status: str | None = None
    orca_cloud_status: str | None = None


class LocalPreset(BambuddyModel):
    """A row of ``GET /api/v1/local-presets/`` — presets imported from an OrcaSlicer
    profile rather than fetched from a cloud tier.

    Note the type difference against :class:`Preset`: ``compatible_printers`` is a
    **JSON-encoded string** here (``'["Bambu Lab H2C 0.4 nozzle"]'``), not a list, and
    so is ``default_filament_colour``. Bambuddy stores these columns verbatim.

    The ``id`` is an integer DB row id; a :class:`PresetRef` to it stringifies that id
    and uses ``source="local"``.
    """

    id: int
    name: str
    preset_type: str
    source: str
    filament_type: str | None = None
    filament_vendor: str | None = None
    nozzle_temp_min: int | None = None
    nozzle_temp_max: int | None = None
    default_filament_colour: str | None = None
    compatible_printers: str | None = None
    inherits: str | None = None
    #: The preset's density in g/cm³ as Bambuddy stores it, text
    #: (``backend/app/models/local_preset.py`` at v1.3.2b1-daily.20261113; ``"1.275"`` in
    #: ``tests/bambuddy/recordings/local-presets.json``), #6136.
    filament_density: str | None = None
    #: When Bambuddy last wrote the row, as it sends it: its model's ``updated_at`` is
    #: ``onupdate=func.now()`` (``backend/app/models/local_preset.py`` at
    #: maziggy/bambuddy@98ecaf50, read 2026-11-01), so an edit moves it. What the presets
    #: import takes a new version of a preset by (`filament/sb_presets.py`, #7244).
    updated_at: str | None = None

    def ref(self) -> PresetRef:
        return PresetRef(source="local", id=str(self.id))


class LocalPresetDetail(LocalPreset):
    """``GET /api/v1/local-presets/{id}``: a :class:`LocalPreset` row with ``setting``,
    the preset's own JSON document as Bambuddy stores it, which is what its slicer slices
    with when the preset is chosen (``routes/local_presets.py`` ``get_local_preset`` and
    ``services/preset_resolver.py`` ``_resolve_local``, which hands the sidecar the stored
    text verbatim; read in Bambuddy's source on 2026-10-22,
    https://github.com/maziggy/bambuddy/tree/main/backend/app). An import stores the
    uploaded document merged over the OrcaSlicer BBL base its ``inherits`` names, child
    over parent, with ``inherits`` kept (``services/orca_profiles.py`` ``import_orca_file``
    and ``resolve_preset``); ``PUT /local-presets/{id}`` rewrites it under the same id. A
    stored document Bambuddy cannot parse answers ``{}``.

    ``setting`` loses its print-host credential keys here, as it is parsed
    (`core/credentials.py` `strip_credentials`, nested ones too), so no caller on the API
    or the print worker holds them past parsing (#5298 Task 32)."""

    setting: dict[str, Any] = Field(default_factory=dict)

    @field_validator("setting")
    @classmethod
    def _without_credentials(cls, value: dict[str, Any]) -> dict[str, Any]:
        return strip_credentials(value)


class LocalPresetCatalogue(BambuddyModel):
    """``GET /api/v1/local-presets/`` — grouped by type, not by source tier."""

    filament: list[LocalPreset] = Field(default_factory=list)
    printer: list[LocalPreset] = Field(default_factory=list)
    process: list[LocalPreset] = Field(default_factory=list)


class MaintenanceStatus(BambuddyModel):
    """One task of ``GET /api/v1/maintenance/printers/{id}`` (``MaintenanceStatus`` in
    Bambuddy's ``backend/app/schemas/maintenance.py`` at maziggy/bambuddy@2f871923, read
    2026-11-08): only what a machine rate reads (#4625). ``interval_hours`` is print-hours
    for an ``hours`` task and calendar days for a ``days`` one."""

    maintenance_type_name: str
    enabled: bool = True
    interval_hours: float
    interval_type: Literal["hours", "days"] = "hours"
    #: #5774 (spec 2026-11-17-machine-rate-actuals §3.7): the task's id on the printer,
    #: which the history route takes, and the printer's print-hour counter now
    #: (``runtime_seconds / 3600 + print_hours_offset``, §2.2).
    id: int | None = None
    current_hours: float | None = None


class MaintenanceHistoryEntry(BambuddyModel):
    """One row of ``GET /api/v1/maintenance/items/{item_id}/history``: a task marked done,
    with the printer's print-hour counter then (``MaintenanceHistoryResponse`` in
    Bambuddy's ``backend/app/schemas/maintenance.py`` at maziggy/bambuddy@1aa7bce, read
    2026-11-18; #5774 spec 2026-11-17-machine-rate-actuals §2.1). Bambuddy writes
    ``performed_at`` with no zone, in UTC (§2.1 "Time zone"), so a naive time is read as
    UTC."""

    id: int
    performed_at: datetime
    hours_at_maintenance: float
    notes: str | None = None


class PrinterMaintenanceOverview(BambuddyModel):
    """``GET /api/v1/maintenance/printers/{id}``: the printer's maintenance tasks, each
    with its interval (``PrinterMaintenanceOverview``, same source)."""

    printer_id: int
    maintenance_items: list[MaintenanceStatus] = Field(default_factory=list)


class Printer(BambuddyModel):
    """``GET /api/v1/printers/`` and ``GET /api/v1/printers/{id}`` — the same shape.

    ``access_code`` is deliberately absent: Bambuddy withholds it from API-keyed
    callers, so a model that carried it would be null in production and populated
    only when auth is disabled. The serial is not withheld (``printers.json`` and
    ``printer.json`` carry it, redacted): it is what links a Bambuddy printer to the
    printer registry (#3823). ``GET /printers/{id}/status`` has no top-level serial (the
    ``serial_number`` keys in the status recordings are the AMS units' and hotends'), so
    ``PrinterStatus`` carries none. A serial Bambuddy sends empty reads as ``None``: that
    printer cannot be linked by serial.

    Both are ``exclude=True`` (security review of Task 1): read server-side only, never
    in the JSON of a response that embeds a ``Printer`` (``ConnectionTest``,
    ``BambuddyTargets``, ``ChoicesView``). The registry's own routes carry the serial in
    their own models; nothing returns the address.
    """

    id: int
    name: str
    model: str | None = None
    is_active: bool = True
    nozzle_count: int | None = None
    serial_number: str | None = Field(default=None, repr=False, exclude=True)
    ip_address: str | None = Field(default=None, repr=False, exclude=True)

    @field_validator("serial_number", "ip_address", mode="before")
    @classmethod
    def _blank_is_none(cls, value: Any) -> Any:
        if value is None:
            return None
        text = str(value).strip()
        return text or None

    @field_validator("serial_number")
    @classmethod
    def _a_serial_or_withheld(cls, value: str | None) -> str | None:
        """A serial names the printer's MQTT topics (``device/<serial>/report``), so only
        a Bambu serial's shape is one (upper-cased); anything else counts as withheld,
        never a topic with ``+``, ``#`` or ``/`` in it (#4186 review M6)."""
        if value is None:
            return None
        upper = value.upper()
        return upper if _SERIAL.fullmatch(upper) else None


class VirtualPrinterStatus(BambuddyModel):
    running: bool = False
    pending_files: int = 0


class VirtualPrinter(BambuddyModel):
    """One entry of ``GET /api/v1/virtual-printers`` (#4747): ``_vp_to_dict`` in
    ``backend/app/api/routes/virtual_printers.py`` (maziggy/bambuddy
    v1.3.0b1-daily.20261025, lines 94-135). It never carries the access code, only
    ``access_code_set``. In ``proxy`` mode ``serial`` is the target printer's own; in
    the other modes a serial Bambuddy made for the VP. ``model`` is an SSDP model code
    (``O1C``), ``model_name`` its display name (``H2C``)."""

    id: int
    name: str
    enabled: bool = False
    mode: str
    model: str | None = None
    model_name: str | None = None
    serial: str | None = None
    target_printer_id: int | None = None
    auto_dispatch: bool = True
    queue_force_color_match: bool = False
    save_ams_mapping: bool = False
    gcode_injection: bool = False
    bind_ip: str | None = None
    remote_interface_ip: str | None = None
    tailscale_disabled: bool = False
    access_code_set: bool = False
    position: int | None = None
    status: VirtualPrinterStatus = Field(default_factory=VirtualPrinterStatus)

    @field_validator("serial", mode="before")
    @classmethod
    def _serial(cls, value: Any) -> Any:
        if value is None:
            return None
        upper = str(value).strip().upper()
        return upper if _SERIAL.fullmatch(upper) else None


class VirtualPrinterCheck(BambuddyModel):
    """One of Bambuddy's diagnostic checks (``schemas/printer.py`` ``DiagnosticCheck``,
    v1.3.0b1-daily.20261025): ``id`` names the check (``enabled``, ``running``,
    ``bind_interface``, ``access_code``, ``target_printer``, ``port_ftps``, ``port_mqtt``,
    ``port_bind``, ``certificate``), ``status`` is ``pass``, ``fail``, ``warn`` or
    ``skip``, and ``params`` the values its text names."""

    id: str
    status: str
    params: dict[str, Any] = Field(default_factory=dict)


class VirtualPrinterDiagnostic(BambuddyModel):
    """``GET /api/v1/virtual-printers/{id}/diagnostic`` (``VPDiagnosticResult``,
    ``backend/app/schemas/virtual_printer.py``): ``overall`` is ``ok``, ``warnings`` or
    ``problems``."""

    vp_id: int
    vp_name: str
    mode: str
    overall: str
    checks: list[VirtualPrinterCheck] = Field(default_factory=list)


class VirtualPrinterCa(BambuddyModel):
    """``GET /api/v1/virtual-printers/ca-certificate``: the CA that signs every virtual
    printer's certificate, as PEM (``get_ca_certificate_info`` in
    ``backend/app/services/virtual_printer/certificate.py``, maziggy/bambuddy v1.3.2,
    commit b7d894b5). Only the public certificate: never the CA's key."""

    pem: str
    fingerprint_sha256: str | None = None


class VirtualPrinterList(BambuddyModel):
    """``GET /api/v1/virtual-printers``: the VPs, and every model code with its name."""

    printers: list[VirtualPrinter] = Field(default_factory=list)
    models: dict[str, str] = Field(default_factory=dict)


class Archive(BambuddyModel):
    """A row of ``GET /api/v1/archives/`` — one past print (or upload).

    ``bed_type`` is the plate the file was sliced for. An upload that never printed has
    ``printer_id: null``; only rows with a printer are evidence of what was on its bed.
    """

    id: int
    printer_id: int | None = None
    project_id: int | None = None
    plate_id: int | None = None
    status: str | None = None
    bed_type: str | None = None
    print_name: str | None = None
    started_at: datetime | None = None
    completed_at: datetime | None = None
    created_at: datetime | None = None
    #: SHA-256 of the file that was printed. The same bytes as the sliced library
    #: file, whose ``file_hash`` it therefore equals (#305 plan, L6).
    content_hash: str | None = None


#: The prefix Bambuddy gives the photo it captures when a print finishes
#: (``main.py:5346`` at v1.2.5.6). An uploaded photo is ``uuid[:8] + ext``.
FINISH_PHOTO_PREFIX = "finish_"


class ArchiveFilamentSlot(BambuddyModel):
    """One filament slot the sliced file used (``extra_data.filament_slots``, #1860)."""

    slot_id: int
    used_g: float | None = None
    type: str | None = None
    color: str | None = None


class ArchiveExtra(BambuddyModel):
    """What Bambuddy read out of the sliced file (``extra_data``), as far as it is not a
    top-level field too (#1860). Its ``_print_data`` (the sender's address) is not read."""

    printable_objects: dict[str, str] = Field(default_factory=dict)
    filament_slots: list[ArchiveFilamentSlot] = Field(default_factory=list)
    filament_used_mm: float | None = None
    #: Bambuddy archived the print without its 3MF (#4698): the printer did not serve it
    #: (``routes/archives.py`` line 589 at maziggy/bambuddy@f9080d1 reads this marker).
    no_3mf_available: bool = False
    no_3mf_reason: str | None = None


class ArchiveDetail(Archive):
    """``GET /api/v1/archives/{id}`` (``ArchiveResponse``), as far as print history
    needs it (#307). The media fields are names, not URLs: ScadBuddy proxies them.
    A field not named here is kept (``model_extra``): the print detail lists them all
    (#1860), so a field Bambuddy adds is shown before ScadBuddy maps it."""

    model_config = ConfigDict(extra="allow")

    filename: str | None = None
    file_size: int | None = None
    thumbnail_path: str | None = None
    timelapse_path: str | None = None
    #: The slicer's project 3MF, when one was attached; served at ``/source``.
    source_3mf_path: str | None = None
    print_time_seconds: int | None = None
    actual_time_seconds: int | None = None
    filament_used_grams: float | None = None
    filament_type: str | None = None
    filament_color: str | None = None
    layer_height: float | None = None
    nozzle_diameter: float | None = None
    cost: float | None = None
    notes: str | None = None
    tags: str | None = None
    photos: list[str] = Field(default_factory=list)
    failure_reason: str | None = None
    quantity: int = 1
    run_count: int = 0
    successful_run_count: int = 0
    failed_run_count: int = 0
    last_run_at: datetime | None = None
    #: The archive's newest run, by start, the one still printing included (#8297).
    latest_run_id: int | None = None
    # #1860 — the rest of what the print detail shows.
    project_name: str | None = None
    object_count: int | None = None
    time_accuracy: float | None = None
    total_layers: int | None = None
    bed_temperature: float | None = None
    nozzle_temperature: float | None = None
    sliced_for_model: str | None = None
    designer: str | None = None
    makerworld_url: str | None = None
    external_url: str | None = None
    is_favorite: bool | None = None
    energy_kwh: float | None = None
    energy_cost: float | None = None
    total_filament_actual_grams: float | None = None
    extra_data: ArchiveExtra = Field(default_factory=ArchiveExtra)

    @field_validator("extra_data", mode="wrap")
    @classmethod
    def _no_extra(cls, value: Any, handler: ValidatorFunctionWrapHandler) -> ArchiveExtra:
        """Free-form in Bambuddy: one archive of an odd shape reads as having none,
        rather than failing it, and with it every list of archives it is in."""
        if not isinstance(value, dict):
            return ArchiveExtra()
        try:
            extra: ArchiveExtra = handler(value)
        except ValidationError:
            return ArchiveExtra()
        return extra

    @field_validator("photos", mode="before")
    @classmethod
    def _no_photos(cls, value: Any) -> Any:
        # `ArchiveResponse.photos` is `list | None`.
        return value if value is not None else []

    @property
    def finish_photo(self) -> str | None:
        """The photo Bambuddy took when the print finished, if it took one."""
        return next((name for name in self.photos if name.startswith(FINISH_PHOTO_PREFIX)), None)


class ArchiveRun(BambuddyModel):
    """One run of an archive (``PrintLogEntrySchema``): a reprint is another run."""

    id: int
    archive_id: int | None = None
    printer_id: int | None = None
    printer_name: str | None = None
    status: str
    started_at: datetime | None = None
    completed_at: datetime | None = None
    duration_seconds: int | None = None
    filament_type: str | None = None
    filament_color: str | None = None
    filament_used_grams: float | None = None
    cost: float | None = None
    failure_reason: str | None = None


class ArchiveRunList(BambuddyModel):
    items: list[ArchiveRun] = Field(default_factory=list)
    total: int = 0


class TimelapseInfo(BambuddyModel):
    duration: float
    width: int
    height: int
    fps: float
    codec: str
    file_size: int
    has_audio: bool = False


class TimelapseThumbnails(BambuddyModel):
    """Poster frames. Inline base64 JPEGs, not URLs."""

    thumbnails: list[str] = Field(default_factory=list)
    timestamps: list[float] = Field(default_factory=list)


class LocalTimelapse(BambuddyModel):
    name: str
    size: int = 0


class PrinterMediaFile(BambuddyModel):
    name: str
    path: str
    size: int = 0
    mtime: datetime | None = None
    #: ``timelapse`` or ``ipcam``.
    kind: str


class PrinterFile(BambuddyModel):
    """One entry of ``GET /printers/{id}/files`` (Bambuddy ``services/bambu_ftp.py``
    ``list_files``, lines 876-882 at f9080d1): ``mtime`` only when the FTP listing gave a
    time it could read."""

    name: str
    path: str
    is_directory: bool = False
    size: int = 0
    mtime: datetime | None = None


class PrinterFiles(BambuddyModel):
    """``GET /printers/{id}/files?path=`` (``routes/printers.py`` lines 1604-1629 at
    f9080d1): ``warnings`` holds ``printer_unavailable`` when the printer did not answer."""

    path: str
    files: list[PrinterFile] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class PrinterMedia(BambuddyModel):
    """``GET /archives/{id}/printer-media``. Without ``can_control_printer`` the printer
    is not listed and ``warnings`` carries ``printer_files_forbidden``."""

    archive_id: int
    printer_id: int | None = None
    local_timelapse: LocalTimelapse | None = None
    remote_files: list[PrinterMediaFile] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class ArchivePhotoUpload(BambuddyModel):
    status: str
    #: The name Bambuddy gave the photo, not the one it was uploaded under.
    filename: str
    photos: list[str] = Field(default_factory=list)


class NozzleInfo(BambuddyModel):
    """``nozzle_diameter`` is a **string** here ("0.4"), unlike the float the queue
    route reports back on a print."""

    nozzle_type: str = ""
    nozzle_diameter: str = ""

    @property
    def high_flow(self) -> bool:
        """Whether this is a High Flow nozzle: the second letter of ``nozzle_type`` is
        the flow (``HH01`` High Flow, ``HS01`` standard), inferred from the codes present."""
        nozzle_type = self.nozzle_type or ""
        return len(nozzle_type) > 1 and nozzle_type[1] == "H"


class NozzleRackSlot(NozzleInfo):
    """A slot of an H2-series nozzle rack — what ``nozzle_rack_choice`` picks from."""

    id: int = 0
    #: The hotend's place on the rack from 0, the one on the carriage (``id`` 0) too; an H3C
    #: reports one on every hotend. ``None`` when the report gives none.
    addr_id: int | None = None
    wear: int | None = None
    stat: int | None = None
    filament_type: str = ""
    filament_colour: str = Field(default="", alias="filament_color")
    #: The Bambu filament id it last ran (``GFA00``), ``""`` when none (#2170);
    #: ``bambuddy.filament_ids`` names it.
    filament_id: str = ""
    #: The hotend's own serial (#836). It goes into the ``rack_nozzle_*`` tables and
    #: the Settings rack-usage route only (spec 2026-10-01 §7), so it is kept out of
    #: ``repr``. A firmware ``null`` reads as ``""`` and any other non-string is coerced
    #: to text, so it can never fail the whole status parse or leak through a
    #: ValidationError's input. The firmware's ``N/A`` (an empty mount) reads as ``""``
    #: too (#2170), so every empty hotend does not share one history.
    serial_number: str = Field(default="", repr=False)

    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    @field_validator("serial_number", mode="before")
    @classmethod
    def _serial_text(cls, value: Any) -> Any:
        text = "" if value is None else str(value).strip()
        return "" if text.upper() == "N/A" else text

    @field_validator("filament_id", mode="before")
    @classmethod
    def _filament_id_text(cls, value: Any) -> Any:
        return "" if value is None else str(value)


class SlotChoice(BaseModel):
    """One plate slot's spool, both Bambuddy ids: what the print picker submits (#87)
    and what it remembers per model (#78)."""

    slot_id: int
    spool_id: int


NozzleSize = Literal["0.2", "0.4", "0.6", "0.8"]
FlowType = Literal["standard", "high_flow"]
Tier = Literal["fine", "standard", "draft"]
#: How ScadBuddy ranks an H2C's nozzle rack (#836, spec 2026-10-01 §4). Here rather than
#: in ``scadbuddy/rack`` so the settings store can remember it per printer without
#: importing the ranking (which reaches the client, which imports the store).
RackAlgorithm = Literal["least_used", "oldest_first", "newest_first", "bambuddy"]
#: A printer with no remembered algorithm ranks by this (spec 2026-10-01 §4).
DEFAULT_ALGORITHM: RackAlgorithm = "least_used"


class NozzleChoice(BaseModel):
    """One extruder's nozzle in the spool-first print dialog (spec 2026-09-27 §4).

    Here rather than in ``resolver`` so the settings store can remember it per model
    without importing the resolver (which reaches the client, which imports the store).
    """

    size: NozzleSize
    flow: FlowType = "standard"


class AmsTray(BambuddyModel):
    """One AMS slot. ``remain`` is ``-1`` when the spool is not RFID-tagged, and the
    external spool arrives through ``PrinterStatus.vt_tray`` rather than an AMS."""

    id: int
    tray_color: str | None = None
    tray_type: str | None = None
    tray_sub_brands: str | None = None
    tray_id_name: str | None = None
    tray_info_idx: str | None = None
    remain: int = 0
    nozzle_temp_min: int | None = None
    nozzle_temp_max: int | None = None
    state: int | None = None
    exists: bool | None = None
    #: The printer's K-profile index and K value for the tray (#7276); a mistyped one reads
    #: as absent.
    cali_idx: int | None = None
    k: float | None = None
    #: The RFID tag's UID and the spool's UUID (#3818), all zeros for an untagged spool:
    #: OpenBambuAPI ``mqtt.md`` at ``cc383a2c``, the ``pushing.pushall`` example, and
    #: ``tests/bambuddy/recordings/printer-status-rack.json``. `spools.models` cleans them.
    #: Read in the backend only, by the SB tray resolution (`trays.seen_trays`): never in a
    #: status the API serves (#4336 review M6), so a dump of this model drops them.
    tag_uid: SkipJsonSchema[str | None] = Field(default=None, exclude=True)
    tray_uuid: SkipJsonSchema[str | None] = Field(default=None, exclude=True)

    @field_validator("cali_idx", mode="before")
    @classmethod
    def _cali_idx(cls, value: Any) -> Any:
        return _number(value, int)

    @field_validator("k", mode="before")
    @classmethod
    def _k(cls, value: Any) -> Any:
        return _number(value, float)


class DrySetting(BambuddyModel):
    """``ams.ams[].dry_setting``, an AMS unit's drying job: the filament, the temperature
    in degrees C and the duration in hours. A unit with no job sends ``""`` and ``-1``
    (measured 2026-12-01 on the H2C, firmware 01.03.00.00, with an MQTT ``pushall``:
    the AMS 2 Pro units sent ``-1``, the drying AMS-HT ``TPU``, 75 and 18); those read as
    ``None``."""

    dry_filament: str | None = None
    dry_temperature: int | None = None
    dry_duration: int | None = None

    @field_validator("dry_filament", mode="before")
    @classmethod
    def _filament(cls, value: Any) -> Any:
        return (value.strip() or None) if isinstance(value, str) else None

    @field_validator("dry_temperature", "dry_duration", mode="before")
    @classmethod
    def _positive(cls, value: Any) -> Any:
        number = _number(value, int)
        return number if number is not None and number >= 0 else None


class AmsUnit(BambuddyModel):
    """One AMS. ``id`` is the printer's own numbering and is **not** a list index: a
    single-slot AMS-HT reports ``id: 128`` and the units arrive unsorted, so an
    ``ams[n]`` lookup finds the wrong unit. Match on ``id``.
    """

    id: int
    humidity: int | None = None
    temp: float | None = None
    is_ams_ht: bool = False
    module_type: str = ""
    #: The unit's type, Bambu Studio's ``DevAmsType`` (`printers/ams_types.py`), from bits
    #: 0-3 of its report's ``info``; ``None`` when the report gives none.
    ams_type: int | None = None
    #: Minutes of drying left; 0 or absent when the unit is not drying. An AMS-HT that
    #: dries refuses ``ams_filament_setting`` (#9245, `ams_slots.guard`).
    dry_time: int | None = None
    #: The report's own ``humidity``, beside the percent in ``humidity``: Bambu's level
    #: code, whose scale is not verified (#9252).
    humidity_level: int | None = None
    #: The drying job the unit was set to; ``None`` when the report sets none.
    dry_setting: DrySetting | None = None
    #: ``dry_sf_reason``: codes whose meaning is not verified; ``[6]`` was seen while an
    #: AMS-HT dried (#9245).
    dry_sf_reason: list[int] = Field(default_factory=list)
    tray: list[AmsTray] = Field(default_factory=list)

    @field_validator("dry_time", "humidity_level", mode="before")
    @classmethod
    def _dry_time(cls, value: Any) -> Any:
        return _number(value, int)

    @field_validator("dry_setting", mode="before")
    @classmethod
    def _dry_setting(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return None
        setting = DrySetting.model_validate(value)
        return None if setting == DrySetting() else setting

    @field_validator("dry_sf_reason", mode="before")
    @classmethod
    def _dry_sf_reason(cls, value: Any) -> Any:
        if not isinstance(value, list):
            return []
        return [code for item in value if (code := _number(item, int)) is not None]

    @field_validator("humidity", mode="before")
    @classmethod
    def _humidity(cls, value: Any) -> Any:
        """A unit that sends ``""`` or text has no reading; it is still a unit (#6268)."""
        return _number(value, int)

    @field_validator("temp", mode="before")
    @classmethod
    def _temp(cls, value: Any) -> Any:
        return _number(value, float)


class FilaSwitch(BambuddyModel):
    """``PrinterStatus.fila_switch`` — the Filament Track Switch, when one is fitted."""

    installed: bool = False


def _number(value: Any, kind: type[int] | type[float]) -> int | float | None:
    """``value`` as ``kind``, or None when Bambuddy sent something that is not a number."""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        # OverflowError: an int too large for a float, which pydantic would not turn
        # into a ValidationError.
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return int(number) if kind is int else number


class HmsError(BambuddyModel):
    """One of ``status.hms_errors``: a Bambu HMS code with Bambuddy's description,
    which is ``null`` for a code it has no text for (measured on the recordings)."""

    code: str = ""
    full_code: str = ""
    severity: int | None = None
    description: str | None = None
    actions: list[str] = Field(default_factory=list)

    @field_validator("actions", mode="before")
    @classmethod
    def _actions(cls, value: Any) -> Any:
        return [str(action) for action in value or []] if isinstance(value, list) else []

    @field_validator("code", "full_code", mode="before")
    @classmethod
    def _text(cls, value: Any) -> Any:
        return "" if value is None else str(value)

    @field_validator("severity", mode="before")
    @classmethod
    def _severity(cls, value: Any) -> Any:
        return _number(value, int)

    @field_validator("description", mode="before")
    @classmethod
    def _description(cls, value: Any) -> Any:
        return value if isinstance(value, str) else None


class Heater(BaseModel):
    """A temperature in degrees C and its target; ``target`` is ``None`` when the heater is
    off (target 0)."""

    temp: int | None = None
    target: int | None = None


class ExtruderReading(BaseModel):
    """One entry of a LAN report's ``device.extruder.info`` (#9252): ``id`` 0 is the right
    extruder, 1 the left. ``slot_now``, ``slot_previous`` and ``slot_target`` are its
    ``snow``, ``spre`` and ``star`` as ``(ams_id, slot)`` (`printers/status.py`
    `decode_snow`); ``stat`` is a code whose meaning is not verified."""

    id: int
    heater: Heater
    slot_now: tuple[int, int] | None = None
    slot_previous: tuple[int, int] | None = None
    slot_target: tuple[int, int] | None = None
    stat: int | None = None


class Reading(BaseModel):
    """A raw report value by its report key: a fan's speed code, a light's mode."""

    key: str
    value: str


class PrinterSensors(BaseModel):
    """What a LAN report says of a printer's filament path and environment beyond the
    trays (#9252), from `printers/status.py` `printer_sensors`. Codes are kept raw where
    their meaning is not verified."""

    bed: Heater | None = None
    chamber: Heater | None = None
    extruders: list[ExtruderReading] = Field(default_factory=list)
    #: ``device.fila_switch``: its ``in``, ``out`` and ``stat`` codes.
    switch_in: list[int] = Field(default_factory=list)
    switch_out: list[int] = Field(default_factory=list)
    switch_stat: int | None = None
    hw_switch_state: int | None = None
    #: ``cooling_fan_speed``, ``big_fan1_speed``, ``big_fan2_speed``,
    #: ``heatbreak_fan_speed`` as the report sends them.
    fans: list[Reading] = Field(default_factory=list)
    #: ``device.airduct.modeCur``.
    airduct_mode: int | None = None
    #: ``lights_report``: each light's ``node`` and ``mode``.
    lights: list[Reading] = Field(default_factory=list)
    #: ``ams.tray_tar`` (the global tray the AMS moves to) and ``ams.ams_exist_bits``.
    tray_tar: int | None = None
    ams_exist_bits: str | None = None


class PrinterStatus(BambuddyModel):
    """``GET /api/v1/printers/{id}/status`` — live MQTT state, 60-odd fields deep.

    Only what a print decision needs is modelled. Two shapes are easy to get wrong:
    ``ams_switch_inlet`` is keyed by **stringified** AMS id (JSON has no integer keys),
    and ``nozzles`` is indexed by extruder, so ``nozzles[active_extruder]`` is the one
    that will print.
    """

    id: int
    name: str
    connected: bool
    state: str | None = None
    ams: list[AmsUnit] = Field(default_factory=list)
    ams_exists: bool = False
    vt_tray: list[AmsTray] = Field(default_factory=list)
    nozzles: list[NozzleInfo] = Field(default_factory=list)
    nozzle_rack: list[NozzleRackSlot] = Field(default_factory=list)
    active_extruder: int = 0
    ams_mapping: list[int] = Field(default_factory=list)
    #: ``{ams_id: extruder}`` on a printer without the Filament Track Switch; ``{}``
    #: with one, where ``ams_switch_inlet`` names the side instead (#469).
    ams_extruder_map: dict[str, int] = Field(default_factory=dict)
    ams_switch_inlet: dict[str, str] = Field(default_factory=dict)
    fila_switch: FilaSwitch | None = None
    current_plate_id: int | None = None
    #: The global tray the printer feeds from (255: none; #7153), and the AMS's own state,
    #: 0 when idle, 1 while it changes filament, 2 while it reads a tag
    #: (``backend/app/services/bambu_mqtt.py`` line 1292, maziggy/bambuddy v1.3.1).
    tray_now: int | None = None
    #: Each extruder's loaded slot as ``(ams_id, slot)``, by extruder id, from a LAN
    #: report's ``device.extruder.info[].snow`` (`printers/status.py` `extruder_loaded`):
    #: ``None`` for an extruder that holds nothing or a value not decoded, ``[]`` when the
    #: report names no two extruders' ``snow`` (#7276 P40). ``tray_now`` names only the
    #: active extruder's slot.
    extruder_loaded: list[tuple[int, int] | None] = Field(default_factory=list)
    ams_status_main: int | None = None
    #: What the printer is doing now, whoever started it (#977). ``progress`` is a
    #: percentage and ``remaining_time`` minutes, as Bambu's MQTT ``mc_percent`` and
    #: ``mc_remaining_time`` are; ``current_archive_id`` is Bambuddy's archive of the job.
    subtask_name: str | None = None
    current_print: str | None = None
    progress: float | None = None
    remaining_time: int | None = None
    layer_num: int | None = None
    total_layers: int | None = None
    current_archive_id: int | None = None
    #: ``None`` when Bambuddy sent something other than a bool (#3632): unknown, which
    #: /prints shows as "check the plate", never as a quiet "no".
    awaiting_plate_clear: bool | None = False
    cover_url: str | None = None
    hms_errors: list[HmsError] = Field(default_factory=list)
    #: The LAN report's sensors (#9252); read by the AMS view only, so a dump of this
    #: model drops them.
    sensors: SkipJsonSchema[PrinterSensors | None] = Field(default=None, exclude=True)

    # #2750 review: these are read on every status read (the print dialog's tray checks
    # too), only for /prints' cards, so a drifted field reads as unknown rather than
    # failing a print decision that never looks at it.
    @field_validator("progress", mode="before")
    @classmethod
    def _progress(cls, value: Any) -> Any:
        return _number(value, float)

    @field_validator(
        "remaining_time",
        "layer_num",
        "total_layers",
        "current_archive_id",
        "tray_now",
        "ams_status_main",
        mode="before",
    )
    @classmethod
    def _count(cls, value: Any) -> Any:
        return _number(value, int)

    @field_validator("subtask_name", "current_print", "cover_url", mode="before")
    @classmethod
    def _name(cls, value: Any) -> Any:
        return value if isinstance(value, str) else None

    @field_validator("awaiting_plate_clear", mode="before")
    @classmethod
    def _flag(cls, value: Any) -> Any:
        return value if isinstance(value, bool) else None

    @field_validator("hms_errors", mode="before")
    @classmethod
    def _hms(cls, value: Any) -> Any:
        return (
            [entry for entry in value if isinstance(entry, dict)] if isinstance(value, list) else []
        )


class AvailableFilament(BambuddyModel):
    """``GET /api/v1/printers/available-filaments?model=`` — deduplicated across every
    active printer of that model. ``model`` is a required query parameter.

    ``color`` here is ``#RRGGBBAA`` with a leading ``#``, while the AMS tray it came
    from spells the same colour ``RRGGBBAA`` without one.
    """

    type: str | None = None
    color: str | None = None
    tray_info_idx: str | None = None
    tray_sub_brands: str | None = None
    extruder_id: int | None = None


class Folder(BambuddyModel):
    """A row of ``GET /api/v1/library/folders``.

    **The list is a tree, not a flat list.** Bambuddy nests sub-folders inside their
    parent's ``children`` rather than returning them alongside it, so a folder linked to
    a project is invisible to a scan of the top level if it happens to live under
    another folder. :func:`walk` is what flattens it.
    """

    id: int
    name: str
    parent_id: int | None = None
    file_count: int | None = None
    project_id: int | None = None
    project_name: str | None = None
    archive_id: int | None = None
    is_external: bool = False
    #: When a file in it last changed (Bambuddy's ``latest_activity_at``): the picker's
    #: "modified" order (#3651). Bambuddy sends it naive UTC; the model reads it as aware
    #: UTC (`BambuddyModel`, #8654).
    latest_activity_at: datetime | None = None
    children: list[Folder] = Field(default_factory=list)

    def walk(self) -> list[Folder]:
        """This folder and every folder beneath it, depth first."""
        return [folder for _, folder in self.walk_with_depth()]

    def walk_with_depth(self, depth: int = 0) -> list[tuple[int, Folder]]:
        """:meth:`walk`, each folder with how deep it sits (``depth`` for this one)."""
        found = [(depth, self)]
        for child in self.children:
            found.extend(child.walk_with_depth(depth + 1))
        return found


class FolderCreate(BambuddyModel):
    """``POST /api/v1/library/folders/`` — note the trailing slash.

    The slashless ``/library/folders`` also exists and is the one ``folders()`` reads;
    both are real routes on 1.2.5.5, unlike ``/printers``.
    """

    name: str
    parent_id: int | None = None
    project_id: int | None = None


class FileUpdate(BambuddyModel):
    """``PUT /api/v1/library/files/{id}``: a partial update. Only the fields given are
    sent, and ``folder_id=0`` moves the file to the top level (Bambuddy's sentinel;
    see `BambuddyClient.annotate_library_file`)."""

    filename: str | None = None
    folder_id: int | None = None


class FolderUpdate(BambuddyModel):
    """``PUT /api/v1/library/folders/{id}``: a partial update; ``parent_id=0`` moves the
    folder to the top level."""

    name: str | None = None
    parent_id: int | None = None


class LibraryFile(BambuddyModel):
    """``POST /api/v1/library/files`` (``FileUploadResponse``) — the uploaded file —
    and ``GET /api/v1/library/files/{id}`` (``FileResponse``). ``folder_id`` and
    ``file_hash`` come only from the latter: after `upload_library_file` they are
    always None."""

    id: int
    filename: str
    file_type: str | None = None
    file_size: int | None = None
    thumbnail_path: str | None = None
    duplicate_of: int | None = None
    #: The folder the file sits in (``FileResponse``); the blob store deletes only files
    #: in a `Work/` folder it made (spec 2026-09-27 §6.3).
    folder_id: int | None = None
    #: SHA-256 of the file (``FileResponse.file_hash``). For a sliced file it equals the
    #: ``content_hash`` of the archive of each print of it (#306). The blob store still
    #: checks its own digest of what it reads back.
    file_hash: str | None = None
    #: The only free-text field a library file has, and one a person may have typed
    #: into — read before writing, never replaced wholesale.
    notes: str | None = None
    #: A file Bambuddy only indexes from an external folder: a delete drops its record
    #: for good instead of moving it to the trash (#2167).
    is_external: bool = False


class TrashedLibraryFile(BambuddyModel):
    """An item of ``GET /api/v1/library/trash`` (Bambuddy's ``TrashFile``, v1.2.5.5
    ``backend/app/schemas/library_trash.py``). ``folder_id`` is the folder the file was
    in when it was trashed, which Bambuddy's folder delete still cascades to."""

    id: int
    filename: str
    folder_id: int | None = None


class LibraryListRow(BambuddyModel):
    """A row of ``GET /api/v1/library/files/`` (Bambuddy's ``FileListResponse``;
    ``library-files-root.json``). ``file_type`` is ``"3mf"``, ``"gcode.3mf"`` for a
    sliced file, ``"stl"`` and so on."""

    id: int
    filename: str
    file_type: str
    folder_id: int | None = None
    file_size: int | None = None
    thumbnail_path: str | None = None
    print_count: int = 0
    sliced_for_model: str | None = None
    #: When it was added to the library. Bambuddy sends it naive UTC; the model reads it
    #: as aware UTC (`BambuddyModel`, #8654).
    created_at: datetime | None = None
    #: Indexed from an external folder: a delete cannot be undone (#2167).
    is_external: bool = False
    #: ScadBuddy's own library only (#6394): a print run's per-print copy or slice
    #: (``library_files.print_subject``), which its sweep trashes. Never Bambuddy's.
    per_print: bool = False
    #: ScadBuddy's own library only (#7073): the row's ``sha256``. Bambuddy's listing
    #: states no hash; its ``GET /library/files/{id}`` does (`LibraryFile.file_hash`).
    #: Lowercase hex, the case a listing's pinned sha256 has.
    file_hash: str | None = None

    @field_validator("file_hash")
    @classmethod
    def _lowercase_hash(cls, value: str | None) -> str | None:
        return value.lower() if value is not None else None


class LibraryPlate(BambuddyModel):
    """One plate of ``GET /api/v1/library/files/{id}/plates``."""

    index: int
    name: str | None = None
    has_thumbnail: bool = False


class LibraryPlates(BambuddyModel):
    """``GET /api/v1/library/files/{id}/plates``. Bambuddy's OpenAPI declares no schema
    for it (its 200 is ``{}``); this is the recorded shape. An STL, or a 3MF that
    carries no plate metadata, answers ``plates: []``."""

    file_id: int
    plates: list[LibraryPlate] = Field(default_factory=list)
    is_multi_plate: bool = False


class MoveSkip(BambuddyModel):
    """One of ``POST /api/v1/library/files/move``'s ``skipped_reasons``: ``code`` is
    ``not_owner``, ``source_readonly`` or a relocation's own (a name taken on the NAS, a
    file no longer on disk), ``reason`` the sentence Bambuddy gives."""

    file_id: int
    code: str | None = None
    reason: str | None = None


class MoveResult(BambuddyModel):
    """``POST /api/v1/library/files/move`` (no response schema in the OpenAPI; read off
    Bambuddy's ``move_files``): how many it moved and why it skipped the rest. An id it
    does not have is neither."""

    moved: int = 0
    skipped: int = 0
    skipped_reasons: list[MoveSkip] = Field(default_factory=list)


class SliceRequest(BambuddyModel):
    """``POST /api/v1/library/files/{id}/slice``.

    Note ``plate``, not ``plate_id`` — the queue route is the one that spells it
    ``plate_id``.
    """

    printer_preset: PresetRef
    process_preset: PresetRef
    filament_presets: list[PresetRef] = Field(default_factory=list)
    filament_colours: list[str] = Field(default_factory=list)
    bed_type: str | None = None
    plate: int = 1
    use_embedded_settings: bool = False
    #: Process settings written over the process preset for this slice, as Bambuddy's
    #: ``{option_key: value}`` map; ``None`` leaves the preset as it is. A per-extruder
    #: option (``outer_wall_speed`` on an H2C) is a list, one value per variant (#717).
    process_overrides: dict[str, ProcessValue] | None = None

    @property
    def preset_key(self) -> str:
        """What makes two slices of the same source the same slice (#316).

        The printer, process and filament presets — the preset triple — plus the plate
        and the plate type: a slice of plate 2, or for another plate type, is a
        different file even with the same presets. Process overrides (#770) are
        appended, so a slice without any keeps the key it always had. Recorded as
        :attr:`~scadbuddy.library.outputs.SlicedCopy.preset_key`.
        """
        filaments = ",".join(f"{ref.source}:{ref.id}" for ref in self.filament_presets)
        key = (
            f"{self.printer_preset.source}:{self.printer_preset.id}"
            f"/{self.process_preset.source}:{self.process_preset.id}"
            f"/{filaments}/plate{self.plate}/{self.bed_type or ''}"
        )
        if self.process_overrides:
            key += "/" + ",".join(
                # Each value as JSON, so a list and a string, or a value holding a
                # separator, can never key the same slice (#2804, #3585 review).
                f"{k}={json.dumps(v)}"
                for k, v in sorted(self.process_overrides.items())
            )
        return key


class PresetValues(BambuddyModel):
    """``GET /slicer/preset-values``: a process preset's effective values, its
    ``inherits:`` chain flattened by Bambuddy's slicer sidecar. ``resolved`` is false,
    with ``values`` empty and a ``reason`` (``sidecar_unavailable``,
    ``preset_unresolved``, ``not_configured`` …), whenever they cannot be read; it is
    never an error (``slicer_presets.py``)."""

    resolved: bool = False
    values: dict[str, Any] = Field(default_factory=dict)
    reason: str | None = None


#: :attr:`PresetValues.reason` for a preset the image's BBL tree does not offer, from a
#: native run's reader (``slicing/values.py``, #3818 tier A); never Bambuddy's.
NOT_IN_PROFILES = "not_in_profiles"


class SliceJobAccepted(BambuddyModel):
    job_id: int
    status: str | None = None
    status_url: str | None = None


class SliceResult(BambuddyModel):
    library_file_id: int | None = None
    name: str | None = None
    print_time_seconds: float | None = None
    filament_used_g: float | None = None


class SliceJob(BambuddyModel):
    """``GET /api/v1/slice-jobs/{id}``. Bambuddy leaves this one untyped in its own
    OpenAPI, so every field past ``status`` is optional.

    A failure arrives as ``error_status`` (the HTTP status) and ``error_detail``
    (``HTTPException.detail``, which may be a dict or list rather than a string) — see
    Bambuddy's ``backend/app/api/routes/slice_jobs.py``. ``error``/``error_message`` are
    kept as fallbacks only.
    """

    id: int | None = None
    status: SliceStatus | str
    #: The file it slices (``library_file`` jobs) and when Bambuddy created the job:
    #: its job ids live in memory and start from 1 again after a restart, so these
    #: tell one job from another of the same id (#2169).
    kind: str | None = None
    source_id: int | None = None
    created_at: str | None = None
    error_status: int | None = None
    error_detail: Any = None
    error: str | None = None
    error_message: str | None = None
    result: SliceResult | None = None

    @property
    def finished(self) -> bool:
        return self.status in ("completed", "failed")

    @property
    def failure(self) -> str | None:
        if self.status != "failed":
            return None
        detail = self.error_detail
        if detail is not None and not isinstance(detail, str):
            detail = json.dumps(detail)
        if reason := detail or self.error or self.error_message:
            return reason
        if self.error_status is not None:
            return f"Bambuddy did not say why (HTTP {self.error_status})"
        return "Bambuddy did not say why"


class KProfile(BambuddyModel):
    """A row of a printer's K table, ``GET /api/v1/printers/{id}/kprofiles/`` (``KProfile``
    in Bambuddy's schema): the flow-dynamics value the printer holds for one filament and
    nozzle. ``k_value`` stays a string, as Bambuddy sends it (#6625)."""

    slot_id: int
    extruder_id: int = 0
    nozzle_id: str
    nozzle_diameter: str
    filament_id: str
    name: str
    k_value: str
    setting_id: str | None = None
    #: Bambuddy's defaults (``backend/app/schemas/kprofile.py``, v1.3.1, #7154).
    n_coef: str = "0.000000"
    ams_id: int = 0
    tray_id: int = -1


class KProfileTable(BambuddyModel):
    """``GET /api/v1/printers/{id}/kprofiles/``'s answer: the rows for one nozzle."""

    profiles: list[KProfile] = Field(default_factory=list)
    nozzle_diameter: str | None = None
    #: How many extruders the printer has, from ScadBuddy's stored report (#7276, P54):
    #: the LAN route fills it; None where nothing says (Bambuddy's own answer).
    extruders: int | None = None


class KProfileWriteResult(BambuddyModel):
    """A K-profile write's answer (#7154): ``{success, confirmed, message}`` for a set, a
    batch and a delete, where ``confirmed`` is false when the printer sent no
    acknowledgement in time; ``{success, message}`` for a note's set and delete
    (``backend/app/api/routes/kprofiles.py``, maziggy/bambuddy v1.3.1)."""

    success: bool
    confirmed: bool | None = None
    message: str = ""


class KProfileNotes(BambuddyModel):
    """``GET /api/v1/printers/{id}/kprofiles/notes`` (``KProfileNoteResponse``): each
    note by the key Bambuddy's page stores it under (#7154)."""

    notes: dict[str, str] = Field(default_factory=dict)


class SpoolKProfile(BambuddyModel):
    """A spool's K-profile, as ``GET /inventory/spools`` nests it: the preset it names
    (#6136), and the calibration a spool type imports (#6714). The fields are
    ``SpoolKProfileResponse`` in the live Bambuddy's OpenAPI (read 2026-11-20;
    ``tests/bambuddy/recordings/openapi/sync-routes.json``, v1.3.1); each is optional
    here, so a row without them still reads."""

    id: int | None = None
    spool_id: int | None = None
    #: Bambuddy's printer id, which a ScadBuddy printer links (``bambuddy_printer_id``).
    printer_id: int | None = None
    extruder: int | None = None
    nozzle_diameter: str | None = None
    nozzle_type: str | None = None
    k_value: float | None = None
    name: str | None = None
    cali_idx: int | None = None
    setting_id: str | None = None
    created_at: datetime | None = None


class SpoolSupplier(BambuddyModel):
    """One of a spool's supplier links, as ``GET /inventory/spools`` nests it: Bambuddy's
    ``SpoolSupplierResponse`` (``sync-routes.json``, v1.3.1). ``supplier_id`` names a
    :class:`BbSupplier`; at most one link is the purchase source."""

    id: int | None = None
    supplier_id: int
    supplier_name: str | None = None
    supplier_article_number: str | None = None
    quoted_price_per_kg: float | None = None
    is_purchase_source: bool = False


class BbSupplier(BambuddyModel):
    """A row of ``GET /api/v1/inventory/suppliers``: Bambuddy's ``SupplierResponse``
    (``sync-routes.json``, v1.3.1). Its time is naive UTC and reads as UTC."""

    id: int
    name: str
    website: str | None = None
    customer_number: str | None = None
    note: str | None = None
    updated_at: datetime | None = None


class BbLocation(BambuddyModel):
    """A row of ``GET /api/v1/inventory/locations``: Bambuddy's ``LocationResponse``
    (``sync-routes.json``, v1.3.1). Its time is naive UTC and reads as UTC."""

    id: int
    name: str
    identifier: str | None = None
    updated_at: datetime | None = None


class CatalogFilament(BambuddyModel):
    """A row of ``GET /api/v1/filament-catalog/`` (``FilamentResponse`` in Bambuddy's
    ``backend/app/schemas/filament.py`` at v1.3.2b1-daily.20261113): a filament type
    with its cost and properties, not a spool. ``density`` is g/cm³."""

    id: int
    name: str
    type: str
    brand: str | None = None
    color_hex: str | None = None
    density: float | None = None


class Spool(BambuddyModel):
    """A row of ``GET /api/v1/inventory/spools`` — Bambuddy's own spool inventory.

    Two fields read the opposite way to how they are named. ``rgba`` is ``RRGGBBAA``
    **without** a leading ``#``, matching the AMS tray it was scanned from and not the
    ``#RRGGBBAA`` ``available-filaments`` answers with. And ``nozzle_temp_min/max`` are
    ``null`` on every row of the live instance — the real window comes from the AMS tray
    for a loaded spool, or from the spool's filament preset; see ``filaments.py``.

    ``weight_used`` counts the filament gone, so what is left is
    :attr:`remaining_g` — ``label_weight`` is the *label*, not the remainder.
    """

    id: int
    material: str
    subtype: str | None = None
    color_name: str | None = None
    rgba: str | None = None
    #: Comma-separated 6- or 8-digit stops of a multi-colour spool, and its swatch
    #: effect (#6209; ``models/spool.py`` at
    #: https://github.com/maziggy/bambuddy/blob/1aa7bce166682fde929fec0d535bdaaa22685aad/backend/app/models/spool.py).
    extra_colors: str | None = None
    effect_type: str | None = None
    brand: str | None = None
    label_weight: int = 0
    core_weight: int = 0
    weight_used: float = 0.0
    slicer_filament: str | None = None
    slicer_filament_name: str | None = None
    nozzle_temp_min: int | None = None
    nozzle_temp_max: int | None = None
    category: str | None = None
    storage_location: str | None = None
    location_id: int | None = None
    #: When Bambuddy archived the spool; naive UTC as its other times, read as UTC (#6707).
    archived_at: datetime | None = None
    #: What the spool cost per kilogram, in Bambuddy's currency setting; ``None`` when
    #: nobody entered a price (#785).
    cost_per_kg: float | None = None
    #: The RFID tag's UID and the spool's UUID, as the AMS read them (#3818); all zeros,
    #: or ``None``, for a spool with no tag (``tests/bambuddy/recordings/inventory-spools.json``).
    tag_uid: str | None = None
    tray_uuid: str | None = None
    #: Its pressure-advance calibrations, each with its printer, extruder, nozzle and K
    #: value and the ``setting_id`` of the preset it was made with (#6136, #6265;
    #: ``SpoolKProfileResponse`` in Bambuddy's ``backend/app/schemas/spool.py`` at
    #: v1.3.2b1-daily.20261113, and in ``sync-routes.json`` at v1.3.1).
    k_profiles: list[SpoolKProfile] = Field(default_factory=list)
    #: The free note, the low-stock threshold in percent and the supplier links
    #: (``SpoolResponse`` in ``sync-routes.json``, v1.3.1; #6265).
    note: str | None = None
    low_stock_threshold_pct: int | None = None
    suppliers: list[SpoolSupplier] = Field(default_factory=list)
    #: What ScadBuddy's import reads (#6261, spec §8.1): the product code ScadBuddy's
    #: spool type keeps as ``code`` (beside ``extra_colors`` and ``effect_type`` above),
    #: Bambuddy's spool catalog entry of the core, when the row last changed, the last
    #: scale reading (gross, the core included: ``backend/app/models/spool.py`` line 43 at
    #: https://github.com/maziggy/bambuddy/tree/1aa7bce166682fde929fec0d535bdaaa22685aad),
    #: the last drying and the weight lock. Bambuddy's times are naive UTC
    #: (``created_at``/``updated_at`` in ``tests/bambuddy/recordings/inventory-spools.json``);
    #: these read as UTC.
    material_number: str | None = None
    core_weight_catalog_id: int | None = None
    updated_at: datetime | None = None
    last_scale_weight: int | None = None
    last_weighed_at: datetime | None = None
    last_dried_at: datetime | None = None
    weight_locked: bool = False
    #: How the tag was read and who wrote the link (#6264): ``SpoolResponse.tag_type`` and
    #: ``data_origin`` in ``tests/bambuddy/recordings/openapi/rfid-routes.json`` (v1.3.1).
    tag_type: str | None = None
    data_origin: str | None = None
    #: When Bambuddy made the row (``SpoolResponse.created_at``, ``sync-routes.json``,
    #: v1.3.1): the pull leaves a row made after an open create intent to the push
    #: (#6265 Decision 10).
    created_at: datetime | None = None
    #: #7149: whether it was added full, when its tag was written (Bambuddy's field;
    #: ScadBuddy's phone page sets its own ``tag_encoded_at``),
    #: and ``weight_used`` when its consumed counter was last reset: BB's "Total
    #: consumed" is ``weight_used - weight_used_baseline``
    #: (``SpoolResponse`` in ``sync-routes.json``; ``models/spool.py`` lines 37-50 and 85
    #: at https://github.com/maziggy/bambuddy/blob/v1.3.1/backend/app/models/spool.py).
    added_full: bool | None = None
    encode_time: datetime | None = None
    weight_used_baseline: float = 0.0

    @property
    def remaining_g(self) -> float:
        """What the label says minus what has been used, floored at zero."""
        return max(0.0, float(self.label_weight) - self.weight_used)


class SpoolUsage(BambuddyModel):
    """A row of ``GET /api/v1/inventory/usage`` (#6263): what one print took from one
    spool. The shape is Bambuddy's ``SpoolUsageHistoryResponse`` (``id``, ``spool_id``,
    ``printer_id``, ``print_name``, ``weight_used``, ``percent_used``, ``status``,
    ``cost``, ``created_at``; Bambuddy 1.2.6b1, read from the live instance on
    2026-11-15, plan ``docs/superpowers/plans/2026-11-15-filament-capture.md`` "What a
    read-only probe of the live Bambuddy showed"). BB keeps one row per spool per print,
    ScadBuddy's own LAN prints included, with SB's ``subtask_name`` as ``print_name``;
    a failed print keeps its partial grams. ``created_at`` is naive UTC, the same
    instant as the spool's ``updated_at`` (spec §8.2); it reads as UTC."""

    id: int
    spool_id: int
    printer_id: int | None = None
    print_name: str | None = None
    weight_used: float
    percent_used: float | None = None
    status: str | None = None
    created_at: datetime


class AppMessageResult(BambuddyModel):
    """``POST /api/v1/notifications/app-message``'s answer (#6646): how many channels the
    message was handed to. Bambuddy 1.3.1's ``AppMessageResult``, read from its OpenAPI
    on 2026-11-21."""

    channels: int


class HaEntity(BambuddyModel):
    """A row of ``GET /api/v1/location-ha-sensors/entities`` (#6268): Bambuddy's
    ``HADisplayEntity``, a Home Assistant entity and its state as text (``unavailable``,
    ``unknown`` and the like included; ``null`` for none). Bambuddy 1.3.1, read from its
    OpenAPI on 2026-11-18. It carries no time of change."""

    entity_id: str
    friendly_name: str | None = None
    state: str | None = None
    domain: str | None = None
    device_class: str | None = None
    unit_of_measurement: str | None = None


class SpoolFilamentPreset(BambuddyModel):
    """A row of ``GET /api/v1/inventory/spools/{id}/filament-presets``.

    One per printer model and nozzle size. A spool's own ``slicer_filament`` is only its
    default — typically the 0.4 nozzle's — so a print on another nozzle needs the
    row that matches it (#161).
    """

    printer_model: str | None = None
    nozzle_diameter: str | None = None
    slicer_filament: str
    slicer_filament_name: str | None = None


class SpoolCatalogEntry(BambuddyModel):
    """``GET /api/v1/inventory/catalog`` — one empty-spool entry (``CatalogEntry`` in
    Bambuddy 1.2.6b1's OpenAPI, spec 2026-11-14 §3): ``weight`` is the empty spool's grams.
    A spool's ``core_weight_catalog_id`` names one. Recording:
    ``tests/bambuddy/recordings/inventory-catalog.json``."""

    id: int
    name: str
    #: Grams; the pull rounds a fractional one to whole grams.
    weight: int | float


class BbColour(BambuddyModel):
    """``GET /api/v1/inventory/colors`` — one entry of Bambuddy's colour catalog
    (``ColorEntryResponse`` in ``backend/app/api/routes/inventory.py``, lines 470-481 at
    https://github.com/maziggy/bambuddy/tree/b7d894b57c0a373f66dc0de49680865b02b3aae5; its
    OpenAPI in 1.2.6b1 names the route only). ``hex_color`` is ``#RRGGBB`` or
    ``#RRGGBBAA``; ``extra_colors`` is BB's comma-separated hex stops. The pull fills the
    colour catalog from it (#6907)."""

    id: int
    manufacturer: str
    color_name: str
    hex_color: str
    material: str | None = None
    is_default: bool = False
    extra_colors: str | None = None
    effect_type: str | None = None


class SpoolAssignment(BambuddyModel):
    """``GET /api/v1/inventory/assignments`` — which spool sits in which tray.

    The nested ``spool`` is the whole :class:`Spool`, so listing assignments alone is
    enough to render the loaded set; the flat inventory is still needed for the rest.
    """

    id: int
    spool_id: int
    printer_id: int
    printer_name: str | None = None
    ams_id: int
    tray_id: int
    spool: Spool | None = None
    #: What Bambuddy saw in the tray when it assigned the spool (#3818):
    #: ``tests/bambuddy/recordings/inventory-assignments.json``.
    fingerprint_type: str | None = None
    fingerprint_color: str | None = None


class FilamentGroup(BambuddyModel):
    """A sliced filament's hotend group (#836): ``filament-requirements``' ``group``,
    read from the sliced 3MF. Measured 2026-10-01 on library file 228:
    ``{on_rack: true, nozzle_diameter: "0.20", volume_type: "Standard",
    filament_color: "#00B1B7"}``. An unsliced upload answers ``null`` (spec §5)."""

    on_rack: bool = False
    nozzle_diameter: str = ""
    volume_type: str = ""
    filament_color: str = ""

    @field_validator("nozzle_diameter", "volume_type", "filament_color", mode="before")
    @classmethod
    def _text(cls, value: Any) -> Any:
        return "" if value is None else str(value)


class FilamentRequirement(BambuddyModel):
    """One slot of ``GET /api/v1/library/files/{id}/filament-requirements``.

    ``slot_id`` is **1-based** — Bambuddy's ``ams_mapping`` is indexed by
    ``slot_id - 1``. ``used_grams`` is ``0`` on a 3MF that has never been sliced, which
    means *unknown*, not *none*: ScadBuddy uploads an unsliced plate, so this is the
    normal answer before a run, not an error.
    """

    slot_id: int
    type: str | None = None
    color: str | None = None
    used_grams: float = 0.0
    used_meters: float = 0.0
    used_in_plate: bool = True
    #: The slicer's filament group (#836): one group is one hotend, and several
    #: filaments can share it. Both are ``None`` on an unsliced upload.
    group_id: int | None = None
    group: FilamentGroup | None = None
    #: The slot's filament preset by name, the project's ``filament_settings_id`` entry
    #: (#9876); read from the file by ScadBuddy, never in Bambuddy's answer.
    preset: str | None = None


class FilamentRequirements(BambuddyModel):
    file_id: int | None = None
    filename: str | None = None
    plate_id: int | None = None
    filaments: list[FilamentRequirement] = Field(default_factory=list)


class SlotMaterial(BambuddyModel):
    """One loaded slot of ``GET /api/v1/printers/{id}/inventory-remain``.

    This is the single most useful join in the whole flow, and it is Bambuddy's own:
    ``global_tray_id`` is the number ``ams_mapping`` carries (``ams_id * 4 + tray_id``,
    or the AMS id itself at 128+, or 254/255 for an external spool), ``remaining_g`` is
    Bambuddy's reconciliation of the AMS against the inventory, and ``extruder`` says
    which extruder the slot actually feeds — so the filament-switcher question is
    answered by reading it rather than by decoding ``ams_switch_inlet``'s A/B.
    """

    ams_id: int
    tray_id: int
    global_tray_id: int
    material_key: str | None = None
    remaining_g: float | None = None
    extruder: int | None = None
    spool: dict[str, Any] | None = None


class InventoryRemain(BambuddyModel):
    """``GET /api/v1/printers/{id}/inventory-remain``.

    ``inventory_remain_g`` is keyed by **stringified** ``global_tray_id``; JSON has no
    integer keys, the same trap ``ams_switch_inlet`` sets.
    """

    inventory_remain_g: dict[str, float] = Field(default_factory=dict)
    slot_materials: list[SlotMaterial] = Field(default_factory=list)


class QueueItem(BambuddyModel):
    """``POST /api/v1/queue/``, ``GET /api/v1/queue/{id}`` and a row of ``GET
    /api/v1/queue/`` — the same schema.

    ``waiting_reason`` is the field that explains a queued item that is not printing,
    and it is Bambuddy's own sentence ("No active H2C printers in …"). It is separate
    from ``error_message``: waiting is not failing, and conflating the two turns every
    normal queue wait into an error on the send bar.
    """

    id: int
    printer_id: int | None = None
    printer_name: str | None = None
    #: Filled in once the print has produced one; this is what a project's timeline and
    #: BOM read, and it is why archives are attached after the print rather than at it.
    archive_id: int | None = None
    library_file_id: int | None = None
    library_file_name: str | None = None
    position: int | None = None
    status: str | None = None
    plate_id: int | None = None
    waiting_reason: str | None = None
    error_message: str | None = None
    started_at: datetime | None = None
    completed_at: datetime | None = None
    # What the farm's queue view reads (#1912).
    archive_name: str | None = None
    #: A model-targeted item waits for any idle printer of this model.
    target_model: str | None = None
    sliced_for_model: str | None = None
    scheduled_time: datetime | None = None
    manual_start: bool = False
    filament_short: bool = False
    print_time_seconds: int | None = None
    filament_used_grams: float | None = None
    filament_type: str | None = None
    filament_color: str | None = None
    #: The build plate to mount (Bambuddy's ``bed_type``, #1281 there).
    bed_type: str | None = None
    #: One global AMS tray id per filament slot of the plate, ``-1`` for a slot no tray
    #: feeds or an external spool (``printers/ams_mapping.py``); ``None`` when Bambuddy
    #: picks the trays at dispatch.
    ams_mapping: list[int] | None = None
    batch_name: str | None = None
    created_at: datetime | None = None
    #: Bambuddy's paths on its own disk of the item's thumbnails (#3742), set only when
    #: it has one: Bambuddy's ``PrintQueueItemResponse`` at maziggy/bambuddy f9080d1,
    #: ``backend/app/schemas/print_queue.py`` lines 232-241. Read only to say whether
    #: there is a thumbnail to show (`bambuddy/pictures.py`), and never forwarded.
    library_file_thumbnail: str | None = Field(default=None, exclude=True)
    archive_thumbnail: str | None = Field(default=None, exclude=True)
    #: Bambuddy soft-deleted the archive: its files, the thumbnail too, are gone.
    archive_deleted: bool = Field(default=False, exclude=True)


class ArchiveStats(BambuddyModel):
    """``GET /api/v1/archives/stats`` (``ArchiveStats``): the farm's totals over its
    archives, optionally within a date window. The per-printer maps are keyed by the
    **stringified** printer id, as JSON keys must be."""

    total_prints: int
    successful_prints: int
    failed_prints: int
    cancelled_prints: int = 0
    total_print_time_hours: float
    total_filament_grams: float
    total_cost: float
    prints_by_filament_type: dict[str, int] = Field(default_factory=dict)
    prints_by_printer: dict[str, int] = Field(default_factory=dict)
    printer_names: dict[str, str] = Field(default_factory=dict)
    #: Percent: how close the slicer's estimate came to the actual time.
    average_time_accuracy: float | None = None
    time_accuracy_by_printer: dict[str, float] | None = None
    total_energy_kwh: float = 0.0
    total_energy_cost: float = 0.0
    total_wear_cost: float = 0.0


class ExternalLink(BambuddyModel):
    id: int
    name: str
    url: str
    icon: str = "link"
    open_in_new_tab: bool = False
    sort_order: int | None = None


class Project(BambuddyModel):
    """``GET /api/v1/projects/`` and ``GET|POST /api/v1/projects/{id}``.

    One model for both: the list route returns roll-up counters the single-project
    route does not, so they default rather than being required.
    """

    id: int
    name: str
    description: str | None = None
    color: str | None = None
    status: str
    priority: str = "normal"
    tags: str | None = None
    url: str | None = None
    parent_id: int | None = None
    archive_count: int = 0
    queue_count: int = 0
    total_items: int = 0
    completed_count: int = 0
    #: When it was made (#3651: a project with no folder yet sorts by it). Bambuddy sends
    #: it naive UTC; the model reads it as aware UTC (`BambuddyModel`, #8654).
    created_at: datetime | None = None


class ProjectCreate(BambuddyModel):
    """``POST /api/v1/projects/``. ``tags`` is a comma-separated string, not a list."""

    name: str
    description: str | None = None
    color: str | None = None
    tags: str | None = None
    priority: str = "normal"
    parent_id: int | None = None
    url: str | None = None


class QueueItemCreate(BambuddyRequest):
    """``POST /api/v1/queue/`` — Bambuddy's ``PrintQueueItemCreate`` in full.

    Every default here is Bambuddy's own, so an unset field and an omitted one mean the
    same thing. Two are worth stating because the earlier ScadBuddy send overrode them:
    ``bed_levelling`` and ``flow_cali`` default to ``"auto"``, and they are three-way
    enums — a bool is a 422.

    ``variants`` is the one field of the upstream schema left out: it drives multi-colour
    variant expansion, which nothing in ScadBuddy produces.
    """

    printer_id: int | None = None
    #: Model-based assignment: set these *instead* of ``printer_id`` to let Bambuddy
    #: pick any printer of that model.
    target_model: str | None = None
    target_location: str | None = None
    required_filament_types: list[str] | None = None
    #: Per-slot overrides, passed through as Bambuddy defines them.
    filament_overrides: list[dict[str, Any]] | None = None
    archive_id: int | None = None
    library_file_id: int | None = None
    #: Sent naive UTC, as Bambuddy stores it (`BambuddyRequest`, #8654).
    scheduled_time: datetime | None = None
    require_previous_success: bool = False
    auto_off_after: bool = False
    manual_start: bool = False
    insert_at_top: bool = False
    insert_position: int | None = None
    skip_filament_check: bool = False
    #: One AMS slot index per filament slot of the plate.
    ams_mapping: list[int] | None = None
    plate_id: int | None = None
    bed_levelling: CalibrationMode = "auto"
    flow_cali: CalibrationMode = "auto"
    vibration_cali: bool = True
    layer_inspect: bool = False
    timelapse: bool = False
    use_ams: bool = True
    nozzle_offset_cali: CalibrationMode = "auto"
    preheat_override: PreheatOverride = "inherit"
    preheat_chamber_target_override: int | None = None
    gcode_injection: bool = False
    quantity: int = 1
    batch_id: int | None = None
    project_id: int | None = None
    cost_center_id: int | None = None
    estimated_cost: float | None = None
    #: Rack position (1-6) per **filament group id**, the stringified ``group_id`` of
    #: ``filament-requirements`` on the sliced file (spec 2026-10-01 §2). Not an
    #: extruder index. Bambuddy re-checks it against the live rack at dispatch.
    nozzle_rack_choice: dict[str, int] | None = None
    cleanup_library_after_dispatch: bool = False
