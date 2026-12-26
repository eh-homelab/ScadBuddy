"""The settings, in Postgres (``SCADBUDDY_DATABASE_URL``; formerly data/settings.json).

Three tables, all in ``migrations/20260928T0840Z_settings.sql``:

- ``settings``: one row per setting, ``name -> value`` (jsonb). No row is "never set":
  the environment's value for an :data:`ENV_SEEDED` field, else the default. A JSON
  ``null`` row is an env-seeded field the UI cleared, which must outlast the
  environment's value; a reset (#322) deletes the row, so the field follows the
  environment again. Every runtime field of ``Settings`` is env-seeded, so the row's
  presence alone is each field's source (:data:`SettingSource`). Map-valued settings
  (the per-printer and per-model print options) change one key at a time inside that
  row's upsert.
- ``model_print_choices``: what the print dialog last chose, one row per options scope
  (:func:`~scadbuddy.bambuddy.options.options_scope`): a model's slug, or a Bambuddy
  library file's ``library:<file id>`` (#313, #1754).
- ``printer_bed_types``: the plate last printed on, one row per printer, keyed by the
  registry printer, its primary key (#4971, #5153, #6059,
  ``migrations/20261112T0253Z_printer_bed_types_drop_printer_id.sql``); its Bambuddy
  id is the registry's link.

``library_print_choices`` (#313) held a library file's choices until #1754 copied them
into ``model_print_choices`` (``migrations/20261009T0541Z_print_choices_by_subject.sql``);
#1963 dropped it.

The print dialog writes a model's choices and its printer's plate back to back on
every print, and FastAPI runs each on its own threadpool thread; each write is one
statement on its own row, so neither can drop the other's change.
"""

from __future__ import annotations

import base64
import functools
import hashlib
import json
import logging
import re
import time
import types
import uuid
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import (
    TYPE_CHECKING,
    Annotated,
    Any,
    Literal,
    LiteralString,
    Protocol,
    Self,
    Union,
    cast,
    get_args,
    get_origin,
)
from urllib.parse import urlsplit

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    StringConstraints,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_serializer,
    model_validator,
)

from scadbuddy.auth.front_door import FrontDoorSettings, ascii_lower
from scadbuddy.auth.routes import PersonAlso
from scadbuddy.bambuddy.models import (
    DEFAULT_ALGORITHM,
    NozzleChoice,
    NozzleSize,
    RackAlgorithm,
    SlotChoice,
    Tier,
)
from scadbuddy.bambuddy.options import OptionScope, PrintOptions, library_options_scope
from scadbuddy.bambuddy.part_settings import PartSettingsMap, normalised, parts_set_only
from scadbuddy.bambuddy.print_links import ImportSource
from scadbuddy.bambuddy.process_overrides import (
    FilamentSettings,
    ProcessOverrides,
    normalised_filament_settings,
    normalised_overrides,
)
from scadbuddy.core.config import LibraryBackend, Slicer, StoreBackend
from scadbuddy.core.events import EventBus, SettingsChanged, SettingsSection, emit
from scadbuddy.core.pg_pool import row_pool
from scadbuddy.core.secrets import (
    Envelope,
    Kek,
    SealError,
    load_kek,
    open_secret,
    seal_secret,
)
from scadbuddy.core.settings import (
    ENV_SEEDED,
    SECRET_FIELDS,
    FilamentSync,
    Settings,
    check_value,
    env_var,
)
from scadbuddy.core.settings_cache import SETTINGS_CACHE_TTL, SettingsCache
from scadbuddy.core.urls import https_origin
from scadbuddy.filament.label_output import LabelOutput
from scadbuddy.filament.label_printing import LabelJobOptions, server_url
from scadbuddy.filament.label_templates import LabelTemplateChoice
from scadbuddy.flows.answerers import MAX_ANSWERERS, AnswererRule
from scadbuddy.library.asset_fetch import DEFAULT_ASSET_FETCH_DOMAINS, normalise_domain
from scadbuddy.library.catalogue import PrintSequence
from scadbuddy.orders.message_models import MessagingBinding
from scadbuddy.orders.money import DepositRule, ShippingOption
from scadbuddy.orders.storefront.slice_profile import StorefrontSliceProfile
from scadbuddy.render.pg_store import MIGRATION_LOCK, migrate, validate_adopt_check
from scadbuddy.store.index import STAGE_LOCK_POOL_SIZE

if TYPE_CHECKING:
    from scadbuddy.core.pg_listener import PgListener

logger = logging.getLogger(__name__)

#: How the UI shows lengths. Only a display choice: geometry, the plate table and every
#: API value stay in millimetres, which is what OpenSCAD and Bambu Studio work in.
DisplayUnit = Literal["mm", "in"]

#: How the destination picker orders projects and folders (#3651), as a file explorer
#: would: most recently touched first (printed or filed here, or written to in
#: Bambuddy), most recently modified in Bambuddy first, or by name.
DestinationSort = Literal["touched", "modified", "name"]
#: #8675: who may read a kept payment webhook delivery back (`payment_webhook_readers`).
WebhookReaders = Literal["people", "people_and_agents"]

#: The longest retention (``print_run_retention_seconds``, ``operation_retention_seconds``,
#: ``activity_ttl_seconds``): ten years. Each prune computes ``now() - retention`` in
#: Postgres, which raises "timestamp out of range" for a value a few thousand years long.
RETENTION_MAX_SECONDS = 3650 * 86400.0
#: The host of `device_away_url` (#8709): a DNS name and an optional port.
AWAY_HOST = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?")

#: Where the print watcher takes a 3MF from by default (#4699): Bambuddy's own copies.
#: Never the printer's storage, which a person turns on.
AUTO_IMPORT_SOURCES: tuple[ImportSource, ...] = ("archive", "archive_source", "library")

#: Where an env-seeded field's value comes from (#322): a value saved in the UI, the
#: deployment's ``SCADBUDDY_<FIELD>``, the built-in default, or a clear saved in the UI,
#: which the environment's value does not override.
SettingSource = Literal["stored", "env", "default", "cleared"]

#: The S3 store's settings (spec 2026-10-16 §4.2), all read at start.
S3_FIELDS = (
    "store_s3_endpoint",
    "store_s3_region",
    "store_s3_bucket",
    "store_s3_prefix",
    "store_s3_access_key_id",
    "store_s3_secret_access_key",
    "store_s3_path_style",
)
#: The store's fields (spec §9), read through the `render_settings` view: by the API,
#: and by a render worker through the API's CRUD route, which answers no Bambuddy key
#: (`api/crud_render.py` `withheld`, #7882). The full key only when no render key is
#: stored: the API's read of the Bambuddy store, a store migration's source.
RENDER_FIELDS = (
    "store_backend",
    "bambuddy_url",
    "bambuddy_render_api_key",
    "bambuddy_api_key",
    "library_folder_id",
    *S3_FIELDS,
    # The worker runs the per-colour solids: a live setting it applies per job.
    "solid_concurrency",
)
#: #9626: the store's caps and a worker's cache cap, which a render worker applies on
#: each change it reads. Only the value saved in Settings goes to it (`RenderStoreSettings`),
#: never the API's environment: a worker with none saved keeps its own.
STORE_CAP_FIELDS = ("store_max_total_bytes", "store_max_count", "worker_cache_max_bytes")
#: The fields kept in tables of their own rather than as ``settings`` rows.
OWN_TABLES = frozenset({"model_print_choices", "printer_bed_types", "printer_plates"})
#: Settings rows #312 retired with the slicer pipeline. A load already ignores them, as
#: it does any name it does not know; :meth:`SettingsStore.save` deletes them, so they do
#: not outlive the first write.
RETIRED = (
    "pipeline_id",
    "printer_preset",
    "process_preset",
    "filament_presets",
    "bed_type",
    "model_pipelines",
)

#: The ``settings`` rows that are remembered choices (#322), which "Forget all" drops.
REMEMBERED_ROWS = (
    "print_options",
    "printer_print_options",
    "model_print_options",
    "printer_rack_algorithms",
    "printer_rack_algorithm_versions",
    "model_projects",
    "spool_picker",
)


def _nullable(name: str) -> bool:
    annotation = Settings.model_fields[name].annotation
    return get_origin(annotation) in (Union, types.UnionType) and type(None) in get_args(annotation)


#: The env-seeded fields a clear can hold (a JSON ``null`` row). The rest are numbers,
#: switches or a level, which only a reset puts back.
NULLABLE = frozenset(name for name in ENV_SEEDED if _nullable(name))


#: How long a printer's rack-algorithm save may wait for a connection, and then how
#: long its write may run (#1129). Together well under the print dialog's 25 s give-up
#: (``rackAlgorithmSave`` in ``frontend/src/api/client.ts``): the dialog then sends its
#: next choice, and a save it gave up on must not commit after that one. This bounds
#: only the server's database work, not time a request spends before it reaches the
#: store (a worker thread, a proxy): the save's version orders those (#1216).
RACK_ALGORITHM_WRITE_TIMEOUT = 5.0
#: The ``settings`` row holding each printer's last stored rack-algorithm save version
#: (#1216), beside ``printer_rack_algorithms`` rather than inside it, so that setting's
#: shape is unchanged. Not a ``StoredSettings`` field: a load skips names it does not know.
RACK_ALGORITHM_VERSIONS = "printer_rack_algorithm_versions"

#: The settings `StoreNotReadyError` is decided from.
STORE_READINESS = frozenset(
    {"store_backend", "library_backend", "bambuddy_url", "library_folder_id", *S3_FIELDS}
)
#: `pg_advisory_xact_lock` key (hashed) under which a save checks and writes them.
STORE_READINESS_LOCK = "scadbuddy:settings:store-readiness"
#: The storefront mail's login and TLS mode (#5283): a user with `none` (a plain
#: connection) is refused, checked on the merged result as the store's are.
MAIL_LOGIN_TLS = frozenset({"storefront_mail_user", "storefront_mail_tls"})
MAIL_LOGIN_NEEDS_TLS = (
    "a plain connection (storefront_mail_tls none) is for a relay with no login:"
    " clear the user, or use starttls or implicit"
)


class RackAlgorithmSupersededError(Exception):
    """A rack-algorithm save older than the one the printer stores (#1216): refused, so
    the newer choice stays whatever order the two arrived in."""


class UnknownPrinterError(ValueError):
    """A default printer named by a Bambuddy id that no registry printer links (#5167)."""


class StoreNotReadyError(ValueError):
    """`store_backend = bambuddy` (`OutputsNeedABlobStoreError`, #7257), or
    `store_backend = s3` without the endpoint, bucket, both keys and a prefix, or
    `library_backend = native` on `store_backend = local`."""


class MailLoginNeedsTlsError(ValueError):
    """A storefront mail user with `storefront_mail_tls = none`: a login is never sent in
    plain text (#5283)."""


class OutputsNeedABlobStoreError(StoreNotReadyError):
    """`store_backend = bambuddy`: the outputs live only in the blob store (#7257), and
    the bambuddy store holds none (spec 6.4), so the API would refuse its next start."""


#: The outputs' reason (#7257): the settings save's 422 names it, as the start's refusal
#: (`main.py`) and a migration's to `bambuddy` (`store/migrate.py`) give its text.
OUTPUTS_NEED_A_BLOB_STORE_REASON = "outputs-need-a-blob-store"
OUTPUTS_NEED_A_BLOB_STORE = (
    "the outputs are kept only in the blob store (#7257), and the bambuddy store holds"
    " none (spec 6.4): use the s3 store (or local)"
)
S3_NOT_READY = (
    "the S3 store needs its endpoint, bucket, access key id and secret access key saved first"
)
#: A blank prefix (or "/", blank once its outer slashes go): `build_backend` refuses it.
S3_PREFIX_NOT_READY = "the S3 store needs a prefix saved first"
NATIVE_LIBRARY_NOT_READY = (
    "ScadBuddy's own library keeps its files in the blob store: set store_backend to s3 first"
)
#: What returns a refused start (`native` over the local store) to Bambuddy's library.
RECOVER_BAMBUDDY_LIBRARY_SQL = (
    "UPDATE settings SET value = '\"bambuddy\"' WHERE name = 'library_backend';"
)
BAMBUDDY_NOT_READY = (
    "the Bambuddy store needs a Bambuddy URL and a library folder (its inbox) saved first"
)
BAMBUDDY_KEY_NOT_READY = (
    "the Bambuddy store is read with the Bambuddy API key: save it first (Settings, Bambuddy)"
)


class S3Settings(BaseModel):
    """What the S3 store connects with (spec 2026-10-16 §4)."""

    endpoint: str
    region: str = "us-east-1"
    bucket: str
    prefix: str
    access_key_id: str
    secret_access_key: str = Field(repr=False)
    path_style: bool = True


def _s3_settings(value: Callable[[str], Any]) -> S3Settings | None:
    """The S3 settings from each ``store_s3_*`` field's ``value``, or ``None`` while the
    endpoint, the bucket or either key is unset."""
    s3 = {name.removeprefix("store_s3_"): value(name) for name in S3_FIELDS}
    if not all(s3[name] for name in ("endpoint", "bucket", "access_key_id", "secret_access_key")):
        return None
    return S3Settings.model_validate(s3)


def _s3_not_ready(value: Callable[[str], Any]) -> str | None:
    """Why the S3 store would not start on each ``store_s3_*`` field's ``value``, or
    ``None``: as `build_backend` decides it, so the prefix counts, without its outer
    slashes."""
    if _s3_settings(value) is None:
        return S3_NOT_READY
    if not (value("store_s3_prefix") or "").strip("/"):
        return S3_PREFIX_NOT_READY
    return None


class BambuddyIds(BaseModel):
    """The Bambuddy object ids ScadBuddy points at.

    Integers, because that is what Bambuddy's own OpenAPI declares for ``folder_id``
    and ``printer_id`` — an earlier draft of this file typed them as strings.
    ``printer_id`` is not stored (#5167): it is the Bambuddy printer that the default
    printer (``default_printer``, a registry id) links, read through the registry.
    """

    library_folder_id: int | None = None
    printer_id: int | None = None


