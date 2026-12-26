from __future__ import annotations

import asyncio
import logging
from datetime import timedelta
from decimal import Decimal
from typing import Any, Literal, Self, get_args

import psycopg
from fastapi import APIRouter, Response, status
from fastapi.responses import JSONResponse
from psycopg.conninfo import conninfo_to_dict
from pydantic import BaseModel, Field, model_validator

from scadbuddy.api.deps import (
    AppState,
    CatalogueDep,
    PresetsDep,
    SettingsStoreDep,
    StateDep,
    UploadsDep,
)
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    IdempotencyKey,
    operation_answer,
    run_operation,
    temporal_refused,
    temporal_unavailable,
)
from scadbuddy.api.printing import printer_keys
from scadbuddy.api.runtime import apply_runtime, restart_required
from scadbuddy.api.storefront_slice import check_profile
from scadbuddy.auth.component import CallerDep
from scadbuddy.auth.models import Caller, Person
from scadbuddy.auth.routes import PersonAlso
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.errors import SCOPE_PROBLEM, Scope, UpstreamAnswer
from scadbuddy.bambuddy.models import Folder, NozzleSize, Printer, RackAlgorithm
from scadbuddy.bambuddy.options import (
    BAMBUDDY_DEFAULTS,
    OptionScope,
    PrintOptions,
    is_options_scope,
)
from scadbuddy.bambuddy.print_links import ImportSource
from scadbuddy.bambuddy.send import SidebarLink
from scadbuddy.bambuddy.uploads import ProjectTarget
from scadbuddy.core.authorship import by_a_person
from scadbuddy.core.config import LibraryBackend, Slicer, StoreBackend
from scadbuddy.core.problems import ApiError
from scadbuddy.core.setting_docs import SETTING_DOCS
from scadbuddy.core.settings import (
    APPLIES,
    BOOTSTRAP_FIELDS,
    Applies,
    FilamentSync,
    Settings,
    env_var,
)
from scadbuddy.filament.bb_sync_models import pushes_anything
from scadbuddy.filament.component import FilamentDep
from scadbuddy.filament.label_output import LabelOutput
from scadbuddy.filament.label_printing import DEFAULT_SERVER_URL, LabelJobOptions
from scadbuddy.filament.label_templates import LabelTemplateChoice
from scadbuddy.filament.rfid_mode import (
    AUTO_ADD_SETTING,
    RFID_MODE_LOCK_WAIT_SECONDS,
    reconcile_mode_now,
)
from scadbuddy.library.catalogue import Catalogue
from scadbuddy.library.presets import PresetStore, TemplatePresetsUnreadableError
from scadbuddy.library.settings_store import (
    OUTPUTS_NEED_A_BLOB_STORE_REASON,
    DestinationSort,
    DisplayUnit,
    MailLoginNeedsTlsError,
    ModelPrintChoices,
    ModelProject,
    OutputsNeedABlobStoreError,
    PrinterPlate,
    SettingSource,
    SettingsPatch,
    SettingsSnapshot,
    SettingsStore,
    SpoolPickerChoice,
    StoredSettings,
    StoreNotReadyError,
    WebhookReaders,
)
from scadbuddy.operations.component import OperationCommands, OperationsDep
from scadbuddy.orders.message_models import MessagingBinding
from scadbuddy.orders.money import DepositRule, ShippingOption
from scadbuddy.orders.storefront.slice_profile import StorefrontSliceProfile
from scadbuddy.print_watch.component import AUTO_IMPORTS
from scadbuddy.printers.component import Printers, PrintersDep
from scadbuddy.workflows.commands import (
    TemporalRefusedError,
    TemporalUnavailableError,
    namespace_retention,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["settings"])


class SettingFieldDoc(BaseModel):
    """A setting's label and help (#887), from `core/setting_docs.py`."""

    title: str
    description: str
    #: The variable that seeds it, or ``None`` for a setting only Settings stores.
    env_var: str | None = None


#: Every setting's doc, as `GET /settings` answers it and the spec's default shows it.
FIELD_DOCS: dict[str, SettingFieldDoc] = {
    name: SettingFieldDoc(
        title=doc.title,
        description=doc.description,
        env_var=env_var(name) if name in Settings.model_fields else None,
    )
    for name, doc in SETTING_DOCS.items()
}


class BootstrapValue(BaseModel):
    """A setting the UI shows but cannot change (#322), and why."""

    name: str
    env_var: str
    title: str
    description: str
    #: As the process runs with it. The database URL is shown without its credentials.
    value: str | None
    source: Literal["env", "default"]
    reason: str


class AboutView(BaseModel):
    """The build this process is, for Settings' About section."""

    version: str
    revision: str
    #: ``openscad --version`` at start, or ``None`` when it is not on ``PATH``.
    openscad_version: str | None = None


