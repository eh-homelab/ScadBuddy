# ruff: noqa: RUF001 -- the UI's own typographic apostrophes, which its tests match.
"""The name and help of every setting (#887): the one place they are written. ``GET
/settings`` answers them as ``docs`` (and the OpenAPI spec carries them as its default),
and the Settings page reads its labels and help from there.

Each entry is a field of :class:`scadbuddy.core.settings.Settings` (env-seeded or
bootstrap) or of :class:`scadbuddy.library.settings_store.SettingsPatch` (stored only).
``tests/test_setting_docs.py`` fails when a setting has no entry, an entry names no
setting, or a title or description is empty. The UI shows the title as the field's
label and the description under it, so a title must read well beside its control, and a
description says what the setting does, what happens when it is unset, and any security
note, in one to three short sentences.
"""

from __future__ import annotations

from collections.abc import Mapping
from types import MappingProxyType
from typing import Final, NamedTuple


class SettingDoc(NamedTuple):
    title: str
    description: str


_DECIMAL = "A decimal amount in the shop's currency, such as 1.50; 0 adds no line."
_TEMPORAL_QUEUE = (
    "The Temporal task queue {what} run on. The API and the worker that serves it must name"
    " the same queue."
)
_IMAGE_LAYOUT = "Unset, the image's own folder is used, or the repository's in a dev run."