def _parts_only_when_set(dumped: dict[str, Any]) -> dict[str, Any]:
    """A choices entry as stored and answered: no ``part_settings`` key for none, and only
    the settings set in each slot (#5627, ``parts_set_only``)."""
    if dumped.get("part_settings") is None:
        dumped.pop("part_settings", None)
    if dumped.get("process_overrides") is None:
        dumped.pop("process_overrides", None)
    if dumped.get("filament_settings") is None:
        dumped.pop("filament_settings", None)
    return parts_set_only(dumped, maps=("part_settings",))


class ModelPrintChoices(BaseModel):
    """What the print dialog last chose for one model (#78). ``printer`` is the
    registry printer it printed on (#5167). ``printer_id`` is not stored: a load gives
    the Bambuddy printer that ``printer`` links, and a save of a ``printer_id`` with no
    ``printer`` keeps the registry printer that links it. ``filament_plan`` is only a
    plan the user moved off the auto-match: a spool no longer in the inventory is
    dropped by the picker, which then falls back to the auto-match for that slot.

    ``nozzles``, ``tier`` and ``process_name`` are the spool-first dialog's own choices
    (spec 2026-09-27 §7); ``process_name`` is a process's name or a ScadBuddy process
    preset's ``sb-<id>`` ref. ``print_sequence`` is its Print sequence (#4970), ``None`` for
    the template's or the process's. ``part_settings`` are its slicer settings per
    filament slot (#5627, ``bambuddy/part_settings.py``), a model's or a library file's
    (#5628). Kept per model or file only, never at the print options' global or printer
    scope, since a slot number means one file's colour. ``force_colour_match`` is the
    spool step's "Wait for the right colour" (#6218), kept beside the spools it applies
    to; ``None`` is nothing remembered, which the dialog and the agent read as on.
    ``process_overrides`` are its "Slicer settings" (#2998,
    ``bambuddy/process_overrides.py``): any Bambu Studio process key, kept in the stored
    jsonb with the rest, so no migration. ``filament_settings`` are its filament settings
    by key per slot (#9179), kept the same way. ``filament_process_values`` is its "Apply
    filament process values" switch (#9992); ``None`` is nothing remembered, which reads as
    on. ``repair_mesh`` is its "Repair the mesh" switch (#10166); ``None`` is nothing
    remembered, which reads as off. ``file_settings`` is its "Use the file's settings"
    switch (#11654), a library file's only; ``None`` reads as on.
    All default to "nothing remembered", so a settings file written before them still
    loads; an empty ``nozzles`` means the dialog's default.
    """

    printer_id: int | None = None
    #: The registry printer (#4971, #5167).
    printer: str | None = Field(default=None, max_length=64)
    filament_plan: list[SlotChoice] = Field(default_factory=list)
    nozzles: list[NozzleChoice] = Field(default_factory=list, max_length=2)
    tier: Tier | None = None
    process_name: str | None = Field(default=None, max_length=200)
    print_sequence: PrintSequence | None = None
    part_settings: PartSettingsMap | None = None
    force_colour_match: bool | None = None
    process_overrides: ProcessOverrides | None = None
    filament_settings: FilamentSettings | None = None
    filament_process_values: bool | None = None
    repair_mesh: bool | None = None
    file_settings: bool | None = None

    @field_validator("part_settings")
    @classmethod
    def _settings_set(cls, value: PartSettingsMap | None) -> PartSettingsMap | None:
        """Only slots that set something (#5627): none set is nothing remembered."""
        return normalised(value)

    @field_validator("process_overrides")
    @classmethod
    def _overrides_set(cls, value: ProcessOverrides | None) -> ProcessOverrides | None:
        """As a print request keeps them (#2998); none set is nothing remembered."""
        return normalised_overrides(value)  # type: ignore[return-value]

    @field_validator("filament_settings")
    @classmethod
    def _filament_settings_set(cls, value: FilamentSettings | None) -> FilamentSettings | None:
        """As a print request keeps them (#9179); none set is nothing remembered."""
        return normalised_filament_settings(value)  # type: ignore[return-value]

    # `part_settings`, `process_overrides` and `filament_settings` only when some are
    # remembered (#5627, #2998, #9179): an entry with none reads as it did before the
    # fields existed. A lambda with no return annotation, so the schema stays the
    # model's (`part_settings.parts_set_only` says why).
    _parts_when_set = model_serializer(mode="wrap")(
        lambda self, handler: _parts_only_when_set(handler(self))
    )

    @field_validator("nozzles")
    @classmethod
    def _both_sides(cls, nozzles: list[NozzleChoice]) -> list[NozzleChoice]:
        """None or two: the dialog has two sides, so one entry means it on both."""
        return [nozzles[0], nozzles[0].model_copy()] if len(nozzles) == 1 else nozzles


class ModelProject(BaseModel):
    """The project Generate last filed one model's output into, with one preset or none
    (#1660). ``preset_name`` is the preset's name when it was remembered, for Settings
    to show: the key holds only its id."""

    project_id: int
    preset_name: str | None = Field(default=None, max_length=200)


class SpoolPickerChoice(BaseModel):
    """How the spool picker last looked and how a spool last got into it (#8704).
    ``way`` is ``None`` when none was used. No row means the default: remember is on
    and nothing is stored yet, so the picker opens on the list, with no way.
    ``remember`` false is the person's "Remember" switch turned off; it is stored as
    ``{style: "list", way: None, remember: False}`` and ``style`` and ``way`` are
    ignored then."""

    style: Literal["list", "tiles", "palette"]
    way: Literal["pick", "scan"] | None = None
    remember: bool = True


def model_project_scope(model_id: str, preset_id: str | None) -> str:
    """The ``model_projects`` key for a model and the preset in use (#1660). A model id
    and a preset id never hold a ``/``, so the two cannot run together."""
    return model_id if preset_id is None else f"{model_id}/{preset_id}"


class PrinterPlate(BaseModel):
    """The plate remembered on one printer (#83): ``printer`` the registry printer it is
    kept on (#4971, #5153), ``bambuddy_printer_id`` the Bambuddy printer that printer
    links now (none for a LAN-only one), ``name`` the registry's name."""

    printer: str
    bambuddy_printer_id: int | None = None
    name: str | None = None
    bed_type: str


#: Each registry printer that links a Bambuddy printer, with that printer's id (#5167).
_LINKS: LiteralString = (
    "SELECT id::text AS printer, bambuddy_printer_id FROM printers"
    " WHERE bambuddy_printer_id IS NOT NULL"
)

#: The `StoredSettings` fields a load reads from the registry, never from a `settings`
#: row (#5167). A row of one of these names (the build before #5167 wrote
#: ``printer_id``) is ignored.
DERIVED = frozenset({"printer_id", "bambuddy_links"})


def _with_bambuddy_id(choices: Any, linked: Mapping[str, int]) -> Any:
    """A stored choices row with ``printer_id``, the Bambuddy printer its registry
    printer links (#5167). A row that is not an object is left for the validator."""
    if not isinstance(choices, dict):
        return choices
    printer = choices.get("printer")
    return {**choices, "printer_id": linked.get(printer) if isinstance(printer, str) else None}


#: Each ``printer_bed_types`` row with its printer's Bambuddy id and name as the registry
#: has them now (#5153). Oldest first, as the rows were written.
_PLATES: LiteralString = (
    "SELECT b.printer::text AS printer, p.bambuddy_printer_id, p.name, b.bed_type"
    " FROM printer_bed_types AS b"
    " JOIN printers AS p ON p.id = b.printer"
    " ORDER BY b.updated_at, b.bed_type"
)


def _plates(rows: list[DictRow]) -> list[PrinterPlate]:
    """The plates of :data:`_PLATES`' rows, one per printer (its primary key)."""
    return [PrinterPlate.model_validate(row) for row in rows]