class SettingsView(BaseModel):
    """What the browser may see. The API keys themselves never appear here.

    Every env-seeded field (#322) is here with the value the store resolves it to, its
    source, and whether a change applies at once or at the next start; a secret is
    reported only as ``has_*``.
    """

    bambuddy_url: str | None = None
    has_api_key: bool = False
    #: As saved (comma-separated); the first is where Bambuddy links point (#775).
    bambuddy_web_urls: str | None = None
    has_render_api_key: bool = False
    store_backend: StoreBackend = "local"
    library_backend: LibraryBackend = "bambuddy"
    slicer_backend: Slicer = "bambuddy"
    #: The ISO 4217 code the next order copies (#4249, orders spec §3.2).
    orders_currency: str
    #: The price book's policy and the rough estimate's factor (#4250, orders spec §5.1,
    #: §5.3): decimal strings, read by each quote.
    pricing_machine_rate_per_hour: str
    pricing_setup_fee: str
    pricing_labour_per_item: str
    pricing_markup_percent: str
    pricing_rounding: Literal["to_minor_unit", "to_major"]
    rough_estimate_factor: str
    #: The public storefront's limits and switch (#5282).
    storefront_renders_per_minute: int = 3
    storefront_renders_per_day: int = 30
    storefront_render_concurrency: int = 2
    #: The storefront's slices at once, shop-wide (#6153).
    storefront_slices_concurrent: int = 1
    storefront_draft_ttl_days: int = 30
    storefront_requests_enabled: bool = False
    #: The materials a storefront print may be made of, in the shop's order (#6258).
    storefront_materials: list[str] = Field(default_factory=lambda: ["PETG", "PLA"])
    #: The most colour combinations one prepare of a listing queues (#6237).
    storefront_prepare_cap: int = 256
    #: The nozzle diameters one profile fetch exports per printer model (#6625).
    profile_fetch_nozzles: list[NozzleSize] = Field(
        default_factory=lambda: list(get_args(NozzleSize))
    )
    #: The storefront's mail (#5283): SMTP host, port, user, From and the TLS mode
    #: (`starttls`, `implicit` or `none`). The password is sealed apart
    #: (`GET /storefront/mail/password` says whether it is set).
    storefront_mail_host: str | None = None
    storefront_mail_port: int = 587
    storefront_mail_user: str | None = None
    storefront_mail_sender: str | None = None
    storefront_mail_tls: Literal["starttls", "implicit", "none"] = "starttls"
    #: The bot check (#5283): the public site key, and only whether a secret is set.
    storefront_turnstile_site_key: str | None = None
    has_storefront_turnstile_secret: bool = False
    #: Job cost (#5326).
    pricing_labour_rate_per_hour: str = "0"
    pricing_usd_rate: str = "1"
    orders_thin_margin_percent: str = "15"
    #: A settings re-quote's price policy (#9090).
    order_requote_price: Literal["absorb", "update_charge"] = "absorb"
    #: Auto tax (#5281): the percent of an open order's items, and whether shipping is
    #: in its base.
    orders_tax_percent: str = "0"
    orders_tax_shipping: bool = False
    #: The handling fee for bought items (#6133): a flat amount per recorded purchase, in
    #: the shop's minor units, and a percent of their sum.
    orders_purchase_fee_flat_minor: int = 0
    orders_purchase_fee_percent: str = "0"
    #: The shop's money rules (#5281), stored only: the deposit policy, the shipping
    #: options and how a customer pays by hand. An empty list is none.
    orders_deposit_policy: list[DepositRule] = Field(default_factory=list)
    storefront_shipping_options: list[ShippingOption] = Field(default_factory=list)
    storefront_payment_instructions: str | None = None
    #: #8675: days a kept payment webhook delivery stays; ``None``: 30.
    payment_webhook_retention_days: int | None = None
    #: #8675: who may read a kept webhook delivery back.
    payment_webhook_readers: WebhookReaders = "people"
    #: The messaging plugin tool bound to "customer messages" (#5660); null is none.
    orders_customer_messaging: MessagingBinding | None = None
    #: The shop slice profile (#6153, #6574): the printer and a filament type per
    #: material; null is none, and the storefront then shows no price.
    storefront_slice_profile: StorefrontSliceProfile | None = None
    #: Whether a fulfilled line item may be unfulfilled (#4953); on by default.
    orders_allow_unfulfil: bool = True
    #: Whether a native run waits for a cleared plate between its prints (#4939).
    lan_require_plate_clear: bool = False
    #: Whether a native run waits for a busy printer rather than send (#6871).
    lan_queue_when_busy: bool = True
    camera_print_lead_seconds: int = 30
    camera_print_tail_seconds: int = 60
    camera_timelapse_fps: int = 30
    camera_timelapses_at_once: int = 3
    print_conditions_lead_seconds: int = 86400
    camera_footage_retention_seconds: int | None = 7 * 86400
    camera_print_video_retention_seconds: int | None = None
    store_s3_endpoint: str | None = None
    store_s3_region: str = "us-east-1"
    store_s3_bucket: str | None = None
    store_s3_prefix: str = "scadbuddy"
    store_s3_access_key_id: str | None = None
    has_store_s3_secret_access_key: bool = False
    store_s3_path_style: bool = True
    public_url: str | None = None
    library_folder_id: int | None = None
    #: The Bambuddy printer the default printer links, if any (#5167). Read only: a
    #: save of it keeps the registry printer that links it as ``default_printer``.
    printer_id: int | None = None
    #: The default printer by registry id (#4971, #5167).
    default_printer: str | None = None
    default_plate: str | None = None
    display_unit: DisplayUnit = "mm"
    #: How long a finished print run is kept, in seconds; ``None`` keeps every one.
    print_run_retention_seconds: float | None = None
    #: How long a finished operation is kept, in seconds; ``None`` keeps every one.
    operation_retention_seconds: float | None = None
    #: How long a finished activity row is kept, in seconds; ``None``: 30 days.
    activity_ttl_seconds: float | None = None
    #: How far back the activity sweep repairs, in seconds; ``None``: 1 day.
    activity_repair_window_seconds: float | None = None
    #: #8539: days an ended service credential is kept; ``None``: the defaults, ``0``: all.
    service_credential_retention_days: int | None = None
    #: #8612: whether fleetd uploads session transcripts and files; off by default.
    fleet_session_files_upload: bool = False
    #: #9617: the fleet uploads' retention; ``None`` and ``0``: no limit.
    fleet_uploads_max_age_days: int | None = None
    fleet_uploads_max_total_bytes: int | None = None
    #: #9063: whether fleetd captures a machine's Claude login into the pool; off by default.
    fleet_capture_logins: bool = False
    #: #8450: whether every person may forget any fleet machine; off by default.
    fleet_forget_any_machine: bool = False
    #: #9297: whether every person may ask any fleet machine for a rescan; off by default.
    fleet_rescan_any_machine: bool = False
    #: #11537: whether every person may choose and lock any fleet machine's login; off by default.
    fleet_login_any_machine: bool = False
    #: #9444: Pomerium's signed identity as a person signed in; off by default.
    front_door_identity: bool = False
    front_door_issuer: str | None = None
    front_door_audience: str | None = None
    front_door_jwks_url: str | None = None
    front_door_people: list[str] = Field(default_factory=list)
    #: #9412: the callers besides a person signed in themselves that pass core's fleet
    #: ``person`` routes; empty by default.
    person_routes_also_allow: list[PersonAlso] = Field(default_factory=list)
    #: #9453: the principal an anonymous caller acts as on core's fleet routes; ``None``: none.
    person_routes_anonymous_as: str | None = None
    #: #9413: the fleet's tmux switches, each off by default.
    fleet_remote_control_after_rotation: bool = False
    fleet_tmux_spawn: bool = False
    fleet_tmux_send: bool = False
    fleet_tmux_terminal: bool = False
    fleet_tmux_shell: bool = False
    fleet_desktops: bool = False
    fleet_tmux_any_person: bool = False
    #: The principals whose activity the assistant follows; ``None``: ``["browser"]``.
    activity_follow: list[str] | None = None
    last_project_id: int | None = None
    #: How the destination picker opens sorted (#3651).
    destination_sort: DestinationSort = "touched"
    #: The domains an asset may be fetched from (#844), with their subdomains.
    asset_fetch_domains: list[str] = Field(default_factory=list)
    #: The print watcher (#4699): whether it imports the prints ScadBuddy did not start,
    #: where it may take a 3MF from, and the Bambuddy printers it leaves alone.
    print_auto_import: bool = False
    print_auto_import_sources: list[ImportSource] = Field(default_factory=list)
    print_auto_import_skip_printers: list[int] = Field(default_factory=list)
    #: #7471: who besides a person may answer a flow's question; empty is people only.
    flow_answerers: list[str] = Field(default_factory=list)
    #: #8574: whether a paired phone may answer its owner's flow questions.
    device_task_answers: bool = True
    #: #8709: the origin a paired phone tries away from home.
    device_away_url: str | None = None
    #: The LAN-only printers it leaves alone, by registry id (#4699 phase 4).
    print_auto_import_skip_lan_printers: list[str] = Field(default_factory=list)
    #: #6868: whether an empty spool adds its type to the shopping list.
    filament_shopping_auto_add_empty: bool = True
    #: #9437: whether a scale reading that leaves a spool finished archives it.
    filament_auto_archive_empty: bool = True
    #: #7176: whether ScadBuddy's filament presets are mirrored to Bambuddy.
    filament_preset_mirror: bool = True
    #: #7156: off holds Bambuddy's auto-add of unknown RFID spools off.
    filament_auto_add_unknown_rfid: bool = True
    #: #6905: days a Bambuddy sync pass's history row is kept; ``None``: 30.
    filament_sync_pass_ttl_days: int | None = None
    render_mesh_check: bool = True
    render_mesh_check_severity: Literal["error", "warning", "info"] = "warning"
    #: #7157: the label template the Labels page and `POST /filament/labels` use.
    filament_label_template: LabelTemplateChoice = Field(default_factory=LabelTemplateChoice)
    #: #7216: the format, PNG dpi and fields of `POST /filament/labels`.
    filament_label_output: LabelOutput = Field(default_factory=LabelOutput)
    #: #8704: the spool picker's last style and way in; ``None``: nothing remembered.
    spool_picker: SpoolPickerChoice | None = None
    #: #7170: the CUPS server's URL, the queue the Labels page printed to last (``None``:
    #: none) and the job options (`filament/label_printing.py`).
    filament_label_server_url: str = DEFAULT_SERVER_URL
    filament_label_queue: str | None = None
    filament_label_job_options: LabelJobOptions = Field(default_factory=LabelJobOptions)
    #: #9037: minutes a label job may wait before "Needs you" lists it; ``None``: 10.
    filament_label_job_wait_minutes: int | None = None
    #: The largest media upload (#274), in bytes, which the UI checks a file against
    #: before sending it.
    media_upload_max_bytes: int
    #: How many of a print's photos and videos the print page sends at once (#9391).
    media_uploads_at_once: int
    #: What one read of a library 3MF may spend (#2087), each at most its ceiling.
    read_max_objects: int
    read_max_visits: int
    read_max_triangles: int
    read_max_paint_digits: int
    read_max_paint_code_digits: int

    render_timeout: float
    template_activity_max_timeout: float
    render_concurrency: int
    solid_concurrency: int
    render_queue_max: int
    render_queue_depth_slo: int
    render_latency_slo: float
    check_concurrency: int
    job_ttl: float
    preview_renders: bool
    lsp_sessions: int
    realtime_sockets: int
    library_max_bytes: int
    asset_max_total_bytes: int
    asset_max_count: int
    asset_sweep_grace: float
    asset_sweep_interval: float
    duplicate_staging_max_age: float
    store_max_total_bytes: int
    store_max_count: int
    worker_cache_max_bytes: int
    has_google_fonts_api_key: bool = False
    fonts_catalogue_ttl: float
    #: The off-box copy of the history (#4974): where each commit is pushed, and as whom.
    #: The token is reported only as ``has_git_remote_token``; how far behind the remote
    #: is, is ``GET /settings/git-remote``.
    git_remote_url: str | None = None
    git_remote_username: str | None = None
    has_git_remote_token: bool = False
    event_log_retention_seconds: float
    event_log_retention_rows: int
    event_log_retention_kinds: dict[str, float] = Field(default_factory=dict)
    flow_approval_timeout_seconds: int
    spool_overlay_refresh_seconds: int
    filament_sync: FilamentSync = Field(default_factory=FilamentSync)
    filament_low_stock_pct: int = 20
    filament_default_cost_per_kg: Decimal | None = None
    price_book_spool_cost: Literal["average", "newest"] = "average"
    price_book_auto_update: bool = True
    filament_weighing_drift_notice_g: int = 10
    filament_weighing_finished_left_g: int = 5
    filament_drying_temp_c: int | None = None
    filament_drying_hours: Decimal | None = None
    filament_label_base_url: str | None = None
    filament_burn_window_days: int = 30
    filament_lead_time_days: int = 7
    filament_safety_margin_days: int = 3
    filament_tag_format: Literal["openspool", "opentag3d"] = "openspool"
    log_level: str
    #: The Temporal web UI, which Settings > System > Administration links to (#668).
    temporal_ui_url: str | None = None
    #: The Grafana that a print's conditions link to (#9261).
    grafana_url: str | None = None
    #: A link to one trace, with {trace_id} where the id goes (the Activity page).
    trace_url_template: str | None = None
    #: A web search for one HMS code, with {code} or {short} where the code goes (#9457).
    hms_search_url_template: str | None = None

    #: Where each env-seeded field's value comes from.
    sources: dict[str, SettingSource] = Field(default_factory=dict)
    #: When a change to each env-seeded field takes effect.
    applies: dict[str, Applies] = Field(default_factory=dict)
    #: Saved fields this process is not running with yet: they apply at the next start.
    restart_required: list[str] = Field(default_factory=list)
    #: The settings the UI cannot change, with their values.
    bootstrap: list[BootstrapValue] = Field(default_factory=list)
    about: AboutView | None = None
    #: Every setting's label and help (#887), keyed by field name. The default carries
    #: them all, so the exported spec holds them too (the frontend's mocks read them there).
    docs: dict[str, SettingFieldDoc] = Field(default=FIELD_DOCS)


