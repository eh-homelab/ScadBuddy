"""The event kinds the costing tables publish (#10450, spec 2026-12-14 §3.3), and those of what
surrounds the spool ledger (#11616; `migrations/*_spool_events.sql`). Payloads are ids, kinds and
states only: a flow reads the spool, the type or the setting with its tools."""

from __future__ import annotations

from typing import Literal, get_args
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowAction, RowFacts, row_event
from scadbuddy.filament.models import EventKind, TagKind

_AREA: Area = "Spools and filament"

#: The settings `settings_price_publish` (migration `20261205T1145Z_price_book_events_retention`)
#: publishes `price_settings.changed` for.
PRICE_SETTING_NAMES: frozenset[str] = frozenset(
    {
        "price_book_spool_cost",
        "price_book_auto_update",
        "filament_default_cost_per_kg",
        "orders_currency",
    }
)

#: `ams_reading` is booked each time a tray's percent changes while a printer runs, so a
#: trigger may not name it.
_MATCHABLE_LEDGER_KINDS = frozenset(get_args(EventKind)) - {"ams_reading"}


class SpoolChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    spool_id: UUID
    event_id: UUID
    event_kind: EventKind


class SpoolTypeChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    type_id: UUID | None


class PriceSettingsChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    name: str


CatalogList = Literal[
    "brand",
    "category",
    "colour",
    "effect",
    "insert_material",
    "insert_type",
    "location_kind",
    "material",
    "subtype",
]
ColourSyncState = Literal["running", "done", "unchanged", "failed"]
ProfileFetchStatus = Literal["running", "imported", "partial", "failed"]
SensorKind = Literal["humidity", "temperature"]
TagJobKind = Literal["read", "write"]
TagJobState = Literal["pending", "armed", "done", "failed", "expired", "cancelled"]
TagReadSource = Literal["tag", "phone", "app", "agent", "ams"]
SyncOutcome = Literal["failing", "working"]
OverrideState = Literal["on", "off", "blocked"]


class SpoolLocationFacts(RowFacts):
    spool_location_id: UUID
    parent_id: UUID | None = None
    printer_id: UUID | None = None


class FilamentCatalogFacts(RowFacts):
    filament_catalog_id: UUID
    list: CatalogList


class ColourSyncFacts(RowFacts):
    filament_colour_sync_id: UUID
    source: str
    state: ColourSyncState


class SpoolTypeEditedFacts(RowFacts):
    spool_type_id: UUID


class FilamentPresetFacts(RowFacts):
    filament_preset_id: int
    type_id: UUID | None = None


class ProfileFetchFacts(RowFacts):
    filament_profile_fetch_id: UUID
    type_id: UUID
    status: ProfileFetchStatus | None = None


class LocationSensorFacts(RowFacts):
    location_sensor_id: UUID
    location_id: UUID
    sensor_kind: SensorKind


class FilamentTagFacts(RowFacts):
    filament_tag_id: UUID
    #: None when a part of the tag changed.
    tag_kind: TagKind | None = None


class FilamentTagReadFacts(RowFacts):
    filament_tag_id: UUID
    read_id: UUID
    source: TagReadSource
    printer_id: UUID | None = None


class FilamentTagJobFacts(RowFacts):
    filament_tag_job_id: UUID
    job_kind: TagJobKind
    state: TagJobState


class LabelSheetFacts(RowFacts):
    label_sheet_id: UUID


class FilamentPriceFacts(RowFacts):
    filament_price_id: str


class FilamentSyncFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    pass_id: UUID
    outcome: SyncOutcome


class RfidOverrideFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    state: OverrideState


_SENSOR_KINDS = {"sensor_kind": frozenset(get_args(SensorKind))}
_WITH_ARCHIVE: tuple[RowAction, ...] = ("created", "updated", "archived", "restored", "deleted")