class StoredSettings(BambuddyIds):
    """Bambuddy connection details. The API key never leaves the server.

    A store from before #312 may still hold ``pipeline_id``, the four raw-preset keys or
    ``model_pipelines`` (:data:`RETIRED`); a load ignores them, and the next
    :meth:`SettingsStore.save` drops them.
    """

    bambuddy_url: str | None = None
    bambuddy_api_key: str | None = Field(default=None, repr=False)
    bambuddy_web_urls: str | None = None
    #: The Manage-Library-only key render workers hold (spec 2026-09-27 §9). Stored
    #: exactly as `bambuddy_api_key` is (sealed under SCADBUDDY_SECRET_KEY_FILE when it
    #: is set, #602), written from Settings, never sent to the browser.
    bambuddy_render_api_key: str | None = Field(default=None, repr=False)
    #: Where blobs live. Read at process start by the API and every worker.
    store_backend: StoreBackend = "local"
    #: Whose library the print routes serve (restart).
    library_backend: LibraryBackend = "bambuddy"
    #: Who slices a print (live: read by every slice's start).
    slicer_backend: Slicer = "bambuddy"
    #: The S3 store's connection (:data:`S3_FIELDS`); the secret is sealed as the
    #: Bambuddy keys are.
    store_s3_endpoint: str | None = None
    store_s3_region: str = "us-east-1"
    store_s3_bucket: str | None = None
    store_s3_prefix: str = "scadbuddy"
    store_s3_access_key_id: str | None = None
    store_s3_secret_access_key: str | None = Field(default=None, repr=False)
    store_s3_path_style: bool = True
    public_url: str | None = None
    #: The printer model the preview's plate falls back to when no printer is chosen
    #: or it is not one ScadBuddy knows (#81). ``None`` is the 256 mm fallback plate.
    default_plate: str | None = None
    #: The unit the UI shows dimensions in, for every model.
    display_unit: DisplayUnit = "mm"
    #: How long a finished print run's row is kept (#1052, spec 2026-10-01 §5.4).
    #: ``None`` keeps every one: the rows are the start of print history.
    print_run_retention_seconds: float | None = None
    #: How long a finished operation's row is kept (#1053, spec 2026-10-01 §4.2).
    #: ``None`` keeps every one. Keep it at least the Temporal namespace's retention: a
    #: retry whose row is gone while its closed execution is not answers 409 "may have
    #: been done" rather than its outcome (review #1063 8).
    operation_retention_seconds: float | None = None
    #: How long a finished activity row is kept (spec 2026-10-09 §6). ``None``: 30 days.
    activity_ttl_seconds: float | None = None
    #: How far back the activity sweep looks for rows its sources wrote and it missed.
    #: ``None``: 1 day.
    activity_repair_window_seconds: float | None = None
    #: #8539: how many days an expired or revoked service credential's row is kept.
    #: ``None``: the defaults, a day for an exchanged one and 30 days for a sealed one
    #: (`auth/service_credentials.py` `EXCHANGE_RETENTION`, `LIFETIME`); ``0`` keeps
    #: every one. Stored only: the auth sweep reads it.
    service_credential_retention_days: int | None = None
    #: #8612: whether fleetd uploads each Claude Code session's transcripts and files to
    #: the blob store. Off by default. Stored only: core reads the row on every upload and
    #: commit (`tools/go/core/internal/fleet/files.go` `UploadSetting`, 409 `uploads-off`
    #: while off), and fleetd reads it at start, and every minute while uploads are off (#11763).
    fleet_session_files_upload: bool = False
    #: #9617: the retention of the fleet's uploads. Core's sweep deletes whole ended sessions,
    #: oldest first, whose last upload is older than ``fleet_uploads_max_age_days``, then more
    #: until they take at most ``fleet_uploads_max_total_bytes``. ``None``, the default, and
    #: ``0`` are no limit: with neither set, uploads are kept forever. Stored only: core reads the
    #: rows at each sweep (`tools/go/core/internal/fleet/retention.go` `ReadLimits`).
    fleet_uploads_max_age_days: int | None = None
    fleet_uploads_max_total_bytes: int | None = None
    #: #9063: whether fleetd captures a config dir's Claude login that is not in the pool,
    #: bound to its machine. Off by default. Stored only: core reads the row on every capture
    #: (`tools/go/core/internal/secrets/fleet_logins.go` `capture`, 409 `capture-off` while
    #: off), and fleetd reads it at start and at each rescan (#9297).
    fleet_capture_logins: bool = False
    #: #8450: whether every person may forget any fleet machine. Off by default: only the
    #: person whose token registered a machine forgets it. Stored only: core reads the row on
    #: every forget (`tools/go/core/internal/secrets/fleet_forget.go` `forgetMachine`, 403
    #: `forget-not-allowed` while off).
    fleet_forget_any_machine: bool = False
    #: #9297: whether every person may ask any fleet machine for a rescan of its logins. Off by
    #: default: only the person whose token registered a machine asks it. Stored only: core
    #: reads the row on every request (`tools/go/core/internal/fleet/rescan.go` `request`, 403
    #: `rescan-not-allowed` while off).
    fleet_rescan_any_machine: bool = False
    #: #11537: whether every person may choose any fleet machine's Claude login, and lock the
    #: machine to it. Off by default: only the person whose token registered a machine does.
    #: Stored only: core reads the row on every change
    #: (`tools/go/core/internal/secrets/fleet_machine_login.go` `setMachineLogin`, 403
    #: `login-not-allowed` while off).
    fleet_login_any_machine: bool = False
    #: #9444: whether a request with no session is a person when Pomerium's signed identity
    #: header verifies (`auth/front_door.py`; Go's `internal/auth/frontdoor.go`). Off by
    #: default. It takes effect only with the issuer, the audience and the JWKS URL set,
    #: and passes only the emails ``front_door_people`` lists (``email`` or
    #: ``email=principal``). A person's to change (`api/settings.py`).
    front_door_identity: bool = False
    front_door_issuer: str | None = None
    front_door_audience: str | None = None
    front_door_jwks_url: str | None = None
    front_door_people: list[str] | None = None
    #: #9412: the callers besides a person signed in themselves that pass core's fleet
    #: ``person`` routes (`auth/routes.py` ``PERSON_ALSO``). Empty by default: a person signed
    #: in themselves only. Read by core only, for a route that sets ``auth.Route.PersonAlso``
    #: (`tools/go/core/internal/auth/person.go` ``PersonAlsoSetting``). A person's to change
    #: (`api/settings.py`).
    person_routes_also_allow: list[PersonAlso] | None = None
    #: #9453: the principal an anonymous caller acts as on core's fleet routes while
    #: ``person_routes_also_allow`` names ``anonymous``. ``None`` or empty lets no anonymous
    #: caller through. Read by core only (`tools/go/core/internal/auth/person.go`
    #: ``PersonAnonymousAsSetting``). Never the client's: the settings route stores the
    #: principal of the person who turns ``anonymous`` on (`api/settings.py`).
    person_routes_anonymous_as: str | None = None
    #: #9413: whether fleetd types /remote-control into a rotated config dir's tmux sessions.
    #: Off by default. Stored only: fleetd reads it at start and at each rescan
    #: (`tools/go/core/internal/fleet/files.go` `settings`). Only a person changes it.
    fleet_remote_control_after_rotation: bool = False
    #: #9413: whether a person may ask a fleet machine for a new tmux session. Off by default.
    #: Stored only: core reads the row on every request and claim
    #: (`tools/go/core/internal/fleet/tmux.go`, 409 `tmux-off` while off). Only a person
    #: changes it.
    fleet_tmux_spawn: bool = False
    #: #9413: whether a person may send text to a fleet machine's tmux session: remote code
    #: execution on the machine by design. Off by default; stored only, read as
    #: `fleet_tmux_spawn`. Only a person changes it.
    fleet_tmux_send: bool = False
    #: #11247: whether a person may open a live terminal on a fleet session's tmux window. Off by
    #: default; stored only. Only a person changes it.
    fleet_tmux_terminal: bool = False
    #: #11495: whether a person may open a recorded shell on a fleet machine. Off by default;
    #: stored only, read as `fleet_tmux_spawn`. Only a person changes it.
    fleet_tmux_shell: bool = False
    #: #11898: whether a person may open remote desktops (RDP or VNC) from the Fleet page. Off by
    #: default; stored only, read as `fleet_tmux_spawn`. Only a person changes it.
    fleet_desktops: bool = False
    #: #9413: whether every person may spawn and send on any fleet machine. Off by default: only
    #: the person whose token registered a machine does (`tmux.go` `mayCommand`, 403
    #: `tmux-not-allowed`). Only a person changes it.
    fleet_tmux_any_person: bool = False
    #: The principals whose activity the assistant follows. ``None``: ``["browser"]``.
    activity_follow: list[str] | None = None
    #: The domains `POST /models/{slug}/assets/fetch` may fetch from (#844), each with
    #: its subdomains. ``None`` is :data:`DEFAULT_ASSET_FETCH_DOMAINS`; ``[]`` is none.
    asset_fetch_domains: list[str] | None = None
    #: #4699: the print watcher imports the prints ScadBuddy did not start (`print_watch/`).
    #: Off by default: on, it reads Bambuddy every `PRUNE_INTERVAL`. Stored only, and only
    #: a person sets it: no agent tool writes settings.
    print_auto_import: bool = False
    #: Where the watcher may take a print's 3MF from (`print_links.ImportSource`).
    #: ``None`` is :data:`AUTO_IMPORT_SOURCES`, which leaves out ``printer``: reading the
    #: printer's storage reaches the printer over FTP, so it is a person's choice.
    print_auto_import_sources: list[ImportSource] | None = None
    #: The Bambuddy printers whose prints the watcher leaves alone.
    print_auto_import_skip_printers: list[int] | None = None
    #: Who besides a person may answer a flow's question (#7471); ``None`` is nobody.
    flow_answerers: list[str] | None = None
    #: #8574: whether a paired phone may read and answer the flow questions its owner may
    #: answer. On by default. Stored only: core reads the row (`devices/tasks.go`).
    device_task_answers: bool = True
    #: #8709: the https origin a paired phone tries when the address it paired on does not
    #: answer, such as the SSO host away from home. ``None`` is none. Stored only: core reads
    #: the row at each claim (`devices/pair.go` `awayOrigin`).
    device_away_url: str | None = None
    #: The LAN-only printers (registry ids, #4699 phase 4) whose prints the watcher leaves
    #: alone: a printer with no Bambuddy link has no Bambuddy id to name.
    print_auto_import_skip_lan_printers: list[str] | None = None
    #: #6868: an empty spool adds its type to the shopping list. On by default. Stored
    #: only (no row is on), because `filament/shopping.py` `add_for_empty_on` reads it in
    #: the emptying write's own transaction, where no environment value reaches.
    filament_shopping_auto_add_empty: bool = True
    #: #9437: a scale reading that leaves a spool finished archives it. On by default.
    #: Stored only (no row is on), because `filament/spools.py` `_archive_if_empty` reads
    #: it in the weighing's own transaction.
    filament_auto_archive_empty: bool = True
    #: #7176: ScadBuddy's own filament presets are sent to Bambuddy's local presets (the
    #: mirror, `filament/preset_mirror.py`). On by default: Bambuddy's AMS slot settings and
    #: spool records name presets it holds (plan 2026-11-23 "Measurement"). Stored only:
    #: the mirror reads it where it runs, after a fetch and after each preset refresh.
    filament_preset_mirror: bool = True
    #: #7156: off, ScadBuddy holds Bambuddy's auto-add of unknown RFID spools off; on, it
    #: leaves Bambuddy's value as it is. On by default. Stored only (no row is on),
    #: because `filament/rfid_mode.py` reads it in SQL beside the override mode
    #: (R-7156-4).
    filament_auto_add_unknown_rfid: bool = True
    #: #6905: how many days a Bambuddy sync pass's history row is kept. ``None``: 30
    #: (`filament/bb_sync_passes.py` `PASS_TTL_DAYS_DEFAULT`). Stored only: the
    #: housekeeping's activity sweep reads it.
    filament_sync_pass_ttl_days: int | None = None
    #: #10216: a saved output's mesh is checked in the background
    #: (`render_checks/checks.py`). On by default. Stored only: the API reads it when
    #: an output is saved.
    render_mesh_check: bool = True
    #: #10216: the least severe open finding of that check that sends a notice.
    render_mesh_check_severity: Literal["error", "warning", "info"] = "warning"
    #: #7157: the label template the Labels page and the labels PDF use (R-7157-2).
    #: ``None``: `label_templates.DEFAULT_TEMPLATE`. Stored only.
    filament_label_template: LabelTemplateChoice | None = None
    #: #7216: the labels file's format, its PNG dpi and the spool label's fields
    #: (R-7216-8). ``None``: `LabelOutput()`, a PDF. Stored only.
    filament_label_output: LabelOutput | None = None
    #: #7170: the CUPS server's URL, the queue the Labels page printed to last and its job
    #: options. ``None``: `label_printing.DEFAULT_SERVER_URL`, no queue and
    #: `LabelJobOptions()`. Stored only: Go's `internal/labelprint` reads
    #: `filament_label_server_url` by name; the Labels page reads and saves the queue and
    #: the job options.
    filament_label_server_url: str | None = None
    filament_label_queue: str | None = None
    filament_label_job_options: LabelJobOptions | None = None
    #: #9037: how many minutes a label job may wait before "Needs you" lists it. ``None``:
    #: 10. Stored only: Go's `internal/labelprint` reads it by name at each poll.
    filament_label_job_wait_minutes: int | None = None

    # -- the shop's money rules (#5281), stored only: no environment seeds them --------
    #: The deposit policy's rules; ``None`` asks no deposit.
    orders_deposit_policy: list[DepositRule] | None = None
    #: The ways an order reaches its customer; ``None`` offers none.
    storefront_shipping_options: list[ShippingOption] | None = None
    #: How a customer pays by hand (shown as text, never HTML).
    storefront_payment_instructions: str | None = None
    #: #8675: how many days a kept payment webhook delivery stays. ``None``: 30
    #: (`payments/deliveries.py` `RETENTION_DAYS_DEFAULT`). Stored only: the
    #: housekeeping's activity sweep reads it.
    payment_webhook_retention_days: int | None = None
    #: #8675: who may read a kept webhook delivery back, opened: ``people`` (a person's
    #: own session only, the default) or ``people_and_agents`` (an agent's session too).
    #: A service credential never may. Stored only; only a person changes it.
    payment_webhook_readers: WebhookReaders | None = None
    #: The messaging plugin tool bound to "customer messages" (#5660); ``None`` is none,
    #: so `order_notify_customer` only composes. No secret: the plugin's stay in the agent.
    orders_customer_messaging: MessagingBinding | None = None
    #: The shop slice profile (#6153, #6574): the printer and a filament type per
    #: material a storefront variant is sliced with. ``None`` slices nothing, so no
    #: visitor sees a price.
    storefront_slice_profile: StorefrontSliceProfile | None = None

    #: Options scope (a model slug, or ``library:<file id>``, #1754) -> what the picker
    #: chose, set one at a time (:meth:`SettingsStore.set_model_choices`,
    #: :meth:`SettingsStore.set_library_choices`).
    model_print_choices: dict[str, ModelPrintChoices] = Field(default_factory=dict)
    #: Stringified Bambuddy printer id -> the plate type last printed on it (#83). Per
    #: printer, not per model: the plate is a property of the machine. Derived from
    #: ``printer_plates`` through the registry's links (#5153); set one printer at a
    #: time (:meth:`SettingsStore.set_printer_bed_type`).
    printer_bed_types: dict[str, str] = Field(default_factory=dict)
    #: Every remembered plate with its registry printer (#4971): the one a LAN-only
    #: printer's is in. ``printer_bed_types`` is the linked ones by Bambuddy id.
    printer_plates: list[PrinterPlate] = Field(default_factory=list)

    #: The default Bambuddy project (#79), set only in Settings (#3188). A project
    #: is Bambuddy's grouping, not a second one kept here, so ScadBuddy remembers only
    #: defaults for the next filing (this, and ``model_projects`` below) rather than
    #: modelling which prints belong to which project: that question is Bambuddy's.
    last_project_id: int | None = None
    #: How the destination picker opens sorted (#3651); the dialog can re-sort.
    destination_sort: DestinationSort = "touched"
    #: :func:`model_project_scope` -> the project Generate last filed it into (#1660), so
    #: the picker moves there when the model or the preset is opened, and Generate asks
    #: before filing it elsewhere. Set one key at a time
    #: (:meth:`SettingsStore.set_model_project`).
    model_projects: dict[str, ModelProject] = Field(default_factory=dict)
    #: #8704: the spool picker's last style and way in. ``None``: nothing remembered.
    spool_picker: SpoolPickerChoice | None = None

    # #88 — remembered print options, least to most specific. All three start empty, so
    # a ScadBuddy that has never been told otherwise queues with Bambuddy's own
    # defaults. The dict keys are strings because JSON has no integer keys: the printer
    # map is keyed by the registry printer id (#4971, #5167), the model map by the print's
    # options scope: ScadBuddy's own model slug, or a library file's ``library:<file
    # id>`` (#1754, ``options.options_scope``).
    print_options: PrintOptions = Field(default_factory=PrintOptions)
    printer_print_options: dict[str, PrintOptions] = Field(default_factory=dict)
    model_print_options: dict[str, PrintOptions] = Field(default_factory=dict)
    #: Registry printer id -> how ScadBuddy picks that printer's rack nozzle (#836,
    #: #5167). Stored like ``printer_print_options``, one key at a time in the jsonb
    #: ``settings`` row: no table of its own, and not in ``OWN_TABLES``.
    printer_rack_algorithms: dict[str, RackAlgorithm] = Field(default_factory=dict)
    #: The default printer as a registry id (#4971, #5167). ``printer_id`` is the
    #: Bambuddy printer it links.
    default_printer: str | None = None
    #: Registry printer id -> the Bambuddy printer it links, for each linked printer
    #: (#5167). Not stored: a load reads it from the registry, so that a reader that
    #: has only a Bambuddy id finds the registry key (:meth:`registry_printer`).
    bambuddy_links: dict[str, int] = Field(default_factory=dict)
    #: ``bambuddy_links`` and its inverse, built once on the first read (#6106). The
    #: first item is the map the inverse was built from, so a copy with other links
    #: builds its own. The check is by identity: replace ``bambuddy_links``, never
    #: change it in place, or the inverse goes stale (#6108).
    _linked_by: tuple[dict[str, int], dict[int, str]] | None = PrivateAttr(default=None)

    @field_validator(
        "print_run_retention_seconds",
        "operation_retention_seconds",
        "activity_ttl_seconds",
    )
    @classmethod
    def _bounded_retention(cls, value: float | None) -> float | None:
        """A retention stored before :data:`RETENTION_MAX_SECONDS` was enforced is read
        as the maximum, so it cannot fail every prune (or every insert that prunes)."""
        return None if value is None else min(value, RETENTION_MAX_SECONDS)

    @field_validator("destination_sort", mode="before")
    @classmethod
    def _known_sort(cls, value: Any) -> Any:
        """A sort this version does not know (a newer one wrote it) is the default, so
        it cannot stop the settings loading."""
        return value if value in get_args(DestinationSort) else "touched"

    @field_validator("printer_rack_algorithms", mode="before")
    @classmethod
    def _known_rack_algorithms(cls, value: Any) -> Any:
        """A value this version does not know (a newer one wrote it) is dropped, so it
        cannot stop the settings loading."""
        if not isinstance(value, dict):
            return {}
        known = get_args(RackAlgorithm)
        return {key: algorithm for key, algorithm in value.items() if algorithm in known}

    @field_validator("model_projects", mode="before")
    @classmethod
    def _readable_projects(cls, value: Any) -> Any:
        """An entry this version cannot read is nothing remembered, not settings that
        will not load."""
        if not isinstance(value, dict):
            return {}
        kept: dict[str, ModelProject] = {}
        for scope, project in value.items():
            try:
                kept[scope] = ModelProject.model_validate(project)
            except ValidationError:
                logger.warning("unreadable model project", extra={"scope": scope})
        return kept

    @field_validator("orders_deposit_policy", "storefront_shipping_options", mode="before")
    @classmethod
    def _readable_money_rules(cls, value: Any, info: ValidationInfo) -> Any:
        """An entry this version cannot read (#5281) is dropped, and a value that is not a
        list is none, so it cannot stop the settings loading."""
        if value is None:
            return None
        name = info.field_name or ""
        if not isinstance(value, list):
            logger.warning("unreadable money setting", extra={"setting": name})
            return None
        shape = DepositRule if name == "orders_deposit_policy" else ShippingOption
        kept: list[BaseModel] = []
        for entry in value:
            try:
                kept.append(shape.model_validate(entry))
            except ValidationError:
                logger.warning("unreadable money setting entry", extra={"setting": name})
        return kept

    @field_validator("orders_customer_messaging", mode="before")
    @classmethod
    def _readable_binding(cls, value: Any) -> Any:
        """A binding this version cannot read (#5660) is none, so it cannot stop the
        settings loading; the agent then only composes."""
        if value is None:
            return None
        try:
            return MessagingBinding.model_validate(value)
        except ValidationError:
            logger.warning("unreadable messaging binding")
            return None

    @field_validator("spool_picker", mode="before")
    @classmethod
    def _readable_spool_picker(cls, value: Any) -> Any:
        """A row this version cannot read (a newer one wrote it) is nothing remembered,
        so it cannot stop the settings loading."""
        if value is None:
            return None
        try:
            return SpoolPickerChoice.model_validate(value)
        except ValidationError:
            logger.warning("unreadable spool picker choice")
            return None

    @field_validator("storefront_slice_profile", mode="before")
    @classmethod
    def _readable_profile(cls, value: Any) -> Any:
        """A profile this version cannot read (#6153) is none, so it cannot stop the
        settings loading; the storefront then shows no price."""
        if value is None:
            return None
        try:
            return StorefrontSliceProfile.model_validate(value)
        except ValidationError:
            logger.warning("unreadable storefront slice profile")
            return None

    @field_validator("model_print_choices", mode="before")
    @classmethod
    def _readable_choices(cls, value: Any) -> Any:
        """A row this version cannot read is nothing remembered for its scope, rather
        than settings that will not load: the migration of ``library_print_choices``
        (#1754) copies rows verbatim, and the per-file read always tolerated them."""
        if not isinstance(value, dict):
            return {}
        kept: dict[str, ModelPrintChoices] = {}
        for scope, choices in value.items():
            try:
                kept[scope] = ModelPrintChoices.model_validate(choices)
            except ValidationError:
                logger.warning("unreadable print choices", extra={"options_scope": scope})
        return kept

    def bed_type_of(
        self, *, printer: str | None = None, bambuddy_printer_id: int | None = None
    ) -> str | None:
        """The plate remembered on a printer (#83): by its registry id first (#4971),
        else by its Bambuddy id."""
        if printer is not None:
            for plate in self.printer_plates:
                if plate.printer == printer:
                    return plate.bed_type
        if bambuddy_printer_id is None:
            return None
        return self.printer_bed_types.get(str(bambuddy_printer_id))

    def registry_printer(self, printer_id: int | None, printer: str | None = None) -> str | None:
        """The registry printer: ``printer`` when given, else the one that links the
        Bambuddy printer ``printer_id`` (#5167)."""
        if printer is not None or printer_id is None:
            return printer
        built = self._linked_by
        if built is None or built[0] is not self.bambuddy_links:
            inverse: dict[int, str] = {}
            # At most one row links a Bambuddy printer (`printers.bambuddy_printer_id`
            # is UNIQUE), so `setdefault` never has to choose.
            for row, linked in self.bambuddy_links.items():
                inverse.setdefault(linked, row)
            built = (self.bambuddy_links, inverse)
            self._linked_by = built
        return built[1].get(printer_id)

    def rack_algorithm(self, printer_id: int | None, printer: str | None = None) -> RackAlgorithm:
        """The printer's remembered rack algorithm, else Least used (spec §4), by its
        registry id (#5167). A Bambuddy id is read through the registry."""
        key = self.registry_printer(printer_id, printer)
        found = self.printer_rack_algorithms.get(key) if key is not None else None
        return found or DEFAULT_ALGORITHM

    def printer_options(
        self, printer_id: int | None, printer: str | None = None
    ) -> PrintOptions | None:
        """The printer's remembered print options (#88), by its registry id (#5167). A
        Bambuddy id is read through the registry."""
        key = self.registry_printer(printer_id, printer)
        return self.printer_print_options.get(key) if key is not None else None

    @field_validator("asset_fetch_domains")
    @classmethod
    def _normalised_domains(cls, domains: list[str] | None) -> list[str] | None:
        """`host_allowed` compares against normalised entries. A save already
        normalises them (`SettingsPatch`); a row written any other way is normalised
        here, and an entry that is not a domain is dropped rather than failing the
        load of every setting."""
        if domains is None:
            return None
        kept: list[str] = []
        for domain in domains:
            try:
                kept.append(normalise_domain(domain))
            except ValueError:
                logger.warning("ignoring a stored asset domain that is not a domain")
        return list(dict.fromkeys(kept))

    def auto_import_sources(self) -> tuple[ImportSource, ...]:
        """Where the watcher may take a 3MF from (#4699): the stored list, else
        :data:`AUTO_IMPORT_SOURCES`."""
        if self.print_auto_import_sources is None:
            return AUTO_IMPORT_SOURCES
        return tuple(self.print_auto_import_sources)

    def allowed_asset_domains(self) -> tuple[str, ...]:
        if self.asset_fetch_domains is None:
            return DEFAULT_ASSET_FETCH_DOMAINS
        return tuple(self.asset_fetch_domains)

    def render_bambuddy_key(self) -> str | None:
        """The key the API reads the Bambuddy store with, as a store migration's source:
        the render key, else the full key. A render worker never gets either: the CRUD
        route withholds them (`api/crud_render.py` `withheld`, #7882)."""
        return self.bambuddy_render_api_key or self.bambuddy_api_key

    def s3_settings(self) -> S3Settings | None:
        """The S3 store's connection, or ``None`` until it has all it needs."""
        return _s3_settings(functools.partial(getattr, self))