class PrintOptionsView(BaseModel):
    """The remembered print options, plus what Bambuddy would do without them.

    ``defaults`` is Bambuddy 1.2.5.5's own ``PrintQueueItemCreate`` defaults and is the
    baseline the UI marks a value as non-default against. It is served rather than
    duplicated in the frontend so there is one copy of it in the codebase.
    """

    defaults: PrintOptions
    global_options: PrintOptions
    #: Keyed by the registry printer id (#4971, #5167).
    printers: dict[str, PrintOptions] = Field(default_factory=dict)
    #: Keyed by ScadBuddy model slug.
    models: dict[str, PrintOptions] = Field(default_factory=dict)


class PrintOptionsState(PrintOptionsView):
    """The view plus the printer the per-printer scope keys on: the printer set in
    Settings, or none. Neither half needs Bambuddy. ``default_printer`` is its registry
    id, the scope's key (#5167), and ``printer_id`` the Bambuddy printer it links."""

    printer_id: int | None = None
    default_printer: str | None = None
    #: Registry printer id -> the Bambuddy printer it links (#6106). The print dialog
    #: finds a Bambuddy printer's key in ``printers`` with it, and needs no registry
    #: list for that.
    bambuddy_links: dict[str, int] = Field(default_factory=dict)


class PrintOptionsUpdate(BaseModel):
    """Replaces one scope's overrides wholesale.

    An all-unset ``options`` clears the scope rather than storing an empty object.
    """

    scope: OptionScope
    #: The printer id, or for ``model`` the print's options scope (#1754): a model id,
    #: or a library file's ``library:<file id>``. Absent for the global scope, required
    #: otherwise.
    key: str | None = None
    options: PrintOptions

    @model_validator(mode="after")
    def _key_matches_scope(self) -> Self:
        if self.scope == "global":
            if self.key is not None:
                raise ValueError("the global scope takes no key")
        elif not self.key:
            raise ValueError(f"the {self.scope!r} scope needs a key")
        # A forget passes for any key: one an older version stored still goes.
        elif (
            self.scope == "model" and not self.options.is_empty() and not is_options_scope(self.key)
        ):
            raise ValueError(
                f"{self.key!r} is neither a model nor a library file ('library:<file id>')"
            )
        return self


ScopeStatus = Literal["ok", "missing", "unknown", "error"]


class ScopeCheck(BaseModel):
    """Whether the key carries one Bambuddy scope ScadBuddy uses (#322)."""

    scope: str
    status: ScopeStatus
    #: Required for sending and printing; the others only for projects and attachments.
    required: bool
    #: What needs it, or what went wrong.
    detail: str


class ConnectionTest(BaseModel):
    #: Reachable, and the key reads Bambuddy (the write scopes are not checked).
    ok: bool
    detail: str
    printers: list[Printer] = Field(default_factory=list)
    scopes: list[ScopeCheck] = Field(default_factory=list)
    #: On a failure, what Bambuddy itself answered (or why it never did), as it said it,
    #: beside ``detail``'s sentence (#1542).
    upstream: UpstreamAnswer | None = None