EVENT_KINDS: list[EventKindSpec] = [
    EventKindSpec(
        "spool.changed",
        "When a spool's record changes",
        SpoolChangedFacts,
        {"spool": "spool_id"},
        {"event_kind": _MATCHABLE_LEDGER_KINDS},
        frozenset({"event_kind"}),
        area="Spools and filament",
        about="A spool's history got an entry: made, loaded, moved, weighed, used or archived.",
    ),
    EventKindSpec(
        "spool_type.changed",
        "When a spool type changes",
        SpoolTypeChangedFacts,
        {"spool_type": "type_id"},
        area="Spools and filament",
        about="A spool type was made, or its cost, material, brand or colour changed.",
    ),
    row_event(
        "spool_type.edited",
        "When a spool type's details change",
        SpoolTypeEditedFacts,
        area=_AREA,
        about="Anything else of a spool type changed: its name, note, temperatures, presets or"
        " K values, or it was archived. What its cost depends on is `spool_type.changed`.",
        subjects={"spool_type": "spool_type_id"},
        actions=("updated", "archived", "restored"),
    ),
    row_event(
        "spool_location.changed",
        "When a place for spools changes",
        SpoolLocationFacts,
        area=_AREA,
        about="A shelf, a box, a dry box or a printer's slot was added, renamed, moved or archived."
        " A spool that moves is `spool.changed`.",
        subjects={"location": "spool_location_id"},
        actions=_WITH_ARCHIVE,
    ),
    row_event(
        "filament_catalog.changed",
        "When the filament lists change",
        FilamentCatalogFacts,
        area=_AREA,
        about="A brand, a material, a colour or another entry that spool types are described with"
        " was added, changed or archived. A colour that a catalogue sync wrote raises none.",
        actions=_WITH_ARCHIVE,
        matchable={"list": frozenset(get_args(CatalogList))},
    ),
    row_event(
        "filament_colour_sync.changed",
        "When a colour catalogue sync starts or ends",
        ColourSyncFacts,
        area=_AREA,
        about="A read of a maker's or Bambuddy's colours started, ended or failed.",
        actions=("created", "updated"),
        matchable={"state": frozenset(get_args(ColourSyncState))},
    ),
    row_event(
        "filament_preset.changed",
        "When a filament preset changes",
        FilamentPresetFacts,
        area=_AREA,
        about="A filament preset was made, got a new version, was renamed or deleted, or its copy"
        " in Bambuddy began to fail (`changed` names `mirror_error`).",
        subjects={"spool_type": "type_id"},
        actions=("created", "updated", "restored", "deleted"),
    ),
    row_event(
        "filament_profile_fetch.changed",
        "When filament profiles are fetched",
        ProfileFetchFacts,
        area=_AREA,
        about="A fetch of a spool type's slicer profiles started, or ended with all of them, some"
        " or none.",
        subjects={"spool_type": "type_id"},
        actions=("created", "updated"),
        matchable={"status": frozenset(get_args(ProfileFetchStatus))},
    ),
    row_event(
        "location_sensor.changed",
        "When a sensor changes",
        LocationSensorFacts,
        area=_AREA,
        about="A humidity or temperature sensor of a place was added, set up another way or"
        " archived, or it stopped or began to answer. A reading raises none.",
        subjects={"location": "location_id"},
        actions=_WITH_ARCHIVE,
        matchable=_SENSOR_KINDS,
    ),
    row_event(
        "location_sensor.alert_started",
        "When a sensor's alert starts",
        LocationSensorFacts,
        area=_AREA,
        about="A sensor read a value outside the limits set for it, for example a dry box that got"
        " too humid.",
        subjects={"location": "location_id"},
        actions=("updated",),
        matchable=_SENSOR_KINDS,
    ),
    row_event(
        "location_sensor.alert_ended",
        "When a sensor's alert ends",
        LocationSensorFacts,
        area=_AREA,
        about="A sensor whose alert was open read values inside its limits again for a while.",
        subjects={"location": "location_id"},
        actions=("updated",),
        matchable=_SENSOR_KINDS,
    ),
    row_event(
        "filament_tag.changed",
        "When a spool tag's record changes",
        FilamentTagFacts,
        area=_AREA,
        about="A tag was added or removed, its note or its codes changed, or what it held was kept"
        " before a write. A tag that is put on a spool is `spool.changed`.",
    ),
    row_event(
        "filament_tag.read",
        "When a spool's tag is read",
        FilamentTagReadFacts,
        area=_AREA,
        about="A person read a spool's tag with a phone, a reader or a printer's slot.",
        subjects={"printer": "printer_id"},
        actions=("created",),
        matchable={"source": frozenset(get_args(TagReadSource))},
    ),
    row_event(
        "filament_tag_job.changed",
        "When a tag job changes",
        FilamentTagJobFacts,
        area=_AREA,
        about="A read or a write of a tag was asked for, was taken up by a phone or a reader, or"
        " ended.",
        actions=("created", "updated"),
        matchable={
            "job_kind": frozenset(get_args(TagJobKind)),
            "state": frozenset(get_args(TagJobState)),
        },
    ),
    row_event(
        "label_sheet.changed",
        "When a label sheet changes",
        LabelSheetFacts,
        area=_AREA,
        about="A sheet of labels that ScadBuddy prints on was added, changed or deleted.",
    ),
    row_event(
        "filament_price.changed",
        "When a filament's price changes",
        FilamentPriceFacts,
        area=_AREA,
        about="A row of the price book was added, or its cost or its description changed.",
        actions=_WITH_ARCHIVE,
    ),
    EventKindSpec(
        "filament_sync.changed",
        "When the Bambuddy spool sync starts or stops failing",
        FilamentSyncFacts,
        {},
        {"outcome": frozenset(get_args(SyncOutcome))},
        area=_AREA,
        about="The first pass of the spool sync with Bambuddy that failed, or the first that worked"
        " again. The passes between raise none.",
    ),
    EventKindSpec(
        "rfid_override.changed",
        "When the tag override is switched",
        RfidOverrideFacts,
        {},
        {"state": frozenset(get_args(OverrideState))},
        area=_AREA,
        about="ScadBuddy began or stopped saying what a slot holds in place of the printer, or"
        " something blocks it.",
    ),
    EventKindSpec(
        "price_settings.changed",
        "When a price setting changes",
        PriceSettingsChangedFacts,
        {},
        {"name": PRICE_SETTING_NAMES},
        area="Settings and sign-in",
        about="A setting that the price book reads changed.",
    ),
]