class SettingsPatch(BaseModel):
    """An omitted field is left alone; an explicit ``null`` clears it; ``reset`` names
    env-seeded fields to put back on the deployment's value (#322).

    A clear and a reset differ only for an env-seeded field: a clear is stored and beats
    ``SCADBUDDY_<FIELD>``, a reset deletes what is stored so the environment, then the
    default, applies again. Numbers and switches cannot be cleared, only reset. Every
    value is checked against the bounds a ``SCADBUDDY_<FIELD>`` meets
    (:func:`~scadbuddy.core.settings.check_value`), so a bad one is a 422 naming it. An
    unknown field, such as a bootstrap one, is refused rather than ignored; only a
    :data:`RETIRED` one, such as an older client's ``pipeline_id``, is dropped instead.
    """

    model_config = ConfigDict(extra="forbid")

    bambuddy_url: str | None = None
    bambuddy_api_key: str | None = None
    bambuddy_web_urls: str | None = None
    bambuddy_render_api_key: str | None = None
    public_url: str | None = None
    library_folder_id: int | None = None
    #: The default printer by its Bambuddy id: an older client's field. The save keeps
    #: the registry printer that links it as ``default_printer`` (#5167).
    printer_id: int | None = None
    #: The default printer by registry id (#4971, #5167).
    default_printer: str | None = Field(default=None, max_length=64)
    default_plate: str | None = None
    #: ``null`` puts it back to millimetres.
    display_unit: DisplayUnit | None = None
    #: At least a day, past the repeat window: a pruned row would turn a retry of a print
    #: (or an operation) that succeeded into a second one (review #1061).
    print_run_retention_seconds: float | None = Field(
        default=None, ge=86400, le=RETENTION_MAX_SECONDS
    )
    operation_retention_seconds: float | None = Field(
        default=None, ge=86400, le=RETENTION_MAX_SECONDS
    )
    activity_ttl_seconds: float | None = Field(default=None, ge=86400, le=RETENTION_MAX_SECONDS)
    activity_repair_window_seconds: float | None = Field(default=None, ge=600, le=7 * 86400)
    #: #8539: days an ended service credential's row is kept, 0 (every one) to ten years;
    #: ``null`` puts back the defaults (a day exchanged, 30 days sealed).
    service_credential_retention_days: int | None = Field(default=None, ge=0, le=3650)
    #: #8612: whether fleetd uploads session files; ``null`` puts back the default (off).
    fleet_session_files_upload: bool | None = None
    #: #9617: the fleet uploads' retention, 0 turning a limit off; ``null`` puts back the
    #: default, no limit.
    fleet_uploads_max_age_days: int | None = Field(default=None, ge=0, le=3650)
    fleet_uploads_max_total_bytes: int | None = Field(default=None, ge=0, le=1 << 50)
    #: #9063: whether fleetd captures machines' logins; ``null`` puts back the default (off).
    fleet_capture_logins: bool | None = None
    #: #8450: whether every person may forget any fleet machine; ``null`` puts back the default.
    fleet_forget_any_machine: bool | None = None
    #: #9297: whether every person may ask any fleet machine for a rescan; ``null``: the default.
    fleet_rescan_any_machine: bool | None = None
    #: #11537: whether every person may choose and lock any fleet machine's login; ``null``: off.
    fleet_login_any_machine: bool | None = None
    #: #9444: Pomerium's signed identity; ``null`` puts each back to its default (off,
    #: unset, nobody). A person's to change.
    front_door_identity: bool | None = None
    front_door_issuer: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=253)]
        | None
    ) = None
    front_door_audience: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=253)]
        | None
    ) = None
    front_door_jwks_url: (
        Annotated[str, StringConstraints(strip_whitespace=True, max_length=2048)] | None
    ) = None
    front_door_people: list[Annotated[str, StringConstraints(max_length=512)]] | None = Field(
        default=None, max_length=50
    )
    #: #9412: the callers besides a person signed in themselves that pass core's fleet
    #: ``person`` routes; ``null`` or ``[]`` puts back the default (none). A person's to change.
    person_routes_also_allow: list[PersonAlso] | None = Field(default=None, max_length=4)
    #: #9453: the principal an anonymous caller acts as on core's fleet routes. The settings
    #: route drops a value sent here and stores the principal of the person who turns
    #: ``anonymous`` on (`api/settings.py` ``_person_routes_by_a_person``).
    person_routes_anonymous_as: (
        Annotated[str, StringConstraints(pattern=r"^[\x21-\x7e]{0,300}$")] | None
    ) = None
    #: #9413: the fleet's tmux switches; ``null``: the default (off). Only a person sets them.
    fleet_remote_control_after_rotation: bool | None = None
    fleet_tmux_spawn: bool | None = None
    fleet_tmux_send: bool | None = None
    fleet_tmux_terminal: bool | None = None
    fleet_tmux_shell: bool | None = None
    fleet_desktops: bool | None = None
    fleet_tmux_any_person: bool | None = None
    activity_follow: list[Annotated[str, StringConstraints(max_length=256)]] | None = Field(
        default=None, max_length=50
    )
    #: The project a send without one goes to, and where the project picker opens.
    last_project_id: int | None = None
    #: How the destination picker opens sorted (#3651); ``null`` puts back "touched".
    destination_sort: DestinationSort | None = None
    #: The asset allowlist (#844); ``null`` puts the defaults back. Only the user sets
    #: it: no agent tool writes settings.
    asset_fetch_domains: list[str] | None = Field(default=None, max_length=200)

    #: The print watcher (#4699); ``null`` puts each back to its default (off; the
    #: archive, its slicer project and the library, no printer; no printer skipped, by
    #: Bambuddy id or, for a LAN-only printer, by registry id).
    print_auto_import: bool | None = None
    print_auto_import_sources: list[ImportSource] | None = Field(default=None, max_length=4)
    print_auto_import_skip_printers: list[int] | None = Field(default=None, max_length=200)
    #: #7471: who besides a person may answer a flow's question; ``null`` puts it back to
    #: people only. A person's to change (`api/settings.py`). A repeat is kept once.
    flow_answerers: list[AnswererRule] | None = Field(default=None, max_length=MAX_ANSWERERS)
    #: #8574: whether a paired phone may answer its owner's flow questions; ``null`` puts
    #: back the default (on). A person's to change (`api/settings.py`).
    device_task_answers: bool | None = None
    #: #8709: the origin a paired phone tries away from home; ``null`` clears it. A person's
    #: to change (`api/settings.py`).
    device_away_url: str | None = Field(default=None, max_length=253)
    print_auto_import_skip_lan_printers: (
        list[Annotated[str, StringConstraints(min_length=1, max_length=64)]] | None
    ) = Field(default=None, max_length=200)
    #: #6868: whether an empty spool adds its type to the shopping list; ``null`` puts
    #: back the default (on).
    filament_shopping_auto_add_empty: bool | None = None
    #: #9437: whether a scale reading that leaves a spool finished archives it; ``null``
    #: puts back the default (on).
    filament_auto_archive_empty: bool | None = None
    #: #7176: whether ScadBuddy's filament presets are mirrored to Bambuddy; ``null`` puts
    #: back the default (on).
    filament_preset_mirror: bool | None = None
    #: #7156: off holds Bambuddy's auto-add of unknown RFID spools off; ``null`` puts back
    #: the default (on).
    filament_auto_add_unknown_rfid: bool | None = None
    #: #6905: days a sync pass's history row is kept, 1 to ten years; ``null`` puts back
    #: the default, 30.
    filament_sync_pass_ttl_days: int | None = Field(default=None, ge=1, le=3650)
    #: #10216: whether a saved output's mesh is checked in the background; ``null`` puts
    #: back the default (on).
    render_mesh_check: bool | None = None
    #: #10216: the least severe finding that sends a notice; ``null`` puts back the
    #: default, ``warning``.
    render_mesh_check_severity: Literal["error", "warning", "info"] | None = None
    #: #7157: the label template; ``null`` puts back the 50 x 25 mm roll label.
    filament_label_template: LabelTemplateChoice | None = None
    #: #7216: the labels output; ``null`` puts back a PDF at 300 dpi.
    filament_label_output: LabelOutput | None = None
    #: #7170: the label print settings; ``null`` puts back the default server, no queue and
    #: the default job options. Only a person changes the server.
    filament_label_server_url: str | None = None
    filament_label_queue: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,127}$")
    filament_label_job_options: LabelJobOptions | None = None
    #: #9037: minutes a label job may wait before "Needs you" lists it, 1 to a day;
    #: ``null`` puts back the default, 10.
    filament_label_job_wait_minutes: int | None = Field(default=None, ge=1, le=1440)
    #: #8704: the spool picker's style and way in; ``null`` forgets them.
    spool_picker: SpoolPickerChoice | None = None

    # -- the shop's money rules (#5281), stored only; only the user sets them ----------
    #: ``null`` asks no deposit.
    orders_deposit_policy: list[DepositRule] | None = Field(default=None, max_length=20)
    #: The ids are unique; ``null`` offers none.
    storefront_shipping_options: list[ShippingOption] | None = Field(default=None, max_length=20)
    storefront_payment_instructions: str | None = Field(default=None, max_length=2000)
    #: #8675: days a kept payment webhook delivery stays, 1 to ten years; ``null`` puts
    #: back the default, 30.
    payment_webhook_retention_days: int | None = Field(default=None, ge=1, le=3650)
    #: #8675: who may read a kept webhook delivery; ``null`` puts back ``people``.
    payment_webhook_readers: WebhookReaders | None = None
    #: ``null`` unbinds the messaging plugin (#5660).
    orders_customer_messaging: MessagingBinding | None = None
    #: ``null`` removes the shop slice profile (#6153).
    storefront_slice_profile: StorefrontSliceProfile | None = None

    # -- the runtime settings (#322), each env-seeded ---------------------------------
    render_timeout: float | None = None
    template_activity_max_timeout: float | None = None
    render_concurrency: int | None = None
    solid_concurrency: int | None = None
    render_queue_max: int | None = None
    render_queue_depth_slo: int | None = None
    render_latency_slo: float | None = None
    check_concurrency: int | None = None
    job_ttl: float | None = None
    preview_renders: bool | None = None
    lsp_sessions: int | None = None
    realtime_sockets: int | None = None
    library_max_bytes: int | None = None
    asset_max_total_bytes: int | None = None
    asset_max_count: int | None = None
    asset_sweep_grace: float | None = None
    asset_sweep_interval: float | None = None
    duplicate_staging_max_age: float | None = None
    media_upload_max_bytes: int | None = None
    media_uploads_at_once: int | None = Field(default=None, ge=1, le=16)
    read_max_objects: int | None = None
    read_max_visits: int | None = None
    read_max_triangles: int | None = None
    read_max_paint_digits: int | None = None
    read_max_paint_code_digits: int | None = None
    #: Write-only, like the Bambuddy key; ``""`` clears it.
    google_fonts_api_key: str | None = None
    fonts_catalogue_ttl: float | None = None
    #: The off-box copy of the history (#4974); the token is write-only, ``""`` clears
    #: it, and saving one needs the KEK (`api/settings.py`).
    git_remote_url: str | None = None
    git_remote_username: str | None = Field(default=None, max_length=256)
    git_remote_token: str | None = Field(default=None, max_length=4096)
    event_log_retention_seconds: float | None = None
    event_log_retention_rows: int | None = None
    event_log_retention_kinds: dict[str, float] | None = None
    flow_approval_timeout_seconds: int | None = None
    spool_overlay_refresh_seconds: int | None = None
    #: The Filament section (#6262 Task 13): see `core.settings.FilamentSync`.
    filament_sync: FilamentSync | None = None
    filament_low_stock_pct: int | None = Field(default=None, ge=0, le=100)
    filament_default_cost_per_kg: Decimal | None = Field(default=None, ge=0)
    price_book_spool_cost: Literal["average", "newest"] | None = None
    price_book_auto_update: bool | None = None
    filament_weighing_drift_notice_g: int | None = Field(default=None, ge=0, le=100000)
    filament_weighing_finished_left_g: int | None = Field(default=None, ge=0, le=100000)
    filament_drying_temp_c: int | None = Field(default=None, ge=1, le=150)
    filament_drying_hours: Decimal | None = Field(
        default=None, ge=Decimal("0.1"), le=Decimal("999.9")
    )
    filament_label_base_url: str | None = Field(default=None, max_length=64)
    filament_burn_window_days: int | None = Field(default=None, ge=1, le=365)
    filament_lead_time_days: int | None = Field(default=None, ge=0, le=365)
    filament_safety_margin_days: int | None = Field(default=None, ge=0, le=365)
    filament_tag_format: Literal["openspool", "opentag3d"] | None = None
    log_level: str | None = None
    temporal_ui_url: str | None = None
    grafana_url: str | None = None
    trace_url_template: str | None = None
    hms_search_url_template: str | None = None

    #: Where blobs live (spec 2026-09-27 §6.2) and the store's caps: read at start, so a
    #: change applies at the next one; a reset puts one back on the deployment's value.
    store_backend: StoreBackend | None = None
    library_backend: LibraryBackend | None = None
    slicer_backend: Slicer | None = None
    #: The ISO 4217 code the next order copies (#4249); an existing order keeps its own.
    orders_currency: str | None = None
    #: The price book's policy (#4250, orders spec §5.1): decimal strings in the order's
    #: currency, read by each quote and copied into its lines; a recorded quote keeps its.
    pricing_machine_rate_per_hour: str | None = None
    pricing_setup_fee: str | None = None
    pricing_labour_per_item: str | None = None
    pricing_markup_percent: str | None = None
    pricing_rounding: Literal["to_minor_unit", "to_major"] | None = None
    #: The rough estimate's factor over a part's volume (orders spec §5.3).
    rough_estimate_factor: str | None = None
    #: The public storefront's limits and switch (#5282).
    storefront_renders_per_minute: int | None = None
    storefront_renders_per_day: int | None = None
    storefront_render_concurrency: int | None = None
    storefront_slices_concurrent: int | None = None
    storefront_draft_ttl_days: int | None = None
    storefront_requests_enabled: bool | None = None
    #: The materials a storefront print may be made of, in order (#6258).
    storefront_materials: list[str] | None = None
    #: The most colour combinations one prepare of a listing queues (#6237).
    storefront_prepare_cap: int | None = None
    #: The nozzle diameters one profile fetch exports per printer model (#6625).
    profile_fetch_nozzles: list[NozzleSize] | None = Field(default=None, min_length=1)
    #: The storefront's mail (#5283); the password is sealed apart, never a setting.
    storefront_mail_host: str | None = None
    storefront_mail_port: int | None = None
    storefront_mail_user: str | None = None
    storefront_mail_sender: str | None = None
    storefront_mail_tls: Literal["starttls", "implicit", "none"] | None = None
    #: The bot check (#5283): the site key is public; the secret is write-only, ``""``
    #: clears it, and saving one needs the KEK (`api/settings.py`).
    storefront_turnstile_site_key: str | None = Field(default=None, max_length=200)
    storefront_turnstile_secret: str | None = Field(default=None, max_length=200)

    @field_validator("storefront_turnstile_site_key")
    @classmethod
    def _site_key_not_blank(cls, value: str | None) -> str | None:
        """A site key of only spaces is refused: it would read as unset (#5283)."""
        if value is not None and value and not value.strip():
            raise ValueError("the bot check's site key is blank; clear it with null instead")
        return value

    #: Job cost (#5326): the labour rate per hour, one USD in the shop's currency, and
    #: the thin-margin threshold percent.
    pricing_labour_rate_per_hour: str | None = None
    pricing_usd_rate: str | None = None
    orders_thin_margin_percent: str | None = None
    #: A settings re-quote's price policy (#9090).
    order_requote_price: Literal["absorb", "update_charge"] | None = None
    #: Auto tax (#5281): the percent, and whether shipping is in its base.
    orders_tax_percent: str | None = None
    orders_tax_shipping: bool | None = None
    #: The handling fee for bought items (#6133): flat per purchase, and a percent.
    orders_purchase_fee_flat_minor: int | None = None
    orders_purchase_fee_percent: str | None = None
    #: Whether a fulfilled line item may be unfulfilled (#4953).
    orders_allow_unfulfil: bool | None = None
    #: Whether a native run waits for a cleared plate between its prints (#4939).
    lan_require_plate_clear: bool | None = None
    #: Whether a native run waits for a busy printer rather than send (#6871).
    lan_queue_when_busy: bool | None = None
    camera_print_lead_seconds: int | None = Field(default=None, ge=0, le=3600)
    camera_print_tail_seconds: int | None = Field(default=None, ge=0, le=3600)
    camera_timelapse_fps: int | None = Field(default=None, ge=1, le=120)
    camera_timelapses_at_once: int | None = Field(default=None, ge=1, le=16)
    print_conditions_lead_seconds: int | None = Field(default=None, ge=0, le=7 * 86400)
    #: #7333: ``null`` keeps all footage (or every print's video) until a reset.
    camera_footage_retention_seconds: int | None = Field(
        default=None, ge=86400, le=int(RETENTION_MAX_SECONDS)
    )
    camera_print_video_retention_seconds: int | None = Field(
        default=None, ge=86400, le=int(RETENTION_MAX_SECONDS)
    )
    #: The S3 store (spec 2026-10-16 §4.2); the secret is write-only, ``""`` clears it.
    store_s3_endpoint: str | None = None
    store_s3_region: str | None = None
    store_s3_bucket: str | None = None
    store_s3_prefix: str | None = None
    store_s3_access_key_id: str | None = None
    store_s3_secret_access_key: str | None = None
    store_s3_path_style: bool | None = None
    store_max_total_bytes: int | None = None
    store_max_count: int | None = None
    worker_cache_max_bytes: int | None = None

    #: Env-seeded fields to put back on the deployment's value.
    reset: list[str] = Field(default_factory=list)

    @field_validator(*ENV_SEEDED, mode="after")
    @classmethod
    def _in_bounds(cls, value: Any, info: ValidationInfo) -> Any:
        name = info.field_name or ""
        if value is None:
            if name in NULLABLE:
                return None
            raise ValueError(
                f"{env_var(name)} cannot be cleared; reset it to follow the deployment's value"
            )
        return check_value(name, value)

    @field_validator("asset_fetch_domains")
    @classmethod
    def _domains(cls, domains: list[str] | None) -> list[str] | None:
        if domains is None:
            return None
        return list(dict.fromkeys(normalise_domain(domain) for domain in domains))

    @field_validator("filament_label_server_url")
    @classmethod
    def _server_url(cls, url: str | None) -> str | None:
        return None if url is None else server_url(url)

    @field_validator("device_away_url")
    @classmethod
    def _away_url(cls, url: str | None) -> str | None:
        if url is None:
            return None
        origin = https_origin(url.rstrip("/"), "device_away_url")
        # A host name and a port only: no user, and nothing that Go's `url.Parse` refuses,
        # which core would leave out of every claim (`devices/pair.go` `awayOrigin`).
        if not AWAY_HOST.fullmatch(urlsplit(origin).netloc):
            raise ValueError("device_away_url must name a host name and at most a port")
        # Lower case, as core gives it to a phone (`devices/pair.go` `awayOrigin`).
        return origin.lower()

    @field_validator("front_door_jwks_url")
    @classmethod
    def _jwks_url(cls, url: str | None) -> str | None:
        if url is None:
            return None
        parts = urlsplit(url)
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
            raise ValueError("the JWKS URL must be an https URL without credentials")
        return url

    @field_validator("front_door_people")
    @classmethod
    def _front_door_people(cls, entries: list[str] | None) -> list[str] | None:
        """Each ``email`` or ``email=principal``, the email in lower case, once each."""
        if entries is None:
            return None
        out: dict[str, str] = {}
        for entry in entries:
            email, sep, principal = entry.partition("=")
            email = ascii_lower(email.strip())
            principal = principal.strip()
            if "@" not in email or any(c.isspace() for c in email):
                raise ValueError(f"{email!r} is not an email address")
            if sep and (not principal or any(c.isspace() for c in principal)):
                raise ValueError(f"the principal for {email} is empty or has a space")
            out[email] = f"{email}={principal}" if principal else email
        return list(out.values())

    @field_validator("flow_answerers")
    @classmethod
    def _answerers_once(cls, rules: list[str] | None) -> list[str] | None:
        return None if rules is None else list(dict.fromkeys(rules))

    @field_validator("person_routes_also_allow")
    @classmethod
    def _person_also_once(cls, also: list[PersonAlso] | None) -> list[PersonAlso] | None:
        return None if also is None else sorted(set(also))

    @field_validator("person_routes_anonymous_as")
    @classmethod
    def _anonymous_as_or_none(cls, principal: str | None) -> str | None:
        return principal or None

    @field_validator("profile_fetch_nozzles")
    @classmethod
    def _unique_nozzles(cls, nozzles: list[NozzleSize] | None) -> list[NozzleSize] | None:
        if nozzles is not None and len(set(nozzles)) != len(nozzles):
            raise ValueError("profile_fetch_nozzles lists each nozzle once")
        return nozzles

    @field_validator("storefront_shipping_options")
    @classmethod
    def _unique_option_ids(
        cls, options: list[ShippingOption] | None
    ) -> list[ShippingOption] | None:
        ids = [option.id for option in options or ()]
        repeated = sorted({option_id for option_id in ids if ids.count(option_id) > 1})
        if repeated:
            raise ValueError(f"shipping option ids are unique: {', '.join(repeated)}")
        return options

    @field_validator("reset")
    @classmethod
    def _resettable(cls, names: list[str]) -> list[str]:
        unknown = [name for name in names if name not in ENV_SEEDED]
        if unknown:
            raise ValueError(
                f"{', '.join(unknown)}: not an env-seeded setting, so nothing to reset"
            )
        return list(dict.fromkeys(names))

    @model_validator(mode="before")
    @classmethod
    def _drop_retired(cls, data: Any) -> Any:
        """An older client may still send a field #312 retired; that is not a mistake
        worth a 422, so it is dropped rather than refused."""
        if isinstance(data, dict):
            return {key: value for key, value in data.items() if key not in RETIRED}
        return data

    @model_validator(mode="after")
    def _set_or_reset(self) -> Self:
        both = sorted(set(self.reset) & (self.model_fields_set - {"reset"}))
        if both:
            raise ValueError(f"{', '.join(both)}: both set and reset in one save")
        return self