class RememberedChoices(BaseModel):
    """What the print dialog remembers (#322), for Settings to show and forget. Each is
    changed one key at a time through its own route."""

    model_print_choices: dict[str, ModelPrintChoices] = Field(default_factory=dict)
    #: Stringified Bambuddy printer id -> the plate last printed on it.
    printer_bed_types: dict[str, str] = Field(default_factory=dict)
    #: Every remembered plate with its registry printer and its Bambuddy one (#4971), a
    #: LAN-only printer's among them; forgotten by either id.
    printer_plates: list[PrinterPlate] = Field(default_factory=list)
    #: Registry printer id -> its name (#4971, #5167), for every registry printer: the
    #: per-printer entries below are keyed by the registry id.
    printer_names: dict[str, str] = Field(default_factory=dict)
    #: Registry printer id (#5167) -> its rack nozzle algorithm (#836).
    printer_rack_algorithms: dict[str, RackAlgorithm] = Field(default_factory=dict)
    print_options: PrintOptions = Field(default_factory=PrintOptions)
    #: Registry printer id (#5167) -> its print options.
    printer_print_options: dict[str, PrintOptions] = Field(default_factory=dict)
    model_print_options: dict[str, PrintOptions] = Field(default_factory=dict)
    #: Stringified Bambuddy project id -> the printer and nozzle it last printed on (#599).
    project_print_targets: dict[str, ProjectTarget] = Field(default_factory=dict)
    #: A model id, or ``<model id>/<preset id>``, -> the project Generate last filed it
    #: into (#1660). A preset's entry carries the preset's name now, so Settings needs
    #: no read per model; one for a preset its model no longer lists is not here.
    model_projects: dict[str, ModelProject] = Field(default_factory=dict)
    #: #8704: the spool picker's last style and way in; ``None``: nothing remembered.
    spool_picker: SpoolPickerChoice | None = None


class BambuddyStatus(BaseModel):
    """Bambuddy's own version and finish-photo setting, read-only (#305, #322). Each is
    ``None`` when it could not be read, with ``detail`` saying why."""

    version: str | None = None
    #: Bambuddy's ``capture_finish_photo`` (``GET /api/v1/settings/``, Read Status).
    capture_finish_photo: bool | None = None
    #: Bambuddy's settings page, where the finish photo is turned on.
    settings_url: str | None = None
    detail: str | None = None


class BambuddyTargets(BaseModel):
    """Everything the settings page needs to fill its pickers."""

    folders: list[Folder] = Field(default_factory=list)
    printers: list[Printer] = Field(default_factory=list)


def _redacted_database_url(url: str) -> str:
    """Where the database is, without who logs in or how."""
    try:
        parts = conninfo_to_dict(url)
    except Exception:
        return "set"
    host = parts.get("host") or "localhost"
    port = f":{parts['port']}" if parts.get("port") else ""
    return f"{host}{port}/{parts.get('dbname') or ''}"


def _bootstrap(settings: Settings) -> list[BootstrapValue]:
    resolved: dict[str, object] = {
        "seed_models_dir": settings.resolve_seed_models_dir(),
        "seed_libraries_dir": settings.resolve_seed_libraries_dir(),
        "frontend_dir": settings.resolve_frontend_dir(),
    }
    values: list[BootstrapValue] = []
    for name, reason in BOOTSTRAP_FIELDS.items():
        value = resolved[name] if name in resolved else getattr(settings, name)
        if name == "database_url":
            value = _redacted_database_url(settings.database_url)
        elif name == "camera_edge_read_pass" and value is not None:
            value = "set"
        values.append(
            BootstrapValue(
                name=name,
                env_var=env_var(name),
                title=SETTING_DOCS[name].title,
                description=SETTING_DOCS[name].description,
                value=None if value is None else str(value),
                source="env" if name in settings.model_fields_set else "default",
                reason=reason,
            )
        )
    return values


def _view(snapshot: SettingsSnapshot, state: AppState) -> SettingsView:
    stored, runtime = snapshot.stored, snapshot.runtime
    fields: dict[str, Any] = {
        name: getattr(runtime, name)
        for name in SettingsView.model_fields
        if name in Settings.model_fields and name not in StoredSettings.model_fields
    }
    return SettingsView(
        bambuddy_url=stored.bambuddy_url,
        has_api_key=bool(stored.bambuddy_api_key),
        has_render_api_key=bool(stored.bambuddy_render_api_key),
        store_backend=stored.store_backend,
        library_backend=stored.library_backend,
        slicer_backend=stored.slicer_backend,
        store_s3_endpoint=stored.store_s3_endpoint,
        store_s3_region=stored.store_s3_region,
        store_s3_bucket=stored.store_s3_bucket,
        store_s3_prefix=stored.store_s3_prefix,
        store_s3_access_key_id=stored.store_s3_access_key_id,
        has_store_s3_secret_access_key=bool(stored.store_s3_secret_access_key),
        store_s3_path_style=stored.store_s3_path_style,
        bambuddy_web_urls=stored.bambuddy_web_urls,
        public_url=stored.public_url,
        library_folder_id=stored.library_folder_id,
        printer_id=stored.printer_id,
        default_printer=stored.default_printer,
        default_plate=stored.default_plate,
        display_unit=stored.display_unit,
        print_run_retention_seconds=stored.print_run_retention_seconds,
        operation_retention_seconds=stored.operation_retention_seconds,
        activity_ttl_seconds=stored.activity_ttl_seconds,
        service_credential_retention_days=stored.service_credential_retention_days,
        fleet_session_files_upload=stored.fleet_session_files_upload,
        fleet_uploads_max_age_days=stored.fleet_uploads_max_age_days,
        fleet_uploads_max_total_bytes=stored.fleet_uploads_max_total_bytes,
        fleet_capture_logins=stored.fleet_capture_logins,
        fleet_forget_any_machine=stored.fleet_forget_any_machine,
        fleet_rescan_any_machine=stored.fleet_rescan_any_machine,
        fleet_login_any_machine=stored.fleet_login_any_machine,
        front_door_identity=stored.front_door_identity,
        front_door_issuer=stored.front_door_issuer,
        front_door_audience=stored.front_door_audience,
        front_door_jwks_url=stored.front_door_jwks_url,
        front_door_people=stored.front_door_people or [],
        person_routes_also_allow=stored.person_routes_also_allow or [],
        person_routes_anonymous_as=stored.person_routes_anonymous_as,
        fleet_remote_control_after_rotation=stored.fleet_remote_control_after_rotation,
        fleet_tmux_spawn=stored.fleet_tmux_spawn,
        fleet_tmux_send=stored.fleet_tmux_send,
        fleet_tmux_terminal=stored.fleet_tmux_terminal,
        fleet_tmux_shell=stored.fleet_tmux_shell,
        fleet_desktops=stored.fleet_desktops,
        fleet_tmux_any_person=stored.fleet_tmux_any_person,
        activity_repair_window_seconds=stored.activity_repair_window_seconds,
        activity_follow=stored.activity_follow,
        last_project_id=stored.last_project_id,
        destination_sort=stored.destination_sort,
        asset_fetch_domains=list(stored.allowed_asset_domains()),
        print_auto_import=stored.print_auto_import,
        print_auto_import_sources=list(stored.auto_import_sources()),
        print_auto_import_skip_printers=stored.print_auto_import_skip_printers or [],
        flow_answerers=stored.flow_answerers or [],
        device_task_answers=stored.device_task_answers,
        device_away_url=stored.device_away_url,
        print_auto_import_skip_lan_printers=stored.print_auto_import_skip_lan_printers or [],
        filament_shopping_auto_add_empty=stored.filament_shopping_auto_add_empty,
        filament_auto_archive_empty=stored.filament_auto_archive_empty,
        filament_preset_mirror=stored.filament_preset_mirror,
        filament_auto_add_unknown_rfid=stored.filament_auto_add_unknown_rfid,
        filament_sync_pass_ttl_days=stored.filament_sync_pass_ttl_days,
        render_mesh_check=stored.render_mesh_check,
        render_mesh_check_severity=stored.render_mesh_check_severity,
        filament_label_template=stored.filament_label_template or LabelTemplateChoice(),
        filament_label_output=stored.filament_label_output or LabelOutput(),
        spool_picker=stored.spool_picker,
        filament_label_server_url=stored.filament_label_server_url or DEFAULT_SERVER_URL,
        filament_label_queue=stored.filament_label_queue,
        filament_label_job_options=stored.filament_label_job_options or LabelJobOptions(),
        filament_label_job_wait_minutes=stored.filament_label_job_wait_minutes,
        orders_deposit_policy=stored.orders_deposit_policy or [],
        storefront_shipping_options=stored.storefront_shipping_options or [],
        storefront_payment_instructions=stored.storefront_payment_instructions,
        payment_webhook_retention_days=stored.payment_webhook_retention_days,
        payment_webhook_readers=stored.payment_webhook_readers or "people",
        orders_customer_messaging=stored.orders_customer_messaging,
        storefront_slice_profile=stored.storefront_slice_profile,
        has_google_fonts_api_key=bool(runtime.google_fonts_api_key),
        has_git_remote_token=bool(runtime.git_remote_token),
        has_storefront_turnstile_secret=bool(runtime.storefront_turnstile_secret),
        sources=snapshot.sources,
        applies=dict(APPLIES),
        restart_required=restart_required(state, runtime),
        bootstrap=_bootstrap(state.settings),
        about=AboutView(
            version=state.settings.version,
            revision=state.settings.revision,
            openscad_version=state.openscad_version,
        ),
        **fields,
    )