SETTING_DOCS: Final[Mapping[str, SettingDoc]] = MappingProxyType(
    {
        # -- Connection --------------------------------------------------------------
        "bambuddy_url": SettingDoc(
            "Bambuddy URL",
            "Where ScadBuddy's server reaches Bambuddy. Every Bambuddy call is made from the"
            " server; the browser never calls Bambuddy. Unset, nothing can be sent or"
            " printed through Bambuddy.",
        ),
        "bambuddy_web_urls": SettingDoc(
            "Bambuddy web URLs",
            "Where browsers reach Bambuddy, when the URL above is one only ScadBuddy's server"
            " can. Comma-separated: links use the first, or whichever of them ScadBuddy is"
            " opened inside.",
        ),
        "bambuddy_api_key": SettingDoc(
            "API key",
            "Needs Read Status, Manage Library and Manage Queue; Manage Projects for"
            " projects, Manage Archives for print photos and Manage Inventory for the"
            " filament sync's writes.",
        ),
        "bambuddy_render_api_key": SettingDoc(
            "Render worker API key",
            "A second key with Manage Library only, which a store migration from the"
            " Bambuddy store reads Bambuddy's library with. Unset, it uses the full key."
            " Render workers get neither key.",
        ),
        "public_url": SettingDoc(
            "ScadBuddy’s own URL",
            "What Bambuddy links to. ScadBuddy cannot infer it — it sits behind a proxy.",
        ),
        # -- Printing ----------------------------------------------------------------
        "default_printer": SettingDoc(
            "Printer",
            "The printer a print goes to when it names none. None set: a print must name its"
            " printer.",
        ),
        "printer_id": SettingDoc(
            "Default printer, by Bambuddy id",
            "An older client's way to set the default printer. A save keeps the registry"
            " printer that links this Bambuddy printer as the default printer.",
        ),
        "print_run_retention_seconds": SettingDoc(
            "Keep finished print runs for (days)",
            "Empty keeps every run, the start of print history. A number deletes runs that"
            " finished longer ago.",
        ),
        "operation_retention_seconds": SettingDoc(
            "Keep finished Bambuddy operations for (days)",
            "Sends, project filing and the like. Empty keeps every record; a number"
            " deletes those that finished longer ago. Keep it at least as long as Temporal's"
            " namespace retention, or a retried request whose record is gone is told it may"
            " have been done instead of its outcome.",
        ),
        "lan_require_plate_clear": SettingDoc(
            "Wait for a cleared plate between prints over the LAN",
            "On, a run of several plates or copies sent over the LAN waits after each print"
            " until someone says the plate is clear, on the Printers page, in the print dialog"
            " or through the assistant. Off, the next print starts once the printer has"
            " finished, as Bambuddy's queue does by default. A run keeps the setting it"
            ' started with. With it and "Queue when the printer is busy" both on, a printer'
            " that holds a finished or failed print counts as busy for a print sent over the"
            " LAN too, which then waits until someone says the plate is clear.",
        ),
        "lan_queue_when_busy": SettingDoc(
            "Queue when the printer is busy",
            "On, a print sent over the LAN first reads the printer. When it is printing, or"
            " holds a print whose plate must be cleared, nothing is sent: the print waits in"
            " ScadBuddy's queue (History) and starts once the printer has finished and"
            " someone says the plate is clear. Off, the print is sent at once, and a busy"
            " printer refuses it. A run keeps the setting it started with. A print that"
            " waited for its spools to be loaded reads the printer again before it starts,"
            " whatever this says, so it never replaces a print started meanwhile.",
        ),
        "camera_print_lead_seconds": SettingDoc(
            "Print video starts before the print, seconds",
            "A print recording's video begins this many seconds before the printer started"
            " the job, so the plate before the print is in it. Footage this close to a kept"
            " recording is kept with it. 0 to 3600.",
        ),
        "camera_print_tail_seconds": SettingDoc(
            "Print video ends after the print, seconds",
            "A print recording's video ends this many seconds after the job ended, so the"
            " finished part is in it. Footage this close to a kept recording is kept with it."
            " 0 to 3600.",
        ),
        "camera_timelapse_fps": SettingDoc(
            "Print timelapse frames per second",
            "A print timelapse has one frame per layer, shown at this rate. 1 to 120.",
        ),
        "camera_timelapses_at_once": SettingDoc(
            "Most print timelapses made at once",
            "Making a timelapse encodes video; a print's MP4 is copied. The timelapses past"
            " this number wait"
            " for their turn. Each camera recorder makes one at a time, so a number above"
            " the count of recorders adds nothing. A lower number applies to the next"
            " timelapse; the ones being made finish. 1 to 16.",
        ),
        "print_conditions_lead_seconds": SettingDoc(
            "Print conditions start before the print, seconds",
            "A print's conditions (each AMS unit's humidity and temperature) are kept from"
            " this many seconds before the print started to its end, once it ended. A change"
            " applies to every print whose conditions are not kept yet. 0 to 604800 (7 days).",
        ),
        "camera_footage_retention_seconds": SettingDoc(
            "Keep camera footage that no print uses for, seconds",
            "Each recorded camera adds about 21.5 GB a day to the camera bucket (a Bambu"
            " H2C, measured 2026-12-14), so about 150 GB at 7 days. Footage older than this"
            " that no kept print recording uses is deleted every hour. Empty keeps all"
            " footage. At least 86400 (a day).",
        ),
        "camera_print_video_retention_seconds": SettingDoc(
            "Keep print videos for, seconds",
            "Empty keeps a print's video for as long as its print recording exists. A number"
            " releases a print's footage that long after the print ended: it is then unused"
            " footage, deleted by the setting above, and the recording's timelapse goes with"
            " it (an order attempt's copy stays). At least 86400 (a day).",
        ),
        # -- Print watcher -------------------------------------------------------------
        "print_auto_import": SettingDoc(
            "Watcher",
            "Every 5 minutes, it reads the archives Bambuddy made since it was switched on."
            " It links a print to a model only when it is sure; every other print goes to"
            " Unsorted imports on History. Only a person can switch it.",
        ),
        "print_auto_import_sources": SettingDoc(
            "Take a print's 3MF from",
            "The watcher tries these in this order and takes the first that has the file."
            " With none, every print goes to Unsorted imports.",
        ),
        "print_auto_import_skip_printers": SettingDoc(
            "Leave these printers alone",
            "The watcher takes no print from a printer checked here.",
        ),
        "print_auto_import_skip_lan_printers": SettingDoc(
            "Leave these LAN-only printers alone",
            "A printer with no Bambuddy link has no archive. The watcher records its prints"
            " itself, and keeps the printer's file in ScadBuddy's own library. It records no"
            " print from a printer checked here.",
        ),
        "flow_answerers": SettingDoc(
            "Who else may answer a flow's question",
            "A person always may. By default, nobody else may. Add `starter` for the session"
            " that started the run, `sessions` for any session that a person owns, or"
            " `token:<id>` for one MCP token and its sessions. Only a person can change this.",
        ),
        "device_task_answers": SettingDoc(
            "Paired phones may answer flow questions",
            "A paired phone reads and answers the flow questions its owner may answer, from"
            " notifications and its own screens. Each phone can also be turned off on the"
            " Devices page.",
        ),
        "device_away_url": SettingDoc(
            "Address for phones away from home",
            "The address a paired phone tries when the address it was paired on does not"
            " answer, such as https://scadbuddy.example.com. Use the host you reach from"
            " outside your network. Phones paired before a change keep the address they were"
            " given. Only a person can change this.",
        ),
        # -- Projects & files ----------------------------------------------------------
        "library_folder_id": SettingDoc(
            "Inbox folder, for sends without a project",
            "Where a 3MF goes when it is sent without a project. A send to a project uses the"
            " project's own folder.",
        ),
        "last_project_id": SettingDoc(
            "Default project",
            "Where a print, Arrange or Generate is filed when what it holds is not all in one"
            " project already (then it opens on that project). A model opens on the project"
            " it was last filed in. None set: no project.",
        ),
        "destination_sort": SettingDoc(
            "Sort projects and folders by",
            "How the project and folder picker opens. It can be re-sorted there.",
        ),
        "spool_picker": SettingDoc(
            "Spool picker",
            "The look of the spool picker (a list, tiles or a palette) and the way a spool"
            " last got into it (pick or scan). The picker saves them when you switch,"
            " and opens the same way next time. Turn Remember off in the picker to stop"
            " saving. Forget all removes the row: the picker then opens as a list and"
            " Remember is on.",
        ),
        "store_backend": SettingDoc(
            "Blob store",
            "Where rendered pieces and other files are kept. This server's volume works with"
            " renders in the API only; an S3 store works with any number of render workers."
            " The Bambuddy library cannot be chosen: saved outputs are kept only in the blob"
            " store, and it holds none. Takes effect when ScadBuddy and its render workers"
            " restart.",
        ),
        "library_backend": SettingDoc(
            "Print library",
            "Where print files are kept. Takes effect when the ScadBuddy API restarts; its"
            " workers need no restart. Switching moves no files: ScadBuddy’s own library"
            " starts empty, and Bambuddy’s files stay in Bambuddy.",
        ),
        "slicer_backend": SettingDoc(
            "Slicer",
            "Who slices the print dialog’s plates and the prints it queues. Takes effect at"
            " once. ScadBuddy’s slicer runs the Bambu Studio CLI in the scadbuddy-slicer"
            " worker; Bambuddy still queues and prints.",
        ),
        "store_s3_endpoint": SettingDoc(
            "Endpoint",
            "The S3 service’s URL, e.g. https://s3.us-east-1.amazonaws.com or a MinIO or"
            " Garage address.",
        ),
        "store_s3_region": SettingDoc(
            "Region",
            "The region requests are signed for; most self-hosted services take any.",
        ),
        "store_s3_bucket": SettingDoc(
            "Bucket",
            "An existing bucket. ScadBuddy does not create it. Takes effect when ScadBuddy and"
            " its render workers restart.",
        ),
        "store_s3_prefix": SettingDoc(
            "Prefix",
            "Every object goes under this key prefix in the bucket. Takes effect when"
            " ScadBuddy and its render workers restart.",
        ),
        "store_s3_access_key_id": SettingDoc(
            "Access key id",
            "The S3 access key's id. The S3 store needs it, with the secret below.",
        ),
        "store_s3_secret_access_key": SettingDoc(
            "Secret access key",
            "Sealed at rest, and never shown again once saved.",
        ),
        "store_s3_path_style": SettingDoc(
            "Path-style addressing",
            "The bucket in the path rather than the hostname. Most self-hosted services need"
            " it on.",
        ),
        "store_max_total_bytes": SettingDoc(
            "Blob store, total size",
            "A new file past this total is refused, unless the store already holds it. 0 is"
            " no limit.",
        ),
        "store_max_count": SettingDoc(
            "Blob store, file count",
            "A new file past this count is refused, unless the store already holds it. 0 is"
            " no limit.",
        ),
        "worker_cache_max_bytes": SettingDoc(
            "Render worker cache size",
            "How much of the pieces a worker fetched or rendered it keeps on its own disk."
            " The least recently used go first.",
        ),
        "read_max_triangles": SettingDoc(
            "Read at most this many triangles from a library file",
            "For Arrange, and a library file’s preview and print checks. 0 (the default) is"
            " no limit: any file is read, however large, so a huge one can use all of the"
            " server’s memory. Any other number refuses a file that expands to more, saying"
            " so. Every copy an object’s components place counts; one request may ask for"
            " its own.",
        ),
        "read_max_objects": SettingDoc(
            "Distinct objects read from a library file",
            "At most 2,000.",
        ),
        "read_max_visits": SettingDoc(
            "Objects visited reading a library file",
            "Components included: a small file whose components name one object many times"
            " expands to many visits. At most 200,000.",
        ),
        "read_max_paint_digits": SettingDoc(
            "Painting read from a library file (digits)",
            "Bambu Studio colour painting, counted once for every copy of a painted object."
            " At most 50,000,000.",
        ),
        "read_max_paint_code_digits": SettingDoc(
            "Painting of one triangle read from a library file (digits)",
            "Bambu Studio writes a longer code for a triangle painted more finely. A file with"
            " a longer one is refused, saying so. At most 1,000,000.",
        ),
        # -- Uploads -------------------------------------------------------------------
        "media_upload_max_bytes": SettingDoc(
            "Largest media upload",
            "For template videos and print photos. The ingress in front of ScadBuddy has its"
            " own body limit; a value above it fails there instead.",
        ),
        "media_uploads_at_once": SettingDoc(
            "Print photos and videos sent at once",
            "How many of a print's photos and videos the print page uploads together; the"
            " rest wait in order. Each upload runs on the Temporal workers. 1 to 16. A change"
            " applies to a print page opened after it.",
        ),
        "asset_max_total_bytes": SettingDoc(
            "File parameter uploads, total size",
            "The SVGs and PNGs attached to file parameters. 0 is no limit.",
        ),
        "asset_max_count": SettingDoc(
            "File parameter uploads, count",
            "How many SVGs and PNGs attached to file parameters are kept. 0 is no limit.",
        ),
        "asset_sweep_grace": SettingDoc(
            "Keep an unused upload for",
            "An upload no output, preset or render uses is removed after this long. At least"
            " an hour.",
        ),
        "asset_sweep_interval": SettingDoc(
            "Sweep unused uploads every",
            "How often the unused uploads are removed. 0 turns the sweep off.",
        ),
        "asset_fetch_domains": SettingDoc(
            "Fetch assets from",
            "The domains an SVG, PNG, STL, 3MF or OBJ may be fetched from by URL (the"
            " assistant's fetch_asset), a domain a line; each takes its subdomains, and every"
            ' redirect must stay on the list. Empty restores the defaults; "none" allows'
            " none.",
        ),
        "library_max_bytes": SettingDoc(
            "Largest OpenSCAD library checkout",
            "A library clone that grows past this size is stopped and refused. Every checkout"
            " shares the data volume.",
        ),
        # -- Rendering -----------------------------------------------------------------
        "render_timeout": SettingDoc(
            "Render timeout",
            "How long one openscad run may take before it is stopped.",
        ),
        "template_activity_max_timeout": SettingDoc(
            "Template activity limit",
            "The longest a template pipeline's own activity may run; a whole pipeline gets"
            " four times this.",
        ),
        "job_ttl": SettingDoc(
            "Keep finished renders for",
            "0 keeps them forever: the store then keeps every render’s files.",
        ),
        "render_concurrency": SettingDoc(
            "Renders at once",
            "How many render jobs each process runs at the same time. Each job runs one or"
            " more openscad processes. The others wait in the queue.",
        ),
        "solid_concurrency": SettingDoc(
            "Colours rendered at once, per job",
            "0 works it out from the CPUs of the container that renders: the render worker's"
            " when it runs on its own, else the API's.",
        ),
        "check_concurrency": SettingDoc(
            "Editor checks at once",
            "How many editor parse checks run at the same time. They do not go through the"
            " render queue, so they have their own limit.",
        ),
        "lsp_sessions": SettingDoc(
            "Editor language servers",
            "One per open editor. Past it, an editor goes without completion and hover.",
        ),
        "render_queue_max": SettingDoc(
            "Refuse renders past this many waiting",
            "0 accepts every render.",
        ),
        "preview_renders": SettingDoc(
            "Render a preview for models with no thumbnail",
            "On, a model with no thumbnail and no output is rendered at its default"
            " parameters in the background, and that render is its thumbnail.",
        ),
        "render_queue_depth_slo": SettingDoc(
            "Queue depth objective",
            "Exported for alerts; nothing is refused on reaching it.",
        ),
        "render_latency_slo": SettingDoc(
            "Render latency objective",
            "Exported for alerts; nothing is refused on reaching it.",
        ),
        "duplicate_staging_max_age": SettingDoc(
            "Treat an unfinished duplicate as abandoned after",
            "A model copy still unfinished after this long is taken as a crashed copy, and a"
            " sweep removes it. Shorter, a sweep could remove another replica's copy in"
            " flight.",
        ),
        "flow_approval_timeout_seconds": SettingDoc(
            "Deny a flow step waiting for approval after",
            "0 is never. A flow, or one of its runs, can set its own.",
        ),
        "orders_builtin_flow": SettingDoc(
            "Register the built-in order-fulfilment flow",
            "On, the API registers the built-in order-fulfilment flow at start when it has no"
            " version, or updates an unedited older built-in version.",
        ),
        "invoice_import_flow": SettingDoc(
            "Register the built-in invoice-import flow",
            "On, the API registers the built-in invoice-import flow at start when it has no"
            " version, or updates an unedited older built-in version.",
        ),
        "invoice_backfill_flow": SettingDoc(
            "Register the built-in invoice-backfill flow",
            "On, the API registers the built-in invoice-backfill flow at start when it has no"
            " version, or updates an unedited older built-in version.",
        ),
        "plate_clear_flow": SettingDoc(
            "Register the built-in plate-clear flow",
            "On, the API registers the built-in plate-clear flow at start when it has no"
            " version, or updates an unedited older built-in version.",
        ),
        "camera_builtin_flows": SettingDoc(
            "Register the built-in camera flows",
            "On, the API registers the built-in print-video and print-timelapse flows and"
            " their triggers at start when they have no version, or updates an unedited older"
            " built-in version.",
        ),
        "storefront_warm_prices": SettingDoc(
            "Warm storefront prices",
            "On, publish slices the price of a listing's default choices (a design's are"
            " rendered first), and Prepare colours slices each prepared variant's, before a"
            " visitor asks.",
        ),
        # -- Fonts ---------------------------------------------------------------------
        "google_fonts_api_key": SettingDoc(
            "Google Fonts API key",
            "Optional. Without one the catalogue comes from fonts.google.com. A new key"
            " refetches the catalogue.",
        ),
        "fonts_catalogue_ttl": SettingDoc(
            "Refresh the font catalogue after",
            "How long the Google Fonts catalogue is kept before it is fetched again.",
        ),
        # -- Git remote ----------------------------------------------------------------
        "git_remote_url": SettingDoc(
            "Remote URL",
            "An http(s) git URL with no credentials in it. Models go to its `models` branch,"
            " flows to `flows`. Empty pushes nothing.",
        ),
        "git_remote_username": SettingDoc(
            "Username",
            "Who the token belongs to. Empty sends `git`, which GitHub and Gitea take with a"
            " token.",
        ),
        "git_remote_token": SettingDoc(
            "Token",
            "A token (or password) with write access to the remote, stored sealed under"
            " SCADBUDDY_SECRET_KEY_FILE and never shown again.",
        ),
        # -- Preview -------------------------------------------------------------------
        "display_unit": SettingDoc(
            "Show dimensions in",
            "For every model: the bounding box, plate sizes and fit warnings. Models,"
            " parameters and the files sent to Bambuddy stay in millimetres.",
        ),
        "default_plate": SettingDoc(
            "Default plate",
            "The plate the customizer draws and checks the model against until a printer is"
            " chosen in the print picker.",
        ),
        # -- Administration ------------------------------------------------------------
        "activity_follow": SettingDoc(
            "Notify me about activity from",
            "Principals whose finished activity rings the bell and shows a toast,"
            ' comma-separated, as stored: "browser" is this browser; others look like'
            ' "token:…" or an agent session\'s id. Empty is the default, "browser"; "none"'
            " follows nobody.",
        ),
        "activity_ttl_seconds": SettingDoc(
            "Keep activity for (seconds)",
            "86400 (a day) to 315360000 (ten years). Empty is the default, 30 days.",
        ),
        "activity_repair_window_seconds": SettingDoc(
            "Repair activity rows from the last (seconds)",
            "How far back the activity sweep looks for rows it missed. 600 to 604800. Empty"
            " is the default, one day.",
        ),
        "service_credential_retention_days": SettingDoc(
            "Keep ended service credentials for (days)",
            "How long Service credentials keeps a credential after it expired or was revoked."
            " 1 to 3650 days, or 0 to keep every one. Empty is the default: a day for the"
            " 15-minute credentials the services exchange, 30 days for the agent's.",
        ),
        "fleet_session_files_upload": SettingDoc(
            "Upload fleet session files",
            "On, each machine's fleet service uploads its Claude Code sessions' transcripts"
            " and files to the blob store. They are stored in plain text and may hold secrets"
            " from tool output. Off, the API refuses every upload at once. The fleet service"
            " sees that this was turned on within about a minute.",
        ),
        "fleet_uploads_max_age_days": SettingDoc(
            "Keep fleet session uploads for (days)",
            "An ended session whose last upload is older than this is deleted whole: its"
            " transcripts and its files. 1 to 3650 days. Empty, the default, and 0 keep them"
            " at any age. A session a machine runs now is never deleted. While this or the"
            " size limit is on, the fleet service does not upload a deleted session again"
            " after it ended, unless a person refreshes or archives it.",
        ),
        "fleet_uploads_max_total_bytes": SettingDoc(
            "Most bytes for fleet session uploads",
            "When the fleet's transcripts and files take more than this, the oldest ended"
            " sessions are deleted whole until they fit. Empty, the default, and 0 are no"
            " limit. The sweep runs every 30 minutes.",
        ),
        "fleet_capture_logins": SettingDoc(
            "Capture machines' Claude logins",
            "On, a machine's fleet service adds a Claude login it finds in a config dir, and"
            " that is not in the fleet's logins yet, as a fleet login. It is named from the"
            " account and the machine, and only that machine uses it. Off, the API refuses"
            " every capture at once. Delete a captured login as any fleet login. The fleet"
            " service reads this when it starts, and again when a person asks a machine to"
            " check its logins on the Fleet page.",
        ),
        "fleet_forget_any_machine": SettingDoc(
            "Let anyone forget any fleet machine",
            "On, every person signed in may forget any fleet machine, so that its fleet service"
            " registers it again with a new token. Off, a person forgets only a machine their"
            " own token registered. A machine whose token was deleted has no person, so only"
            " this lets anyone forget it.",
        ),
        "fleet_rescan_any_machine": SettingDoc(
            "Let anyone rescan any fleet machine's logins",
            "On, every person signed in may ask any fleet machine's service to check its Claude"
            " logins again, with no restart. Off, a person asks only a machine their own token"
            " registered. A machine whose token was deleted has no person, so only this lets"
            " anyone ask it.",
        ),
        "fleet_login_any_machine": SettingDoc(
            "Let anyone choose any fleet machine's login",
            "On, every person signed in may choose which Claude login any fleet machine uses,"
            " and lock the machine to it so that no rotation moves it. Off, a person does so"
            " only for a machine their own token registered. A machine whose token was deleted"
            " has no person, so only this lets anyone change it.",
        ),
        "front_door_identity": SettingDoc(
            "Trust the front door's signed identity",
            "On, a browser with no ScadBuddy session counts as a person signed in when the"
            " identity proxy in front of ScadBuddy (Pomerium) signed it in: its"
            " X-Pomerium-Jwt-Assertion header must carry a valid signature from the JWKS URL"
            " below, this issuer and audience, and an email listed below. A header that does"
            " not verify is ignored and logged. A ScadBuddy session or token always wins. Off by"
            " default. Pomerium sends the header only when its route sets"
            " pass_identity_headers. Only a person signed in with a ScadBuddy login or"
            " break-glass session changes these settings; on a deployment with no login, use a"
            " break-glass session.",
        ),
        "front_door_issuer": SettingDoc(
            "Front door issuer",
            "The JWT's iss claim. Pomerium writes the route's host by default, such as"
            " scadbuddy.sso.example.com.",
        ),
        "front_door_audience": SettingDoc(
            "Front door audience",
            "The JWT's aud claim: the host the browser opened through the proxy, such as"
            " scadbuddy.sso.example.com. A JWT made for another app is refused.",
        ),
        "front_door_jwks_url": SettingDoc(
            "Front door JWKS URL",
            "Where the proxy publishes its signing keys, https only, such as"
            " https://authenticate.sso.example.com/.well-known/pomerium/jwks.json.",
        ),
        "front_door_people": SettingDoc(
            "Who the front door signs in",
            "One person a line: an email, or email=principal to act as an existing"
            " ScadBuddy person (the owner of their fleet tokens, for example). With no"
            " principal, the person is user:<issuer>#<email>. Any other email stays signed out.",
        ),
        "person_routes_also_allow": SettingDoc(
            "Who else may do what a signed-in person does",
            "These fleet actions take a person signed in themselves: adding a fleet login,"
            " forgetting or rescanning a fleet machine, archiving a fleet session, transcript"
            " grants, and starting or typing into a fleet machine's tmux sessions, which runs"
            " code on that machine. Check `delegated` to let the browser the assistant drives for"
            " a person do them too. It also lets the assistant list the fleet's machines and"
            " sessions, and ask for what the Fleet page does; only a direct MCP client lists its"
            " shells or gets a shell or a command. Each runs only once a person approves it, and"
            " acts as that person."
            " Check `write_token` to let a person's write access token do"
            " them. Each acts as its person, and the fleet's audit rows name which one acted."
            " Check `anonymous` to let a browser that is not signed in do them, and also read"
            " the fleet's session transcripts and files and use the Fleet page, as you: the"
            " person who saves it. Anyone who reaches ScadBuddy past the front door then gets"
            " your fleet powers."
            " Off by default. A service never passes. Every other action"
            " for a person only (the login configuration, sessions, access tokens, service"
            " credentials, payments, the bank link) still takes a person signed in themselves."
            " Only a person signed in themselves changes this: never a token, the assistant,"
            " a delegated session or a browser that is not signed in.",
        ),
        "person_routes_anonymous_as": SettingDoc(
            "Anonymous callers act as",
            "The person a browser that is not signed in acts as while `anonymous` is checked"
            " above. It is not typed: it is the person signed in who checked `anonymous` and"
            " saved, and unchecking it clears it. The fleet's machines, transcripts and audit"
            " rows are that person's, and each audit row says an anonymous caller acted."
            " Anyone who reaches ScadBuddy past the front door gets this person's fleet powers:"
            " adding fleet logins, forgetting and rescanning their machines, archiving"
            " sessions, transcript grants, starting and typing into tmux sessions on their"
            " machines (which runs code there), and reading their sessions' transcripts and"
            " files."
            " Every other action for a person only still takes a person signed in themselves.",
        ),
        "fleet_remote_control_after_rotation": SettingDoc(
            "Type /remote-control after a login rotation",
            "On, after a fleet machine's service moves a Claude config directory to another login,"
            " it types /remote-control into each live session of that directory that runs in tmux,"
            " so its Remote Control link starts again. A session not in tmux gets no keystrokes."
            " The Fleet page shows the result on the rotation. The service reads this when it"
            " starts and when a person asks the machine to check its logins.",
        ),
        "fleet_tmux_spawn": SettingDoc(
            "Let people start fleet tmux sessions",
            "On, a person may ask a fleet machine on the Fleet page to start Claude Code in a new"
            " tmux session, in a directory where a session of that machine already ran, and may"
            " list the folders where its fleetd keeps a Remote Control server. After a machine"
            " reboots, its fleetd opens again in tmux the sessions that ran before. Off, the API"
            " refuses every such request, and fleetd opens none after a reboot.",
        ),
        "fleet_tmux_send": SettingDoc(
            "Let people type into fleet tmux sessions",
            "On, a person may type text on the Fleet page into a fleet session that runs in tmux,"
            " as if they typed it at that machine. This runs code on the machine: Claude Code acts"
            " on the text. The audit keeps each text's length and hash, never the text. Off, the"
            " API refuses every send.",
        ),
        "fleet_tmux_terminal": SettingDoc(
            "Live terminals in the browser",
            "A person may open a live terminal on a fleet session's tmux window from the session"
            " page. It types every key into the session, as at the machine. Off by default.",
        ),
        "fleet_tmux_shell": SettingDoc(
            "Let people open shells on fleet machines",
            "On, a person may open a shell, or run one command, on a fleet machine from the Fleet"
            " page, as the user the machine's service runs as. It can do anything that user can."
            " Each shell is recorded: what it shows, and what is typed when the person asks for"
            " that. While `person_routes_also_allow` checks `delegated`, an MCP client may ask for"
            " one: a person signed in approves each, and a command's output goes to that client."
            " The recording is kept with the sessions' uploads and their limits. With"
            ' "Let anyone use any fleet machine\'s tmux" also on, every person signed in gets a'
            " shell on every machine. Off, no shell opens or starts and open terminals close; a"
            " shell that runs goes on, and can still be stopped.",
        ),
        "fleet_desktops": SettingDoc(
            "Let people open remote desktops",
            "On, a person may see and use another computer's desktop over RDP or VNC, from Fleet >"
            " Remote desktops. ScadBuddy makes the connection from inside the cluster, to any"
            " address a person types except the cluster's own. Passwords are never saved. Off, no"
            " desktop opens and open ones are no longer shown.",
        ),
        "fleet_tmux_any_person": SettingDoc(
            "Let anyone use any fleet machine's tmux",
            "On, every person signed in may start or type into tmux sessions on any fleet machine,"
            " and open shells there while those are on."
            " Off, a person does so only on a machine their own token registered. A machine whose"
            " token was deleted has no person, so only this lets anyone use it.",
        ),
        "temporal_ui_url": SettingDoc(
            "Temporal UI URL",
            "The Temporal web UI, where render workflows can be inspected. Empty shows no link.",
        ),
        "grafana_url": SettingDoc(
            "Grafana URL",
            "The Grafana that holds ScadBuddy's dashboards, for example https://grafana.lan. A"
            " print's conditions link to its AMS readings on the Filament dashboard there."
            " Empty shows no link.",
        ),
        "trace_url_template": SettingDoc(
            "Trace URL",
            "A link to one trace, with {trace_id} where the trace id goes, for example a"
            " Grafana Explore URL on the Tempo data source. Empty shows no link.",
        ),
        "hms_search_url_template": SettingDoc(
            "HMS code search",
            "A web search for one printer HMS code, linked beside each code. Put {code} where"
            " the full code goes (0500_0200_0003_000A) or {short} for the short one (0x3000a)."
            " Empty shows no link.",
        ),
        # -- Filament (#6262) -----------------------------------------------------------
        "filament_sync": SettingDoc(
            "Spools",
            "A direction for each kind of filament data: spools, weights, tags, presets,"
            " suppliers and locations. Each one is off, sb_to_bb (ScadBuddy \u2192 Bambuddy),"
            " bb_to_sb (Bambuddy \u2192 ScadBuddy, on the schedule below) or two_way."
            " Spools moves a spool's own fields, new spools and the spool catalog. Weights"
            " moves Bambuddy's weight readings, scale weighings, dryings and weight lock on"
            " spools ScadBuddy already tracks; a new spool still gets its first Bambuddy"
            " weight reading."
            " The grams Bambuddy counts for each print are booked on the linked spools, in"
            " any direction, unless spools and weights are both off."
            " Tags moves tag bindings; a new Bambuddy spool takes its tags whatever this says."
            " Presets moves Bambuddy's filament preset into a spool's presets; while it"
            " pulls, each pull also makes the presets your spools and types name by"
            " Bambuddy's id ScadBuddy's own, and gives a preset taken from Bambuddy a new"
            " version when Bambuddy changed it. With presets off or"
            " sb_to_bb nothing imports them; Import presets from Bambuddy now does it once,"
            " whatever this says."
            " With spools off, no spool is created or linked, so weights, presets, suppliers"
            " per spool and a spool's location move only on spools linked earlier."
            " A kind switched to pull later takes what Bambuddy changed while it was off."
            " Override mode and the AMS slots of override tags are written to Bambuddy"
            " whatever this says.",
        ),
        "spool_overlay_refresh_seconds": SettingDoc(
            "Pull from Bambuddy every",
            "How often Bambuddy's spools are pulled and the grams it counted for each print"
            " are booked, on a schedule of their own so a print never waits on Bambuddy."
            " Only while Filament sync's presets pulls, the pull"
            " makes the presets your spools and types name by Bambuddy's id ScadBuddy's"
            " own; ScadBuddy keeps no"
            " copy of them and slices none of them. The same run"
            " reconciles each printer's report with the filament ledger (the capture"
            " backstop) and reads the Home Assistant sensors. A sensor's alert notification"
            " does not wait for it: it goes out within about a minute of the reading that"
            " starts or stops the alert, whatever this says. It is also how often the"
            " Bambuddy sync runs a full pass of what ScadBuddy sends to Bambuddy. 0 turns the"
            " pull, the presets import and the backstop off, and stops the sync's timer: the"
            " sync then runs only after a filament change or Sync now."
            " A change applies to the pull at once, and to the sync after its next pass.",
        ),
        "filament_low_stock_pct": SettingDoc(
            "Low stock below, percent",
            "A spool is low when it has less than this percent of its label weight left,"
            " unless the spool sets its own. 0 to 100.",
        ),
        "filament_weighing_drift_notice_g": SettingDoc(
            "Drift notice at, grams",
            "A weighing whose filament is this many grams or more off what the ledger"
            " expected, either way, is a notice on the spool and in the list. 0 notices every"
            " weighing.",
        ),
        "filament_weighing_finished_left_g": SettingDoc(
            "Finished spool has at most, grams",
            "Archiving a spool as finished with more filament than this on it says so first;"
            " archiving one for any other reason with this much or less asks whether it is"
            ' finished. Nothing is refused. With "Archive empty spools" on, a scale reading'
            " that leaves this much or less archives the spool.",
        ),
        "filament_default_cost_per_kg": SettingDoc(
            "Default cost per kg",
            "What a kilogram of filament costs when its spool and type name no cost, in the"
            " shop's currency, such as 24.50. Empty sets none.",
        ),
        "price_book_spool_cost": SettingDoc(
            "Price book cost per kg",
            "The price book's cost per kg for a colour is the average of its spools' costs,"
            " weighted by grams left, or the cost of the newest spool.",
        ),
        "price_book_auto_update": SettingDoc(
            "Keep the price book current",
            "When on, a change to a spool, a spool type or a setting updates the price book."
            " A cost set by hand stays.",
        ),
        "filament_drying_temp_c": SettingDoc(
            "Default drying temperature, °C",
            "The temperature a spool's drying starts from when its spool, type, subtype and"
            " material set none. A value in the catalog wins. 1 to 150. Empty offers none.",
        ),
        "filament_drying_hours": SettingDoc(
            "Default drying time, hours",
            "The hours a spool's drying starts from when its spool, type, subtype and material"
            " set none. A value in the catalog wins. 0.1 to 999.9. Empty offers none.",
        ),
        "filament_auto_add_unknown_rfid": SettingDoc(
            "Add spools for unknown RFID tags",
            "On, ScadBuddy leaves Bambuddy's own auto-add of unknown RFID spools as it is:"
            " Bambuddy may add a spool for an AMS tag it does not know, and the pull brings it"
            " in, unless the RFID override mode holds Bambuddy's auto-add off. Off, ScadBuddy"
            " holds Bambuddy's auto-add off, so no spool is made for an unknown tag and you add"
            " or link it by hand. The value Bambuddy had comes back when this is on again and"
            " the override mode is off.",
        ),
        "filament_label_base_url": SettingDoc(
            "Label address",
            "The address that location labels open, such as https://scadbuddy.example.com."
            " Keep it stable: a printed label keeps the address it was printed with. Empty uses"
            " ScadBuddy's public URL. At most 64 characters.",
        ),
        "filament_label_template": SettingDoc(
            "Label template",
            "The size of a printed label, for spools and for printer, AMS and slot places:"
            " a roll or box label, an AMS holder, an Avery sheet, a sheet grid you saved, or a"
            " custom size of 40 to 190 mm wide and 25 to 190 mm tall. The Labels page saves the"
            " last one chosen. A saved sheet is read at each print, so an edit applies to the"
            " next print; when it is deleted, the labels download is refused, and the page draws"
            " at 50 x 25 mm, until you choose another template.",
        ),
        "filament_label_output": SettingDoc(
            "Label output",
            "The file that the labels download gives: a PDF, or PNG images at 203, 300 or"
            " 600 dpi for label printer software. One page is one PNG; more pages come as a"
            " ZIP of PNGs. Also the fields a spool label prints, top to bottom: number,"
            " material, colour name, colour hex, brand, location, nozzle temperatures, label"
            " weight, the note's first line and the date it was added, and the QR code. The"
            " default is the number, material, colour name, brand and QR code. Lines that do"
            " not fit on the label are left off from the bottom; the number, when chosen,"
            " stays. Without the QR code, the text uses its space. Place labels always print"
            " their code, name and QR code. The Labels page saves the last format, dpi and"
            " fields.",
        ),
        "filament_label_server_url": SettingDoc(
            "Label print server",
            "The CUPS server that the Labels page prints to, as an http or https URL. The"
            " default is the cluster's own server, http://cups.cups.svc:8631. Only a person's"
            " session changes it.",
        ),
        "filament_label_queue": SettingDoc(
            "Label queue",
            "The CUPS queue that the Labels page printed to last. The Labels page saves it.",
        ),
        "filament_label_job_options": SettingDoc(
            "Label print options",
            "Thermal transfer or direct thermal, darkness and print speed for a Zebra ZPL"
            " queue. Printer default leaves the printer's own setting. The Labels page saves"
            " the last choice.",
        ),
        "filament_label_job_wait_minutes": SettingDoc(
            "Label job wait (minutes)",
            "How long a label job may wait in a CUPS queue before Needs you lists it, 1 to"
            " 1440 minutes. Empty is 10 minutes. Needs you also lists a stopped or paused"
            " queue, a queue that takes no jobs, and a printer that is out of labels or has its"
            " cover open.",
        ),
        "filament_shopping_auto_add_empty": SettingDoc(
            "Add empty spools to the shopping list",
            "On, a spool whose filament reaches 0 g, or that is archived, adds its type to the"
            " shopping list, with a note that names the spool. Nothing is added while an item"
            " for that type is still to buy. It orders nothing.",
        ),
        "filament_auto_archive_empty": SettingDoc(
            "Archive empty spools",
            'On, a scale reading that leaves a spool with no more filament than "Finished spool'
            ' has at most" archives it as finished, with its closing, as the Archive button'
            " does. A restored spool stays open until it is weighed again.",
        ),
        "filament_preset_mirror": SettingDoc(
            "Copy presets to Bambuddy",
            "On, each filament preset ScadBuddy holds is copied to Bambuddy's local presets after"
            " a fetch and on each refresh of the kept presets, and kept up to date there."
            " Bambuddy needs the copy to set an AMS slot from a spool and to show the preset on"
            " its own spools. Off, Bambuddy keeps the copies it has, and new presets stay in"
            " ScadBuddy only. A failed copy is noted on the preset and never stops a fetch."
            " Bambuddy refuses every copy while its own auth is on: an API key cannot write"
            " presets there.",
        ),
        "filament_sync_pass_ttl_days": SettingDoc(
            "Keep sync history for (days)",
            "How long the list of Bambuddy sync passes keeps a pass, failed ones too. 1 to"
            " 3650. Empty is the default, 30 days.",
        ),
        "render_mesh_check": SettingDoc(
            "Check each saved output's mesh",
            "On, ScadBuddy checks the mesh of each output you save, in the background: holes"
            " and loose pieces, a part off the bed, a place that starts in mid-air and pieces"
            ' too small to print. A finding at or above the level of "Notify me from" shows'
            " under Needs you, with a button that opens the findings. The print dialog"
            " then reads the stored result and does not"
            " measure the file again. Off, the mesh is checked only when the print dialog"
            " asks.",
        ),
        "render_mesh_check_severity": SettingDoc(
            "Notify me from",
            "The least severe finding of the background mesh check that sends a notice:"
            " errors only, warnings and errors, or suggestions too. A finding you"
            " dismissed for the model sends none.",
        ),
        "filament_burn_window_days": SettingDoc(
            "Burn window, days",
            "Days of print history the burn rate and the forecast look at. 1 to 365.",
        ),
        "filament_lead_time_days": SettingDoc(
            "Lead time, days",
            "Days a type takes to arrive once ordered, when the type sets none. 0 to 365.",
        ),
        "filament_safety_margin_days": SettingDoc(
            "Safety margin, days",
            "Days of stock kept on top of the lead time, when the type sets none. 0 to 365.",
        ),
        "filament_tag_format": SettingDoc(
            "Tag format for new tags",
            "The format ScadBuddy writes to a blank tag, or to a tag that holds neither"
            " format: OpenSpool (JSON, for NTAG215 or NTAG216) or OpenTag3D. A tag that"
            " already holds OpenSpool or OpenTag3D keeps its format.",
        ),
        # -- Diagnostics ---------------------------------------------------------------
        "log_level": SettingDoc(
            "Log level",
            "The least severe message the server logs: DEBUG, INFO, WARNING, ERROR or"
            " CRITICAL. DEBUG can be verbose. The HTTP client's own request lines show"
            " only at WARNING and above, because a request URL can hold a signature.",
        ),
        "event_log_retention_seconds": SettingDoc(
            "Keep live-update events for",
            "How long to keep events for replay after a disconnect. 0 is no limit, the"
            " default: no event is lost.",
        ),
        "event_log_retention_rows": SettingDoc(
            "Keep at most this many live-update events",
            "Older events are pruned past this count. 0 is no limit, the default. The count"
            " covers only events that no other rule keeps or ages out.",
        ),
        "event_log_retention_kinds": SettingDoc(
            "Keep events of a kind for",
            "Seconds to keep each kind of event, one row per kind prefix, such as job and"
            " 3600. A prefix covers its sub-kinds, and the longest matching prefix wins. 0 keeps"
            " that kind forever. An event's own retention beats this, and the first two"
            " settings apply to the kinds left over.",
        ),
        "realtime_sockets": SettingDoc(
            "Live-update connections",
            "One per open tab.",
        ),
        # -- Orders --------------------------------------------------------------------
        "orders_currency": SettingDoc(
            "Orders currency",
            "The ISO 4217 code, such as USD or EUR, an order copies when it is made. A change"
            " applies to the next order; an existing order keeps its own.",
        ),
        "pricing_machine_rate_per_hour": SettingDoc(
            "Machine rate per hour",
            f"What an hour of print time costs, from the slice. {_DECIMAL}",
        ),
        "pricing_setup_fee": SettingDoc(
            "Setup fee per plate",
            f"Charged once for each plate an item prints. {_DECIMAL}",
        ),
        "pricing_labour_per_item": SettingDoc(
            "Labour per item",
            f"Charged once per unit. {_DECIMAL}",
        ),
        "pricing_markup_percent": SettingDoc(
            "Markup, percent",
            "A percentage of the other lines, such as 15 for 15 %. 0 adds no line.",
        ),
        "pricing_rounding": SettingDoc(
            "Round the unit price",
            "Every line is rounded to the minor unit once. Up to a whole unit then adds the"
            " difference as a line of its own.",
        ),
        "rough_estimate_factor": SettingDoc(
            "Rough estimate factor",
            "Multiplies a part's enclosed volume for walls, infill and purge in the estimate"
            " before a slice, such as 1.15. More than 0.",
        ),
        "pricing_labour_rate_per_hour": SettingDoc(
            "Labour rate per hour",
            "What an hour of your time costs a job. Each time entry keeps the rate in force"
            " when it was logged, so a change never rewrites past jobs. A decimal amount in"
            " the shop's currency, such as 25.",
        ),
        "pricing_usd_rate": SettingDoc(
            "One US dollar in the shop's currency",
            "Converts the assistant's spend, which is in US dollars, into a job's cost for"
            " orders in the shop's currency (#5330). 1 when the shop prices in US dollars."
            " More than 0.",
        ),
        "orders_thin_margin_percent": SettingDoc(
            "Thin margin below, percent",
            "An order or item whose margin is below this percent of what was charged is"
            " marked thin, in amber. Below 0 it is a loss, in red. Such as 15.",
        ),
        "order_requote_price": SettingDoc(
            "When an accepted item is quoted again",
            "What accepting a quote of an accepted item with other slicer settings does to"
            " its price. Keep the agreed price: the customer pays what they agreed, and the"
            " new cost is booked, so the difference shows as absorbed. Charge the new price:"
            " the item's charge follows the new quote, and the customer is not told until"
            " you send them a message. The print dialog starts from this and can pick the"
            " other for one print.",
        ),
        "orders_tax_percent": SettingDoc(
            "Tax, percent",
            "Added to an open order as one tax charge: this percent of its items, rounded"
            " half up, such as 8.25. At least 0 and below 100; 0 adds none. A tax charge"
            " typed on an order replaces it. A change applies to an order the next time its"
            " items or charges change.",
        ),
        "orders_tax_shipping": SettingDoc(
            "Tax shipping too",
            "On, the tax is also on the shipping charges. Fees and discounts are never taxed.",
        ),
        "orders_purchase_fee_flat_minor": SettingDoc(
            "Handling fee per bought item, minor units",
            "Added once for each thing the shop records as bought for a customer, in the"
            " minor unit of the orders currency, such as 150 for 1.50. An order in another"
            " currency takes only the percent below. 0 adds none.",
        ),
        "orders_purchase_fee_percent": SettingDoc(
            "Handling fee on bought items, percent",
            "Added as a percent of what the shop paid for the things it bought for a"
            " customer, such as 10 or 7.50. 0 to 100, at most two decimals. The flat fee and"
            ' this percent make one charge, "Handling for bought items", rounded half up'
            " once.",
        ),
        "orders_allow_unfulfil": SettingDoc(
            "Allow Unfulfil on a line item",
            "Off, a fulfilment is final: nobody can undo one, in the order page or through"
            " the agent. A change writes nothing to existing orders.",
        ),
        "orders_deposit_policy": SettingDoc(
            "Deposit policy",
            "The rules that decide the deposit an order asks for before work starts. None"
            " set: no deposit is asked.",
        ),
        "orders_customer_messaging": SettingDoc(
            "Customer messages",
            "The messaging plugin tool that sends order updates to customers. None set: the"
            " assistant only writes the message. The plugin's secrets stay in the agent.",
        ),
        # -- Storefront ----------------------------------------------------------------
        "storefront_turnstile_site_key": SettingDoc(
            "Storefront bot check: Turnstile site key",
            "Cloudflare Turnstile's public site key for the storefront's host. Set, the"
            " storefront asks for the check on design requests, submit, sign-in code"
            " requests and sign-ins, and refuses them while the secret below is not set."
            " Empty turns the check off.",
        ),
        "storefront_turnstile_secret": SettingDoc(
            "Storefront bot check: Turnstile secret key",
            "The widget's secret key, stored sealed under SCADBUDDY_SECRET_KEY_FILE and"
            " never shown again. Only this server sends it, to Cloudflare; the storefront"
            " and its page never see it.",
        ),
        "storefront_renders_per_minute": SettingDoc(
            "Storefront renders per visitor, per minute",
            "How many renders one storefront visitor may start in a minute. Past it, the"
            " storefront refuses the render. 1 to 60.",
        ),
        "storefront_renders_per_day": SettingDoc(
            "Storefront renders per visitor, per day",
            "How many renders one storefront visitor may start in a day. Past it, the"
            " storefront refuses the render. 1 to 10,000.",
        ),
        "storefront_render_concurrency": SettingDoc(
            "Storefront renders at once",
            "How many storefront renders may be open at the same time, for all visitors"
            " together. Past it, a new one is refused. 1 to 50.",
        ),
        "storefront_slices_concurrent": SettingDoc(
            "Slices at once",
            "How many storefront slices run at the same time, 1 to 4. The others wait. It"
            " takes effect once the storefront prices designs from a slice.",
        ),
        "storefront_draft_ttl_days": SettingDoc(
            "Remove idle storefront carts after (days)",
            "A storefront cart with no change for this many days is removed by the"
            " housekeeping sweep. 1 to 365.",
        ),
        "storefront_requests_enabled": SettingDoc(
            "Take design requests on the storefront",
            'On, visitors can "Ask for a design". Off, the storefront refuses a design request.',
        ),
        "storefront_materials": SettingDoc(
            "Storefront materials",
            "The materials a storefront print may be made of, in the shop's order of"
            " preference. A listing with no materials of its own takes these. At least one,"
            " at most 16.",
        ),
        "storefront_prepare_cap": SettingDoc(
            "Most colour combinations one prepare queues",
            'The most renders one "Prepare every colour combination" run of a listing'
            " queues. A listing with more is refused with its count. 1 to 4,096.",
        ),
        "storefront_shipping_options": SettingDoc(
            "Shipping options",
            "The ways an order reaches its customer, each with its price. None set: the"
            " storefront offers none.",
        ),
        "storefront_payment_instructions": SettingDoc(
            "Payment instructions",
            "How a customer pays by hand. It is shown as plain text, never as HTML.",
        ),
        "payment_webhook_retention_days": SettingDoc(
            "Keep webhook deliveries for (days)",
            "How long each payment webhook a provider sent is kept, sealed: its body and"
            " headers, and what ScadBuddy answered. 1 to 3650. Empty is the default, 30 days.",
        ),
        "payment_webhook_readers": SettingDoc(
            "Who may read webhook deliveries",
            "People only (the default): a kept webhook's body and headers open for a person"
            " signed in to ScadBuddy, never for the assistant or a service. People and agents:"
            " the assistant may read them too. Only a person changes this.",
        ),
        "storefront_slice_profile": SettingDoc(
            "Shop slice profile",
            "The printer, and a filament type per material, a storefront variant is"
            " sliced with (#6574)."
            " None set: nothing is sliced, so no visitor sees a price.",
        ),
        # -- Storefront mail -----------------------------------------------------------
        "storefront_mail_host": SettingDoc(
            "SMTP host",
            "Such as smtp.example.com. Empty sends no mail: order links and sign-in codes"
            " wait, and order updates are left to a plugin. Only a person can change the"
            " mail connection.",
        ),
        "storefront_mail_port": SettingDoc(
            "SMTP port",
            "Usually 587 with STARTTLS.",
        ),
        "storefront_mail_user": SettingDoc(
            "SMTP user",
            "The login. Empty sends without one.",
        ),
        "storefront_mail_sender": SettingDoc(
            "Sender",
            "The From address of every mail, such as shop@example.com.",
        ),
        "storefront_mail_tls": SettingDoc(
            "TLS",
            "STARTTLS needs a server that offers it. A login is never sent without TLS.",
        ),
        # -- Deployment only (BOOTSTRAP_FIELDS) ----------------------------------------
        "openscad": SettingDoc(
            "OpenSCAD binary",
            "The openscad program the server runs for renders and checks.",
        ),
        "openscad_lsp": SettingDoc(
            "OpenSCAD language server binary",
            "The openscad-lsp program the editor's completion and hover run on.",
        ),
        "data_dir": SettingDoc(
            "Data folder",
            "The volume that holds the models, flows, library checkouts and caches.",
        ),
        "database_url": SettingDoc(
            "Database URL",
            "The Postgres database, as a libpq URL. Required: the settings and the render"
            " queue live there. It holds a credential, so Settings shows only the host and"
            " database.",
        ),
        "database_pool_size": SettingDoc(
            "Database connections",
            "How many Postgres connections this process keeps open. At least 1.",
        ),
        "secret_key_file": SettingDoc(
            "Secret key file",
            "A file with 32 random bytes in base64, which seals the stored API keys and"
            " tokens. Unset, most of them are stored in plain text, with a warning at start,"
            " and a secret that is only ever stored sealed (such as the Git remote token or"
            " the bot check secret) cannot be saved.",
        ),
        "secret_key_previous_file": SettingDoc(
            "Previous secret key file",
            "During a key rotation, the key before the current one. It opens virtual"
            " printers' access codes that were sealed before the rotation.",
        ),
        "allowed_origins": SettingDoc(
            "Allowed origins",
            "Comma-separated origins the UI is also served under, besides the public URL's."
            " A page from another origin cannot open live updates or save anything.",
        ),
        "trusted_proxies": SettingDoc(
            "Trusted proxies",
            "Comma-separated CIDRs whose X-Forwarded-For header is believed, and then only"
            " its last value. Empty, no forwarding header is believed.",
        ),
        "auth_mode": SettingDoc(
            "Sign-in mode",
            "off serves a request with no session or credential, observe serves and counts"
            " it, enforce refuses it. In enforce the API does not start without a usable"
            " login.",
        ),
        "auth_oidc_issuer": SettingDoc(
            "Sign-in issuer",
            "The OpenID Connect identity provider the browser is sent to sign in, and whose"
            " tokens are believed.",
        ),
        "auth_oidc_client_id": SettingDoc(
            "Sign-in client id",
            "ScadBuddy's client id at the sign-in issuer.",
        ),
        "auth_oidc_private_network": SettingDoc(
            "Sign-in issuer on a private network",
            "On, the issuer's discovery, keys and token endpoint may be on a private address."
            " Off, they are fetched only from public addresses.",
        ),
        "service_token_file": SettingDoc(
            "Service account token file",
            "On a worker: its projected Kubernetes ServiceAccount token, which it exchanges"
            " for a service credential. Set this or the bootstrap file, not both.",
        ),
        "service_bootstrap_file": SettingDoc(
            "Service bootstrap secret file",
            "On a worker outside Kubernetes: its bootstrap secret, which it exchanges for a"
            " service credential. Set this or the token file, not both.",
        ),
        "service_bootstrap_dir": SettingDoc(
            "Service bootstrap secrets folder",
            "On the API: one bootstrap secret file per caller; only their hashes are kept."
            " Unset, no bootstrap secret is accepted.",
        ),
        "service_account_namespace": SettingDoc(
            "Service account namespace",
            "On the API: the Kubernetes namespace whose ScadBuddy ServiceAccounts may"
            " exchange for a service credential. Unset, no Kubernetes token is accepted.",
        ),
        "crud_port": SettingDoc(
            "CRUD port",
            "The second port the API serves, for the workers' CRUD calls, the service-token"
            " exchange and /healthz only. 0 is any free port.",
        ),
        "seed_models_dir": SettingDoc(
            "Bundled models folder",
            f"The models the release ships with. {_IMAGE_LAYOUT}",
        ),
        "seed_libraries_dir": SettingDoc(
            "Bundled libraries folder",
            "The library checkouts the release ships with. Unset, the image's own folder is"
            " used; a dev run has none.",
        ),
        "frontend_dir": SettingDoc(
            "Web UI folder",
            f"The built web UI the server serves. {_IMAGE_LAYOUT}",
        ),
        "temporal_address": SettingDoc(
            "Temporal address",
            "The Temporal frontend's host:port. Required: every render runs on Temporal.",
        ),
        "temporal_namespace": SettingDoc(
            "Temporal namespace",
            "The Temporal namespace ScadBuddy's workflows run in.",
        ),
        "temporal_task_queue_render": SettingDoc(
            "Render task queue",
            _TEMPORAL_QUEUE.format(what="renders"),
        ),
        "temporal_task_queue_bambuddy": SettingDoc(
            "Print task queue",
            _TEMPORAL_QUEUE.format(what="print runs and Bambuddy writes"),
        ),
        "temporal_task_queue_library": SettingDoc(
            "Housekeeping task queue",
            _TEMPORAL_QUEUE.format(what="the housekeeping sweeps"),
        ),
        "temporal_task_queue_projects": SettingDoc(
            "Flow task queue",
            _TEMPORAL_QUEUE.format(what="flow runs"),
        ),
        "temporal_task_queue_agent_tools": SettingDoc(
            "Agent tools task queue",
            _TEMPORAL_QUEUE.format(what="the agent service's tools"),
        ),
        "temporal_task_queue_slicer": SettingDoc(
            "Slicer task queue",
            _TEMPORAL_QUEUE.format(what="the scadbuddy-slicer worker's slices"),
        ),
        "temporal_task_queue_customer_files": SettingDoc(
            "Customer files task queue",
            _TEMPORAL_QUEUE.format(what="the checks of a customer's uploaded files"),
        ),
        "temporal_task_queue_profile_fetch": SettingDoc(
            "Profile fetch task queue",
            _TEMPORAL_QUEUE.format(what="the exports of a type's slicer profiles"),
        ),
        "temporal_task_queue_inventory": SettingDoc(
            "Inventory task queue",
            _TEMPORAL_QUEUE.format(what="the inventory's writes (scadbuddy-core's worker)"),
        ),
        "temporal_task_queue_filament_presets": SettingDoc(
            "Core library-run task queue",
            _TEMPORAL_QUEUE.format(
                what="the batch prints' Queue all workflows (scadbuddy-core's library-run worker)"
            ),
        ),
        "profile_fetch_nozzles": SettingDoc(
            "Nozzles to fetch from 3DFP",
            "The nozzle diameters that Fetch from 3DFP exports for each printer model: any"
            " of 0.2, 0.4, 0.6 and 0.8. At least one.",
        ),
        "temporal_search_attributes": SettingDoc(
            "Write Temporal search attributes",
            "On, workflows set ScadBuddy's search attributes. Turn it on only once the"
            " namespace has them registered, or the workflows fail.",
        ),
        "temporal_worker_inprocess": SettingDoc(
            "Run the render worker in the API",
            "On, the API process serves the render queue itself, for one replica in dev and"
            " tests. Production runs the worker as its own Deployment.",
        ),
        "temporal_print_worker_inprocess": SettingDoc(
            "Run the print worker in the API",
            "On, the API process serves the print queue itself, for a deployment without the"
            " scadbuddy-print worker.",
        ),
        "temporal_projects_worker_inprocess": SettingDoc(
            "Run the flow worker in the API",
            "On, the API process serves the flow queue itself, for a one-process dev run.",
        ),
        "agent_internal_url": SettingDoc(
            "Agent sidecar URL",
            "Where the API reaches the agent sidecar in its own pod. The flow routes read the"
            " agent's tools from it, and refuse when it does not answer.",
        ),
        "camera_edge_whep_url": SettingDoc(
            "Camera edge WHEP URL",
            "Where the API reaches the live camera edge's WebRTC (WHEP) port inside the"
            " cluster: a comma list, one URL per edge pod. Each printer is watched through"
            " one of them. Unset, the Printers page offers no live view.",
        ),
        "camera_footage_url": SettingDoc(
            "Camera footage URL",
            "The camera bucket's URL prefix, which every signed footage URL starts with. The"
            " page lets the recording player load that folder only. Unset, recordings do"
            " not play.",
        ),
        "camera_edge_hls_url": SettingDoc(
            "Camera edge HLS URL",
            "Where the API reaches the live camera edge's LL-HLS port inside the cluster: a"
            " comma list, one URL per edge pod, in the order of the WHEP URLs. Unset, the"
            " Printers page offers no live view.",
        ),
        "camera_edge_read_user": SettingDoc(
            "Camera edge read user",
            "The user the API reads the live camera edge as. Unset, the Printers page offers"
            " no live view.",
        ),
        "camera_edge_read_pass": SettingDoc(
            "Camera edge read password",
            "The password of the camera edge read user. It is never shown. Unset, the camera"
            " dialog offers no live view.",
        ),
        "api_internal_url": SettingDoc(
            "API internal URL",
            "Where the workers reach the API inside the cluster. The API also makes the"
            " native slicer's transfer URLs under it.",
        ),
        "core_crud_url": SettingDoc(
            "Core CRUD URL",
            "Where the API reads the inventory from scadbuddy-core, in its own pod. Unset,"
            " every inventory read answers that the inventory is unavailable.",
        ),
        "slicer_profiles_dir": SettingDoc(
            "Slicer profiles folder",
            "Bambu Studio's BBL vendor profiles and version, which the native slicer's"
            " preset files are built from.",
        ),
        "download_cache_dir": SettingDoc(
            "Download cache folder",
            "Where whole Bambuddy downloads are kept, by checksum. Unset, the API keeps them"
            " on its data volume and a worker keeps none.",
        ),
        "download_cache_max_bytes": SettingDoc(
            "Download cache size",
            "How much of the Bambuddy downloads the cache keeps. The least recently used go first.",
        ),
        "download_cache_private": SettingDoc(
            "Download cache is private",
            "On, the download cache's folder is this container's alone, such as an emptyDir,"
            " so a cached file is checked and read in place, with no copy. Never on a shared"
            " folder or a render worker.",
        ),
        "spool_dir": SettingDoc(
            "Download spool folder",
            "Where the API, and a render worker where it is set, keeps its temporary"
            " files: copies of cached downloads and of the library files it reads, the"
            " slicer's and print worker's uploads, a render worker's uploads through core,"
            " slice files and order archive copies. Unset, they go under"
            " the data volume's cache folder.",
        ),
        "blob_cache_dir": SettingDoc(
            "Piece cache folder",
            "Where the API, and a render worker where it is set, keeps its copies of"
            " rendered pieces and other blobs on the S3 store. Unset, the data"
            " volume's blobs folder. A node-local folder, such as an emptyDir, keeps them off"
            " a shared volume. Ignored on the local store, where that folder is the store.",
        ),
        "render_blob_uploads": SettingDoc(
            "Render worker uploads",
            "How a render worker stores the pieces and outputs it renders. api sends them"
            " through core's blob uploads, and uses the store's keys only for a blob those"
            " do not take. direct uses the store's keys for every blob, as before. Only a"
            " render worker reads it.",
        ),
        "storefront_public_url": SettingDoc(
            "Storefront URL",
            "The storefront edge's https origin. The links in the storefront's mails, and"
            " the pay page's link, use it.",
        ),
        "payments_fake_provider": SettingDoc(
            "Offer the fake payment provider",
            "On, a fake payment provider that needs no network is offered, for dev runs and"
            " tests. Never turn it on in production.",
        ),
        "revision": SettingDoc(
            "Build revision",
            "The commit this image was built from. /healthz reports it.",
        ),
        "version": SettingDoc(
            "Build version",
            "The image tag this process was built from. /healthz reports it.",
        ),
    }
)