@dataclass(frozen=True)
class SettingsSnapshot:
    """One read of every setting (:meth:`SettingsStore.snapshot`)."""

    stored: StoredSettings
    #: Every field of :class:`Settings` as the store resolves it: the stored value, else
    #: the environment's, else the default. Bootstrap fields are the process's own.
    runtime: Settings
    #: Each env-seeded field's source.
    sources: dict[str, SettingSource]


@dataclass(frozen=True)
class Setting[T]:
    """One plain setting for :meth:`SettingsStore.get` (#7384), typed as its field: the
    `StoredSettings` field of that name, else the env-seeded `Settings` one. Never a
    secret, a field kept in another table, or one read from the registry."""

    name: str

    def __post_init__(self) -> None:
        if self.name in SECRET_FIELDS or self.name in OWN_TABLES or self.name in DERIVED:
            raise ValueError(f"{self.name} is not a plain setting")
        if self.name not in StoredSettings.model_fields and self.name not in ENV_SEEDED:
            raise ValueError(f"there is no setting {self.name}")


#: The keys :meth:`SettingsStore.get` is called with. Each is typed as its field
#: (`tests/test_settings_cache.py` checks it).
OPERATION_RETENTION_SECONDS: Setting[float | None] = Setting("operation_retention_seconds")
PRINT_RUN_RETENTION_SECONDS: Setting[float | None] = Setting("print_run_retention_seconds")
PUBLIC_URL: Setting[str | None] = Setting("public_url")
DEFAULT_PLATE: Setting[str | None] = Setting("default_plate")
LAN_REQUIRE_PLATE_CLEAR: Setting[bool] = Setting("lan_require_plate_clear")
LAN_QUEUE_WHEN_BUSY: Setting[bool] = Setting("lan_queue_when_busy")
FRONT_DOOR_IDENTITY: Setting[bool] = Setting("front_door_identity")
RENDER_MESH_CHECK: Setting[bool] = Setting("render_mesh_check")
RENDER_MESH_CHECK_SEVERITY: Setting[Literal["error", "warning", "info"]] = Setting(
    "render_mesh_check_severity"
)
FRONT_DOOR_ISSUER: Setting[str | None] = Setting("front_door_issuer")
FRONT_DOOR_AUDIENCE: Setting[str | None] = Setting("front_door_audience")
FRONT_DOOR_JWKS_URL: Setting[str | None] = Setting("front_door_jwks_url")
FRONT_DOOR_PEOPLE: Setting[list[str] | None] = Setting("front_door_people")
PERSON_ROUTES_ALSO_ALLOW: Setting[list[PersonAlso] | None] = Setting("person_routes_also_allow")
STORE_BACKEND: Setting[StoreBackend] = Setting("store_backend")
STORE_S3_ENDPOINT: Setting[str | None] = Setting("store_s3_endpoint")
STORE_S3_BUCKET: Setting[str | None] = Setting("store_s3_bucket")
STORE_S3_PREFIX: Setting[str] = Setting("store_s3_prefix")