@router.get("/settings", response_model=SettingsView, summary="Every setting, with its source")
def get_settings(store: SettingsStoreDep, state: StateDep) -> SettingsView:
    return _view(store.snapshot(), state)


def _span(retention: timedelta) -> str:
    days, rest = divmod(int(retention.total_seconds()), 86400)
    return f"{days} days" if rest == 0 else f"{retention.total_seconds() / 3600:g} hours"


async def _check_operation_retention(
    store: SettingsStore, ops: OperationCommands, seconds: float
) -> None:
    """Review #1063 r6 2: a record pruned while Temporal still holds the closed execution
    answers a keyed retry "may have been done" instead of its outcome, so the setting is
    at least the namespace's retention. Unchecked, it could be below it: while Temporal
    cannot say, it is refused as a command is (503), and the other fields still save."""
    if seconds == (await asyncio.to_thread(store.load)).operation_retention_seconds:
        return
    try:
        temporal = await namespace_retention(ops.client)
    except TemporalRefusedError:
        raise temporal_refused(
            "a retention check",
            "Temporal refused to say how long it keeps a finished operation; see ScadBuddy's"
            " logs. Nothing was saved.",
            may_have_started=None,
        ) from None
    except TemporalUnavailableError:
        # A describe starts nothing, and the save is refused whole.
        raise temporal_unavailable(
            "a retention check",
            "ScadBuddy could not ask Temporal how long it keeps a finished operation, so"
            " nothing was saved; try again shortly.",
            may_have_started=None,
        ) from None
    if seconds < temporal.total_seconds():
        msg = (
            f"Keep them at least as long as Temporal keeps a finished operation "
            f"({_span(temporal)}): a retry after the record is gone cannot tell what it did."
        )
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            msg,
            errors=[{"loc": ["body", "operation_retention_seconds"], "msg": msg}],
        )


@router.put("/settings", response_model=SettingsView, summary="Update the settings")
async def put_settings(
    patch: SettingsPatch,
    store: SettingsStoreDep,
    state: StateDep,
    ops: OperationsDep,
    registry: PrintersDep,
    filament: FilamentDep,
    caller: CallerDep,
) -> SettingsView:
    """Saves the fields given; a ``null`` clears one and ``reset`` puts one back on the
    deployment's value. A live field applies before this answers, here and (through
    ``settings.changed``) on every other replica.

    The default printer is ``default_printer``, a registry id (#4971, #5167). An older
    client's ``printer_id`` (a Bambuddy id) is saved as the registry printer that links
    it; ``default_printer`` sent beside it wins. 422 for a ``default_printer`` the
    registry does not hold, and for a ``printer_id`` no registry printer links. 422 for a
    ``storefront_slice_profile`` whose printer the registry does not hold, or that names a
    filament type that is archived or gone (#6153, #6574)."""
    _mail_connection_by_a_person(patch)
    _print_watch_by_a_person(patch)
    _flow_access_by_a_person(patch)
    _front_door_by_a_person(patch, caller)
    _label_printer_by_a_person(patch)
    patch = _person_routes_by_a_person(patch, caller)
    patch = await asyncio.to_thread(_default_printer, patch, registry)
    if patch.storefront_slice_profile is not None:
        await check_profile(patch.storefront_slice_profile, registry, filament)
    if patch.operation_retention_seconds is not None:
        await _check_operation_retention(store, ops, patch.operation_retention_seconds)
    if patch.git_remote_token and store.kek is None:
        # #4974: the remote's credential is only ever stored sealed under the KEK.
        msg = "A git remote's token is stored sealed: set SCADBUDDY_SECRET_KEY_FILE first."
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            msg,
            errors=[{"loc": ["body", "git_remote_token"], "msg": msg}],
        )
    if patch.storefront_turnstile_secret and store.kek is None:
        # #5283: the bot check's secret is only ever stored sealed under the KEK.
        msg = "The Turnstile secret is stored sealed: set SCADBUDDY_SECRET_KEY_FILE first."
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            msg,
            errors=[{"loc": ["body", "storefront_turnstile_secret"], "msg": msg}],
        )
    touched = patch.model_fields_set | set(patch.reset)
    sync_touched = "filament_sync" in touched
    if sync_touched:
        sync_before = (await asyncio.to_thread(store.read, {"filament_sync"}))["filament_sync"]
    # Decision 153: a running workflow waits the interval its last pass read, for the
    # instance it was started for.
    timer_keys = {"spool_overlay_refresh_seconds", "bambuddy_url"} & touched
    auto_add_touched = AUTO_ADD_SETTING in touched
    if auto_add_touched:
        auto_add_before = (await asyncio.to_thread(store.read, {AUTO_ADD_SETTING}))[
            AUTO_ADD_SETTING
        ]
    timer_before = await asyncio.to_thread(store.read, timer_keys) if timer_keys else {}
    try:
        await asyncio.to_thread(store.save, patch)
    except OutputsNeedABlobStoreError as error:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            str(error),
            reason=OUTPUTS_NEED_A_BLOB_STORE_REASON,
        ) from None
    except (StoreNotReadyError, MailLoginNeedsTlsError) as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    snapshot = await asyncio.to_thread(store.snapshot)
    timer_after = await asyncio.to_thread(store.read, timer_keys) if timer_keys else {}
    old_url = timer_before.get("bambuddy_url")
    if old_url and timer_after.get("bambuddy_url") != old_url:
        # Decision 161: the old Bambuddy's workflow is told now, so its next pass ends it,
        # even with no timer: `instance_changed` for another URL, the `no_bambuddy` skip
        # when the save cleared it. None running is nothing.
        state.filament_sync.signal_running_soon(old_url)
    if sync_touched and snapshot.runtime.filament_sync != sync_before:
        if pushes_anything(snapshot.runtime.filament_sync):
            # #6265 Decision 17: a direction that now pushes pushes at once.
            state.filament_sync.nudge_soon()
        elif pushes_anything(sync_before):
            # R-T10-3: nothing pushes now. A running workflow is told, so its next pass is
            # `nothing_pushes` and it ends; none is started.
            state.filament_sync.signal_running_soon()
    elif pushes_anything(snapshot.runtime.filament_sync):
        if timer_after.get("bambuddy_url") != timer_before.get("bambuddy_url"):
            # Another Bambuddy: its own workflow starts now (Decision 153).
            state.filament_sync.nudge_soon()
        elif timer_after != timer_before:
            # A new interval: the running workflow's next pass reads it.
            state.filament_sync.signal_running_soon()
    if "print_auto_import" in patch.model_fields_set:
        # #4699: the watcher takes the prints started from this moment on, not from its
        # next pass; switched off, it forgets the moment. It reads the committed switch
        # itself, under the lock a pass takes (#6011).
        await state.components.get(AUTO_IMPORTS).floor()
    if auto_add_touched and snapshot.stored.filament_auto_add_unknown_rfid != auto_add_before:
        # #7156 R-7156-4: Bambuddy's auto-add follows a changed setting at once, as the
        # mode's PUT does; a save of the same value calls nothing and waits on no lock. A
        # failure never fails the save, and the spool refresh retries.
        try:
            await reconcile_mode_now(filament.rfid, store.load, wait=RFID_MODE_LOCK_WAIT_SECONDS)
        except Exception as error:
            logger.warning(
                "could not reconcile Bambuddy's auto-add", extra={"error": type(error).__name__}
            )
    apply_runtime(state, snapshot.runtime)
    # This process sees its own write at once, `/healthz` too, which only reads what the
    # source last read (#6354); workers within the source's TTL.
    state.store.source.invalidate()
    await state.store.source.current()
    return _view(snapshot, state)


