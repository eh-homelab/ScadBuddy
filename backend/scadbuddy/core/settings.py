from __future__ import annotations

import re
from collections.abc import Mapping
from decimal import Decimal, InvalidOperation
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final, Literal, get_args
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    Field,
    SecretStr,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict

from scadbuddy.bambuddy.models import NozzleSize
from scadbuddy.core.config import (
    DEFAULT_ASSET_MAX_COUNT,
    DEFAULT_ASSET_MAX_TOTAL_BYTES,
    DEFAULT_ASSET_SWEEP_GRACE,
    DEFAULT_ASSET_SWEEP_INTERVAL,
    DEFAULT_CHECK_CONCURRENCY,
    DEFAULT_DATA_DIR,
    DEFAULT_DATABASE_POOL_SIZE,
    DEFAULT_DOWNLOAD_CACHE_MAX_BYTES,
    DEFAULT_DUPLICATE_STAGING_MAX_AGE,
    DEFAULT_EVENT_LOG_RETENTION_ROWS,
    DEFAULT_EVENT_LOG_RETENTION_SECONDS,
    DEFAULT_FONTS_CATALOGUE_TTL,
    DEFAULT_JOB_TTL,
    DEFAULT_LIBRARY_MAX_BYTES,
    DEFAULT_LSP_SESSIONS,
    DEFAULT_MEDIA_UPLOAD_MAX_BYTES,
    DEFAULT_OPENSCAD,
    DEFAULT_OPENSCAD_LSP,
    DEFAULT_READ_MAX_OBJECTS,
    DEFAULT_READ_MAX_PAINT_CODE_DIGITS,
    DEFAULT_READ_MAX_PAINT_DIGITS,
    DEFAULT_READ_MAX_TRIANGLES,
    DEFAULT_READ_MAX_VISITS,
    DEFAULT_REALTIME_SOCKETS,
    DEFAULT_RENDER_CONCURRENCY,
    DEFAULT_RENDER_LATENCY_SLO,
    DEFAULT_RENDER_QUEUE_DEPTH_SLO,
    DEFAULT_RENDER_QUEUE_MAX,
    DEFAULT_RENDER_TIMEOUT,
    DEFAULT_SOLID_CONCURRENCY,
    DEFAULT_STORE_MAX_COUNT,
    DEFAULT_STORE_MAX_TOTAL_BYTES,
    DEFAULT_TEMPLATE_ACTIVITY_MAX_TIMEOUT,
    DEFAULT_TEMPORAL_NAMESPACE,
    DEFAULT_TEMPORAL_TASK_QUEUE_RENDER,
    DEFAULT_WORKER_CACHE_MAX_BYTES,
    READ_MAX_OBJECTS_CEILING,
    READ_MAX_PAINT_CODE_DIGITS_CEILING,
    READ_MAX_PAINT_DIGITS_CEILING,
    READ_MAX_VISITS_CEILING,
    Config,
    LibraryBackend,
    Slicer,
    StoreBackend,
)
from scadbuddy.core.proxies import Network, parse_cidr_list
from scadbuddy.core.urls import https_origin, https_prefix
from scadbuddy.orders.currency import NO_MINOR_UNIT

#: SCADBUDDY_AUTH_MODE's values (spec 2026-11-01 §9.1).
AuthMode = Literal["off", "observe", "enforce"]

CONTAINER_SEED_MODELS_DIR = Path("/app/models")
# The curated libraries the image bakes in (#169); no dev equivalent.
CONTAINER_SEED_LIBRARIES_DIR = Path("/app/libraries")
CONTAINER_FRONTEND_DIR = Path("/app/frontend/dist")

# scadbuddy/core/settings.py -> scadbuddy -> backend -> repo root
REPO_ROOT = Path(__file__).resolve().parents[3]


#: The bounds of a flow approval timeout other than 0 (never), in seconds.
MIN_APPROVAL_TIMEOUT_S = 10
MAX_APPROVAL_TIMEOUT_S = 30 * 86_400


def check_approval_timeout(value: int, name: str) -> int:
    """0 (never), or a number of seconds within the bounds; refused, never clamped."""
    if value != 0 and not MIN_APPROVAL_TIMEOUT_S <= value <= MAX_APPROVAL_TIMEOUT_S:
        raise ValueError(
            f"{name} must be 0 (never) or {MIN_APPROVAL_TIMEOUT_S} to"
            f" {MAX_APPROVAL_TIMEOUT_S} seconds, not {value}"
        )
    return value


#: SCADBUDDY_CRUD_PORT's default (#5298); `tests/conftest.py` moves it to 0.
DEFAULT_CRUD_PORT = 8082
#: A mail address as the storefront's sender takes it: one ``@``, no space or angle bracket.
_ADDRESS = re.compile(r"[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+")


#: Which way one kind of filament data moves (#6265 Decision 3): ``off`` not at all,
#: ``sb_to_bb`` ScadBuddy to Bambuddy, ``bb_to_sb`` Bambuddy to ScadBuddy, ``two_way`` both.
SyncDirection = Literal["off", "sb_to_bb", "bb_to_sb", "two_way"]


def pulls(direction: SyncDirection) -> bool:
    """True when ``direction`` moves Bambuddy's data into ScadBuddy."""
    return direction in ("bb_to_sb", "two_way")


def pushes(direction: SyncDirection) -> bool:
    """True when ``direction`` moves ScadBuddy's data into Bambuddy."""
    return direction in ("sb_to_bb", "two_way")


class FilamentSync(BaseModel, extra="forbid"):
    """Which way each kind of filament data moves between ScadBuddy and Bambuddy (spec
    2026-11-14 §8, #6265): a `SyncDirection` per data type, read through `pulls` and
    `pushes`. The defaults keep what the pull did before #6265 (Decision 3): ``spools``,
    ``weights``, ``tags`` and ``presets`` pull, ``suppliers`` and ``locations`` are off.

    ``spools``: the pull of a spool's own fields, of new BB spools (made or linked) and of
    the spool catalog (insert types). ``weights``: BB's ``bb`` weight readings, scale
    weighings, dryings and weight lock on a spool ScadBuddy already tracks (a new spool
    always keeps its first reading, as it needs a starting weight, #6268). BB's usage rows
    book unless ``spools`` and ``weights`` are both ``off``, on linked spools only: under
    ``sb_to_bb`` too, as they hold the grams of the prints ScadBuddy did not start
    (#11521). ``tags``: the pull binds a linked spool to a tag BB names (a new BB spool
    takes its tags whatever this says: they are what it is); the push drains the tags a
    binding change queued (#6264). It does not gate the override mode or the AMS slot
    configure, which write Bambuddy whatever it says.
    ``presets``: the pull of BB's ``slicer_filament`` into a spool's ``migrated`` presets.
    ``suppliers`` and ``locations`` move their own rows. Child data types act only on
    spools linked already (Decision 16). A data type switched to pull later takes what BB
    changed while it did not pull."""

    spools: SyncDirection = "bb_to_sb"
    weights: SyncDirection = "bb_to_sb"
    tags: SyncDirection = "bb_to_sb"
    presets: SyncDirection = "bb_to_sb"
    suppliers: SyncDirection = "off"
    locations: SyncDirection = "off"