@dataclass(frozen=True)
class _Plain:
    """The settings rows less the secrets, resolved as `snapshot` resolves them: what
    :meth:`SettingsStore.get` answers from, and what its cache keeps."""

    stored: StoredSettings
    runtime: Settings

    def value(self, name: str) -> Any:
        if name in StoredSettings.model_fields:
            return getattr(self.stored, name)
        return getattr(self.runtime, name)


class SettingsStore:
    """The settings, one row each, in Postgres.

    The environment seeds the initial values; once a value is stored it wins, so the
    UI can change what a deployment shipped with. For an :data:`ENV_SEEDED` field that
    means: a stored value wins; a field the UI explicitly cleared stays cleared (#81 — a
    Settings page option that clears ``default_plate`` has to beat
    ``SCADBUDDY_DEFAULT_PLATE``); and a field never stored still follows the
    environment, so a variable added to a deployment later is honoured.

    Every write commits before ``settings.changed`` is published, so a listener that
    re-reads sees it.
    """

    def __init__(
        self,
        defaults: Settings,
        *,
        events: EventBus | None = None,
        connect_timeout: float = 30.0,
        pool_name: str = "scadbuddy-settings",
        cache_ttl: float = SETTINGS_CACHE_TTL,
    ) -> None:
        """``pool_name`` names its pool. The API's is also its render projection's and
        its presets' (`api/deps.py`, #5226). ``cache_ttl`` bounds how long :meth:`get`
        trusts its cache with no word from the listener (:meth:`follow`)."""
        self.defaults = defaults
        #: The plain settings :meth:`get` answers from, kept only while :meth:`follow`'s
        #: listener listens (`core/settings_cache.py`, #7384).
        self.cache: SettingsCache[_Plain] = SettingsCache(cache_ttl)
        #: Told of every write, as ``settings.changed`` with the section it touched.
        self.events = events
        self.connect_timeout = connect_timeout
        #: Seals the `SECRET_FIELDS` at rest (#602); None keeps them plaintext.
        self._kek = settings_kek(defaults.secret_key_file)
        # One kept open: every request reads the settings.
        self._pool = row_pool(
            defaults.database_url,
            name=pool_name,
            min_size=1,
            max_size=defaults.database_pool_size,
        )
        # A save's stage holds (#7477 review I2, `store/index.py` `StageLocks`): a small
        # pool of their own, so a save's hold never takes the shared pool's connections,
        # nor does a removal's exclusive lock, held through the backend's remove (#7756
        # review). Nothing connects until a save stages or a removal claims.
        self._stage_lock_pool = row_pool(
            defaults.database_url, name="scadbuddy-stage-locks", max_size=STAGE_LOCK_POOL_SIZE
        )

    @property
    def kek(self) -> Kek | None:
        """The key the secret settings are sealed with; ``None`` when they are kept plain."""
        return self._kek

    def open(self) -> None:
        """Connect and bring the schema up to date. Fails the start when it cannot."""
        self._pool.open(wait=True, timeout=self.connect_timeout)
        self._stage_lock_pool.open()
        self.migrate_and_seal()

    def migrate_and_seal(self) -> None:
        """Apply this build's migrations and seal any plaintext secret setting."""
        with self._pool.connection() as conn:
            applied = migrate(conn)
            if applied:
                logger.info("applied database migrations", extra={"versions": applied})
            validate_adopt_check(conn)
            if self._kek is None:
                logger.warning(
                    "SCADBUDDY_SECRET_KEY_FILE is not set: the stored API keys are kept in"
                    " plaintext"
                )
            else:
                sealed = _seal_plaintext_rows(conn, self._kek)
                if sealed:
                    logger.info("sealed plaintext API keys", extra={"settings": sealed})

    def close(self) -> None:
        self._stage_lock_pool.close()
        self._pool.close()

    def follow(self, listener: PgListener) -> None:
        """Cache the plain settings while ``listener`` (the process's one) listens,
        dropped at each write's notification. Before the listener runs. A process that
        never calls it caches nothing."""
        self.cache.follow(listener)

    def _source(self, name: str) -> SettingSource:
        return "env" if name in self.defaults.model_fields_set else "default"

    @property
    def pool(self) -> ConnectionPool[Connection[DictRow]]:
        return self._pool

    @property
    def stage_lock_pool(self) -> ConnectionPool[Connection[DictRow]]:
        """The stage holds' and removals' own pool, `STAGE_LOCK_POOL_SIZE` connections
        (`StageLocks`)."""
        return self._stage_lock_pool

    def snapshot(self, timeout: float | None = None) -> SettingsSnapshot:
        """``timeout``, in seconds, is this read's whole budget (#1111): the wait for a
        connection and every statement after it share one deadline. A pool wait that runs
        out raises ``PoolTimeout``; a statement that does raises ``QueryCanceled``.

        It bounds a read Postgres is slow to answer (a held lock, a slow plan), since
        ``statement_timeout`` is enforced by the server. The bound starts at the first
        ``set_config``, so the ``BEGIN`` and ``SET TRANSACTION`` before it are not bounded
        by it. A connection that gets no reply
        at all (a half-open socket) is not bounded here: that is #1226. It bounds this
        read only: a pool-wide statement timeout would also cut short the saves'
        deliberate lock waits and the migration."""
        deadline = None if timeout is None else time.monotonic() + timeout
        cached, generation = self.cache.fresh()
        at = self.cache.clock()
        # One snapshot across the three tables, so a load never pairs a model's new
        # choices with a plate from before the same print.
        with self._pool.connection(timeout=timeout) as conn, conn.transaction():
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")

            def read(query: LiteralString) -> list[DictRow]:
                if deadline is not None:
                    # statement_timeout bounds each statement on its own, so each one
                    # gets what is left of the read's budget.
                    left = max(1, int((deadline - time.monotonic()) * 1000))
                    conn.execute("SELECT set_config('statement_timeout', %s, true)", [str(left)])
                return conn.execute(query).fetchall()

            rows = read("SELECT name, value FROM settings")
            choices = read("SELECT model_id, choices FROM model_print_choices")
            beds = read(_PLATES)
            links = read(_LINKS)
        named = {row["name"]: row["value"] for row in rows}
        if cached is None and generation is not None:
            # Read anyway: fill the cache :meth:`get` answers from.
            self.cache.keep(generation, at, self._plain(named))
        return self._resolve(_opened(self._kek, named), choices, beds, links)

    def _plain(self, rows: Mapping[str, Any]) -> _Plain:
        """``rows`` less the secrets, resolved as a snapshot: no secret is read, and
        none from the environment either."""
        plain = {name: value for name, value in rows.items() if name not in SECRET_FIELDS}
        resolved = self._resolve(plain, [], [], [], secrets=False)
        return _Plain(stored=resolved.stored, runtime=resolved.runtime)

    def _resolve(
        self,
        stored_rows: dict[str, Any],
        choices: list[DictRow],
        beds: list[DictRow],
        links: list[DictRow],
        *,
        secrets: bool = True,
    ) -> SettingsSnapshot:
        """The snapshot of rows already read (the secrets opened). Without ``secrets``,
        every secret field is ``None``, the environment's value too."""
        runtime = (
            self.defaults.model_copy()
            if secrets
            else self.defaults.model_copy(update=dict.fromkeys(SECRET_FIELDS))
        )
        sources: dict[str, SettingSource] = {}
        for name in ENV_SEEDED:
            if name not in stored_rows:
                sources[name] = self._source(name)
                continue
            value = stored_rows[name]
            try:
                coerced = check_value(name, value)
            except ValueError:
                # Written by a version with other bounds, or by hand: the environment's
                # value is a better answer than a process that will not start.
                logger.warning(
                    "ignoring a stored setting this version refuses", extra={"setting": name}
                )
                sources[name] = self._source(name)
                continue
            Settings.__pydantic_validator__.validate_assignment(runtime, name, coerced)
            sources[name] = "cleared" if value is None else "stored"
        values: dict[str, Any] = {
            name: getattr(runtime, name)
            for name in ENV_SEEDED
            if name in StoredSettings.model_fields
        }
        for name, value in stored_rows.items():
            # A name this version does not know (a newer one wrote it) is left alone.
            if (
                name in StoredSettings.model_fields
                and name not in OWN_TABLES
                and name not in ENV_SEEDED
                and name not in DERIVED
            ):
                values[name] = value
        linked = {row["printer"]: row["bambuddy_printer_id"] for row in links}
        values["bambuddy_links"] = linked
        default = values.get("default_printer")
        values["printer_id"] = linked.get(default) if isinstance(default, str) else None
        values["model_print_choices"] = {
            row["model_id"]: _with_bambuddy_id(row["choices"], linked) for row in choices
        }
        plates = _plates(beds)
        values["printer_plates"] = plates
        values["printer_bed_types"] = {
            str(plate.bambuddy_printer_id): plate.bed_type
            for plate in plates
            if plate.bambuddy_printer_id is not None
        }
        return SettingsSnapshot(
            stored=StoredSettings.model_validate(values), runtime=runtime, sources=sources
        )

    def load(self, timeout: float | None = None) -> StoredSettings:
        return self.snapshot(timeout).stored

    def get[T](self, setting: Setting[T]) -> T:
        """One plain setting as :meth:`load` (or, for an env-seeded field `StoredSettings`
        does not hold, ``snapshot().runtime``) gives it (#7384): the stored value, else
        the environment's, else the default. From the cache while :meth:`follow`'s
        listener listens, so a warm read runs no query; else from that one row. Never a
        secret (`Setting` refuses one), so nothing is unsealed.

        Not for a caller that pairs it with a secret (a URL with its key): :meth:`load`
        reads both in one snapshot, while another replica's write reaches this cache
        only with its notification."""
        plain, generation = self.cache.fresh()
        if plain is None:
            at = self.cache.clock()
            with self._pool.connection() as conn:
                if generation is None:
                    rows = conn.execute(
                        "SELECT name, value FROM settings WHERE name = %s", [setting.name]
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT name, value FROM settings WHERE NOT (name = ANY(%s))",
                        [sorted(SECRET_FIELDS)],
                    ).fetchall()
            plain = self._plain({row["name"]: row["value"] for row in rows})
            if generation is not None:
                self.cache.keep(generation, at, plain)
        return cast(T, plain.value(setting.name))

    def read(self, names: Collection[str]) -> dict[str, Any]:
        """``names`` as ``snapshot`` gives them, from one query on just their rows (#5281:
        the order rules, read in item, quote and charge transactions). An env-seeded name
        is its runtime value (the stored one, else the environment's); any other is its
        `StoredSettings` value. Never a secret: no row is unsealed."""
        wanted = frozenset(names)
        if wanted & SECRET_FIELDS or wanted & OWN_TABLES:
            raise ValueError("read takes plain settings only")
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT name, value FROM settings WHERE name = ANY(%s)", [sorted(wanted)]
            ).fetchall()
        stored_rows = {row["name"]: row["value"] for row in rows}
        runtime = self.defaults.model_copy()
        out: dict[str, Any] = {}
        plain: dict[str, Any] = {}
        plain_names: list[str] = []
        for name in sorted(wanted):
            if name not in ENV_SEEDED:
                plain_names.append(name)
                if name in stored_rows:
                    plain[name] = stored_rows[name]
                continue
            if name in stored_rows:
                try:
                    coerced = check_value(name, stored_rows[name])
                    Settings.__pydantic_validator__.validate_assignment(runtime, name, coerced)
                except ValueError:
                    logger.warning(
                        "ignoring a stored setting this version refuses", extra={"setting": name}
                    )
            out[name] = getattr(runtime, name)
        if plain_names:
            # A name with no row takes its `StoredSettings` default.
            stored = StoredSettings.model_validate(plain)
            out.update({name: getattr(stored, name) for name in plain_names})
        return out

    def plate_clear_required(self) -> bool:
        """``lan_require_plate_clear`` as it is now (#4939): an env-seeded field that
        `StoredSettings` does not hold."""
        return self.get(LAN_REQUIRE_PLATE_CLEAR)

    def queue_when_busy(self) -> bool:
        """``lan_queue_when_busy`` as it is now (#6871): an env-seeded field that
        `StoredSettings` does not hold."""
        return self.get(LAN_QUEUE_WHEN_BUSY)

    def _changed(self, section: SettingsSection) -> None:
        """After a committed write: drop this process's cache, so its next read is
        exact, then announce it. Other replicas drop theirs at the trigger's NOTIFY."""
        self.cache.drop()
        emit(self.events, SettingsChanged(section=section))

    def _written(self, section: SettingsSection) -> StoredSettings:
        """Announce a committed write and read the settings back."""
        self._changed(section)
        return self.load()

    def save(self, patch: SettingsPatch) -> StoredSettings:
        # exclude_unset, not exclude_none: an omitted key leaves the stored value
        # alone, while an explicit null clears it. Without that an id could be set
        # but never unset.
        changes = patch.model_dump(mode="json", exclude_unset=True)
        reset = changes.pop("reset", [])
        if "printer_id" in changes:
            # An older client's default printer by Bambuddy id (#5167): kept as the
            # registry printer that links it. A ``default_printer`` sent too wins.
            bambuddy_id = changes.pop("printer_id")
            if "default_printer" not in changes:
                changes["default_printer"] = (
                    None if bambuddy_id is None else self._linked_printer(bambuddy_id)
                )
        for secret in SECRET_FIELDS:
            if changes.get(secret) == "":
                changes[secret] = None
        if changes.get("store_backend") == "bambuddy":
            raise OutputsNeedABlobStoreError(OUTPUTS_NEED_A_BLOB_STORE)
        if changes.get("store_backend") == "s3":
            current = self.load()
            problem = _s3_not_ready(lambda name: changes.get(name, getattr(current, name)))
            if problem is not None:
                raise StoreNotReadyError(problem)
        with self._pool.connection() as conn, conn.transaction():
            if (changes.keys() | set(reset)) & (STORE_READINESS | MAIL_LOGIN_TLS):
                self._check_store_ready(conn, changes, reset)
            conn.execute("DELETE FROM settings WHERE name = ANY(%s)", (list(RETIRED),))
            for name in reset:
                # Back to following the environment, then the default.
                conn.execute("DELETE FROM settings WHERE name = %s", (name,))
            for name, value in changes.items():
                if value is not None:
                    _put(conn, name, _sealed(self._kek, name, value))
                elif name in ENV_SEEDED:
                    # Cleared, which must beat the environment: a JSON null row.
                    _put(conn, name, None)
                else:
                    # Back to the default.
                    conn.execute("DELETE FROM settings WHERE name = %s", (name,))
        return self._written("connection")

    def _check_store_ready(
        self, conn: Connection[DictRow], changes: dict[str, Any], reset: list[str]
    ) -> None:
        """The merged result, not the patch: clearing an S3 key while on the S3 store
        would leave a store the next start refuses (`build_store`). A reset name is part
        of it: its row goes, and the value is the deployment's.

        Read under `STORE_READINESS_LOCK`, in the write's own transaction: two saves each
        safe alone (one clears an S3 key, one switches to S3) serialize, and the
        second sees the first. A row lock would not do: a value that follows the
        environment has no row to lock. The storefront mail's user and TLS mode are
        checked the same way (`MAIL_LOGIN_TLS`)."""
        conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (STORE_READINESS_LOCK,)
        )
        rows = conn.execute(
            "SELECT name, value FROM settings WHERE name = ANY(%s)",
            (list(STORE_READINESS | MAIL_LOGIN_TLS),),
        ).fetchall()
        # Opened, so a sealed secret counts as the value it holds; one this process
        # cannot open follows the environment, as `snapshot` reads it.
        stored = _opened(self._kek, {row["name"]: row["value"] for row in rows})

        def deployment(name: str) -> Any:
            # The environment's value, else the default. The inbox is not env-seeded,
            # so the deployment's `Settings` has no such attribute (#1253).
            if name in ENV_SEEDED:
                return getattr(self.defaults, name)
            return StoredSettings.model_fields[name].get_default(call_default_factory=True)

        def merged(name: str) -> Any:
            if name in changes:
                return changes[name]
            if name in reset or name not in stored:
                return deployment(name)
            if name not in ENV_SEEDED:
                # Read as `snapshot` reads it: as stored, with no env check to pass.
                return stored[name]
            try:
                return check_value(name, stored[name])
            except ValueError:
                # As `snapshot` reads it: a refused row follows the environment.
                return deployment(name)

        backend = merged("store_backend") or "local"
        if backend == "bambuddy":
            # A reset to an environment that names it, too (#7257).
            raise OutputsNeedABlobStoreError(OUTPUTS_NEED_A_BLOB_STORE)
        if backend == "s3" and (problem := _s3_not_ready(merged)) is not None:
            raise StoreNotReadyError(problem)
        if merged("library_backend") == "native" and backend == "local":
            raise StoreNotReadyError(NATIVE_LIBRARY_NOT_READY)
        if merged("storefront_mail_user") and merged("storefront_mail_tls") == "none":
            raise MailLoginNeedsTlsError(MAIL_LOGIN_NEEDS_TLS)

    def _linked_printer(self, bambuddy_id: int) -> str:
        """The registry printer that links the Bambuddy printer ``bambuddy_id``
        (#5167); :class:`UnknownPrinterError` when none does."""
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT id::text AS id FROM printers WHERE bambuddy_printer_id = %s",
                (bambuddy_id,),
            ).fetchone()
        if row is None:
            raise UnknownPrinterError(f"no printer links Bambuddy printer {bambuddy_id}")
        return str(row["id"])

    def _put_choices(
        self,
        scope: str,
        choices: ModelPrintChoices,
        older_than: datetime | None = None,
        *,
        held_printer: bool = False,
    ) -> bool:
        """Remember one options scope's choices (#1754); an empty ``choices`` forgets.
        Only the registry printer is stored (#5167): a ``printer_id`` sent with no
        ``printer`` is kept as the registry printer that links it, and as no printer
        when none does. With ``older_than``, only over a row last written no later than
        it, and the row is dated ``older_than`` (#9762): later batch steps' choices then
        still write over an earlier step's, one saved at the same instant too. With
        ``held_printer``, the printer is kept only while its registry row exists
        (:func:`_held_printer`). Whether anything was written."""
        if choices.printer is None and choices.printer_id is not None:
            try:
                printer: str | None = self._linked_printer(choices.printer_id)
            except UnknownPrinterError:
                printer = None
            choices = choices.model_copy(update={"printer": printer})
        stored = choices.model_copy(update={"printer_id": None})
        with self._pool.connection() as conn, conn.transaction():
            if (
                held_printer
                and stored.printer is not None
                and not _held_printer(conn, stored.printer)
            ):
                stored = stored.model_copy(update={"printer": None})
            if stored == ModelPrintChoices():
                deleted = conn.execute(
                    "DELETE FROM model_print_choices WHERE model_id = %s"
                    " AND (%s::timestamptz IS NULL OR updated_at <= %s)",
                    (scope, older_than, older_than),
                ).rowcount
                return older_than is None or deleted > 0
            written = conn.execute(
                "INSERT INTO model_print_choices (model_id, choices, updated_at)"
                " VALUES (%s, %s, COALESCE(%s::timestamptz, now()))"
                " ON CONFLICT (model_id) DO UPDATE"
                " SET choices = EXCLUDED.choices, updated_at = EXCLUDED.updated_at"
                " WHERE %s::timestamptz IS NULL OR model_print_choices.updated_at <= %s",
                (
                    scope,
                    Jsonb(stored.model_dump(mode="json", exclude={"printer_id"})),
                    older_than,
                    older_than,
                    older_than,
                ),
            ).rowcount
        return written > 0

    def set_model_choices(self, slug: str, choices: ModelPrintChoices) -> StoredSettings:
        """Remember one model's printer and spools; an empty ``choices`` forgets them."""
        self._put_choices(slug, choices)
        return self._written("model_choices")

    def set_printer_bed_type(
        self, printer: str, bed_type: str | None, *, older_than: datetime | None = None
    ) -> StoredSettings:
        """Remember the plate on one registry printer (#4971, #5153); ``None`` forgets
        it. With ``older_than``, only over a plate remembered no later than it, and the
        plate is dated ``older_than`` (#9762), as in ``_put_choices``."""
        with self._pool.connection() as conn:
            if bed_type is None:
                written = conn.execute(
                    "DELETE FROM printer_bed_types WHERE printer = %s"
                    " AND (%s::timestamptz IS NULL OR updated_at <= %s)",
                    (printer, older_than, older_than),
                ).rowcount
            else:
                written = conn.execute(
                    "INSERT INTO printer_bed_types (printer, bed_type, updated_at)"
                    " VALUES (%s, %s, COALESCE(%s::timestamptz, now()))"
                    " ON CONFLICT (printer) DO UPDATE"
                    " SET bed_type = EXCLUDED.bed_type, updated_at = EXCLUDED.updated_at"
                    " WHERE %s::timestamptz IS NULL OR printer_bed_types.updated_at <= %s",
                    (printer, bed_type, older_than, older_than, older_than),
                ).rowcount
        if older_than is not None and not written:
            return self.load()
        return self._written("printer_bed_type")

    def set_printer_rack_algorithm(
        self,
        printer: str,
        algorithm: RackAlgorithm | None,
        version: int | None = None,
    ) -> RackAlgorithm:
        """Remember how one printer's rack nozzle is picked (#836); ``None`` forgets it.
        Returns the printer's algorithm now.

        With a ``version`` (#1216), compare and set: a save older than the printer's
        stored version raises :class:`RackAlgorithmSupersededError` and changes nothing,
        whenever it arrives. The same version is accepted again, so a save that failed
        with nothing known can be resent as it was. Without one, the save is unordered
        (an older client) and leaves the stored version alone.

        Bounded by ``RACK_ALGORITHM_WRITE_TIMEOUT`` for the pool wait and again for the
        write, so it commits well inside the print dialog's give-up or not at all
        (#1129). Nothing is read back afterwards: an unbounded read of every setting
        could outlast the give-up on a save that has already landed.

        ``printer`` is the map's key, the registry printer id (#5167)."""
        bound_ms = int(RACK_ALGORITHM_WRITE_TIMEOUT * 1000)
        key = printer
        with (
            self._pool.connection(timeout=RACK_ALGORITHM_WRITE_TIMEOUT) as conn,
            conn.transaction(),
        ):
            conn.execute(f"SET LOCAL statement_timeout = {bound_ms}")
            if version is not None:
                # The versions row's lock, held to the commit, orders two saves of one
                # printer; a refused upsert updates and returns nothing.
                taken = conn.execute(
                    "INSERT INTO settings (name, value)"
                    " VALUES (%s, jsonb_build_object(%s::text, %s::bigint))"
                    " ON CONFLICT (name) DO UPDATE"
                    " SET value = settings.value || EXCLUDED.value, updated_at = now()"
                    " WHERE coalesce((settings.value ->> %s)::bigint, -1) <= %s"
                    " RETURNING 1",
                    (RACK_ALGORITHM_VERSIONS, key, version, key, version),
                ).fetchone()
                if taken is None:
                    raise RackAlgorithmSupersededError(
                        f"a newer rack-algorithm save is stored for printer {printer}"
                    )
            _put_entry(conn, "printer_rack_algorithms", key, algorithm)
        self._changed("printer_rack_algorithm")
        return algorithm or DEFAULT_ALGORITHM

    def library_choices(self, file_id: int) -> ModelPrintChoices:
        """What the dialog last chose for one Bambuddy library file (#313); nothing
        remembered is the empty choice. A row this version cannot read is nothing
        remembered too, rather than a dialog that will not open.

        In the one store, under the file's options scope (#1754): one row is read,
        not every setting."""
        scope = library_options_scope(file_id)
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT c.choices, p.bambuddy_printer_id FROM model_print_choices AS c"
                " LEFT JOIN printers AS p ON p.id::text = c.choices ->> 'printer'"
                " WHERE c.model_id = %s",
                (scope,),
            ).fetchone()
        if row is None:
            return ModelPrintChoices()
        try:
            choices = ModelPrintChoices.model_validate(row["choices"])
            return choices.model_copy(update={"printer_id": row["bambuddy_printer_id"]})
        except ValidationError:
            logger.warning("unreadable library print choices", extra={"file_id": file_id})
            return ModelPrintChoices()

    def set_library_choices(
        self,
        file_id: int,
        choices: ModelPrintChoices,
        *,
        older_than: datetime | None = None,
        held_printer: bool = False,
    ) -> ModelPrintChoices:
        """Remember one library file's choices; an empty ``choices`` forgets them. With
        ``older_than``, only over choices remembered no later than it (#9762). With
        ``held_printer``, the printer only while the registry holds it (#9940)."""
        if self._put_choices(
            library_options_scope(file_id), choices, older_than, held_printer=held_printer
        ):
            # The dialog's remembered choices, as for a model: no new section is needed.
            self._changed("model_choices")
        return self.library_choices(file_id)

    def copy_library_choices(self, from_id: int, to_id: int) -> bool:
        """File ``from_id``'s remembered choices copied to file ``to_id``, only when
        ``to_id`` holds none (a storefront item's held copy put back, #6710 §10.2); whether
        a row was written. One statement, so a choice made meanwhile is never overwritten."""
        with self._pool.connection() as conn:
            written = conn.execute(
                "INSERT INTO model_print_choices (model_id, choices)"
                " SELECT %s, choices FROM model_print_choices WHERE model_id = %s"
                " ON CONFLICT (model_id) DO NOTHING",
                (library_options_scope(to_id), library_options_scope(from_id)),
            ).rowcount
        if written:
            self._changed("model_choices")
        return bool(written)

    def set_model_project(
        self, model_id: str, preset_id: str | None, project: ModelProject | None
    ) -> StoredSettings:
        """Remember the project one model (with one preset, or none) was filed into
        (#1660); ``None`` forgets it."""
        with self._pool.connection() as conn:
            _put_entry(
                conn,
                "model_projects",
                model_project_scope(model_id, preset_id),
                None if project is None else project.model_dump(mode="json"),
            )
        return self._written("model_project")

    def forget_model_projects(self, model_id: str, preset_id: str | None = None) -> None:
        """Drop what a deleted preset was filed into or, with no ``preset_id``, every
        entry for a deleted model (#1660), so Settings lists no id that is gone."""
        with self._pool.connection() as conn:
            if preset_id is not None:
                _put_entry(conn, "model_projects", model_project_scope(model_id, preset_id), None)
            else:
                prefix = model_project_scope(model_id, "")
                conn.execute(
                    "UPDATE settings SET value = COALESCE("
                    " (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(settings.value) AS e"
                    "  WHERE e.key <> %s AND left(e.key, length(%s)) <> %s), '{}'::jsonb),"
                    " updated_at = now() WHERE name = 'model_projects'",
                    (model_id, prefix, prefix),
                )
        self._changed("model_project")

    def save_print_options(
        self,
        scope: OptionScope,
        key: str | None,
        options: PrintOptions,
    ) -> StoredSettings:
        """Replace one scope's print-option overrides.

        Deliberately not part of :class:`SettingsPatch`, for the same reason
        :meth:`set_model_choices` is not: a patch replaces a whole value, so the browser
        would have to send every printer and model back and would lose any it had not
        loaded. An all-unset ``options`` **removes** the scope rather than storing an
        empty object, so the settings do not accumulate an entry per printer someone
        once opened the disclosure for.
        """
        value = None if options.is_empty() else options.model_dump(mode="json")
        with self._pool.connection() as conn:
            if scope == "global":
                if value is None:
                    conn.execute("DELETE FROM settings WHERE name = 'print_options'")
                else:
                    _put(conn, "print_options", value)
            else:
                if not key:  # pragma: no cover - the route validates this first
                    raise ValueError(f"the {scope!r} scope needs a key")
                field = "printer_print_options" if scope == "printer" else "model_print_options"
                _put_entry(conn, field, key, value)
        return self._written("print_options")

    def forget_remembered(self) -> StoredSettings:
        """Forget every remembered choice (#322): the per-model and per-library-file
        (#313) print-dialog choices, the per-printer plates, the print options at every
        scope, and each model's project (#1660). The settings themselves are left alone."""
        with self._pool.connection() as conn, conn.transaction():
            conn.execute("DELETE FROM model_print_choices")
            conn.execute("DELETE FROM printer_bed_types")
            conn.execute("DELETE FROM settings WHERE name = ANY(%s)", (list(REMEMBERED_ROWS),))
        return self._written("remembered")