#: The storefront mail's connection (#5283, ruling R2): where the sealed SMTP password is
#: sent. A person's to change, as the password is (`api/storefront.py`): an agent or a
#: service that could move it could have the password sent to a server of its own.
MAIL_CONNECTION = frozenset(
    {
        "storefront_mail_host",
        "storefront_mail_port",
        "storefront_mail_user",
        "storefront_mail_sender",
        "storefront_mail_tls",
    }
)
PERSON_ONLY = "https://scadbuddy.dev/problems/storefront/person_only"


def _mail_connection_by_a_person(patch: SettingsPatch) -> None:
    """403 ``person_only`` for a change (or reset) of the mail connection by anyone but a
    person's own session (`core.authorship.by_a_person`)."""
    touched = (patch.model_fields_set | set(patch.reset)) & MAIL_CONNECTION
    if touched and not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes the storefront mail's connection: " + ", ".join(sorted(touched)),
            type_=PERSON_ONLY,
        )


#: The print watcher's settings (#4699): on, it reads Bambuddy on its own, and with the
#: ``printer`` source it reads the printers' storage over FTP (a LAN-only printer's over
#: its own FTPS, phase 4). A person's to change, as
#: every other tool that reaches a printer waits for a person's approval.
PRINT_WATCH = frozenset(
    {
        "print_auto_import",
        "print_auto_import_sources",
        "print_auto_import_skip_printers",
        "print_auto_import_skip_lan_printers",
    }
)


def _print_watch_by_a_person(patch: SettingsPatch) -> None:
    """403 ``person_only`` for a change of the print watcher by anyone but a person's own
    session (`core.authorship.by_a_person`)."""
    touched = patch.model_fields_set & PRINT_WATCH
    if touched and not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes the print watcher: " + ", ".join(sorted(touched)),
            type_=PERSON_ONLY,
        )


#: Who may answer a flow's question (#7471), and where a paired phone sends its token away
#: from home (#8709). A person's to change, so that no agent widens its own access.
FLOW_ACCESS = frozenset({"flow_answerers", "device_task_answers", "device_away_url"})


#: Pomerium's signed identity (#9444). Only a person signed in with a ScadBuddy session
#: changes it (`_front_door_by_a_person`), in every auth mode, so that no anonymous caller,
#: agent, token, service or front-door caller lets a caller in as a person.
FRONT_DOOR = frozenset(
    {
        "front_door_identity",
        "front_door_issuer",
        "front_door_audience",
        "front_door_jwks_url",
        "front_door_people",
    }
)


#: The session kinds that may change :data:`FRONT_DOOR`: a ScadBuddy login or break-glass
#: session. Not ``front_door`` (the setting would vouch for itself) and not ``delegated``.
FRONT_DOOR_CHANGERS = frozenset({"login", "break_glass"})


def _front_door_by_a_person(patch: SettingsPatch, caller: Caller) -> None:
    """403 ``person_only`` for a change (or reset) of the front door's settings by anyone
    but a person signed in with a ScadBuddy session (:data:`FRONT_DOOR_CHANGERS`), whatever
    ``SCADBUDDY_AUTH_MODE`` says: an anonymous caller never changes them."""
    touched = (patch.model_fields_set | set(patch.reset)) & FRONT_DOOR
    signed_in = isinstance(caller, Person) and caller.session.kind in FRONT_DOOR_CHANGERS
    if touched and not (signed_in and by_a_person()):
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes who the front door signs in: " + ", ".join(sorted(touched)),
            type_=PERSON_ONLY,
        )


def _flow_access_by_a_person(patch: SettingsPatch) -> None:
    """403 ``person_only`` for a change (or reset) of the flow answerers by anyone but a
    person's own session (`core.authorship.by_a_person`)."""
    touched = (patch.model_fields_set | set(patch.reset)) & FLOW_ACCESS
    if touched and not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes who answers a flow's question or where a phone connects: "
            + ", ".join(sorted(touched)),
            type_=PERSON_ONLY,
        )


#: Who besides a person signed in themselves passes core's fleet `person` routes (#9412, #9453). A
#: person signed in themselves changes them, so that no token, agent, delegated session or
#: anonymous caller lets itself through.
PERSON_ROUTES = frozenset({"person_routes_also_allow", "person_routes_anonymous_as"})