class Settings(BaseSettings):
    """Environment configuration. Every field is overridable as ``SCADBUDDY_<FIELD>``."""

    model_config = SettingsConfigDict(env_prefix="SCADBUDDY_", extra="ignore")

    openscad: str = DEFAULT_OPENSCAD
    data_dir: Path = DEFAULT_DATA_DIR
    render_timeout: float = DEFAULT_RENDER_TIMEOUT
    template_activity_max_timeout: float = DEFAULT_TEMPLATE_ACTIVITY_MAX_TIMEOUT
    render_concurrency: int = DEFAULT_RENDER_CONCURRENCY
    solid_concurrency: int = DEFAULT_SOLID_CONCURRENCY
    render_queue_max: int = DEFAULT_RENDER_QUEUE_MAX
    render_queue_depth_slo: int = DEFAULT_RENDER_QUEUE_DEPTH_SLO
    render_latency_slo: float = DEFAULT_RENDER_LATENCY_SLO
    check_concurrency: int = DEFAULT_CHECK_CONCURRENCY
    job_ttl: float = DEFAULT_JOB_TTL
    # SCADBUDDY_PREVIEW_RENDERS: render a model with no thumbnail and no output at
    # its default parameters, in the background, and show that as its thumbnail.
    preview_renders: bool = True
    # SCADBUDDY_ORDERS_BUILTIN_FLOW: register the built-in `order-fulfilment` flow at
    # start when its name never had a version, or this build's script when the newest
    # version is an unedited older built-in (orders spec §7.2, #4252, #4673).
    orders_builtin_flow: bool = True
    # SCADBUDDY_INVOICE_IMPORT_FLOW: register the built-in `invoice-import` flow at start,
    # as `orders_builtin_flow` does for its flow (#8774).
    invoice_import_flow: bool = True
    # SCADBUDDY_INVOICE_BACKFILL_FLOW: register the built-in `invoice-backfill` flow at
    # start, as `orders_builtin_flow` does for its flow (#9868).
    invoice_backfill_flow: bool = True
    # SCADBUDDY_PLATE_CLEAR_FLOW: register the built-in `plate-clear` flow at start, as
    # `orders_builtin_flow` does for its flow (#9889).
    plate_clear_flow: bool = True
    # SCADBUDDY_CAMERA_BUILTIN_FLOWS: register the built-in camera flows (`print-video`,
    # `print-timelapse`) and the trigger of each at start, as `orders_builtin_flow` does for
    # its flow (#10489, #7331).
    camera_builtin_flows: bool = True
    # SCADBUDDY_STOREFRONT_WARM_PRICES: publish renders a listing's default variant and
    # starts its storefront slice price, and Prepare colours starts each prepared
    # variant's, before a visitor asks (#6922).
    storefront_warm_prices: bool = True
    openscad_lsp: str = DEFAULT_OPENSCAD_LSP
    lsp_sessions: int = DEFAULT_LSP_SESSIONS
    realtime_sockets: int = DEFAULT_REALTIME_SOCKETS
    library_max_bytes: int = DEFAULT_LIBRARY_MAX_BYTES
    asset_max_total_bytes: int = DEFAULT_ASSET_MAX_TOTAL_BYTES
    asset_max_count: int = DEFAULT_ASSET_MAX_COUNT
    asset_sweep_grace: float = DEFAULT_ASSET_SWEEP_GRACE
    asset_sweep_interval: float = DEFAULT_ASSET_SWEEP_INTERVAL
    duplicate_staging_max_age: float = DEFAULT_DUPLICATE_STAGING_MAX_AGE
    # The largest media upload (#274). Env-seeded like the rest (#322): Settings can
    # change it, and the upload gate reads the value in effect on every request.
    media_upload_max_bytes: int = Field(default=DEFAULT_MEDIA_UPLOAD_MAX_BYTES, gt=0)
    # SCADBUDDY_MEDIA_UPLOADS_AT_ONCE (#9391): how many of a print's photos and videos the
    # print page sends at once. Each upload is an operation on Temporal, so the ceiling
    # keeps one page from filling the workers.
    media_uploads_at_once: int = Field(default=4, ge=1, le=16)
    # SCADBUDDY_READ_MAX_<BUDGET> (#2087): what one read of a library 3MF may spend
    # (`render/read_budget.py`), each at most its ceiling; a request may override one
    # for itself, never past the ceiling either.
    read_max_objects: int = Field(
        default=DEFAULT_READ_MAX_OBJECTS, gt=0, le=READ_MAX_OBJECTS_CEILING
    )
    read_max_visits: int = Field(default=DEFAULT_READ_MAX_VISITS, gt=0, le=READ_MAX_VISITS_CEILING)
    # 0 is no limit, and there is no ceiling: an operator may set any limit or none.
    read_max_triangles: int = Field(default=DEFAULT_READ_MAX_TRIANGLES, ge=0)
    read_max_paint_digits: int = Field(
        default=DEFAULT_READ_MAX_PAINT_DIGITS, gt=0, le=READ_MAX_PAINT_DIGITS_CEILING
    )
    read_max_paint_code_digits: int = Field(
        default=DEFAULT_READ_MAX_PAINT_CODE_DIGITS, gt=0, le=READ_MAX_PAINT_CODE_DIGITS_CEILING
    )

    # SCADBUDDY_GOOGLE_FONTS_API_KEY. Unset is supported: the catalogue then comes
    # from the keyless fonts.google.com metadata instead of the Developer API.
    google_fonts_api_key: str | None = Field(default=None, repr=False)
    fonts_catalogue_ttl: float = DEFAULT_FONTS_CATALOGUE_TTL

    # SCADBUDDY_GIT_REMOTE_URL / _USERNAME / _TOKEN (#4974): the off-box copy of the model
    # and flow history (#90). Each commit of `data/models` is pushed to the remote's
    # `models` branch and each of `data/flows` to its `flows` branch once it lands, and a
    # housekeeping sweep pushes what is still behind (`git_remote/push.py`). An http(s)
    # URL with no credentials in it; the token (a personal access token, or a password)
    # is sealed at rest like the other secrets, and saving one needs
    # SCADBUDDY_SECRET_KEY_FILE. Unset: nothing is pushed.
    git_remote_url: str | None = None
    git_remote_username: str | None = None
    git_remote_token: str | None = Field(default=None, repr=False)

    seed_models_dir: Path | None = None
    seed_libraries_dir: Path | None = None
    frontend_dir: Path | None = None

    # Initial values for the stored settings (`library.settings_store`, in Postgres);
    # a value stored from the UI wins once written.
    bambuddy_url: str | None = None
    bambuddy_api_key: str | None = Field(default=None, repr=False)
    # SCADBUDDY_BAMBUDDY_WEB_URLS: comma-separated URLs browsers reach Bambuddy at
    # (#775), when `bambuddy_url` is one only the server can (an in-cluster Service).
    # The first is where links point; the others are other hostnames of the same
    # Bambuddy, which a link follows when ScadBuddy is framed by one of them.
    # Unset, links use `bambuddy_url`.
    bambuddy_web_urls: str | None = None
    # SCADBUDDY_BAMBUDDY_RENDER_API_KEY / SCADBUDDY_STORE_BACKEND seed the stored values
    # (`library.settings_store`, ENV_SEEDED), like `bambuddy_api_key`: a value saved in
    # Settings wins. Render workers read them from there (spec §9).
    bambuddy_render_api_key: str | None = Field(default=None, repr=False)
    store_backend: StoreBackend = "local"
    # SCADBUDDY_LIBRARY_BACKEND: whose library the print routes serve (`native` needs a
    # content store: `store_backend` s3).
    library_backend: LibraryBackend = "bambuddy"
    # SCADBUDDY_ORDERS_CURRENCY: the ISO 4217 code an order copies when it is made
    # (orders spec 2026-10-18 §3.2, #4249) and never changes; a change applies to the
    # next order. The three-letter shape is checked, not the code list.
    orders_currency: str = Field(default="USD", pattern=r"^[A-Z]{3}$")
    # SCADBUDDY_PRICING_*: the price book's policy (orders spec §5.1, #4250), read by
    # each quote and copied into its lines, so a change never moves a recorded quote.
    # Decimal strings in the order's currency (§3.6: rates are never floats), each at
    # least 0: the machine's rate per hour of print time, a setup fee per plate, labour
    # per item, and a markup as a percentage of the rest ("15" is 15 %).
    pricing_machine_rate_per_hour: str = "0"
    pricing_setup_fee: str = "0"
    pricing_labour_per_item: str = "0"
    pricing_markup_percent: str = "0"
    # `to_minor_unit`: the unit price is its lines, each rounded once; `to_major`: then
    # rounded up to a whole currency unit, the difference a line of its own.
    pricing_rounding: Literal["to_minor_unit", "to_major"] = "to_minor_unit"
    # Job cost (spec 2026-11-05 §4.3, §4.4, §5, #5326), decimal strings in the shop's
    # `orders_currency`: the labour rate per hour a time entry copies when it is written
    # (`SCADBUDDY_PRICING_LABOUR_RATE_PER_HOUR`), one USD in the shop's currency, which
    # converts the assistant's spend (in USD) into a job's cost for an order in the shop's
    # currency (#5330, `orders/lifecycle.py` `UsdRate`; `SCADBUDDY_PRICING_USD_RATE`, more
    # than 0), and the margin percent
    # below which a job is thin (`SCADBUDDY_ORDERS_THIN_MARGIN_PERCENT`).
    pricing_labour_rate_per_hour: str = "0"
    pricing_usd_rate: str = "1"
    orders_thin_margin_percent: str = "15"
    # SCADBUDDY_ORDER_REQUOTE_PRICE (#9090): what accepting a settings re-quote of an accepted
    # item does to its price. `absorb` keeps the customer's agreed price and books the new
    # quote's cost (the difference shows as absorbed); `update_charge` charges the new price.
    # The print dialog and the quote's Accept start from it and may pick the other for one
    # accept.
    order_requote_price: Literal["absorb", "update_charge"] = "absorb"
    # Auto tax (#5281, storefront spec §9): the percent of an open order's items (and its
    # shipping charges, with `SCADBUDDY_ORDERS_TAX_SHIPPING`) added as one `tax` charge,
    # a decimal string at least 0 and below 100 (`SCADBUDDY_ORDERS_TAX_PERCENT`); "0" adds
    # none. A typed tax charge wins over it.
    orders_tax_percent: str = "0"
    orders_tax_shipping: bool = False
    # The handling fee for bought items (#6133, spec 2026-11-13 §10.3): a flat amount per
    # recorded purchase in the shop's minor units (`SCADBUDDY_ORDERS_PURCHASE_FEE_FLAT_MINOR`)
    # and a percent of their sum, 0 to 100 with at most two decimals
    # (`SCADBUDDY_ORDERS_PURCHASE_FEE_PERCENT`). Both 0 by default: no fee.
    orders_purchase_fee_flat_minor: int = Field(default=0, ge=0, le=1_000_000_000)
    orders_purchase_fee_percent: str = "0"
    # SCADBUDDY_ROUGH_ESTIMATE_FACTOR: the rough estimate's allowance for walls, infill
    # and purge over a part's enclosed volume (orders spec §5.3), more than 0.
    rough_estimate_factor: str = "1.15"
    # The public storefront's limits and switch (#5282), read by the CRUD side only; the
    # edge never reads them. Per visitor: renders a minute and a day. Shop-wide: renders
    # at once. A draft with no change for the TTL is swept. Off, a design request is
    # refused.
    # SCADBUDDY_STOREFRONT_RENDERS_PER_MINUTE, _RENDERS_PER_DAY, _RENDER_CONCURRENCY,
    # _DRAFT_TTL_DAYS and _REQUESTS_ENABLED.
    storefront_renders_per_minute: int = Field(default=3, ge=1, le=60)
    storefront_renders_per_day: int = Field(default=30, ge=1, le=10000)
    storefront_render_concurrency: int = Field(default=2, ge=1, le=50)
    # SCADBUDDY_STOREFRONT_SLICES_CONCURRENT: the storefront's slices that run at once,
    # shop-wide (#6153); the rest wait. Nothing reads it until the storefront prices a
    # design from a slice (#6153 PR A).
    storefront_slices_concurrent: int = Field(default=1, ge=1, le=4)
    storefront_draft_ttl_days: int = Field(default=30, ge=1, le=365)
    storefront_requests_enabled: bool = False
    # The materials a storefront print may be made of, in the shop's order of preference
    # (#6258): a listing with no materials of its own takes these. Compared casefolded,
    # at most `MAX_MATERIALS`, at least one (`unique_materials`). A JSON list:
    # SCADBUDDY_STOREFRONT_MATERIALS='["PETG", "PLA"]'.
    storefront_materials: list[str] = Field(default_factory=lambda: ["PETG", "PLA"])
    # The most colour combinations one "Prepare every colour combination" run of a
    # listing queues (#6237); a listing with more is refused with its count.
    # SCADBUDDY_STOREFRONT_PREPARE_CAP.
    storefront_prepare_cap: int = Field(default=256, ge=1, le=4096)
    # The storefront's mail (#5283, spec 2026-11-02 §5.7), sent only by the CRUD service
    # (`orders/storefront/mail.py`): the SMTP host (unset sends nothing), its port, the
    # login user, the From address, and the connection's TLS: `starttls` (the server must
    # offer STARTTLS), `implicit` (TLS from the first byte, usually port 465) or `none`
    # (plain, only with no user: a LAN relay with no login; `api/settings.py` refuses a
    # user with it). A login is never sent in plain text. The password is not a setting:
    # it is sealed under the KEK in `storefront_mail_secret`, bound to the host, port,
    # user and TLS mode. These are a person's to change (`api/settings.py`
    # `MAIL_CONNECTION`). The links in a mail come from `storefront_public_url`, which
    # stays env-only.
    # SCADBUDDY_STOREFRONT_MAIL_HOST, _PORT, _USER, _SENDER and _TLS.
    storefront_mail_host: str | None = None
    storefront_mail_port: int = Field(default=587, ge=1, le=65535)
    storefront_mail_user: str | None = None
    storefront_mail_sender: str | None = None
    storefront_mail_tls: Literal["starttls", "implicit", "none"] = "starttls"
    # The storefront's bot check (#5283, spec §5.8): Cloudflare Turnstile on design
    # requests, submit, sign-in code requests and sign-ins, on while the site key is
    # set. The secret is sealed at
    # rest like the other secrets, and saving one needs SCADBUDDY_SECRET_KEY_FILE; only
    # this process reads it (`orders/storefront/turnstile.py`), never the edge or a page.
    # SCADBUDDY_STOREFRONT_TURNSTILE_SITE_KEY and _SECRET.
    storefront_turnstile_site_key: str | None = Field(default=None, max_length=200)
    storefront_turnstile_secret: str | None = Field(default=None, repr=False, max_length=200)
    # #4953: whether a fulfilled line item may be unfulfilled (#4952). Off, the shop
    # treats a fulfilment as final: `POST …/unfulfil` answers 409 `unfulfil_disabled`,
    # for a person and the agent alike. A change writes nothing to existing orders.
    orders_allow_unfulfil: bool = True
    # #4939: whether a native (LAN) run of several prints waits, after each, for someone
    # to say the plate is clear before it starts the next, as Bambuddy's queue does with
    # its `require_plate_clear` on (off by default there too: maziggy/bambuddy 98ecaf50,
    # `backend/app/services/print_scheduler.py`). Read by each run's plan, which keeps it.
    # #6871: a run queued on a busy printer also reads a printer that holds an ended
    # print as busy while this is on.
    lan_require_plate_clear: bool = False
    # #6871: whether a native (LAN) run reads the printer before its first upload and,
    # finding it busy, sends nothing and waits until it is free and someone says the plate
    # is clear. Off, the run sends at once and a busy printer refuses it. Read by each
    # run's plan, which keeps it.
    lan_queue_when_busy: bool = True
    # #7329: a print recording's video starts this many seconds before the print and ends
    # this many after it (spec 2026-11-23 §6.4, D4). Read by core's playlist and video
    # routes (`tools/go/core/internal/printrecordings`) and kept footage in use for the
    # retention sweep.
    camera_print_lead_seconds: int = Field(default=30, ge=0, le=3600)
    camera_print_tail_seconds: int = Field(default=60, ge=0, le=3600)
    # #7331: a print timelapse's frame rate, one frame per layer change. Read by core's
    # workflow `PrintTimelapse` at each make.
    camera_timelapse_fps: int = Field(default=30, ge=1, le=120)
    # #11607: how many print timelapses (the recorders' only video encode) are made at once,
    # over all the recorders; another stays pending. Read by core's `PrintTimelapse` when a
    # run asks for its turn. Each recorder also makes one at a time
    # (`camera/activities.py` `TIMELAPSES_AT_ONCE`), which its memory allows.
    camera_timelapses_at_once: int = Field(default=3, ge=1, le=16)
    # #9261: how far before a print's start its conditions (each AMS unit's humidity and
    # temperature) reach. Read by core's conditions pass
    # (`tools/go/core/internal/printrecordings` `conditions.go`) for each ended recording.
    print_conditions_lead_seconds: int = Field(default=86400, ge=0, le=7 * 86400)
    # #7333 (spec 2026-11-23 §6.6, D3): how long footage no kept print recording uses is
    # kept, and how long after its end a print recording keeps its footage. ``None`` (a
    # cleared value) keeps it all. Read by core's footage sweep
    # (`tools/go/core/internal/camerafootage`), at least a day: the recorders delete no
    # segment younger than that (`camera/footage.py` `MIN_AGE_S`).
    camera_footage_retention_seconds: int | None = Field(
        default=7 * 86400, ge=86400, le=3650 * 86400
    )
    camera_print_video_retention_seconds: int | None = Field(
        default=None, ge=86400, le=3650 * 86400
    )
    # SCADBUDDY_SLICER_BACKEND: who slices a print: Bambuddy, or the `scadbuddy-slicer`
    # worker on `temporal_task_queue_slicer` (`native`, which needs a content store).
    slicer_backend: Slicer = "bambuddy"
    # SCADBUDDY_STORE_S3_*: the S3 store (`store_backend` s3), seeded like the render key
    # and read by render workers from the stored values. The endpoint is Garage, MinIO or
    # any S3-compatible service; path-style addressing (`store_s3_path_style`) unless the
    # service wants the bucket in the hostname. Objects go under `store_s3_prefix` in
    # `store_s3_bucket`. The secret access key is sealed at rest like the Bambuddy keys.
    store_s3_endpoint: str | None = None
    store_s3_region: str = "us-east-1"
    store_s3_bucket: str | None = None
    store_s3_prefix: str = "scadbuddy"
    store_s3_access_key_id: str | None = None
    store_s3_secret_access_key: str | None = Field(default=None, repr=False)
    store_s3_path_style: bool = True
    # SCADBUDDY_STORE_MAX_TOTAL_BYTES / _MAX_COUNT: the store's caps (spec §6.2); a put
    # past either is refused unless the content is already stored. 0 is no limit.
    store_max_total_bytes: int = DEFAULT_STORE_MAX_TOTAL_BYTES
    store_max_count: int = DEFAULT_STORE_MAX_COUNT
    worker_cache_max_bytes: int = DEFAULT_WORKER_CACHE_MAX_BYTES
    # #2788: whole Bambuddy downloads by sha256. Unset, the API keeps them under its data
    # volume's cache/downloads and a worker keeps none.
    download_cache_dir: Path | None = None
    download_cache_max_bytes: int = Field(default=DEFAULT_DOWNLOAD_CACHE_MAX_BYTES, ge=0)
    # #7316: the download cache's directory is this process's alone (a node-local
    # emptyDir), so a hit is read in place, with no private copy. The API only.
    download_cache_private: bool = False
    # #7316: where this process spools whole files while it works on them: blob-spool/
    # (the store's request-body spool: cached downloads' private copies, the slicer's
    # and print worker's PUT bodies, slice bodies, thumbnail copies, a library upload's
    # body, an order's archive copy), library-spool/ (every read of a Bambuddy
    # library file) and blob-uploads/ (a render worker's uploads through core, #8741).
    # The API's, and a render worker's where it is set there. Unset, under the data
    # volume's cache/.
    spool_dir: Path | None = None
    # #7318: the piece cache's root on a remote store (a node-local emptyDir); unset, the
    # data volume's blobs/. Ignored on the local store, where blobs/ is the record.
    blob_cache_dir: Path | None = None
    # #8584: how a render worker stores the blobs it writes. `api`: through core's area
    # blobs (a presigned PUT, then a commit), and with the store's own keys only for a
    # blob that area does not take (store/api_uploads.py). `direct`: with the store's
    # keys, as before #8584, the fallback while a rollout needs one. The API ignores it.
    render_blob_uploads: Literal["api", "direct"] = "api"
    # The URL Bambuddy should point its sidebar entry at; usually ScadBuddy's own
    # ingress, which the server cannot infer from a request behind a proxy.
    public_url: str | None = None
    # SCADBUDDY_STOREFRONT_PUBLIC_URL (#4960): the storefront edge's origin, the same
    # variable the edge reads. Once the pay page is switched on (`payments.venmo`
    # `PAY_PAGE_READY`, after its sandbox measurement), a Venmo-eligible PayPal
    # request's link is that page.
    storefront_public_url: str | None = None
    # SCADBUDDY_ALLOWED_ORIGINS: comma-separated origins the UI is ALSO served under,
    # besides the public URL's — the LAN hostname when the public URL is an SSO
    # proxy, say. A browser's `Origin` on the realtime socket (`api/realtime.py`, #266)
    # and on every write (`api/cross_site.py`, #962) must be one of them; with only
    # the public URL, whichever other hostname the same deployment answers on shows
    # "Live updates unavailable" and cannot save anything. Not a stored
    # setting: like the agent's SCADBUDDY_AGENT_TRUSTED_PROXIES, it decides which
    # pages may reach the server, so it belongs to the deployment.
    allowed_origins: str = ""

    # SCADBUDDY_TRUSTED_PROXIES: comma-separated CIDRs (a bare address is one host) whose
    # `X-Forwarded-For` is believed, and then only its last value (`core/proxies.py`, the
    # agent's SCADBUDDY_AGENT_TRUSTED_PROXIES rules). The browser trace relay's per-client
    # rate limit keys on it (spec 2026-10-01 §5.2). Empty, no forwarding header is
    # believed and every browser behind the gateway shares one client bucket (uvicorn
    # runs with --no-proxy-headers in the image, so it believes none either). Not a
    # stored setting: it decides who the server believes about who it is talking to.
    trusted_proxies: str = ""

    # SCADBUDDY_AUTH_MODE (#4975, spec 2026-11-01 §9.1): whether a request with no
    # session or credential is served (`off`), served and counted (`observe`, the would-
    # refuse counter) or refused (`enforce`). In `enforce` the API refuses to start without
    # a usable login (`auth/start_check.py`), saying what is missing. Not a stored
    # setting: it decides who may write Settings.
    auth_mode: AuthMode = "off"

    # The login's identity provider (#4975, spec 2026-11-01 §9.2): the issuer the browser
    # is sent to and whose tokens are believed, and ScadBuddy's client id there. The
    # deployment's, never a stored setting: until the gate refuses anyone, a setting
    # anyone could write would make `/auth/login` a redirect to wherever they chose.
    auth_oidc_issuer: str = ""
    auth_oidc_client_id: str = ""
    # Whether the issuer's discovery, keys and token endpoint may be on a private address
    # (an IdP inside the cluster or LAN). Off, they are fetched only from public
    # addresses, as a URL import is (`library/url_import.py` `PublicOnlyBackend`).
    auth_oidc_private_network: bool = False

    # Service credentials by exchange (#5494, spec 2026-11-05 §6, §7.2). On a caller:
    # SCADBUDDY_SERVICE_TOKEN_FILE, its projected ServiceAccount token (audience
    # `scadbuddy`), or SCADBUDDY_SERVICE_BOOTSTRAP_FILE, its bootstrap secret outside
    # Kubernetes, exchanged at `POST /api/v1/auth/service-token`; both set is a start
    # error, neither reads the credential's view as before. On the API:
    # SCADBUDDY_SERVICE_BOOTSTRAP_DIR, one secret file per caller (only their hashes are
    # kept; unset, no bootstrap secret is accepted), and
    # SCADBUDDY_SERVICE_ACCOUNT_NAMESPACE, the namespace whose ScadBuddy ServiceAccounts
    # may exchange (unset, no Kubernetes token is accepted).
    service_token_file: Path | None = None
    service_bootstrap_file: Path | None = None
    service_bootstrap_dir: Path | None = None
    service_account_namespace: str = ""

    # SCADBUDDY_CRUD_PORT (#5298, plan D3): the second port the API serves, answering only
    # the CRUD routes, the service-token exchange and /healthz (`crud/listener.py`). 0 is
    # any free port. A factory, so the tests can move the default off a fixed port.
    crud_port: int = Field(default_factory=lambda: DEFAULT_CRUD_PORT, ge=0, le=65535)

    @model_validator(mode="after")
    def _one_service_proof(self) -> Settings:
        if self.service_token_file is not None and self.service_bootstrap_file is not None:
            raise ValueError(
                "Set SCADBUDDY_SERVICE_TOKEN_FILE or SCADBUDDY_SERVICE_BOOTSTRAP_FILE, not"
                " both: a caller proves itself one way"
            )
        return self

    @field_validator("service_account_namespace")
    @classmethod
    def _namespace_is_a_name(cls, value: str) -> str:
        value = value.strip()
        if value and not re.fullmatch(r"[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?", value):
            raise ValueError(
                f"SCADBUDDY_SERVICE_ACCOUNT_NAMESPACE: {value!r} is not a Kubernetes namespace"
            )
        return value

    @field_validator("orders_currency")
    @classmethod
    def _currency_has_a_minor_unit(cls, code: str) -> str:
        # Orders spec §3.6, #4250 plan Ruling 5: an amount is integer minor units, and
        # these codes have none (precious metals, drawing units, the testing codes).
        if code in NO_MINOR_UNIT:
            raise ValueError(
                f"SCADBUDDY_ORDERS_CURRENCY: {code} has no minor unit in ISO 4217, so"
                " nothing can be priced in it"
            )
        return code

    @field_validator(
        "pricing_machine_rate_per_hour",
        "pricing_setup_fee",
        "pricing_labour_per_item",
        "pricing_markup_percent",
        "rough_estimate_factor",
        "pricing_labour_rate_per_hour",
        "pricing_usd_rate",
        "orders_thin_margin_percent",
    )
    @classmethod
    def _decimal_rate(cls, value: str, info: ValidationInfo) -> str:
        name = info.field_name or ""
        positive = name in {"rough_estimate_factor", "pricing_usd_rate"}
        return decimal_string(value, env_var(name), positive=positive)

    @field_validator("storefront_materials")
    @classmethod
    def _storefront_materials(cls, value: list[str]) -> list[str]:
        materials = unique_materials(value, env_var("storefront_materials"))
        if not materials:
            raise ValueError(f"{env_var('storefront_materials')} needs at least one material")
        return materials

    @field_validator("orders_tax_percent")
    @classmethod
    def _tax_percent(cls, value: str) -> str:
        text = decimal_string(value, env_var("orders_tax_percent"))
        if Decimal(text) >= 100:
            raise ValueError(f"{env_var('orders_tax_percent')} must be less than 100")
        return text

    @field_validator("orders_purchase_fee_percent")
    @classmethod
    def _purchase_fee_percent(cls, value: str) -> str:
        label = env_var("orders_purchase_fee_percent")
        text = decimal_string(value, label)
        number = Decimal(text)
        if number > 100:
            raise ValueError(f"{label} must be at most 100")
        exponent = number.as_tuple().exponent
        if isinstance(exponent, int) and exponent < -2:
            raise ValueError(f"{label} has at most two decimals")
        return text

    @field_validator("store_s3_prefix")
    @classmethod
    def _bare_prefix(cls, prefix: str) -> str:
        # Keys are `<prefix>/<kind>/<sha>`: "p/" would make `p//piece/<sha>`. An empty
        # prefix stays empty, and a start on S3 refuses it (`store.backends`).
        return prefix.strip("/")

    @field_validator("storefront_mail_host")
    @classmethod
    def _mail_host_is_a_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        host = value.strip()
        if not host or any(c.isspace() for c in host) or "/" in host or "@" in host:
            raise ValueError(
                "SCADBUDDY_STOREFRONT_MAIL_HOST is a host name, such as smtp.example.com"
            )
        return host

    @field_validator("storefront_mail_sender")
    @classmethod
    def _mail_sender_is_an_address(cls, value: str | None) -> str | None:
        if value is None:
            return None
        sender = value.strip()
        if not _ADDRESS.fullmatch(sender):
            raise ValueError(
                "SCADBUDDY_STOREFRONT_MAIL_SENDER is an address, such as shop@example.com"
            )
        return sender

    @field_validator("storefront_public_url")
    @classmethod
    def _storefront_is_an_https_origin(cls, value: str | None) -> str | None:
        return None if value is None else https_origin(value, "SCADBUDDY_STOREFRONT_PUBLIC_URL")

    @field_validator("filament_label_base_url")
    @classmethod
    def _label_base_is_an_https_origin(cls, value: str | None) -> str | None:
        return None if value is None else https_origin(value, "SCADBUDDY_FILAMENT_LABEL_BASE_URL")

    @field_validator("trusted_proxies")
    @classmethod
    def _trusted_proxies_are_cidrs(cls, value: str) -> str:
        parse_cidr_list(value)
        return value

    @field_validator("bambuddy_web_urls")
    @classmethod
    def _web_urls_are_http(cls, value: str | None) -> str | None:
        for url in split_urls(value):
            parts = urlsplit(url)
            if parts.scheme not in ("http", "https") or not parts.hostname:
                raise ValueError(f"SCADBUDDY_BAMBUDDY_WEB_URLS: {url!r} is not an http(s) URL")
        return value

    @field_validator("git_remote_url")
    @classmethod
    def _git_remote_is_http(cls, value: str | None) -> str | None:
        """An http(s) URL with a host and no credentials: the token goes in its own
        field, sealed, and a URL is logged and shown."""
        if value is None or not value.strip():
            return None
        url = value.strip()
        try:
            parts = urlsplit(url)
            host = parts.hostname
        except ValueError:
            raise ValueError("SCADBUDDY_GIT_REMOTE_URL: not an http(s) URL") from None
        if parts.scheme not in ("http", "https") or not host:
            raise ValueError("SCADBUDDY_GIT_REMOTE_URL: not an http(s) URL")
        if parts.username is not None or parts.password is not None:
            raise ValueError(
                "SCADBUDDY_GIT_REMOTE_URL: put the credential in the token, not in the URL"
            )
        return url

    # SCADBUDDY_DEFAULT_PLATE: the printer model ("H2C", "A1 mini") whose plate the
    # preview draws while no printer has been chosen (#81).
    default_plate: str | None = None

    # SCADBUDDY_DATABASE_URL: a libpq URL or DSN. Required (#401): the settings live
    # only in Postgres, and so do the render queue and an output's Bambuddy upload
    # records (#455). Server-side only, like the Bambuddy key.
    database_url: str = Field(default="", validate_default=True)
    database_pool_size: int = DEFAULT_DATABASE_POOL_SIZE
    # SCADBUDDY_SECRET_KEY_FILE: the key-encryption key the agent uses too (#602): 32
    # random bytes, base64 (`openssl rand -base64 32`). With it the `SECRET_FIELDS` are
    # sealed at rest (`core/secrets.py`); unset, they stay plaintext, with a warning at
    # start. Only the API reads the settings' sealed values: the render and print workers
    # read theirs, already opened, from its CRUD routes (#5298). The projects worker
    # reads the same file for its flows' sealed payloads.
    secret_key_file: Path | None = None
    # SCADBUDDY_SECRET_KEY_PREVIOUS_FILE: during a rotation, the KEK before it (the
    # agent's variable of the same name). Tried after the current key only where a value
    # sealed before the rotation may still be in flight: a virtual printer's access code,
    # which the API seals and, for a print worker's run, opens again
    # (`printers/component.py`, #4888, #5298).
    secret_key_previous_file: Path | None = None

    @field_validator("database_url")
    @classmethod
    def _database_required(cls, value: str) -> str:
        if not value.strip():
            raise ValueError(
                "SCADBUDDY_DATABASE_URL is required: ScadBuddy keeps its settings and render"
                " queue in Postgres. Set it to a libpq URL, e.g."
                " postgresql://user:password@host:5432/scadbuddy"
            )
        return value

    @field_validator("temporal_address")
    @classmethod
    def _temporal_required(cls, value: str) -> str:
        if not value.strip():
            raise ValueError(
                "SCADBUDDY_TEMPORAL_ADDRESS is required: ScadBuddy renders on Temporal. Set"
                " it to the Temporal frontend's host:port, e.g. temporal-frontend:7233"
            )
        return value

    @field_validator("database_pool_size")
    @classmethod
    def _pool_size_at_least_one(cls, value: int) -> int:
        if value < 1:
            raise ValueError(f"SCADBUDDY_DATABASE_POOL_SIZE must be at least 1, not {value}")
        return value

    # SCADBUDDY_TEMPORAL_ADDRESS: host:port of the Temporal frontend. Required
    # (#546): every render runs on Temporal (spec 2026-09-27 §3.1).
    temporal_address: str = Field(default="", validate_default=True)
    temporal_namespace: str = DEFAULT_TEMPORAL_NAMESPACE
    temporal_task_queue_render: str = DEFAULT_TEMPORAL_TASK_QUEUE_RENDER
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY: where print runs and the Bambuddy writes
    # run (#1052, spec 2026-10-01 §4.3), served by `python -m scadbuddy.worker --queue
    # bambuddy` (#1060).
    temporal_task_queue_bambuddy: str = "bambuddy"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY: where the housekeeping Schedule's sweeps
    # run (#1054, spec 2026-10-01 §4.3, §4.4); this process serves it.
    temporal_task_queue_library: str = "library"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_PROJECTS: where flow runs run (#1057, spec 2026-10-01
    # §4.3), served by `python -m scadbuddy.worker --queue projects`.
    temporal_task_queue_projects: str = "projects"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_AGENT_TOOLS: where the agent service serves its tools
    # as activities (#1055); a flow's `tool(...)` calls them there (#1057).
    temporal_task_queue_agent_tools: str = "agent-tools"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_SLICER: where the `scadbuddy-slicer` worker serves
    # `slice_plate` (spec 2026-10-16 §5.2); `SliceWorkflow` runs it there.
    temporal_task_queue_slicer: str = "slicer"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES: where the intake worker
    # (`python -m scadbuddy.intake_worker`, #6133) checks a customer's staged files; the
    # API starts `CustomerFileCheck` on it.
    temporal_task_queue_customer_files: str = "customer-files"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_PROFILE_FETCH: where the profile-fetch worker
    # (`python -m scadbuddy.profile_fetch`, #6625) exports a type's slicer profiles from
    # 3dfilamentprofiles.com, through its browser service (#6780); the API starts
    # `ProfileFetch` on it.
    temporal_task_queue_profile_fetch: str = "profile-fetch"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY: where scadbuddy-core's worker serves the
    # inventory's writes as activities (#6949 K1, design §6.1a); the API starts each write
    # of a person or the agent on it (`inventory/core_client.py`).
    temporal_task_queue_inventory: str = "inventory"
    # SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS: the queue of scadbuddy-core's
    # library-run worker, core's own variable of the same name. The API starts a batch
    # print's Queue all there, as core's workflow `PrintBatch` (#9479).
    temporal_task_queue_filament_presets: str = "filament-presets"
    # The nozzle diameters one profile fetch exports for each printer model (#6625), each
    # one of the resolver's sizes. A JSON list: SCADBUDDY_PROFILE_FETCH_NOZZLES='["0.4"]'.
    profile_fetch_nozzles: list[NozzleSize] = Field(
        default_factory=lambda: list(get_args(NozzleSize)), min_length=1
    )
    # SCADBUDDY_AGENT_INTERNAL_URL: the agent sidecar beside this API, on the pod's
    # loopback (#2704). The flow routes read the agent's tools and their tiers from it
    # (agent/src/routes/flowTools.ts), and refuse when it does not answer.
    agent_internal_url: str = "http://127.0.0.1:8081"
    # SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES: upsert the Scadbuddy* Search Attributes
    # (spec 2026-10-01 §4.2). Off until the namespace has them registered: an upsert of
    # an unregistered attribute fails the workflow task.
    temporal_search_attributes: bool = False
    # SCADBUDDY_TEMPORAL_WORKER_INPROCESS: run the render worker inside the API
    # process (one replica, dev and tests). Production runs `python -m
    # scadbuddy.worker` as its own Deployment and leaves this off.
    temporal_worker_inprocess: bool = False
    # SCADBUDDY_TEMPORAL_PRINT_WORKER_INPROCESS: serve the `bambuddy` queue inside the
    # API process (#1060), as SCADBUDDY_TEMPORAL_WORKER_INPROCESS does with every queue,
    # for a deployment without the `scadbuddy-print` worker.
    temporal_print_worker_inprocess: bool = False
    # SCADBUDDY_TEMPORAL_PROJECTS_WORKER_INPROCESS: serve the `projects` queue (flow
    # runs, #1057) inside the API process, as the print flag does for `bambuddy`.
    temporal_projects_worker_inprocess: bool = False

    # SCADBUDDY_PAYMENTS_FAKE_PROVIDER (#4957): offer the fake payment provider, which
    # needs no network, for dev runs and tests. Not a stored setting, so prod cannot pick it.
    payments_fake_provider: bool = False

    # SCADBUDDY_API_INTERNAL_URL: the API's cluster-internal URL, which the print worker
    # (`--queue bambuddy`) reads outputs through (#1060, spec 2026-10-01 §5.5), and the
    # projects worker calls for a flow's render, print and arrange (#1057), and the render
    # worker reads its store settings through (#5298). Also the base the API mints the
    # native slicer's transfer URLs under (`slicing/transfer.py`, #3822).
    api_internal_url: str | None = None
    # SCADBUDDY_CORE_CRUD_URL: scadbuddy-core's CRUD port in the API's own pod, with the
    # API prefix (`http://127.0.0.1:8082/api/v1`): the inventory's reads go to its routes
    # (#6949 K1, R-K1-4). Unset, every inventory kind, item and stock read and the
    # operation read answer 503 `inventory_unavailable`: Go is the one writer, so Python
    # has no fallback.
    core_crud_url: str | None = None
    # SCADBUDDY_CAMERA_EDGE_WHEP_URL (camera live view): the live edge's cluster-internal
    # WHEP URL (MediaMTX's WebRTC port, :8889), which the API proxies the browser's WHEP to.
    # SCADBUDDY_CAMERA_EDGE_HLS_URL: its LL-HLS URL (:8888). Each is a comma list with one
    # URL per edge pod, the same pods in the same order (`camera_edges`, #8713): the proxy
    # sends each printer to one of them (`api/camera.py` `edge_order`). The edge's read user,
    # SCADBUDDY_CAMERA_EDGE_READ_USER and _PASS, goes on every proxied call as HTTP Basic
    # auth. Unless all four are set, there is no live view.
    camera_edge_whep_url: str | None = None
    camera_edge_hls_url: str | None = None
    camera_edge_read_user: str | None = None
    camera_edge_read_pass: SecretStr | None = None
    # SCADBUDDY_CAMERA_FOOTAGE_URL (#10609): the camera bucket's URL prefix, which every
    # presigned segment URL in a recording's playlist starts with, such as
    # `https://atl1.digitaloceanspaces.com/eh-scadbuddy-camera/`. The page's CSP lets the
    # player reach that folder (`api/static.py` `page_csp`). Unset, recordings do not play.
    camera_footage_url: str | None = None
    # SCADBUDDY_SLICER_PROFILES_DIR: Bambu Studio's BBL vendor profiles and the image's
    # BAMBU_STUDIO_VERSION, which the native slicer's preset files are built from (#3822).
    slicer_profiles_dir: Path = Path("/opt/slicer-profiles")
    # SCADBUDDY_TEMPORAL_UI_URL: the Temporal web UI, which Settings > System > Administration
    # links to (#668). Empty (the default) shows no link.
    temporal_ui_url: str | None = None
    # SCADBUDDY_GRAFANA_URL: the Grafana that holds deploy/grafana's dashboards, which a
    # print page's conditions link to (#9261). Empty (the default) shows no link.
    grafana_url: str | None = None
    # SCADBUDDY_TRACE_URL_TEMPLATE: a link to one trace, with {trace_id} where the trace
    # id goes. Empty (the default) shows no link.
    trace_url_template: str | None = None
    # SCADBUDDY_HMS_SEARCH_URL_TEMPLATE (#9457): a web search for one HMS code, with
    # {code} (``0500_0200_0003_000A``) or {short} (``0x3000a``) where the code goes.
    # Empty shows no link.
    hms_search_url_template: str | None = "https://www.bing.com/search?q={code}+bambu+lab+hms"

    @field_validator("api_internal_url")
    @classmethod
    def _api_internal_url_is_http(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        parts = urlsplit(value)
        if parts.scheme not in {"http", "https"} or not parts.netloc:
            raise ValueError(f"SCADBUDDY_API_INTERNAL_URL must be an http(s) URL, not {value!r}")
        return value

    @field_validator("camera_footage_url")
    @classmethod
    def _camera_footage_url_is_a_prefix(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return https_prefix(value, "SCADBUDDY_CAMERA_FOOTAGE_URL")

    @field_validator("core_crud_url")
    @classmethod
    def _core_crud_url_is_http(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        parts = urlsplit(value)
        if parts.scheme != "http" or not parts.netloc:
            raise ValueError(f"SCADBUDDY_CORE_CRUD_URL must be an http:// URL, not {value!r}")
        return value

    @field_validator("camera_edge_whep_url", "camera_edge_hls_url")
    @classmethod
    def _camera_edge_urls_are_http(cls, value: str | None, info: ValidationInfo) -> str | None:
        if value is None or not value.strip():
            return None
        for url in value.split(","):
            parts = urlsplit(url.strip())
            if parts.scheme not in {"http", "https"} or not parts.netloc:
                name = f"SCADBUDDY_{str(info.field_name).upper()}"
                raise ValueError(f"{name} must be a comma list of http(s) URLs, not {value!r}")
        return value

    @model_validator(mode="after")
    def _camera_edges_pair(self) -> Settings:
        whep, hls = self.camera_edges(hls=False), self.camera_edges(hls=True)
        if whep and hls and len(whep) != len(hls):
            raise ValueError(
                "SCADBUDDY_CAMERA_EDGE_WHEP_URL and SCADBUDDY_CAMERA_EDGE_HLS_URL must name the"
                f" same edge pods, one URL each: {len(whep)} WHEP URLs, {len(hls)} HLS URLs"
            )
        return self

    def camera_edges(self, *, hls: bool) -> tuple[str, ...]:
        """The live edge pods' HLS or WHEP URLs, in order, with no trailing ``/``; none when
        unset. Entry ``n`` of both lists is the same pod."""
        value = self.camera_edge_hls_url if hls else self.camera_edge_whep_url
        if value is None:
            return ()
        return tuple(url.strip().rstrip("/") for url in value.split(","))

    @field_validator("camera_edge_read_user")
    @classmethod
    def _camera_edge_read_user_set(cls, value: str | None) -> str | None:
        return value if value and value.strip() else None

    @field_validator("camera_edge_read_pass")
    @classmethod
    def _camera_edge_read_pass_set(cls, value: SecretStr | None) -> SecretStr | None:
        return value if value is not None and value.get_secret_value() else None

    def camera_edge_ready(self) -> bool:
        """Whether the live edge is set up: both its URLs and its read user."""
        return None not in (
            self.camera_edge_whep_url,
            self.camera_edge_hls_url,
            self.camera_edge_read_user,
            self.camera_edge_read_pass,
        )

    @field_validator("agent_internal_url")
    @classmethod
    def _agent_internal_url_is_http(cls, value: str) -> str:
        parts = urlsplit(value)
        if parts.scheme not in {"http", "https"} or not parts.netloc:
            raise ValueError(f"SCADBUDDY_AGENT_INTERNAL_URL must be an http(s) URL, not {value!r}")
        return value

    @field_validator("temporal_ui_url", "grafana_url")
    @classmethod
    def _ui_url_is_http(cls, value: str | None, info: ValidationInfo) -> str | None:
        # It becomes a link on the Settings page, so only an http(s) URL is one.
        if value is None or not value.strip():
            return None
        parts = urlsplit(value)
        # A host, and no whitespace anywhere: "https://" or "http:// x" is no link.
        if (
            parts.scheme not in {"http", "https"}
            or not parts.netloc
            or any(char.isspace() for char in value)
        ):
            name = f"SCADBUDDY_{(info.field_name or '').upper()}"
            raise ValueError(f"{name} must be an http(s) URL, not {value!r}")
        return value

    @field_validator("trace_url_template")
    @classmethod
    def _trace_url_template_is_http_with_a_trace_id(cls, value: str | None) -> str | None:
        # It becomes a link on the Activity page, so only an http(s) URL is one.
        if value is None or not value.strip():
            return None
        parts = urlsplit(value)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.netloc
            or any(char.isspace() for char in value)
        ):
            raise ValueError(f"SCADBUDDY_TRACE_URL_TEMPLATE must be an http(s) URL, not {value!r}")
        if "{trace_id}" not in value:
            raise ValueError(
                "SCADBUDDY_TRACE_URL_TEMPLATE must contain {trace_id}, where the trace id goes"
            )
        return value

    @field_validator("hms_search_url_template")
    @classmethod
    def _hms_search_url_template_is_http_with_a_code(cls, value: str | None) -> str | None:
        # It becomes a link beside each HMS code, so only an http(s) URL is one.
        if value is None or not value.strip():
            return None
        parts = urlsplit(value)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.netloc
            or any(char.isspace() for char in value)
        ):
            raise ValueError(
                f"SCADBUDDY_HMS_SEARCH_URL_TEMPLATE must be an http(s) URL, not {value!r}"
            )
        if "{code}" not in value and "{short}" not in value:
            raise ValueError(
                "SCADBUDDY_HMS_SEARCH_URL_TEMPLATE must contain {code} or {short},"
                " where the HMS code goes"
            )
        return value

    @field_validator(
        "temporal_address",
        "temporal_namespace",
        "temporal_task_queue_render",
        "temporal_task_queue_bambuddy",
        "temporal_task_queue_library",
        "temporal_task_queue_projects",
        "temporal_task_queue_agent_tools",
        "temporal_task_queue_slicer",
        "temporal_task_queue_customer_files",
        "temporal_task_queue_profile_fetch",
        "temporal_task_queue_inventory",
        "temporal_task_queue_filament_presets",
    )
    @classmethod
    def _temporal_without_whitespace(cls, value: str, info: ValidationInfo) -> str:
        # As `database_url`: a value that is only whitespace would read as "set" (the
        # Temporal path) with a garbage address. Only the address may be empty.
        name = f"SCADBUDDY_{(info.field_name or '').upper()}"
        if value != value.strip():
            raise ValueError(f"{name} must not start or end with whitespace: {value!r}")
        if not value and info.field_name != "temporal_address":
            raise ValueError(f"{name} must not be empty")
        return value

    # SCADBUDDY_EVENT_LOG_RETENTION_SECONDS / _ROWS, Postgres only: how much of the
    # event log (Last-Event-ID replay, spec §7) each replica's pruning keeps. 0 is no
    # limit on that dimension, and the default (an event is kept forever).
    # SCADBUDDY_EVENT_LOG_RETENTION_KINDS (JSON object): seconds to keep each kind and
    # its sub-kinds, by dotted prefix ({"job": 3600}); the longest prefix that matches
    # wins, and 0 keeps that prefix forever. An event's own `retention_seconds` beats it.
    event_log_retention_seconds: float = DEFAULT_EVENT_LOG_RETENTION_SECONDS
    event_log_retention_rows: int = DEFAULT_EVENT_LOG_RETENTION_ROWS
    event_log_retention_kinds: dict[str, float] = Field(default_factory=dict)

    @field_validator("event_log_retention_seconds", "event_log_retention_rows")
    @classmethod
    def _retention_not_negative(cls, value: float, info: ValidationInfo) -> float:
        if value < 0:
            name = f"SCADBUDDY_{(info.field_name or '').upper()}"
            raise ValueError(f"{name} must be at least 0, not {value}")
        return value

    @field_validator("event_log_retention_kinds")
    @classmethod
    def _retention_kinds_valid(cls, value: dict[str, float]) -> dict[str, float]:
        for prefix, seconds in value.items():
            if not KIND_PREFIX.fullmatch(prefix):
                raise ValueError(
                    f"SCADBUDDY_EVENT_LOG_RETENTION_KINDS: {prefix!r} is not a kind prefix"
                    " (dotted lowercase segments, such as 'job.progress')"
                )
            if seconds < 0:
                raise ValueError(
                    f"SCADBUDDY_EVENT_LOG_RETENTION_KINDS: {prefix!r} must be at least 0,"
                    f" not {seconds}"
                )
        return value

    # SCADBUDDY_FLOW_APPROVAL_TIMEOUT_SECONDS (#1057): how long an outward host call of
    # a flow run waits for a person's decision before it is denied. 0 is never. A flow
    # may set its own, and a run may override both.
    flow_approval_timeout_seconds: int = 0
    # SCADBUDDY_SPOOL_OVERLAY_REFRESH_SECONDS (#3818 tier A, plan 2026-10-18 Task 6b): how
    # often Bambuddy's spools are pulled into ScadBuddy's own (#6261), and its filament
    # presets while `filament_sync.presets` pulls (#7244), on their own Schedule
    # (`workflows/spool_refresh.py`), which also runs the filament capture backstop (#6263);
    # 0 turns them off. The name is older than the spool overlay's removal (#6262
    # Task 12) and stays, so no stored setting moves.
    spool_overlay_refresh_seconds: int = Field(default=300, ge=0)
    # SCADBUDDY_FILAMENT_SYNC (JSON), _FILAMENT_LOW_STOCK_PCT and
    # _FILAMENT_DEFAULT_COST_PER_KG (#6262 Task 13): the Filament section's settings.
    # `filament_sync` sets a direction per data type (`FilamentSync`); a spool that sets
    # no low-stock percentage is low under `filament_low_stock_pct` of its label weight;
    # `filament_default_cost_per_kg`, in the shop's `orders_currency`, prices a spool whose
    # own cost and type's cost are not above 0; Go's costing reads it
    # (`tools/go/core/internal/costing`).
    filament_sync: FilamentSync = Field(default_factory=FilamentSync)
    filament_low_stock_pct: int = Field(default=20, ge=0, le=100)
    filament_default_cost_per_kg: Decimal | None = Field(default=None, ge=0)
    # `price_book_spool_cost` picks a colour's price-book cost per kg: the average of its
    # spools' costs weighted by grams left, or the newest spool's cost.
    # `price_book_auto_update` lets a change to a spool, a spool type or a setting update
    # the price book; a cost set by hand stays.
    price_book_spool_cost: Literal["average", "newest"] = "average"
    price_book_auto_update: bool = True
    # SCADBUDDY_FILAMENT_WEIGHING_DRIFT_NOTICE_G (#7682): a weighing whose drift is at or
    # over this many grams, either way, is a notice on the spool and in the list.
    filament_weighing_drift_notice_g: int = Field(default=10, ge=0, le=100000)
    # SCADBUDDY_FILAMENT_WEIGHING_FINISHED_LEFT_G (#7684): a spool archived as finished
    # with more than this many grams of filament left gets a notice first.
    filament_weighing_finished_left_g: int = Field(default=5, ge=0, le=100000)
    # SCADBUDDY_FILAMENT_DRYING_TEMP_C and _FILAMENT_DRYING_HOURS (#7156, R-7156-5): the
    # drying a spool is offered when nothing in the catalog (spool, type, subtype,
    # material) sets one (`filament/spools.py` `_drying_defaults`). Unset offers none.
    filament_drying_temp_c: int | None = Field(default=None, ge=1, le=150)
    filament_drying_hours: Decimal | None = Field(
        default=None, ge=Decimal("0.1"), le=Decimal("999.9")
    )
    # SCADBUDDY_FILAMENT_LABEL_BASE_URL (#6955): the stable https origin a printed location
    # label's QR opens. Unset, `public_url` is used (`filament/labels.py` `label_base_url`).
    filament_label_base_url: str | None = Field(default=None, max_length=64)
    # #6269: `filament_burn_window_days` is the span of print history the burn rate and the
    # forecast read; a type that sets no `lead_time_days` or `safety_margin_days` takes the two
    # defaults.
    filament_burn_window_days: int = Field(default=30, ge=1, le=365)
    filament_lead_time_days: int = Field(default=7, ge=0, le=365)
    filament_safety_margin_days: int = Field(default=3, ge=0, le=365)
    # SCADBUDDY_FILAMENT_TAG_FORMAT (#7273): the format a spool tag write uses when the tag
    # holds neither OpenSpool nor OpenTag3D (`filament/tag_formats.py` `pick_format`).
    filament_tag_format: Literal["openspool", "opentag3d"] = "openspool"

    @field_validator("flow_approval_timeout_seconds")
    @classmethod
    def _flow_approval_timeout_in_range(cls, value: int) -> int:
        return check_approval_timeout(value, "SCADBUDDY_FLOW_APPROVAL_TIMEOUT_SECONDS")

    log_level: str = Field(default="INFO")

    @field_validator("log_level")
    @classmethod
    def _log_level_known(cls, value: str) -> str:
        level = value.strip().upper()
        if level not in LOG_LEVELS:
            raise ValueError(
                f"SCADBUDDY_LOG_LEVEL must be one of {', '.join(LOG_LEVELS)}, not {value!r}"
            )
        return level

    # Stamped into the image by .github/workflows/build-image.yml
    # (SCADBUDDY_REVISION / SCADBUDDY_VERSION build args): the commit and the
    # image tag this process was built from. /healthz reports both, and that is
    # what eh-homelab/clusters' post-deploy check reads to prove the image it
    # pinned is the one serving — see docs in README.md, "Deploying".
    revision: str = "unknown"
    version: str = "dev"

    @property
    def allowed_origin_list(self) -> list[str]:
        """`SCADBUDDY_ALLOWED_ORIGINS` split on commas, blanks dropped."""
        return [item.strip() for item in self.allowed_origins.split(",") if item.strip()]

    @property
    def trusted_proxy_networks(self) -> tuple[Network, ...]:
        """`SCADBUDDY_TRUSTED_PROXIES` parsed; the validator has already refused a bad one."""
        return parse_cidr_list(self.trusted_proxies)

    @field_validator("revision")
    @classmethod
    def _revision_fits_a_visibility_query(cls, value: str) -> str:
        # It is the worker's build id, which the drain puts inside a quoted visibility
        # query (workflows/client.py `drained`).
        if '"' in value or any(c.isspace() for c in value):
            raise ValueError(
                f"SCADBUDDY_REVISION must not contain a double quote or whitespace: {value!r}"
            )
        return value

    def to_config(self) -> Config:
        return Config(
            openscad=self.openscad,
            data_dir=self.data_dir,
            render_timeout=self.render_timeout,
            template_activity_max_timeout=self.template_activity_max_timeout,
            render_concurrency=self.render_concurrency,
            solid_concurrency=self.solid_concurrency,
            render_queue_max=self.render_queue_max,
            render_queue_depth_slo=self.render_queue_depth_slo,
            render_latency_slo=self.render_latency_slo,
            check_concurrency=self.check_concurrency,
            job_ttl=self.job_ttl,
            google_fonts_api_key=self.google_fonts_api_key,
            fonts_catalogue_ttl=self.fonts_catalogue_ttl,
            openscad_lsp=self.openscad_lsp,
            lsp_sessions=self.lsp_sessions,
            realtime_sockets=self.realtime_sockets,
            library_max_bytes=self.library_max_bytes,
            asset_max_total_bytes=self.asset_max_total_bytes,
            asset_max_count=self.asset_max_count,
            asset_sweep_grace=self.asset_sweep_grace,
            asset_sweep_interval=self.asset_sweep_interval,
            duplicate_staging_max_age=self.duplicate_staging_max_age,
            temporal_address=self.temporal_address,
            temporal_namespace=self.temporal_namespace,
            temporal_task_queue_render=self.temporal_task_queue_render,
            store_max_total_bytes=self.store_max_total_bytes,
            store_max_count=self.store_max_count,
            worker_cache_max_bytes=self.worker_cache_max_bytes,
            download_cache_dir=self.download_cache_dir,
            download_cache_max_bytes=self.download_cache_max_bytes,
            download_cache_private=self.download_cache_private,
            spool_dir=self.spool_dir,
            blob_cache_dir=self.blob_cache_dir,
        )

    def resolve_seed_models_dir(self) -> Path | None:
        """The models bundled with the release: the repo's own in dev, /app/models in
        the container."""
        if self.seed_models_dir is not None:
            return self.seed_models_dir if self.seed_models_dir.is_dir() else None
        return _first_directory(REPO_ROOT / "models", CONTAINER_SEED_MODELS_DIR)

    def resolve_seed_libraries_dir(self) -> Path | None:
        """The library checkouts bundled with the release: /app/libraries in the
        container, none in dev."""
        if self.seed_libraries_dir is not None:
            return self.seed_libraries_dir if self.seed_libraries_dir.is_dir() else None
        return _first_directory(CONTAINER_SEED_LIBRARIES_DIR)

    def resolve_frontend_dir(self) -> Path | None:
        """The built SPA to serve, or None when no bundle is present."""
        if self.frontend_dir is not None:
            return self.frontend_dir if self.frontend_dir.is_dir() else None
        return _first_directory(REPO_ROOT / "frontend" / "dist", CONTAINER_FRONTEND_DIR)


class NoDatabaseSettings(Settings):
    """The settings of a worker that holds no SQL pool (#5298): the projects, render and
    print workers. Each starts with ``SCADBUDDY_DATABASE_URL`` unset and ignores it, with a
    warning, when set: each exchanges a proof for its credential and has no view to read
    (`worker.py` `exchange_source`, #5298 Task 33 for the print worker)."""

    @field_validator("database_url")
    @classmethod
    def _database_required(cls, value: str) -> str:
        return value


#: A kind prefix of `event_log_retention_kinds`: dotted kind segments (`job`, `job.progress`).
KIND_PREFIX: Final = re.compile(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*")

#: What ``log_level`` takes: the standard library's own level names.
LOG_LEVELS: Final = ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")

#: The fields the UI cannot set (#322), each with the reason Settings shows beside it.
#: Every other field of :class:`Settings` is env-seeded: ``SCADBUDDY_<FIELD>`` seeds it,
#: a value saved in the UI wins, and a reset goes back to the environment, then the
#: default. ``tests/test_settings_coverage.py`` fails when a field is neither, so an
#: environment-only setting cannot slip in unnoticed.
BOOTSTRAP_FIELDS: Final[Mapping[str, str]] = MappingProxyType(
    {
        "data_dir": "The data volume. It is needed before any stored setting can be read.",
        "database_url": (
            "Where the settings themselves are kept, so the UI cannot choose it; it is also a"
            " credential."
        ),
        "database_pool_size": "Sizes the connection pool the settings are read through.",
        "secret_key_file": (
            "The key the stored API keys are encrypted with. A key kept in the database it"
            " protects would protect nothing."
        ),
        "secret_key_previous_file": (
            "The key before a rotation of the one above. The backend reads it for virtual"
            " printers' access codes only, so one sealed before the rotation still opens."
            " A key kept in the database would protect nothing."
        ),
        "allowed_origins": (
            "Which pages may open the realtime socket and make writes. Like the agent's"
            " trusted proxies, it"
            " decides who can reach the server, so it belongs to the deployment."
        ),
        "auth_mode": (
            "Whether a request without a session is refused. It decides who may write"
            " Settings, so Settings cannot hold it (#4975)."
        ),
        "auth_oidc_issuer": (
            "The identity provider the login sends the browser to and believes. Set in"
            " Settings it would be anyone's to point anywhere while the gate is off (#4975)."
        ),
        "auth_oidc_client_id": "ScadBuddy's client id at the issuer above, which it belongs with.",
        "auth_oidc_private_network": (
            "Whether the issuer may be fetched from a private address; the deployment knows"
            " where its identity provider runs (#4975)."
        ),
        "service_token_file": (
            "Where the kubelet puts this caller's projected ServiceAccount token, which proves"
            " who it is to the API (#5494); the deployment mounts it."
        ),
        "service_bootstrap_file": (
            "This caller's bootstrap secret outside Kubernetes (#5494). A secret kept in the"
            " database it unlocks would protect nothing."
        ),
        "service_bootstrap_dir": (
            "The callers' bootstrap secrets the API checks (#5494). Set in Settings, anyone"
            " who could write it could mint a service credential."
        ),
        "orders_builtin_flow": (
            "Whether the API registers the built-in order-fulfilment flow at its start"
            " (#4252); the deployment's choice, read once, and nothing a running server"
            " can undo."
        ),
        "invoice_import_flow": (
            "Whether the API registers the built-in invoice-import flow at its start"
            " (#8774); the deployment's choice, read once, and nothing a running server"
            " can undo."
        ),
        "invoice_backfill_flow": (
            "Whether the API registers the built-in invoice-backfill flow at its start"
            " (#9868); the deployment's choice, read once, and nothing a running server"
            " can undo."
        ),
        "plate_clear_flow": (
            "Whether the API registers the built-in plate-clear flow at its start"
            " (#9889); the deployment's choice, read once, and nothing a running server"
            " can undo."
        ),
        "camera_builtin_flows": (
            "Whether the API registers the built-in camera flows at its start (#10489); the"
            " deployment's choice, read once, and nothing a running server can undo."
        ),
        "storefront_warm_prices": (
            "Whether publish and Prepare colours start the storefront's slices before a"
            " visitor asks (#6922); the deployment's choice, read at each publish and at each"
            " price step of a run."
        ),
        "service_account_namespace": (
            "Whose ServiceAccounts may exchange for a service credential (#5494): the"
            " deployment's namespace, never a stored setting."
        ),
        "crud_port": (
            "The port the workers' CRUD calls reach (#5298). The deployment's Service and"
            " NetworkPolicy name it, so a form only the API reads would split them."
        ),
        "trusted_proxies": (
            "Which peers are believed about the client they forward for. Like the allowed"
            " origins, it decides who the server believes it is talking to, so it belongs"
            " to the deployment."
        ),
        "seed_models_dir": "Image layout, fixed when the image is built.",
        "seed_libraries_dir": "Image layout, fixed when the image is built.",
        "frontend_dir": "Image layout, fixed when the image is built.",
        "openscad": (
            "The binary the server runs. Choosing it from a web form would let anyone who can"
            " reach the page run any program, and the verified OpenSCAD facts are tied to the"
            " image's own build."
        ),
        "openscad_lsp": (
            "The binary the server runs for the editor. Choosing it from a web form would let"
            " anyone who can reach the page run any program."
        ),
        "temporal_address": (
            "Where renders run (#424). The render workers (`python -m scadbuddy.worker`) take"
            " it from their own environment, so the deployment points the API and its workers"
            " together; a form only the API reads would split them."
        ),
        "temporal_namespace": "Paired with the Temporal address; set with it by the deployment.",
        "temporal_task_queue_render": (
            "Paired with the Temporal address: the API and the render workers must name the"
            " same queue, and only the deployment sets both."
        ),
        "temporal_task_queue_bambuddy": (
            "Paired with the Temporal address: the API starts print runs on it, and the"
            " worker that serves it must name the same queue."
        ),
        "temporal_task_queue_library": (
            "Paired with the Temporal address: the housekeeping Schedule starts its sweeps on"
            " it, and this process serves it."
        ),
        "temporal_search_attributes": (
            "Whether the namespace has ScadBuddy's Search Attributes registered, which the"
            " deployment's Temporal manifests decide."
        ),
        "temporal_worker_inprocess": (
            "Whether this process runs a render worker at all, decided by how the deployment"
            " is laid out (one replica, or a separate worker Deployment)."
        ),
        "temporal_task_queue_projects": (
            "Paired with the Temporal address: the API starts flow runs on it, and the"
            " worker that serves it must name the same queue."
        ),
        "temporal_task_queue_profile_fetch": (
            "Paired with the Temporal address: the API starts profile fetches on it, and the"
            " profile-fetch worker must name the same queue."
        ),
        "temporal_task_queue_inventory": (
            "Paired with the Temporal address: the API starts the inventory's writes on it,"
            " and scadbuddy-core's worker must name the same queue."
        ),
        "temporal_task_queue_filament_presets": (
            "Paired with the Temporal address: the API starts a batch print's Queue all on"
            " it, and scadbuddy-core's library-run worker must name the same queue."
        ),
        "core_crud_url": (
            "Where the API reaches scadbuddy-core's CRUD port in its own pod, which the"
            " deployment lays out."
        ),
        "temporal_task_queue_agent_tools": (
            "Paired with the agent service's worker, which serves its tools on that queue."
        ),
        "temporal_task_queue_slicer": (
            "Paired with the Temporal address: the API starts slices on it, and the"
            " scadbuddy-slicer worker must name the same queue."
        ),
        "temporal_task_queue_customer_files": (
            "Paired with the Temporal address: the API starts customer file checks on it,"
            " and the intake worker must name the same queue."
        ),
        "agent_internal_url": (
            "Where the API reaches the agent sidecar in its own pod, which the deployment lays out."
        ),
        "temporal_projects_worker_inprocess": (
            "A deployment choice: a one-process dev run serves flows itself."
        ),
        "temporal_print_worker_inprocess": (
            "Whether this process serves the print queue itself, decided by whether the"
            " deployment runs the `scadbuddy-print` worker."
        ),
        "camera_edge_whep_url": (
            "Where the API reaches the live camera edge's WHEP port inside the cluster: one"
            " URL per edge pod, which the deployment names. Unset, the Printers page offers"
            " no live view."
        ),
        "camera_footage_url": (
            "Where the camera bucket's footage is read from: the deployment names it, and"
            " the page's security policy lets the player reach that folder only."
        ),
        "camera_edge_hls_url": (
            "The live camera edge's LL-HLS port inside the cluster, beside its WHEP URL: one"
            " URL per edge pod, in the same order."
        ),
        "camera_edge_read_user": (
            "The live camera edge's read user, which the edge's own pod is given too; the"
            " deployment sets both from one secret."
        ),
        "camera_edge_read_pass": (
            "The live camera edge's read password: a credential, which the deployment sets"
            " from the same secret as the edge's."
        ),
        "api_internal_url": (
            "Where the render, print, projects and slicer workers reach the API inside the"
            " cluster: the deployment's Service, read by those workers and by the API, which"
            " mints the slicer's transfer URLs under it."
        ),
        "slicer_profiles_dir": (
            "Where the image puts Bambu Studio's BBL profiles and their VERSION, copied from"
            " the slicer's AppImage at build time: not a setting."
        ),
        "download_cache_dir": (
            "Where this process keeps whole Bambuddy downloads (#2788): a directory of the"
            " deployment's volume. Render workers run template code, so the deployment gives"
            " them none of the API's."
        ),
        "download_cache_max_bytes": (
            "Paired with the download cache's directory: a budget of the volume the"
            " deployment mounts it from."
        ),
        "download_cache_private": (
            "Paired with the download cache's directory: only the deployment knows whether"
            " that volume is this container's alone."
        ),
        "spool_dir": (
            "A directory of the deployment's volumes, like the download cache's: the"
            " process needs it before any stored setting is read."
        ),
        "blob_cache_dir": (
            "A directory of the deployment's volumes, like the spool's: the store is built"
            " at start, from it."
        ),
        "render_blob_uploads": (
            "The render worker's own rollout switch (#8584): the store is built at start,"
            " from it, and the worker reads no stored setting before that."
        ),
        "storefront_public_url": (
            "The storefront edge's origin (#4960), set on its Deployment beside the edge's own"
            " copy; a stored value could point customers' pay links anywhere."
        ),
        "payments_fake_provider": (
            "Whether the fake payment provider is offered. A dev and test aid: a stored value"
            " would let a form switch it on in prod."
        ),
        "revision": "A build stamp that /healthz reports, not a setting.",
        "version": "A build stamp that /healthz reports, not a setting.",
    }
)

#: The env-seeded fields, in declaration order.
ENV_SEEDED: Final = tuple(name for name in Settings.model_fields if name not in BOOTSTRAP_FIELDS)

#: Env-seeded fields that are credentials: written, never read back (only "set").
SECRET_FIELDS: Final = frozenset(
    {
        "bambuddy_api_key",
        "bambuddy_render_api_key",
        "google_fonts_api_key",
        "store_s3_secret_access_key",
        "git_remote_token",
        "storefront_turnstile_secret",
    }
)

Applies = Literal["live", "restart", "next order"]

#: When a changed value takes effect in a running process (#322). ``live`` is at once,
#: on every replica (``api/runtime.py`` applies it on ``settings.changed``); ``restart``
#: is at the next start, and until then ``GET /settings`` lists the field in
#: ``restart_required``; ``next order`` is read from the store by each order's create
#: (#4249), so no process state carries it. A new env-seeded field must say which it is.
APPLIES: Final[Mapping[str, Applies]] = MappingProxyType(
    {
        # Read from the store on every use.
        "bambuddy_url": "live",
        "bambuddy_api_key": "live",
        "bambuddy_web_urls": "live",
        "public_url": "live",
        # Read from the store by every GET /settings.
        "temporal_ui_url": "live",
        "grafana_url": "live",
        "trace_url_template": "live",
        "hms_search_url_template": "live",
        "default_plate": "live",
        # The upload gate asks for the value in effect on every request.
        "media_upload_max_bytes": "live",
        # Read by the print page when it opens.
        "media_uploads_at_once": "live",
        # Read from the settings in effect by every read of a library 3MF (#2087).
        "read_max_objects": "live",
        "read_max_visits": "live",
        "read_max_triangles": "live",
        "read_max_paint_digits": "live",
        "read_max_paint_code_digits": "live",
        # Read from the queue's config by each job, poll or admission check.
        "render_timeout": "live",
        # Read from the config by every pipeline submit (spec 2026-09-27 §5.2).
        "template_activity_max_timeout": "live",
        "job_ttl": "live",
        "solid_concurrency": "live",
        "render_queue_max": "live",
        "render_queue_depth_slo": "live",
        "render_latency_slo": "live",
        # Restart: the Temporal SDK fixes a worker's activity slots when the worker is
        # built, and the thumbnail pool is sized with it.
        "render_concurrency": "restart",
        # `api/deps.py` `Permits`, resized on every replica (#9626).
        "check_concurrency": "live",
        "lsp_sessions": "live",
        "realtime_sockets": "live",
        # The scheduler starts or stops, and its Schedule is set up again (#9626).
        "preview_renders": "live",
        # Each change sets the library queue's Schedules up again (`AppState.reschedule`).
        "asset_sweep_interval": "live",
        "spool_overlay_refresh_seconds": "live",
        # Read from the store by each spool read, and by each pull of the Schedule.
        "filament_sync": "live",
        "filament_low_stock_pct": "live",
        "filament_default_cost_per_kg": "live",
        "price_book_spool_cost": "live",
        "price_book_auto_update": "live",
        "filament_weighing_drift_notice_g": "live",
        "filament_weighing_finished_left_g": "live",
        "filament_drying_temp_c": "live",
        "filament_drying_hours": "live",
        "filament_label_base_url": "live",
        "filament_burn_window_days": "live",
        "filament_lead_time_days": "live",
        "filament_safety_margin_days": "live",
        "filament_tag_format": "live",
        # Attributes of the stores that read them on every use.
        "library_max_bytes": "live",
        "asset_max_total_bytes": "live",
        "asset_max_count": "live",
        "asset_sweep_grace": "live",
        "duplicate_staging_max_age": "live",
        "event_log_retention_seconds": "live",
        "event_log_retention_rows": "live",
        "event_log_retention_kinds": "live",
        # Read by every flow run's start.
        "flow_approval_timeout_seconds": "live",
        # A key change swaps the client and refetches the catalogue.
        "google_fonts_api_key": "live",
        "fonts_catalogue_ttl": "live",
        # Read from the running settings by every push (#4974).
        "git_remote_url": "live",
        "git_remote_username": "live",
        "git_remote_token": "live",
        "log_level": "live",
        # Restart: each process opens one store and one print library at start (spec
        # 2026-09-27 §6.2, §9). Switching under running work would split its reads and
        # writes between two of them; `/store/migrate` copies, then flips and restarts.
        "store_backend": "restart",
        "library_backend": "restart",
        # Copied by each order at create (orders spec §3.2); never an existing order's.
        "orders_currency": "next order",
        # Read from the store by each quote and each rough estimate (orders spec §5.1).
        "pricing_machine_rate_per_hour": "live",
        "pricing_setup_fee": "live",
        "pricing_labour_per_item": "live",
        "pricing_markup_percent": "live",
        "pricing_rounding": "live",
        "rough_estimate_factor": "live",
        # Read from the store by each storefront request (#5282).
        "storefront_renders_per_minute": "live",
        "storefront_renders_per_day": "live",
        "storefront_render_concurrency": "live",
        "storefront_slices_concurrent": "live",
        "storefront_draft_ttl_days": "live",
        "storefront_requests_enabled": "live",
        "storefront_materials": "live",
        # Read from the store by each prepare of a listing's colours (#6237).
        "storefront_prepare_cap": "live",
        # Read from the store by each start of a profile fetch (#6625).
        "profile_fetch_nozzles": "live",
        # Read from the store by each send of the storefront's mail (#5283).
        "storefront_mail_host": "live",
        "storefront_mail_port": "live",
        "storefront_mail_user": "live",
        "storefront_mail_sender": "live",
        "storefront_mail_tls": "live",
        "storefront_turnstile_site_key": "live",
        "storefront_turnstile_secret": "live",
        # Read by each time entry and each costs read (#5326).
        "pricing_labour_rate_per_hour": "live",
        "pricing_usd_rate": "live",
        "orders_thin_margin_percent": "live",
        # Read from the store by each settings re-quote's accept (#9090).
        "order_requote_price": "live",
        # Read from the store by each recompute of an order's auto tax (#5281).
        "orders_tax_percent": "live",
        "orders_tax_shipping": "live",
        # Read from the store by each recorded, changed or declined purchase (#6133).
        "orders_purchase_fee_flat_minor": "live",
        "orders_purchase_fee_percent": "live",
        # Read from the store by each unfulfil.
        "orders_allow_unfulfil": "live",
        # Read from the store by each print run's plan; a run keeps what it read.
        "lan_require_plate_clear": "live",
        "lan_queue_when_busy": "live",
        # Read by core at each playlist and video (#7329).
        "camera_print_lead_seconds": "live",
        "camera_print_tail_seconds": "live",
        # Read by core at each timelapse make (#7331).
        "camera_timelapse_fps": "live",
        # Read by core each time a timelapse asks for its turn (#11607).
        "camera_timelapses_at_once": "live",
        # Read by core's conditions pass for each ended recording (#9261).
        "print_conditions_lead_seconds": "live",
        # Read by core's footage sweep at each pass (#7333).
        "camera_footage_retention_seconds": "live",
        "camera_print_video_retention_seconds": "live",
        # Read from the store by every slice's start.
        "slicer_backend": "live",
        # The store settings, re-read by every process on each change it reads
        # (`StoreSettingsSource.on_change`, #9626): the API at once, a render worker
        # within the source's TTL. A new S3 client opens for the next request.
        "bambuddy_render_api_key": "live",
        "store_s3_endpoint": "live",
        "store_s3_region": "live",
        "store_s3_access_key_id": "live",
        "store_s3_secret_access_key": "live",
        "store_s3_path_style": "live",
        # Restart: the bucket and the prefix name where every indexed object is, so a
        # change is a move of the store (`S3ContentBackend.rekey` refuses it).
        "store_s3_bucket": "restart",
        "store_s3_prefix": "restart",
        # The API's store at once (`api/runtime.py`), a render worker's on its next read
        # (`store/factory.py` `apply_saved_caps`); Go core reads them on every request.
        "store_max_total_bytes": "live",
        "store_max_count": "live",
        "worker_cache_max_bytes": "live",
    }
)


#: The most a price-book rate may be: a sum of money or a factor past this is a typo.
MAX_DECIMAL_RATE = Decimal(10) ** 9


def decimal_string(value: str, label: str, *, positive: bool = False) -> str:
    """``value`` as a decimal string (orders spec §3.6: rates are parsed with ``Decimal``,
    never as floats), stripped: finite, at least 0 (above 0 with ``positive``) and below
    :data:`MAX_DECIMAL_RATE`, else ``ValueError`` naming ``label``."""
    text = value.strip()
    try:
        number = Decimal(text)
    except InvalidOperation:
        raise ValueError(f"{label}: {value!r} is not a decimal number") from None
    if not number.is_finite():
        raise ValueError(f"{label}: {value!r} is not a decimal number")
    if positive and number <= 0:
        raise ValueError(f"{label} must be more than 0")
    if number < 0:
        raise ValueError(f"{label} must be at least 0")
    if number >= MAX_DECIMAL_RATE:
        raise ValueError(f"{label} must be less than {MAX_DECIMAL_RATE}")
    return text


#: The most materials a listing or the shop's default may name (#6258).
MAX_MATERIALS: Final = 16
#: The longest material name: longer than any price book's (``PETG-CF``, ``PLA Basic``).
MAX_MATERIAL_LENGTH: Final = 64


def unique_materials(values: list[str], label: str) -> list[str]:
    """``values`` stripped, with blanks and repeats (casefolded) dropped, the first
    spelling kept, in order (#6258). ``ValueError`` naming ``label`` past `MAX_MATERIALS`
    or for a name past `MAX_MATERIAL_LENGTH`."""
    kept: dict[str, str] = {}
    for value in values:
        text = value.strip()
        if len(text) > MAX_MATERIAL_LENGTH:
            raise ValueError(f"{label}: a material is at most {MAX_MATERIAL_LENGTH} characters")
        if text:
            kept.setdefault(text.casefold(), text)
    if len(kept) > MAX_MATERIALS:
        raise ValueError(f"{label}: at most {MAX_MATERIALS} materials")
    return list(kept.values())


def split_urls(value: str | None) -> list[str]:
    """A comma-separated URL list, blanks dropped, each without its trailing slash."""
    return [url.strip().rstrip("/") for url in (value or "").split(",") if url.strip()]


def env_var(name: str) -> str:
    """The environment variable that seeds ``name``."""
    return f"SCADBUDDY_{name.upper()}"


def check_value(name: str, value: Any) -> Any:
    """``value`` for the env-seeded field ``name``, coerced, or ``ValueError`` naming it.

    The bounds are the ones a deployment's ``SCADBUDDY_<FIELD>`` meets: the field's own
    type and validators on :class:`Settings`, then :class:`Config`'s checks. Every other
    field is left at its default for the check, so a failure is this field's.
    """
    probe = Settings.model_construct()
    try:
        Settings.__pydantic_validator__.validate_assignment(probe, name, value)
    except ValidationError as error:
        message = error.errors()[0]["msg"].removeprefix("Value error, ")
        if not message.startswith(env_var(name)):
            message = f"{env_var(name)}: {message}"
        raise ValueError(message) from None
    probe.to_config()
    return getattr(probe, name)


def _first_directory(*candidates: Path) -> Path | None:
    return next((candidate for candidate in candidates if candidate.is_dir()), None)