#: The jsonb a sealed secret is stored as: ``{"sealed": {"secret", "dek", "kek_id"}}``,
#: the first two base64. A plaintext secret is a JSON string, as before #602.
SEALED = "sealed"


@functools.cache
def settings_kek(path: Path | None) -> Kek | None:
    """The key the secret settings are sealed with, read once per process. A key file
    that is set but unreadable or malformed raises `SecretKeyError`, failing the start."""
    return None if path is None else load_kek(path)


def _aad(name: str) -> str:
    """Binds a sealed value to its setting: copied into another row, it does not open."""
    return f"settings:{name}"


def _sealed(kek: Kek | None, name: str, value: object) -> object:
    """``value`` as stored: sealed when it is a secret and there is a key."""
    if kek is None or name not in SECRET_FIELDS or not isinstance(value, str):
        return value
    envelope = seal_secret(kek, value, _aad(name))
    return {
        SEALED: {
            "secret": base64.b64encode(envelope.secret_sealed).decode(),
            "dek": base64.b64encode(envelope.dek_sealed).decode(),
            "kek_id": envelope.kek_id,
        }
    }


#: The sealed values `_opened` has already warned about, by setting and a digest. At
#: most one per secret field per value stored while this process runs: no bound needed.
_UNOPENED: set[tuple[str, str]] = set()