def _person_routes_by_a_person(patch: SettingsPatch, caller: Caller) -> SettingsPatch:
    """403 ``person_only`` for a change (or reset) of either setting of :data:`PERSON_ROUTES`
    by anyone but a person signed in with a ScadBuddy session (:data:`FRONT_DOOR_CHANGERS`)
    and a principal, in every auth mode: never an agent, a token, a delegated or front-door
    session, a service or an anonymous caller.

    ``person_routes_anonymous_as`` is never the client's (#9453): a value or reset sent
    for it is dropped. A write of ``person_routes_also_allow`` that names ``anonymous``
    stores the caller's own principal there; any other write of it clears it. So an
    anonymous caller only ever acts as the person who turned the entry on."""
    touched = (patch.model_fields_set | set(patch.reset)) & PERSON_ROUTES
    # A person signed in themselves only: never an anonymous caller (#9453), which the
    # `anonymous` entry lets through core's fleet routes and must not let widen itself.
    signed_in = (
        isinstance(caller, Person)
        and caller.session.kind in FRONT_DOOR_CHANGERS
        and bool(caller.principal)
    )
    if touched and not (signed_in and by_a_person()):
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person signed in themselves changes who passes the person routes: "
            + ", ".join(sorted(touched)),
            type_=PERSON_ONLY,
        )
    anonymous_as = "person_routes_anonymous_as"
    patch = patch.model_copy(update={"reset": [n for n in patch.reset if n != anonymous_as]})
    patch.__pydantic_fields_set__.discard(anonymous_as)
    if "person_routes_also_allow" in patch.model_fields_set:
        also = patch.person_routes_also_allow or []
    elif "person_routes_also_allow" in patch.reset:
        also = []
    else:
        return patch
    principal = caller.principal if "anonymous" in also and isinstance(caller, Person) else None
    return patch.model_copy(update={anonymous_as: principal})


#: The label print server (#7170). A person's to change, so that no agent aims a
#: print at another host.
LABEL_PRINTER = frozenset({"filament_label_server_url"})
#: Who may read a kept payment webhook delivery (#8675): a person's to change, so that no
#: agent widens its own access to a payer's details.
WEBHOOK_READERS = frozenset({"payment_webhook_readers"})
#: The fleet's tmux switches (#9413): a send types a person's text into a machine's terminal,
#: and a shell runs any command there, so they are a person's to change, and no agent turns
#: them on for itself. `fleet_desktops` (#11898) is here too: it connects to any host a person
#: types.
FLEET_TMUX = frozenset(
    {
        "fleet_remote_control_after_rotation",
        "fleet_tmux_spawn",
        "fleet_tmux_send",
        "fleet_tmux_terminal",
        "fleet_tmux_shell",
        "fleet_desktops",
        "fleet_tmux_any_person",
    }
)


def _label_printer_by_a_person(patch: SettingsPatch) -> None:
    """403 ``person_only`` for a change (or reset) of the label print server by
    anyone but a person's own session (`core.authorship.by_a_person`)."""
    touched = (patch.model_fields_set | set(patch.reset)) & LABEL_PRINTER
    if touched and not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes the label print server: " + ", ".join(sorted(touched)),
            type_=PERSON_ONLY,
        )
    tmux = (patch.model_fields_set | set(patch.reset)) & FLEET_TMUX
    if tmux and not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes the fleet's tmux switches: " + ", ".join(sorted(tmux)),
            type_=PERSON_ONLY,
        )
    readers = (patch.model_fields_set | set(patch.reset)) & WEBHOOK_READERS
    if readers and not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person changes who may read payment webhook deliveries",
            type_=PERSON_ONLY,
        )


def _default_printer(patch: SettingsPatch, registry: Printers) -> SettingsPatch:
    """``patch`` with the default printer as a registry id only (#4971, #5167,
    `put_settings`)."""
    if "default_printer" in patch.model_fields_set:
        if patch.default_printer is None:
            return patch
        row = registry.store.get(patch.default_printer)
        if row is None:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT, f"no printer {patch.default_printer}"
            )
        return patch.model_copy(update={"default_printer": row.id})
    if "printer_id" in patch.model_fields_set and patch.printer_id is not None:
        linked = registry.store.by_bambuddy_id(patch.printer_id)
        if linked is None:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                f"no printer links Bambuddy printer {patch.printer_id}",
            )
        return patch.model_copy(update={"default_printer": linked.id})
    return patch


def _current_model_projects(
    settings: StoredSettings, catalogue: Catalogue, presets: PresetStore, store: SettingsStore
) -> dict[str, ModelProject]:
    """``model_projects`` as Settings lists it (#1660): each preset's entry named by the
    preset's name now, and none for a preset its model no longer lists. A template's
    preset dropped from ``model.json`` deletes nothing of ours, so its entry is
    forgotten here instead. A model not in the catalogue, or whose presets cannot be
    read (the database, or a ``model.json`` that is not valid), keeps its entries as
    they are."""
    names: dict[str, dict[str, str] | None] = {}
    current: dict[str, ModelProject] = {}
    for scope, project in settings.model_projects.items():
        model_id, separator, preset_id = scope.partition("/")
        if separator and model_id not in names:
            try:
                names[model_id] = (
                    {preset.id: preset.name for preset in presets.presets(model_id, strict=True)}
                    if catalogue.exists(model_id)
                    else None
                )
            except (psycopg.Error, TemplatePresetsUnreadableError):
                # Unreadable is not "lists none": a half-written model.json must not
                # forget every template preset's entry for good.
                logger.exception("could not read a model's presets", extra={"slug": model_id})
                names[model_id] = None
        listed = names.get(model_id) if separator else None
        if listed is None:
            current[scope] = project
        elif preset_id in listed:
            current[scope] = project.model_copy(update={"preset_name": listed[preset_id]})
        else:
            try:
                store.forget_model_projects(model_id, preset_id)
            except psycopg.Error:
                logger.exception(
                    "could not forget a gone preset's project",
                    extra={"slug": model_id, "id": preset_id},
                )
    return current


def _remembered(
    settings: StoredSettings,
    project_targets: dict[int, ProjectTarget],
    model_projects: dict[str, ModelProject] | None = None,
    printer_names: dict[str, str] | None = None,
) -> RememberedChoices:
    return RememberedChoices(
        printer_names=printer_names or {},
        project_print_targets={str(pid): target for pid, target in project_targets.items()},
        model_print_choices=settings.model_print_choices,
        printer_bed_types=settings.printer_bed_types,
        printer_plates=settings.printer_plates,
        print_options=settings.print_options,
        printer_print_options=settings.printer_print_options,
        model_print_options=settings.model_print_options,
        printer_rack_algorithms=settings.printer_rack_algorithms,
        model_projects=settings.model_projects if model_projects is None else model_projects,
        spool_picker=settings.spool_picker,
    )


@router.get(
    "/settings/remembered",
    response_model=RememberedChoices,
    response_model_exclude_none=True,
    summary="What the print dialog remembers",
)
async def get_remembered(
    store: SettingsStoreDep,
    uploads: UploadsDep,
    catalogue: CatalogueDep,
    presets: PresetsDep,
    registry: PrintersDep,
) -> RememberedChoices:
    """Each entry is forgotten through its own route: ``PUT /print/models/{slug}/choices``
    with an empty body (a ``library:<file id>`` entry, #1754, through
    ``PUT /print/library/{file_id}/choices``), ``PUT /print/printers/{id}/bed-type``
    with a ``null`` plate,
    ``PUT /print/printers/{id}/rack-algorithm`` with a ``null`` algorithm,
    ``PUT /print/models/{slug}/project`` with a ``null`` project,
    and ``PUT /settings/print-options`` with no options, so the browser never posts a
    whole map back; a project's printer and nozzle go through
    ``DELETE /settings/remembered/projects/{project_id}``.

    A ``model_projects`` entry for a preset its model no longer lists is forgotten as
    this reads it (#1660)."""
    settings = store.load()
    model_projects = await asyncio.to_thread(
        _current_model_projects, settings, catalogue, presets, store
    )
    rows = await asyncio.to_thread(registry.store.list)
    names = {row.id: row.name for row in rows}
    return _remembered(settings, await uploads.project_targets(), model_projects, names)