def _opened(kek: Kek | None, rows: dict[str, Any]) -> dict[str, Any]:
    """``rows`` with each sealed secret opened. One this process cannot open (no key,
    another key, altered bytes) is dropped with a warning, so the field follows the
    environment, as a row this version refuses does."""
    out = dict(rows)
    for name in SECRET_FIELDS & rows.keys():
        value = rows[name]
        if not (isinstance(value, dict) and SEALED in value):
            continue
        del out[name]
        try:
            if kek is None:
                raise SealError("SCADBUDDY_SECRET_KEY_FILE is not set")
            sealed = value[SEALED]
            envelope = Envelope(
                secret_sealed=base64.b64decode(sealed["secret"]),
                dek_sealed=base64.b64decode(sealed["dek"]),
                kek_id=str(sealed["kek_id"]),
            )
            out[name] = open_secret(kek, envelope, _aad(name))
        except (SealError, KeyError, TypeError, ValueError) as error:
            # Once per stored value: this runs on every read of the settings.
            seen = (name, hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest())
            if seen in _UNOPENED:
                continue
            _UNOPENED.add(seen)
            # A SealError names key ids only; the others are not formatted at all.
            reason = str(error) if isinstance(error, SealError) else "malformed"
            logger.warning(
                "ignoring a stored secret this process cannot open: %s",
                reason,
                extra={"setting": name},
            )
    return out


def _seal_plaintext_rows(conn: Connection[DictRow], kek: Kek) -> list[str]:
    """Seal every secret row still in plaintext (#602), under the migration lock, so
    replicas starting together seal each row once. A sealed or cleared row is left
    alone, so a second run changes nothing."""
    with conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (MIGRATION_LOCK,))
        rows = conn.execute(
            "SELECT name, value FROM settings"
            " WHERE name = ANY(%s) AND jsonb_typeof(value) = 'string' FOR UPDATE",
            (sorted(SECRET_FIELDS),),
        ).fetchall()
        for row in rows:
            conn.execute(
                "UPDATE settings SET value = %s, updated_at = now() WHERE name = %s",
                (Jsonb(_sealed(kek, row["name"], row["value"])), row["name"]),
            )
    return sorted(row["name"] for row in rows)


def _put(conn: Connection[DictRow], name: str, value: object) -> None:
    """Store one setting's value; ``None`` stores a JSON ``null`` (cleared)."""
    conn.execute(
        "INSERT INTO settings (name, value) VALUES (%s, %s)"
        " ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        (name, Jsonb(value)),
    )


def _held_printer(conn: Connection[DictRow], printer: str) -> bool:
    """Whether the registry holds ``printer``, its row then locked ``FOR KEY SHARE`` to the
    end of ``conn``'s transaction (#9940). A printer's removal (`PrinterStore.delete`)
    deletes that row and, in the same transaction, drops the printer from every remembered
    choice (`_forget_settings`). A removal that deleted the row first is waited for, and
    the row is then gone; one that comes later waits for this transaction, and then drops
    the printer this transaction wrote. Either way, the removed printer is not kept."""
    try:
        key = uuid.UUID(printer)
    except ValueError:
        return False
    row = conn.execute("SELECT 1 FROM printers WHERE id = %s FOR KEY SHARE", (key,)).fetchone()
    return row is not None


def _put_entry(conn: Connection[DictRow], name: str, key: str, value: object) -> None:
    """Set (or, for ``None``, remove) one key of a map-valued setting.

    Merged inside the upsert, under the row's lock, so two writers changing different
    keys at once both land.
    """
    if value is None:
        conn.execute(
            "UPDATE settings SET value = value - %s, updated_at = now() WHERE name = %s",
            (key, name),
        )
        return
    conn.execute(
        "INSERT INTO settings (name, value) VALUES (%s, jsonb_build_object(%s::text, %s::jsonb))"
        " ON CONFLICT (name) DO UPDATE"
        " SET value = settings.value || EXCLUDED.value, updated_at = now()",
        (name, key, Jsonb(value)),
    )


class SettingsReader(Protocol):
    """A read of the settings: the API's `SettingsStore`, or the print worker's
    `crud/print.py` `RemoteSettingsStore`, which reads them through the API (#5298)."""

    def load(self, timeout: float | None = None) -> StoredSettings: ...

    def plate_clear_required(self) -> bool: ...

    def queue_when_busy(self) -> bool: ...


#: The sealed settings the print worker gets opened (#5298, plan D8): the Bambuddy key.
#: `print_projection` leaves every other sealed field null.
PRINT_SECRETS = frozenset({"bambuddy_api_key"})
#: The S3 store's connection, which the print worker never reads (it reaches blobs
#: through the API's routes): `print_projection` answers each as null, or as its default
#: where the field takes no null. ``store_backend`` stays: a native run reads it.
PRINT_UNREAD = (
    "store_s3_endpoint",
    "store_s3_region",
    "store_s3_bucket",
    "store_s3_prefix",
    "store_s3_access_key_id",
    "store_s3_path_style",
)


class PrintSettings(StoredSettings):
    """What the print worker gets of the settings (`print_projection`): the stored
    settings, and ``lan_require_plate_clear`` and ``lan_queue_when_busy`` as the API
    resolves them."""

    lan_require_plate_clear: bool = False
    lan_queue_when_busy: bool = True


def print_projection(snapshot: SettingsSnapshot) -> PrintSettings:
    """``snapshot``'s settings with every sealed field null but `PRINT_SECRETS`, and the
    `PRINT_UNREAD` fields null or default. A sealed field added later is null here until
    it is named in `PRINT_SECRETS`."""
    blanked: dict[str, Any] = {
        name: None
        for name in SECRET_FIELDS & StoredSettings.model_fields.keys()
        if name not in PRINT_SECRETS
    }
    for name in PRINT_UNREAD:
        field = StoredSettings.model_fields[name]
        nullable = type(None) in get_args(field.annotation)
        blanked[name] = None if nullable else field.get_default(call_default_factory=True)
    return PrintSettings.model_validate(
        {
            **snapshot.stored.model_dump(),
            **blanked,
            "lan_require_plate_clear": snapshot.runtime.lan_require_plate_clear,
            "lan_queue_when_busy": snapshot.runtime.lan_queue_when_busy,
        }
    )


class RenderStoreSettings(BaseModel):
    """What a render worker knows of the settings, and nothing more (spec §9)."""

    store_backend: StoreBackend = "local"
    bambuddy_url: str | None = None
    #: The render key, else the full key: the API's own read only. The CRUD route's
    #: answer to a render worker holds none (`api/crud_render.py` `withheld`, #7882).
    api_key: str | None = Field(default=None, repr=False)
    library_folder_id: int | None = None
    s3: S3Settings | None = None
    #: The per-job colour slots in effect: the Settings page's, else the environment's;
    #: 0 derives them from the worker's CPUs (`Config.solid_slots`).
    solid_concurrency: int = 0
    #: #9626: `STORE_CAP_FIELDS` as saved in Settings; None where none is saved (or a
    #: saved one is refused), and the process keeps its own environment's.
    store_max_total_bytes: int | None = None
    store_max_count: int | None = None
    worker_cache_max_bytes: int | None = None


def load_render_store_settings(
    pool: ConnectionPool[Connection[DictRow]], defaults: Settings
) -> RenderStoreSettings:
    """Read only `RENDER_FIELDS`: a worker holds no settings store (spec §9). Through
    the `render_settings` view, all of the settings a render worker gets (#601), from
    the API's CRUD route (#5298). The full key is in it only while no render key is
    stored; the route withholds both from the worker (`api/crud_render.py` `withheld`)."""
    kek = settings_kek(defaults.secret_key_file)
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT name, value FROM render_settings WHERE name = ANY(%s)",
            ([*RENDER_FIELDS, *STORE_CAP_FIELDS],),
        ).fetchall()
    saved = _opened(kek, {row["name"]: row["value"] for row in rows})
    caps = {name: _saved_cap(name, saved.pop(name, None)) for name in STORE_CAP_FIELDS}
    values: dict[str, Any] = {
        name: getattr(defaults, name) for name in ENV_SEEDED if name in RENDER_FIELDS
    }
    # A JSON null is a field cleared in Settings: it beats the environment's seed.
    values.update(saved)
    stored = StoredSettings.model_validate(values)
    return RenderStoreSettings(
        store_backend=stored.store_backend,
        bambuddy_url=stored.bambuddy_url,
        api_key=stored.render_bambuddy_key(),
        library_folder_id=stored.library_folder_id,
        s3=stored.s3_settings(),
        solid_concurrency=_solid_concurrency(values, defaults),
        store_max_total_bytes=caps["store_max_total_bytes"],
        store_max_count=caps["store_max_count"],
        worker_cache_max_bytes=caps["worker_cache_max_bytes"],
    )


def _saved_cap(name: str, value: Any) -> int | None:
    """A saved cap, checked as the API checks it; None for none saved or a refused one."""
    if value is None:
        return None
    try:
        return int(check_value(name, value))
    except ValueError:
        return None


def _solid_concurrency(values: Mapping[str, Any], defaults: Settings) -> int:
    """`solid_concurrency` as the API's `snapshot` resolves it: a cleared, refused or
    missing value is the environment's (#4203)."""
    try:
        value = check_value("solid_concurrency", values.get("solid_concurrency"))
    except ValueError:
        return defaults.solid_concurrency
    return int(value)


def front_door_settings(store: SettingsStore, *, fresh: bool = False) -> FrontDoorSettings:
    """The settings `auth/front_door.py` `FrontDoor` reads (#9444), from the cache while
    the store follows its listener. ``fresh`` reads the rows in one query, past the cache:
    another replica's change can reach this process's event bus before the NOTIFY that
    drops the cache (#9477)."""
    names = (
        FRONT_DOOR_IDENTITY,
        FRONT_DOOR_ISSUER,
        FRONT_DOOR_AUDIENCE,
        FRONT_DOOR_JWKS_URL,
        FRONT_DOOR_PEOPLE,
    )
    if fresh:
        read = store.read([setting.name for setting in names])
        enabled, issuer, audience, jwks_url, people = (read[s.name] for s in names)
    else:
        enabled, issuer, audience, jwks_url, people = (store.get(s) for s in names)
    return FrontDoorSettings(
        enabled=bool(enabled),
        issuer=issuer,
        audience=audience,
        jwks_url=jwks_url,
        people=tuple(people or ()),
    )