@router.delete(
    "/settings/remembered",
    response_model=RememberedChoices,
    response_model_exclude_none=True,
    summary="Forget every remembered choice",
)
async def delete_remembered(store: SettingsStoreDep, uploads: UploadsDep) -> RememberedChoices:
    await uploads.forget_all_project_targets()
    return _remembered(store.forget_remembered(), {})


@router.delete(
    "/settings/remembered/projects/{project_id}",
    response_model=RememberedChoices,
    response_model_exclude_none=True,
    summary="Forget one project's remembered printer and nozzle",
)
async def delete_remembered_project(
    project_id: int, store: SettingsStoreDep, uploads: UploadsDep
) -> RememberedChoices:
    await uploads.forget_project_target(project_id)
    return _remembered(store.load(), await uploads.project_targets())


def _options_view(settings: StoredSettings) -> PrintOptionsView:
    return PrintOptionsView(
        defaults=BAMBUDDY_DEFAULTS,
        global_options=settings.print_options,
        printers=settings.printer_print_options,
        models=settings.model_print_options,
    )


@router.get(
    "/settings/print-options",
    response_model=PrintOptionsState,
    summary="Remembered print options",
)
def get_print_options(store: SettingsStoreDep) -> PrintOptionsState:
    settings = store.load()
    return PrintOptionsState(
        **_options_view(settings).model_dump(),
        printer_id=settings.printer_id,
        default_printer=settings.default_printer,
        bambuddy_links=settings.bambuddy_links,
    )


@router.put(
    "/settings/print-options",
    response_model=PrintOptionsView,
    summary="Remember print options for one scope",
)
def put_print_options(
    body: PrintOptionsUpdate, store: SettingsStoreDep, registry: PrintersDep
) -> PrintOptionsView:
    """Only the named scope changes; the other two are left exactly as they were. A
    printer's key is its registry id (#5167); a Bambuddy id is resolved to the registry
    printer that links it (404 when none does, and a forget then removes nothing)."""
    scope: OptionScope = body.scope
    key = body.key
    if scope == "printer" and key is not None:
        key = printer_keys(registry.store, key, forget=body.options.is_empty()).key
        if key is None:
            return _options_view(store.load())
    return _options_view(store.save_print_options(scope, key, body.options))


@router.post("/settings/test", response_model=ConnectionTest, summary="Verify the API key")
async def test_settings(store: SettingsStoreDep) -> ConnectionTest:
    """``GET /api/v1/printers/`` on Bambuddy — note the trailing slash, without which
    1.2.5.5 answers 404. Nothing is written to Bambuddy: only Read Status is checked,
    and each write scope is reported ``unknown`` (#322).

    A reachable Bambuddy that refuses the key is a *result* (``ok: false``), not an
    error; only a missing URL — nothing to test at all — is still a 409.
    """
    async with client_for(store.load()) as client:
        try:
            printers = await client.printers()
        except ApiError as error:
            upstream = error.upstream if isinstance(error.upstream, UpstreamAnswer) else None
            return ConnectionTest(
                ok=False, detail=error.detail, scopes=_all_failed(error), upstream=upstream
            )
    scopes = [
        ScopeCheck(scope=scope, status="ok", required=required, detail=what)
        if scope == Scope.READ_STATUS
        else ScopeCheck(
            scope=scope,
            status="unknown",
            required=required,
            detail=f"Not checked: Bambuddy cannot be asked what a key carries without a"
            f" write, so a missing scope shows up when it is first used. Needed for: {what}",
        )
        for scope, required, what in SCOPES
    ]
    names = ", ".join(printer.name for printer in printers) or "no printers"
    return ConnectionTest(
        ok=True, detail=f"Connected. Bambuddy reports {names}.", printers=printers, scopes=scopes
    )


#: Every scope ScadBuddy uses, whether a send needs it, and what for. Only Read Status
#: is checked, by the printer list itself. Bambuddy has no key-introspection route, and
#: the only way to tell a write scope is present is to send a write, which a connection
#: test (reachable from an agent's ``read`` tool) must never do; so the others are
#: reported ``unknown`` and a missing one surfaces as a scope problem on first use.
SCOPES: tuple[tuple[Scope, bool, str], ...] = (
    (Scope.READ_STATUS, True, "Printers, their status, and the print history."),
    (Scope.MANAGE_LIBRARY, True, "Uploading 3MFs to the library, and its folders."),
    (Scope.MANAGE_QUEUE, True, "Queueing prints."),
    (Scope.MANAGE_PROJECTS, False, "Sending to a Bambuddy project."),
    (Scope.MANAGE_ARCHIVES, False, "Attaching photos and timelapses to a print."),
    (
        Scope.MANAGE_INVENTORY,
        False,
        "The filament sync's writes to Bambuddy's inventory: spools, tags and K values.",
    ),
)


def _all_failed(error: ApiError) -> list[ScopeCheck]:
    """The printer list failed, so no scope can be told apart from another."""
    status: ScopeStatus = "missing" if error.type == SCOPE_PROBLEM else "error"
    return [
        ScopeCheck(scope=scope, status=status, required=required, detail=error.detail)
        for scope, required, _ in SCOPES
    ]


@router.get(
    "/settings/bambuddy",
    response_model=BambuddyStatus,
    summary="Bambuddy's version and finish-photo setting",
)
async def get_bambuddy_status(store: SettingsStoreDep) -> BambuddyStatus:
    """Read-only: ScadBuddy never writes Bambuddy's settings. What cannot be read — an
    older Bambuddy, or a key without Read Status — is ``None`` rather than an error."""
    async with client_for(store.load()) as client:
        problems: list[str] = []
        version: str | None = None
        photo: bool | None = None
        try:
            version = await client.version()
        except ApiError as error:
            problems.append(error.detail)
        try:
            photo = await client.capture_finish_photo()
        except ApiError as error:
            problems.append(error.detail)
        return BambuddyStatus(
            version=version,
            capture_finish_photo=photo,
            settings_url=client.config.web_url("/settings"),
            detail=" ".join(problems) or None,
        )


@router.get(
    "/settings/targets",
    response_model=BambuddyTargets,
    summary="Folders and printers to choose from",
)
async def get_targets(store: SettingsStoreDep) -> BambuddyTargets:
    async with client_for(store.load()) as client:
        return BambuddyTargets(
            folders=await client.folders(),
            printers=await client.printers(),
        )


@router.post(
    "/settings/register-sidebar",
    response_model=SidebarLink,
    status_code=status.HTTP_200_OK,
    responses=OPERATION_RESPONSES,
    summary="Add ScadBuddy to Bambuddy's sidebar",
)
async def post_register_sidebar(
    response: Response, ops: OperationsDep, idempotency_key: IdempotencyKey = None
) -> SidebarLink | JSONResponse:
    """Upsert the ``ScadBuddy`` External Link by name.

    Bambuddy renders a link with ``open_in_new_tab: false`` inside its own shell, in a
    sandboxed iframe at ``/external/{id}`` — so ScadBuddy appears as a sidebar page
    rather than a tab.
    """
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["register_sidebar"],
        subject="sidebar",
        request={},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, SidebarLink)
