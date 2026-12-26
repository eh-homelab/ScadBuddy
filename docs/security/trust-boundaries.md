# Trust boundaries and database access

This page records who reaches ScadBuddy's database today, where untrusted code runs, and
the target that the epic [#5295](https://github.com/eh-homelab/ScadBuddy/issues/5295) sets.

## The rule

The owner decided this rule on 2026-11-05 (#5295):

- Only the CRUD service gets SQL access. The CRUD service is today's API process, once it
  runs no untrusted code.
- No untrusted code can ever reach the database.
- Every other process (the render, print and projects workers, the agent services,
  agent-durable) is an HTTP client of the CRUD service. It presents a short-lived service
  credential (the service credentials of PR #5211).
- No cross grants. No shared tables. No database role per caller as a boundary.

A role split inside one database is not a boundary. The owner of a table controls its
triggers, rules and column defaults, and a function that shadows a builtin. That code runs
with the privileges of the other role that touches the table. The review of PR #5287 (the
agent on its own role, closed) found this.

## Activities that any Temporal client can start

Temporal has no per-client authorization here. Any client of the namespace, the render worker
(template Python) among them, can start an activity by name as a Standalone Activity, poll its
queue, or read its input and result. So an activity that writes, deletes or signs keeps these
rules (#7333, the security review of the printer-camera phases):

- An activity of core never seals or signs a request built from its own input. Otherwise it
  is a sealing oracle: a rogue client names the keys, core seals them, and the recorder acts
  on them. Core reads what to act on from the database inside the activity, from a batch id or
  a pass id at most, and seals only that.
- No activity takes an object key, a row id or a hash from its input for a write. It reads
  them from the database, or from an answer sealed to its own request.
- The activity that holds the keys opens the seal and refuses every key outside its own
  bounds, whatever the seal says.

Core's footage passes `camerafootage.sweep` and `camerafootage.orphans` take no input; a start
that names keys deletes only what the settings and the index pick
(`tools/go/core/internal/camerafootage/rogue_test.go`). The recorders' `camera_delete` and
`camera_list` open only a request sealed for them and refuse a key that is not a segment of
their own camera folder or that started less than a day ago (`backend/tests/camera/test_footage.py`
`test_a_delete_refuses_what_core_did_not_seal_for_it`).

## How this was measured

Measured on 2026-11-05 (UTC):

- The manifests: `eh-homelab/clusters` `origin/main` at `3618296a`, the files
  `applications/scadbuddy/*.yaml` and `clusters/prod/scadbuddy/*`. Line numbers below are
  for that commit.
- The cluster: `kubectl --context primary -n bambuddy get networkpolicy`,
  `get ciliumnetworkpolicy`, `get ciliumclusterwidenetworkpolicy` and `get deploy`.
- The database, read only, on the CNPG primary `scadbuddy-db-1`: a count of `pg_tables`
  in `public` by name prefix and owner, and `pg_stat_activity` grouped by `usename`.
- This repository's code, at the commit that adds this page. A `file:line` is in this
  repository unless it names `clusters`.

A claim marked **not tested** is an inference from the configuration. Nobody has run it.

Measured again on 2026-11-14 (UTC), after eh-homelab/clusters#3555, #3566 and #3578, for
the render, print and projects workers' rows below: the manifests at `eh-homelab/clusters`
`main` `341bcca2` (`applications/scadbuddy/scadbuddy-render.yaml`, `scadbuddy-print.yaml`,
`scadbuddy-projects.yaml` and the three `networkpolicy-*.yaml`, read with `gh api`), and,
as the owner measured it in prod that day, the database's roles: no `scadbuddy_render`,
`scadbuddy_print` or `scadbuddy_projects` role exists, and `scadbuddy_agent` is the only
one besides the owner. The three pods set no `SCADBUDDY_DATABASE_URL` and no
`PGPASSWORD`, only the projects pod mounts the KEK, and their egress policies name no
Postgres peer.

## Who talks to the database today

Production has 91 backend tables and 46 `ai_*` tables. The role `scadbuddy` owns all 137
of them (`pg_tables`). Connected roles on 2026-11-05: `scadbuddy` (68 connections),
`scadbuddy_print` (3), `scadbuddy_projects` (3), `scadbuddy_render` (2). No session used
`scadbuddy_agent`, although CNPG creates that role (clusters
`applications/scadbuddy/cnpg-cluster.yaml:123-128`). On 2026-11-14 the three worker
roles are gone, and `scadbuddy_agent` is the only role besides the owner. Since PR #6906
the API revokes `scadbuddy_agent` at every start and logs, for each retired role that
still exists, its granted relations, owned relations and sessions
(`backend/scadbuddy/auth/revoke.py` `RETIRED_ROLES`, `retired_state`). On 2026-11-22 the
API pods on sha-3304f78 logged `scadbuddy_agent` with 0 granted relations, 0 owned relations
and 0 sessions (12:12:02Z, `kubectl logs -c scadbuddy`); eh-homelab/clusters#3965 then set it
`ensure: absent`. After that sync CNPG's `managedRolesStatus` lists it `reconciled`, and the API
pods started 13:01Z-13:05Z log no line for it, so the owner is the only login role left.

| Process | Code | Database secret (clusters manifest) | Tables it may touch | SQL into the other service's tables |
|---|---|---|---|---|
| API, 3 replicas | `backend/` | `scadbuddy-db-app`, the owner (`scadbuddy.yaml:376-379`) | all | reads and writes 40 `ai_*` tables and two sequences, as their owner on prod's one role (the agent granted them as `API_AI_GRANTS` until #6501; the agent's settings, Claude credentials, payload keys and the `ai_audit` rows of their reveals among them, which it serves the agent over CRUD routes, #5299 step 4, and the tombstones, flow images and key deletes of area `forget`, whose sweep reads `ai_session_entries`, #5299 step 6, and its small stores: the activity kinds, the browser's approved origins, the session tabs, tab owners and tab images, the pairings, the MCP tokens, the Web Push records and the notification channels, the tool access and listings, the upstream MCP sessions, the remote plugins and their sign-ins and the plugin packages, #5299 step 5, and the workspace files of area `workspace`, `ai_session_files` and `ai_session_file_bytes` with their `blob_refs` holds and `workspace.file` events, sealed and opened with its KEK, and a session's images, the staged attachments and the saved HTTP bodies of areas `session-blobs`, `attachments` and `http-bodies`, `ai_session_blobs`, `ai_session_tool_images`, `ai_attachments` and `ai_session_http_bodies`, #5299 step 7, and the background tasks, their events, a Workflow's journal and child chats, and `ai_operations`, #5299 step 8, and a session's row in `ai_sessions` as the session manager reads and writes it (a failed fork discarded with its `ai_session_entries` rows and its key) and `ai_session_resources`, areas `sessions` and `session-resources`, #5299 step 9, and a session's transcript in `ai_session_entries`, sealed and opened with its KEK under the session's data key and read through the fork chain, area `transcripts`, and its event log in `ai_session_events`, area `session-events`, #5299 step 9 part b, and the order items a session revised in `ai_session_order_costs`, its report under a lease row, area `session-order-costs`, #5299 step 9 part c), and its own `agent_leases` (#5299 D3) |
| render worker, 2 replicas | `backend/` | none since eh-homelab/clusters removed it (measured 2026-11-14); the worker has no database client either (#5298) | 0: it has no grant list (the store settings, the job rows, their events and activity rows, their blob refs, the piece geometry, the blob index, the uploads' `assets` rows and the library leases, pin holds and install slots go through CRUD routes, and it waits for the API's CRUD areas, not its migrations, #5298), and at every start the API revokes every grant it made the role `scadbuddy_render` (the migrations ledger, the `render_settings` view, `render_jobs`, `events`, `activity`, `blob_refs`, `piece_geometry`, `store_blobs`, `store_folders`, `assets`, `library_leases`, `library_pin_holds`, `library_install_slots` and the schema) and drops its row policy where the role still exists (`backend/scadbuddy/auth/revoke.py` `revoke_retired`, #5298 Task 22); prod dropped the role (2026-11-14). Through the blob-index routes it writes only a render job's own `piece` keys, never a meta key of the slicer's output mark (`SLICED_OUTPUT_META`, #6179), an output only while its job runs, and a ref only after the API hashed its object (#6233), and reads only those, the library pieces Arrange lays out, snapshots, fonts and uploads (`api/crud_render.py` `RENDER_KEY`, #5298 final review) | none |
| print worker, 1 replica | `backend/` | none since eh-homelab/clusters#3578 removed it (measured 2026-11-14); the worker holds no pool either (#5298) | 0: it has no grant list (the settings, its print runs, their outcomes, its operations, its events, its Bambuddy uploads, their slices, its slice starts, the print dialog's background slices, the projects' printers, the projects without their folder yet, the destinations' touches, the copy lease, its print links, its sends, its outputs' last prints, the printer registry, its LAN reports, the printers' access codes, the rack hotends' usage, the SB spools in a native run's trays and what its LAN starts use of them (area `filament`, #6262), ScadBuddy's own filament and process presets (area `own-presets`), a native slice's start and a LAN print's read URL of its sliced file go through CRUD routes, so a printer merge runs on the API alone; it waits for its CRUD areas, not the migrations, and does not LISTEN; it exchanges its proof only (`exchange_source`, no view fallback), holds no KEK, and refuses to start without a proof, #5298 Task 33), and at every start the API revokes every grant it made the role `scadbuddy_print` (the 34 tables, the sequence `native_slices_id_seq`, its credential view and the schema) and drops its row policies where the role still exists (`backend/scadbuddy/auth/revoke.py` `revoke_retired`, #5298 Task 35); prod dropped the role (2026-11-14) | none |
| projects worker, 1 replica | `backend/` | none since eh-homelab/clusters removed it (measured 2026-11-14); the worker has no database client either (#5298) | 0: it has no grant list (flow runs, decisions, grants, operations, tasks and payload keys go through CRUD routes, and it has no event bus, #5298), and at every start the API revokes every grant it made the role `scadbuddy_projects` and drops its row policies where the role still exists (`backend/scadbuddy/auth/revoke.py` `revoke_retired`); prod dropped the role (2026-11-14) | 0: the agent revoked every `ai_*` grant it made that role at every start until #6501; prod dropped the role |
| agent sidecar (in the API pod) | `agent/` | none since eh-homelab/clusters#3965 (measured 2026-11-22: the `agent` containers set no `SCADBUDDY_DATABASE_URL`); the agent would ignore one with a warning (#5299 step 12, `agent/src/config.ts` `IGNORED_VARS`) | 0: it has no SQL client (#5299 step 12; `agent/test/retiredTables.test.ts` fails on a Postgres driver in `agent/src`) | none: every store is its `Crud…` client over `/api/v1/internal/crud/agent/*` with the `agent` service credential (the areas in `agent/src/api/crudAreas.ts` and `backend/scadbuddy/api/crud_areas.py` `CRUD_AREAS["agent"]`): its settings, Claude credentials and payload keys (step 4), forget (step 6), small and plugin stores (step 5), workspace files and blobs (step 7), background tasks and operations (step 8), sessions, transcripts, event logs, turns, edits and order costs (step 9), the gate (step 10), the /mcp relay (step 11), the approvals' input-hash key and the fetch grants (area `keys`, step 12), and its reads of flow runs, their decisions and grants (area `flows`, D7). Its six NOTIFY channels come over one server-sent event stream, `GET …/crud/agent/changes` (D4), and it reads `events` only as that stream's replay. It needs a service-credential proof to start and reads no credential view. The API applies its migrations (D6), and revokes everything the role `scadbuddy_agent` held (among it `events`, `workflow_runs`, `workflow_run_decisions`, `flow_grants`, `flow_grant_uses` and `blob_refs`) at every start where it exists (`auth/revoke.py` `RETIRED_ROLES`, PR #6906); prod dropped the role (2026-11-22) |
| agent worker, 3 replicas | `agent/` | none since eh-homelab/clusters#3965, as the sidecar | 0, as the sidecar | none, as the sidecar |
| agent-durable, 0 replicas | `agent-durable/` | none (`scadbuddy-agent-durable.yaml`: "No database URL and no KEK") | 0 | none: it runs no worker |
| slicer worker, 1 replica | `workers/rust/` | none (`scadbuddy-slicer.yaml`) | 0 | none: transfer URLs only |
| fleet's remote desktops (#11897) | `tools/go/fleetdesktop`, a process of its own of the fleet image, and one `deskview` per open desktop | none | 0 | its own TLS key, and no other secret: `deskview` parses what a remote RDP or VNC server sends, in C (FreeRDP, libvncclient). It holds the login of each open desktop in memory only. Its caller is core, by mutual TLS: only a client certificate of its CA (`FLEETDESKTOP_TLS_DIR`) reaches a desktop (`tls_test.go`), and core names the person in `X-ScadBuddy-Principal`; core sends a password only to a server certificate of that CA. Its NetworkPolicy is to admit core's pods only, too. It dials a host and port a person typed: any unicast address but its own machine, link-local ones and the networks in `FLEETDESKTOP_DENY_NETWORKS` (the cluster's pods and Services; it refuses to start without them), checked after the lookup and dialled as checked (`target.go` `Policy`). Not deployed (eh-homelab/clusters `main`, 2026-12-26) |
| `bambuddy-fs` | `tools/go/` | none | 0 | none: the public API only |
| fleet chat server | `tools/go/fleet/` | none | 0 | none: core's `…/crud/fleet/` routes with the `crud.fleet` credential (since #8693 also `GET …/crud/fleet/rotations`, served by area `fleet-logins`, which reads no secret column, and `POST …/crud/fleet/continue`, which takes a target only, never text: core sends its own fixed text from `rotator` to the target's live sessions, once a minute per target, audited `fleet.continue-person`; a person's own text goes through core's `POST /api/v1/fleet/continue` instead, never this server: class `person` with `auth.Route.PersonAlso`, so while the setting `person_routes_also_allow` names it a delegated session, write token or anonymous caller sends it too, as that principal; it tells the same target's live sessions free text (at most `ContinueTextMax` characters, `tools/go/core/internal/fleet/continue_target.go`) from `rotator`, recorded in Activity (`agent.fleet_continue`) and audited `fleet.continue-person` under that principal; since #8613 `PUT …/crud/fleet/sessions/{session_id}/summary`, a session's own summary through `fleet_set_summary`: plain text of at most 500 characters, audited `fleet.summary`, which every session view shows as untrusted text; a person edits only the summary of a session they own, through core's `PUT /api/v1/fleet/sessions/{session_id}/summary`, and no `fleet-rotator` route writes it; since #8011 `GET …/crud/fleet/targets`, the rotation targets with each credential's name and never a secret, and `POST …/crud/fleet/targets/installation`, which only marks a GitHub secret's target broken or not, as the App's signed webhook says), exchanged for its ServiceAccount token and renewed in process |
| fleet's GitHub secret worker (#8011, #8194) | `tools/go/fleet/ghrotate`, a process of its own of the fleet image; `tools/go/core/internal/secrets/fleet_targets_github.go` has its routes | none | 0 | the "ScadBuddy Fleet" GitHub App's private key, which the chat server refuses to start with. It serves `/healthz` alone, calls core and GitHub's API (`FLEETCHAT_GITHUB_API_URL`, api.github.com unless a test sets it) only, and logs no value. To core: `…/crud/fleet-rotator/targets` routes with a `crud.fleet-rotator` credential that names no machine, exchanged for the ServiceAccount `scadbuddy-fleet-rotator`. Its Deployment, `scadbuddy-fleet-rotator` in eh-homelab/clusters, is at zero replicas and has no key (clusters `main`, 2026-12-24, #8014). It is the only caller to which core reveals a `claude_oauth_token` or `anthropic_api_key` row of the fleet's (scope `fleet` or `both`): `POST …/targets/{id}/credential`, one at a time, only for a target that a person added and turned on, that wants a credential, and that this worker claims; each reveal is audited (`fleet.target-reveal`), and a machine's token is refused every one of its routes (403 `out_of_scope`). Core reveals nothing for a target that is off, that the App lost, or whose secret someone else wrote. Since #8013 it also reads the failed runs of the workflows that a target names, at GitHub, and what they reported as errors is untrusted text: it only makes core cool the credential that the run read (at most 7 days) and let the run's failed jobs run again, once per attempt; a run of a fork's code is left out, and the text itself is never stored. A person adds and changes targets with `/api/v1/fleet/rotation-targets`, which takes a person signed in themselves only (`person_routes_also_allow` opens it to no one), since a target sends a pool credential to every workflow that can read that secret (`tools/go/core/README.md`, "Rotation targets") |
| fleet machine service `fleetd` (#7987) | `tools/go/fleetd/` | none | 0 | none: core's `…/crud/fleet-rotator/` routes (`PUT /machines/{id}` and `PUT /machines/{machine_id}/sessions/{session_id}`, the session registry, #7985; area `fleet-logins`, #7984: `POST /leases`, `PUT` and `DELETE /leases/{credential}`, `POST /leases/{credential}/renew`, `POST /events`, `POST /rotations` and `PUT /rotations/{id}`, and `POST /rotations/{id}/continue` (#7990: core posts its own fixed continue text, holding the hostname the machine reported, from the virtual sender `rotator`, only to the sessions that machine's own rotation names and that have a row on that machine, once each, within an hour of the rotation; the body takes no text, and an `ai_audit` row `fleet.continue` records it); and, since #8612, every session's transcripts and files: `GET …/files`, `POST …/files/uploads` and `…/files/commits`, which store the bytes through the blob store's presigned uploads, so fleetd holds no S3 key, and answer where each upload stands, never a byte; since #9617 `GET …/machines/{machine_id}/swept-sessions`, a read of the ids of that machine's sessions whose uploads core's retention deleted, so fleetd does not send them again; and since #11410 `PUT …/machines/{machine_id}/sessions/{session_id}/archived`, ScadBuddy's archive mark on that machine's own sessions, which stops and deletes nothing, with a `GET` of the same path, `GET …/machines/{machine_id}/archive-pushes` and `PUT …/machines/{machine_id}/archive-pushes/{push_id}`: which sessions core asks the files of, because a person archived or refreshed one, and fleetd's counts of their files and of those not sent, never a byte or a name; and since #11588 `GET` and `PUT …/machines/{machine_id}/unsent-files`, those counts for each of that machine's sessions, never a byte or a name; and since #11495 `POST …/machines/{machine_id}/shells/{shell_id}/start`, which answers a person's shell on that machine once, and `POST …/recording`, which appends its recording and answers whether to stop, never a byte back; and since #11537 `POST …/machines/{machine_id}/login-choice`, which records what came of a person's login choice in each config dir of that machine, never a login). `POST /leases` is the only path by which a secret reaches a machine: core opens a usable `claude_login` with the KEK and answers its `claudeAiOauth` object either to the one lessee, one lease per config dir (a second only for a rotation's successor), each ending 24 hours after its last renew or write-back, or, when no login is free to lease, to each config dir that shares it, on any number of machines at once (a `fleet_login_uses` row, ending after 15 quiet minutes or a release); an adoption (`holds_sha256`, the SHA-256 of a refresh token the dir already holds) reveals nothing, and a held row that is disabled or cooling down is answered with no login (#8611); it seals a write-back under the same AAD as every credential row and never lets one set or change the row's account or put a login of another organization into it; a rate limit cools its account's logins of that organization for at most 7 days; each lease, reveal (`fleet.reveal`), shared reveal (`fleet.reveal-shared`), adoption (`fleet.adopt`), write-back, release and rotation writes an `ai_audit` row, and the fleet chat server's caller `fleet` is refused every one of these routes (`tools/go/core/README.md`, "Area `fleet-logins`"). A person adds a fleet login with core's `POST /api/v1/fleet/logins`, which takes the class `person` in every auth mode: a person signed in themselves, or a delegated session or write token while the setting `person_routes_also_allow` names it (#9412; empty by default; never a service), or, while it names `anonymous` (#9453), any caller with no credential that carries `X-ScadBuddy-Request: 1`, acting as the principal the setting `person_routes_anonymous_as` holds: never a client's value, but the principal of the person signed in themselves who turned `anonymous` on (a break-glass session's is `user:break-glass#break-glass`, on prod the fleet tokens' owner, measured with psql on 2026-12-01); none by default, and then no anonymous caller passes. Only a person signed in themselves changes either setting, never an anonymous caller (`api/settings.py` `_person_routes_by_a_person`). That anonymous caller also reads that principal's fleet transcripts and session files (class `fleet.transcripts`), follows their realtime topic `fleet:session:<id>` from a page on ScadBuddy's own origin (dropped at the next settings change that turns the entry off), reaches the Fleet page's forward, and gives the tmux commands below (spawn, send, capture and the Fleet page's tmux read), so anyone who reaches ScadBuddy past the front door gets that principal's fleet powers; no other route changes for it (`tools/go/core/README.md`, "The person class"); the agent's service caller still writes and reveals no fleet row (#8009). Such a caller also forgets a machine with core's `DELETE /api/v1/fleet/machines/{machine_id}` (#8450): only the person whose token registered it, or any person while the setting `fleet_forget_any_machine` is on (off by default); it releases the machine's lease and deletes its captured logins with their bindings, so a token that registers the id again gets none of them. The same person rules let a person choose the login a machine uses and lock the machine against rotation (`PUT /api/v1/fleet/machines/{machine_id}/login`, #11537, #11538; the setting `fleet_login_any_machine`, off by default): the choice lets that machine's own token lease the one login the person named, while that choice waits, and never one that is bound to another machine, the machine's rescan read carries the id of that login and, since #11548, the ids of the logins a locked machine still rotates among, never a secret, and core leases a machine locked to such a set no other login by itself; and `GET /api/v1/fleet/machine-logins` names the pool's logins by name, email, plan (#11585) and last 4 characters, never a secret: `GET /api/v1/ai/credentials/entries` answers the same to every browser user. The same person rules let a person ask a machine for a rescan (`POST /api/v1/fleet/machines/{machine_id}/rescan`, #9297; the setting `fleet_rescan_any_machine`, off by default, lets any person ask): core keeps only a number on the machine's row, and the machine's own token reads it (`GET …/machines/{machine_id}/rescan`) and records the run (`POST`); a rescan carries no text. Since #9413 a person can give a machine tmux commands (spec `docs/superpowers/specs/2026-12-01-fleet-tmux-sessions-design.md`), and this is remote code execution on that machine by design: a send types text into a live Claude Code session as its user would. Each kind is off until a person turns on its setting (`fleet_tmux_spawn`, `fleet_tmux_send`; only a person changes either, 403 `person_only` for an agent), and only the person whose token registered the machine may give one, unless the setting `fleet_tmux_any_person` (off by default) is on. Core's person routes (`POST /api/v1/fleet/machines/{machine_id}/tmux-sessions`, `POST /api/v1/fleet/sessions/{session_id}/tmux-send` and, since #9904, `POST /api/v1/fleet/sessions/{session_id}/tmux-capture`; they set `auth.Route.PersonAlso` like the other fleet routes, so the callers the setting `person_routes_also_allow` names also pass: a delegated session, a write token, or an anonymous caller acting as `person_routes_anonymous_as`; empty by default, and then only a person signed in themselves) queue the command in `fleet_machine_commands`; a spawn takes only a directory a session of that machine reported (422 `unknown-dir`), and core names the tmux session. A spawn's optional prompt (#10866) is Claude Code's first message in the new session: it takes a send's rules and travels as a send's text does, and fleetd gives it to `claude --` from a tmux buffer that it loads through stdin, so neither the line it types into the new pane's shell nor that shell's history holds the prompt (#10884); the prompt is an argument of the `claude` process, which any user of that machine can read with `ps`. A send's text refuses control characters other than a new line and a tab, so it cannot carry an escape sequence. The text goes from core to fleetd over the machine's own `fleet-rotator` routes, never through fleet chat: the rescan read carries only a count of waiting commands, the list (`GET …/machines/{machine_id}/commands`) carries no text, and the claim (`POST …/commands/{id}/claim`) answers the text once and clears it from the row; a command fleetd did not take in 5 minutes is never given out. `ai_audit` keeps a send's length and SHA-256 (`fleet.tmux-send`), never its text, and each spawn (`fleet.tmux-spawn`), with its prompt's length and SHA-256, never the prompt. An adopt (`POST /api/v1/fleet/sessions/{session_id}/tmux-adopt`, both settings on, audit `fleet.tmux-adopt`) makes fleetd end a session's own process and resume it in tmux, or attach to a background one: it types only the path of `claude`, the session's id and the options that process was started with. A restart (`POST /api/v1/fleet/sessions/{session_id}/tmux-restart`, the same settings, audit `fleet.tmux-restart`, #11598) does the same, and resumes a session that ended with only the path of `claude` and its id. A copy (`POST …/tmux-copy`, the same settings, audit `fleet.tmux-copy`, #11599) opens a copy of a conversation as a new session, with those and the new id core made. Since #11803 a person lists the folders where fleetd keeps a `claude remote-control` server running (`PUT` and `DELETE /api/v1/fleet/machines/{machine_id}/remote-folders`), under a spawn's setting, person check and known directories (a removal needs no setting); a session that server starts is controlled from claude.ai by whoever holds the machine's Claude account. The rescan read carries the list, and the machine's own token reports each server's state and a short reason code (`PUT …/machines/{machine_id}/remote-folders`). Audits `fleet.remote-folder-set` and `fleet.remote-folder-remove`. Since #9904 a capture (`POST /api/v1/fleet/sessions/{session_id}/tmux-capture`, the session page's read-only Terminal view) reads a session's pane with `tmux capture-pane -p -e`: it adds no setting and no permission, as whoever may send to that pane may read it (`fleet_tmux_send`, the same person check, the same route auth). The pane's text can hold secrets: it goes from fleetd to core in the command's result, and to the person in the read that deletes the row; an unread capture is deleted at its expiry with the expired sends' texts; no audit or log holds it, and fleetd types nothing for it. fleetd types only into the pane of a session whose process it found in `/proc` under that pane, starts `claude` only in a directory under its user's home, and runs nothing with `--no-tmux`. The setting `fleet_remote_control_after_rotation` (off by default) has fleetd type core's fixed `/remote-control` into each of the rotated dir's sessions in tmux after a rotation, and record the result per session (`PUT …/rotations/{id}/remote-control`, audit `fleet.remote-control`); it takes no text. Since #9063 a machine's token may also create a fleet login: `POST …/machines/{machine_id}/logins`, a capture of a config dir's login that is not in the pool, only for a machine it owns and only while the setting `fleet_capture_logins` is on (off by default; else 409 `capture-off`), and at most `CapturePoolMax` captured rows in the pool, with no cap per machine (409 `capture-cap`; `tools/go/core/README.md`), so a machine token cannot fill the credential cap. Core makes only a `claude_login` of scope `fleet`, sealed as every credential row, whose login names the body's account, bound to that machine (`fleet_login_machines`, one per machine, account and organization, never per email; a later capture replaces the stored login only when it is newer, and never on a row a person disabled, 409 `login-disabled`), audits `fleet.capture`, and answers no secret. A machine token creates nothing else: no other kind or scope, no row for another machine, and no read of a login but through its own lease or use. A bound row is its machine's only: every other machine's lease, shared pick and adoption skip it, and its write-back, renew, release and event on it are 403 `machine-bound`; a login a person adds stays shared across machines. `fleetd` sends a `fleet`-scope personal access token (`tools/go/fleetd/README.md` `--token-file`, #8041), which these routes take and the machine `PUT` records as the machine's owner (`fleet_machines.token_id`); each lease, event and rotation route names a machine the token owns; `POST /virtual-messages` (free text to any agent) stays service-only, and a `fleet` token reaches no other route. No service credential writes a machine's rows: a `crud.fleet-rotator` one is the in-cluster secret worker's alone, exchanged for its ServiceAccount `scadbuddy-fleet-rotator`, and core refuses it these routes (403 `no-machine`). The bootstrap secret per machine is retired (#8367): the API skips a file `fleet-rotator` or `fleet-rotator.<machine>` in `SCADBUDDY_SERVICE_BOOTSTRAP_DIR` with a warning, and a CHECK on `service_credentials` refuses the row. Each machine row has one owner, the `fleet` token that registered it (`fleet_machines.token_id`), and core lets it write only its own machines and their rows of sessions; a row moves only from a dead token to a new token of the same person (`tools/go/core/README.md`) (one row per session and machine, so no machine writes another machine's row of a session). |

The grant lists are today's state. They describe the per-caller roles of PR #5210, which
#5295 supersedes. The agent grants nothing since #6501; on separate roles the API's role must own the `ai_*` tables.

## Where untrusted code runs

Untrusted code is code that a template author, a plugin, a remote server or the model
controls.

| Untrusted code | Where it runs | Its guard | Can it reach SQL? |
|---|---|---|---|
| A template's `pipeline/` Python | the render worker pod, a child of the worker, same uid 10001 (`scadbuddy-render.yaml:121`) | an environment allowlist (`backend/scadbuddy/workflows/template_process.py:107`), its own process group (`:138`), a kill on timeout (`:149`, `:51`). No seccomp or Landlock rule; only the pod's egress policy (`networkpolicy-render.yaml`) limits its network. | No. The render pod holds no database secret and no KEK, and its egress policy names no Postgres peer (`networkpolicy-render.yaml`; measured 2026-11-14). What a process with the worker's uid can still reach (it can usually read `/proc/<ppid>/environ` and the worker's memory) is the worker's 15-minute credential (`crud.render`, and `crud.blobs` since #8584) and the S3 keys, never a Bambuddy key: the settings route answers none (`api/crud_render.py` `withheld`, #5298 final review, #7882). With the credential it can call only the render CRUD routes and core's area `blobs`, where it can store a content object of a `piece`, an `output` or a mesh repair's `repaired` file only (`blobstore.CallerUploadKinds`; the API records a `repaired` blob as a file's repair only from the output of that file's own run, with its SHA-256, size and a row written after the run was scheduled, `backend/scadbuddy/slicing/mesh_repair.py` `MeshRepairs._kept`, #10217), as bytes core has hashed (indexed under `<kind>-<sha256>`, never a key of its choosing), and through the blob index it can write only a render job's own pieces (`RENDER_KEY`), touch only those, the library objects and snapshots, and forget a library object only when the API cannot read it either. It writes an output only while that output's job runs (`_open_jobs_only`). A ref must name the object its kind and SHA-256 give, and the API reads and hashes its object unless a row the API verified names it (`_verified`, `store_blobs.verified_at`, #6233). Every render job still writes into one key space, so it can still overwrite another template's pieces, or the outputs of a job that runs at the same time, with true bytes of its own (Known gaps 8). With the S3 keys it can overwrite or delete any object in the bucket. #5296 moves template Python out of the worker's pod. |
| OpenSCAD source | the render worker pod; the API pod (the editor's parse check, the schema export, preset writes) | a Landlock filesystem ruleset (`backend/scadbuddy/render/confinement.py:3-17`, `render/sandbox.py`). No network rule. | Low. The language has no socket call. In the API pod it runs with the uid of a process that holds the owner secret; the render pod holds none. |
| `openscad-lsp` | the API pod (`backend/scadbuddy/library/lsp.py`) | seccomp: no socket except `AF_UNIX` (`backend/scadbuddy/editor/nonet.py:3-6`) | No TCP. It shares a uid with the API, which holds the owner secret. |
| Claude Code and its tools | the agent worker pods, a child of the agent | tiers in `canUseTool` and a `PreToolUse` hook; file tools confined to the session directory, except that `Read` and `Grep` may also reach the session's own `tool-results` directory in the Claude Code config dir (#5542) (`agent/src/harness/confine.ts`); Bash and PowerShell `off` in the pod (`agent/src/access/nativeBuiltins.ts`); where the deployment sets `SCADBUDDY_SANDBOX_*`, the session's own Bash and PowerShell run in a sandbox pod of its own with no secret (#5864, `docs/ai/security.md`); the model credential behind a loopback gateway (`agent/src/gateway/server.ts`) | Only with Bash on: the pod holds no owner database URL and no KEK since eh-homelab/clusters#3965 (#5299 step 12), but holds the `agent` credential's proof and the Temporal client. |
| A plugin package approved with `allow_refused` | the agent worker pods | the approval of its pin only. It can switch Bash on, at `outward` (`agent/src/access/nativeBuiltins.ts` `nativeBuiltinTools`), in the pod; where a sandbox is set up (#5864), the Bash it gets runs in the session's sandbox pod instead. | No database secret or KEK: eh-homelab/clusters#3965 removed both from the agent's pods (#5299 step 12). It can still read the `agent` service credential and use the Temporal client (#5299 D10). |
| Flow scripts (Monty) | the projects worker (`backend/scadbuddy/workflows/project.py`) | the interpreter; host functions only; outward calls need an approval | No. |
| Workflow scripts (QuickJS) | the agent (`agent/src/background/workflowRunner.ts`) | the interpreter; each `agent()` call is a child chat | No. |
| Template UI modules | the browser | a shadow root; `default-src 'none'; sandbox` on the served files (`backend/scadbuddy/api/template_ui.py:45-49`) | No. |
| 3dfilamentprofiles.com pages (JavaScript in Chromium) | the profile-fetch browser pod (`scadbuddy-profile-fetch-browser`, #6625, #6780), a headed Chromium that is a child of the browser service | Chromium's own sandbox (the code never passes `--no-sandbox`), an environment allowlist for the browser (`backend/scadbuddy/profile_fetch/site.py` `browser_env`), the pod's network policy (egress DNS and public 443 only, plan Decision 14; ingress from the worker's pods only). The pod holds the 3DFP login and the RPC token, and no CRUD credential, no proof and no Temporal or API address (`backend/scadbuddy/profile_fetch/browser.py`); it is no Temporal worker, and its policy has no rule to Temporal or the API (#6780). It runs a Localhost seccomp profile and a confining AppArmor profile of its own (#6779, "Browser and parser pod profiles" below), not `Unconfined`. | No: the pod holds no database secret and no CRUD credential, and reaches neither Temporal nor the API. The worker reads its answers as untrusted (`profile_fetch/remote.py`). |
| A remote desktop a person opens (#11898) | the desktop service (`tools/go/fleetdesktop`), which connects from inside the cluster to the host and port the person typed | Off by default: the setting `fleet_desktops`, changed only by a person. Only a person signed in themselves opens, sees or uses one (no delegated session, token or anonymous caller, whatever `person_routes_also_allow` says), and only their own; an open one is checked again every 15 s for its caller and the setting, and its input socket opens only from ScadBuddy's own origins. The service refuses the cluster's own networks. A password goes from the browser through core to the service, over TLS as far as the gateway and again from core to the service, and is in no row, event, audit, log or error. Each open, refusal and close is audited with the host, port and user name (`tools/go/core/internal/fleet/desktops.go`) | An RDP machine's certificate is trusted at the first connect; a saved connection keeps it, and a later open compares it. VNC has no such check, and many servers send its picture and input with no encryption: they cross the home network as they are |
| Remote MCP servers, `http_request` targets | outside the cluster, reached through the agent | the loopback forwarder; results wrapped as untrusted data | No. |
| Fleet chat messages (text other Claude Code sessions wrote) | not run: stored by core and relayed by the fleet chat server (`tools/go/fleet`), which holds `crud.fleet`, to the sessions that read their inbox | `fleet_inbox` and the inbox resource start with a line that says the text is untrusted data written by other agents (`tools/go/fleetchat`); its credential reaches only the `fleet` area. The internet reaches only `/github/webhook`, through the SSO host's public Exact route (eh-homelab/clusters#4432), which the webhook signature check (`X-Hub-Signature-256`, an HMAC with the webhook secret) guards. Every other path has no auth of its own and is open to the LAN and the cluster only: anything on the LAN may call it (the owner's decision of 2026-11-26). A NetworkPolicy that admits ScadBuddy's pods, the LAN's Gateway and, for `/github/webhook`, the SSO host's Pomerium proxy guards it (eh-homelab/clusters `networkpolicy-fleet.yaml`). Once configured, the pod also holds the "ScadBuddy Fleet" GitHub App's private key and the webhook secret; each Actions secret write uses an installation token minted for that one secret's repository or organisation (`tools/go/fleet/ghsecrets`) | No: the text is data, and the server has no SQL client. |
| A session the assistant or an MCP client asks to start on a fleet machine (#9454) | the person's machine: Claude Code in a tmux session, as the user fleetd runs as, with the prompt the agent wrote | Off by default: needs the settings `fleet_tmux_spawn` on and `person_routes_also_allow` naming `delegated`, both changed only by a person. Core queues it only after a person approved that exact machine, directory and prompt in the UI (an HMAC of them is checked), and it acts for that person, who must own the machine unless `fleet_tmux_any_person` is on (`tools/go/core/internal/fleet/assistant_start.go`). Core believes the agent service's word on who approved, as for every pending action. The prompt is audited by length and SHA-256 | No |
| A command or shell a person opens on a fleet machine (#11495) | the person's machine, as the user fleetd runs as, in a tmux session that `fleetd shell` records | Off by default: the setting `fleet_tmux_shell`, changed only by a person. Only a person signed in themselves opens one (no delegated session, token or anonymous caller, whatever `person_routes_also_allow` says). A direct MCP client may ask for one (`fleet_shell_open`, `fleet_command_run`, #11773) while `person_routes_also_allow` names `delegated`: such a person approves each one in the UI, where they read the machine, the directory and the whole command, and it opens as theirs; only a direct MCP caller may ask, never an assistant session, whose turn another browser caller may have written; the asker reads the end of a command's output with credentials redacted by shape, so a secret of another shape reaches the MCP client that asked, and every secret does when a person who may read that shell approves its call with `unredacted` (#11815, #11837). A shell opens on a machine their own token registered, or on every machine while `fleet_tmux_any_person` is on. Each is recorded (what is typed only when chosen at the open) and stored **in plain text** in the S3 bucket at `fleet/shells/<id>/…`; it may hold secrets. The person who opened it and the machine's person read it (`tools/go/core/internal/fleet/shell.go`); each open, stop, archive, delete and read is audited, a command by length and SHA-256. A recording is served with `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`, and the page draws it only in its terminal emulator | No |
| Claude Code transcripts and session files (#8612: every session's `transcript.jsonl`, its subagents', its pasted uploads, the pastes its prompts named, its scratchpad and task outputs, and, since #11878, its large tool outputs, pasted pictures, plans, task lists, set-aside transcripts and its project's auto memory, which hold tool output and may hold secrets) | not run: off by default (core refuses every upload, 409 `uploads-off`, until the setting `fleet_session_files_upload` is on, Settings › System › Administration); when on, fleetd uploads them from each machine and core stores them **in plain text** in the S3 bucket at readable keys (one prefix per session, `fleet/sessions/<session>/…`; `tools/go/core/README.md` "A session's files"). Nothing is scrubbed | Core's read routes give them to the session's person, whose machine wrote the session first (`fleet_session_owners`; another person's machine is refused the session and its files, 403 `session-of-another-person`), signed in or with a `transcripts` access token of theirs, and to services that person granted (`fleet_transcript_grants`, none by default); the agent and the fleet chat server read none unless granted; fleetd's `fleet` token writes and never reads back. Outside those routes, anyone with read on the bucket (the store's S3 keys, which the API and the render worker hold) or a presigned GET a read route handed out (10 minutes) reads them; at-rest encryption is the provider's. On the API's origin each file is served as an attachment under `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`, and only an inert media type is named (else `application/octet-stream`), presigned GETs too, so a stored HTML or SVG file runs no script there | No: they are data. A consumer that feeds them to a model or a tool takes them as untrusted text written by other sessions and their tools. |

## Zones

| Zone | Entered by | Guard | Gap |
|---|---|---|---|
| The API on 8080 (`/api/v1/*`) | the gateway and Pomerium routes, and pods named in the API's ingress policy (clusters `networkpolicy-agent.yaml`) | `AuthGate` resolves the caller and refuses nothing itself (`backend/scadbuddy/auth/gate.py:4`); `auth/check.py` refuses only in `enforce` | The deployment sets no `SCADBUDDY_AUTH_MODE` (`scadbuddy.yaml`; checked live), so it runs the default `off` (`backend/scadbuddy/core/settings.py:248`). Anyone who reaches the API is the anonymous browser principal. |
| Pomerium's signed identity, `X-Pomerium-Jwt-Assertion` (#9444) | every client that reaches the API: Pomerium sets the header on its own routes, and any client on the LAN host or in the cluster can send one | Off by default. While the stored setting `front_door_identity` is on, a request with no ScadBuddy session or bearer is a person signed in (session kind `front_door`) only when the JWT verifies: an ES256 signature by a key of the JWKS that `front_door_jwks_url` names (https only), `iss` and `aud` equal to `front_door_issuer` and `front_door_audience`, `exp` and `iat` within 60 s, and an `email` that `front_door_people` lists. The principal is the one the person's entry names. A session or a bearer always wins. A header that does not verify is anonymous and logged once per source in 10 minutes, without the token (core `tools/go/core/internal/auth/frontdoor.go`, Python `backend/scadbuddy/auth/front_door.py`, the shared vectors in `backend/tests/fixtures/auth-vectors.json` `front_door`). Only a person signed in with a ScadBuddy `login` or `break_glass` session changes the settings, in every auth mode (`api/settings.py` `_front_door_by_a_person`): an anonymous caller, an agent, a token, a service, a delegated session and a front-door caller are refused 403 `person_only`, so no one picks an existing principal for a header they sign. On prod, which has no login, the bootstrap is a break-glass session. The header must never be trusted unsigned: the LAN host reaches the API without Pomerium (clusters `httproute.yaml`). | ScadBuddy trusts Pomerium's signing key and its email check: whoever holds that key, or passes Pomerium's policy with a listed email, acts as the mapped person until the JWT's `exp` (Pomerium writes now + 5 minutes, pomerium v0.33.1 `headers_evaluator_evaluation.go` `getJWTPayloadExp`). A JWT that leaks from a request is good for those minutes from any host, as no nonce or binding ties it to a connection. Pomerium passes the header only when the route sets `pass_identity_headers` (`config/envoyconfig/routes.go` `getRequestHeadersToRemove`); on 2026-12-01 the `scadbuddy` route did not (clusters `cluster-apps.yaml`, read with `gh`). |
| `/api/v1/internal/*` (outputs, library, blobs, workspace-blobs) | any pod that the API's ingress policy admits | each group takes only a service credential of its scope, in `enforce` only (README "The print worker (#1060)"); the blob routes also need a transfer token (`backend/scadbuddy/api/internal_blobs.py:5-6`) | In `off`, internal by path only. `POST /uploads` writes (`backend/scadbuddy/api/internal_workspace.py:16-18`, `:90-92`). #5297. |
| The agent's `/mcp`, `/mcp/workspace/` and the plugin feed's three reads (`/api/v1/ai/plugin-feeds/{feed}/marketplace.json`, `…/plugins/{name}/versions/{version}/{file}`, `…/plugins/{name}/archives/{file}`) on 8081 | the internet: the public URL serves exactly these with no sign-in at the ingress (eh-homelab/clusters#4017, merged 2026-11-25; the feed narrowed to its three reads by eh-homelab/clusters#4368), and the LAN gateway | the bearer check in `authenticate()` (`agent/src/auth/authenticate.ts`): an `sbmcp_` token, or an OIDC access token while OIDC is on. The feed's Settings routes under the same prefix (`GET …/{feed}`, `PUT`/`DELETE …/{feed}/packages/{name}`) take no token: they are guarded only by the Origin/Host allowlist (next row), so they must stay behind the front door | In `disabled` mode `/mcp` and the feed reads serve every caller as `anonymous`, up to `mcp_anonymous_cap` (`agent/src/auth/authenticate.ts`); `/mcp/workspace/` refuses that mode (`agent/src/mcp/uploads.ts`). Measured 2026-11-25: prod is in `bearer` mode; with no token `/mcp` answers 401 and the feed's `marketplace.json` 401. Before #4368, the whole prefix was public, and `GET …/plugin-feeds/default` answered 200 with no credential. |
| The agent on 8081 (settings, approvals, sockets) | the same front doors | an Origin and Host allowlist, which a TCP peer can forge (`agent/src/routes/guard.ts:48-49`) | The browser principal approves any outward call (`agent/src/approvals/service.ts:719`). #5297. |
| Postgres `scadbuddy-db` on 5432 | any pod in the cluster | passwords; no pod with an egress policy admits Postgres: the render, print and projects pods' policies name no Postgres peer (measured 2026-11-14), and the agent worker's and agent-durable's lost theirs with their database secrets (eh-homelab/clusters#3965, `networkpolicy-agent-durable.yaml`) | No NetworkPolicy selects the CNPG pods (checked live). Any pod can try to log in. eh-homelab/clusters#3182. |
| Temporal frontend on 7233 | pods named in its ingress policy (clusters `networkpolicy-temporal-v2-frontend.yaml`) | that policy; payloads of `session-*` and `flow-*` workflows sealed per subject | No mTLS (clusters `temporal-cluster-v2.yaml:237`). A pod in the list is a full client. |
| S3 (DO Spaces) | the API and the render worker, with the store's S3 keys (the render worker gets them from the API's CRUD route); the slicer, through presigned URLs; since #8584 the render worker uploads its pieces and outputs, and since #10217 its mesh repairs' repaired files, through core's area `blobs` (a presigned PUT to a staging object, then a commit that checks the bytes), and still reads, checks and deletes objects with the keys; since #10278 the print worker keeps and reads its layouts (kind `layout`) through two routes of the same area, which carry the bytes themselves, so it gets no URL of the store | the slicer and the print worker hold no store secret; the keys reach no other pod | The keys open the whole bucket: template Python in the render pod can reach them (see "Where untrusted code runs") and overwrite or delete any object, every service's. #5296. Since #8612 the bucket also holds every fleet machine's Claude Code transcripts and session files in plain text (`fleet/`), which those keys read too. |

### Activity inputs are untrusted

Every client of the Temporal namespace can start an activity on any queue: a workflow's
activity, or a Standalone Activity with no workflow. The render worker, which runs template
Python, is one such client. So an activity's input is untrusted data. An activity that
touches footage, attachments, blobs or a seal never takes a key, a hash, a path or a status
from its input. It takes an id, reads the rest from rows its own service wrote, and checks
the row's state first; or its input and answer are sealed under a key that no untrusted pod
holds. Examples:

- `camera_presign`, `camera_export`, `camera_timelapse` and `camera_still` are sealed under
  `SCADBUDDY_CAMERA_PRESIGN_KEY` (`backend/scadbuddy/camera/presign_seal.py`).
- A printer's camera still (#9925, `tools/go/core/internal/printrecordings/still.go`): core's
  `camera_still_keep` takes only the printer's id. It reads the segment from
  `camera_segments`, checks the recorder's file against the hash and size in the sealed
  answer, and names the blob by its bytes' hash. A rogue start can only make that printer's
  still of its newest footage.
- A print's timelapse (#7331, `tools/go/core/internal/printrecordings/timelapse.go`): the
  steps of the workflow `PrintTimelapse` take only the recording's id and the run's id.
  Only the authenticated route sets a timelapse `pending`, with a new run id
  (`timelapse_run_id`). `print_timelapse_plan` moves only a kept recording's `pending` run
  to `running`. `print_timelapse_make` rebuilds its plan from the database and checks it
  (`checkPlan`) before it seals a request, so it is no seal oracle. It records the kept
  file on the recording's row. `print_timelapse_attach`
  (`backend/scadbuddy/camera/timelapse_attach.py`) and `print_timelapse_done` read that
  file from the row. The make, attach and done steps write nothing unless the recording is
  kept, its `timelapse_status` is `running` and its run id is the input's;
  `print_timelapse_failed` marks only the input run's `pending` or `running` timelapse
  failed. The run id binds a step
  to its run; a client that can read the workflow's history can read it too.

## What each pod holds

From the clusters manifests at `3618296a`; replicas and policies checked live. The render,
print and projects rows are from `341bcca2` (2026-11-14, see "How this was measured").

| Pod | KEK | Database secret | Bambuddy key | Egress policy | Read-only root |
|---|---|---|---|---|---|
| API and agent sidecar, 3 | the API: yes (`scadbuddy.yaml`). The agent container: no, since eh-homelab/clusters#3965 (#5299 step 12): the API seals and opens every agent secret and answers each plaintext or derived key to the `agent` credential from a route for that purpose, audited (#5299 step 4, #5342, area `keys`) | owner, in the API container only (measured 2026-11-22) | yes (`scadbuddy.yaml:342-351`) | none | API no (`:515`), agent yes (`:746`) |
| agent worker, 3 | no, since eh-homelab/clusters#3965 | none | no | public 443 and 80, the gateway VIP, Temporal, the API (`networkpolicy-agent-worker.yaml`; Postgres removed in #3965) | yes |
| render, 2 | no (the worker reads none, #5298) | none, and no role `scadbuddy_render` | no: no Bambuddy key either, since #7882 the API's CRUD route answers none (#5298 final review) | an allowlist with no Postgres peer (`networkpolicy-render.yaml`) | no |
| print, 1 | no: the API opens a printer's access code and a virtual printer's sealed one, says whether it can open them (the LAN path's gate, `bambuddy/print_run.py` `_registry_path`), and mints a LAN print's read URL of a native slice's file (#5298 Task 33) | none, and no role `scadbuddy_print` | yes (`scadbuddy-print.yaml`) | an allowlist with no Postgres peer (`networkpolicy-print.yaml`) | no |
| projects, 1 | yes (`SCADBUDDY_SECRET_KEY_FILE`, `scadbuddy-projects.yaml:150`), for its flows' sealed payloads | none, and no role `scadbuddy_projects` | no | an allowlist with no Postgres peer (`networkpolicy-projects.yaml`) | no |
| agent-durable, 0 | no | none | no | no Postgres rule (`networkpolicy-agent-durable.yaml`) | yes |
| slicer, 1 | no | none | no | public 443, Temporal, the API, OTLP (`networkpolicy-slicer.yaml`) | yes |

Every ScadBuddy pod runs as uid 10001, non-root, with `allowPrivilegeEscalation: false`
and all capabilities dropped. The intake sandbox and the profile-fetch browser pod run Localhost
seccomp and AppArmor profiles of their own (next section). Both proxy
settings trust the whole pod CIDR: `SCADBUDDY_TRUSTED_PROXIES` and
`SCADBUDDY_AGENT_TRUSTED_PROXIES` are `10.42.0.0/16` (`scadbuddy.yaml:340-341`, `:593-594`).

## Browser and parser pod profiles

Two pods run untrusted input inside user namespaces: the intake sandbox (a customer's file,
#6133) and the profile-fetch browser pod (3dfilamentprofiles.com pages in Chromium, #6625;
the browser moved out of the worker's pod in #6780, and the worker runs the runtime's
default profile).
Both ran seccomp `Unconfined` with an AppArmor profile that was `unconfined` plus `userns,`
until #6779. Now each runs a Localhost seccomp profile and a confining AppArmor profile of
its own, from `deploy/security/`:

| Pod | Seccomp file | Added to the runtime's default | AppArmor profile |
|---|---|---|---|
| `scadbuddy-intake-sandbox` | `seccomp/intake-sandbox.json` | `unshare` with exactly `CLONE_NEWUSER\|CLONE_NEWNET\|CLONE_NEWNS\|CLONE_NEWPID`; `mount` | `scadbuddy-intake-sandbox`: the default plus `userns,` and the launcher's six mounts in place of `deny mount,` |
| `scadbuddy-profile-fetch-browser` | `seccomp/profile-fetch.json` | `clone` whose namespace flags are exactly `CLONE_NEWUSER`, exactly `CLONE_NEWUSER\|CLONE_NEWPID\|CLONE_NEWNET`, or exactly `CLONE_NEWPID`; `unshare` with exactly `CLONE_NEWUSER`; `chroot` | `scadbuddy-profile-fetch`: the default plus `userns,` (it keeps `deny mount,`) |

The runtime's default is what the kubelet's `RuntimeDefault` gives a pod that drops every
capability on the nodes, which run containerd 2.2.7-k3s1 (node status, read with kubectl
on 2026-11-20). Its seccomp profile is containerd v2.2.7's `DefaultProfile` with no
capabilities ([contrib/seccomp/seccomp_default.go](https://github.com/containerd/containerd/blob/v2.2.7/contrib/seccomp/seccomp_default.go));
k3s-io/containerd v2.2.7-k3s1 has the same file (same git blob). The JSON was generated by
calling that function from a Go program and printing its result. Its AppArmor profile is
containerd's `cri-containerd.apparmor.d` template
([contrib/apparmor/template.go](https://github.com/containerd/containerd/blob/v2.2.7/contrib/apparmor/template.go)),
which the two profiles copy on ABI 4.0, the first ABI with a `userns` rule
([AppArmor wiki](https://gitlab.com/apparmor/apparmor/-/wikis/unprivileged_userns_restriction)).
The nodes run `kernel.apparmor_restrict_unprivileged_userns=1` (clusters
`apparmor/scadbuddy-intake-sandbox`, read in a prod pod on 2026-11-15), which stays on.
eh-homelab/clusters `applications/scadbuddy/apparmor-loader.yaml` installs both kinds on
every node, and its copies are these files, byte for byte (the same sha256).

How it was measured: a temporary workflow on a GitHub-hosted `ubuntu-24.04` runner (kernel
7.0.0-1014-aws, AppArmor parser 4.0.1, Docker 28.0.4 with containerd 2.4.2 and runc 1.5.3;
the nodes run kernel 6.8 and AppArmor 4.0), run
[44816447042](https://github.com/eh-homelab/ScadBuddy/actions/runs/44816447042) on
2026-11-20. It ran the deployed images (`scadbuddy-profile-fetch:sha-ab0f85c` and
`scadbuddy:sha-ab0f85c`, by digest) as the pods run them: their uid, a read-only root, no
capabilities, no new privileges, the restriction sysctl at 1, each profile loaded with
`docker run --security-opt seccomp=<file> --security-opt apparmor=<name>`. Chromium was
launched as `profile_fetch/site.py` launches it (headed under Xvfb, `chromium_sandbox=True`,
the allowlisted environment) and opened `chrome://sandbox`; the intake sandbox was started
as its Deployment starts it and sent one STL check. What it showed:

- The runtime's default seccomp profile, with either AppArmor profile: Chromium's launch
  fails with "No usable sandbox!", and the intake sandbox exits 3 ("unshare(CLONE_NEWUSER |
  CLONE_NEWNET | CLONE_NEWNS | CLONE_NEWPID): Operation not permitted").
- The pod's own seccomp file and AppArmor profile: Chromium reports "You are adequately
  sandboxed." (Layer 1 Namespace, PID and network namespaces, Seccomp-BPF with TSYNC) and
  runs a page's script; the intake sandbox serves and answers the check with 200, its
  verdict's `isolation` null.
- Each addition is needed: with any one rule of the table taken out, Chromium does not start
  ("No usable sandbox!" without `clone` `CLONE_NEWUSER` or `unshare`, "Zygote could not
  fork" without `clone` `CLONE_NEWPID`, "Failed to receive hello message from zygote"
  without `chroot`, the browser closed without the three-flag `clone`), and the intake
  sandbox exits 3 without `unshare` or `mount`. With the default's discovery run (the default
  with `SCMP_ACT_LOG`), Chromium also called `io_uring_setup` and `io_uring_enter` (the
  Playwright driver) and the intake parser called `mbind`; both work when these are refused,
  so neither is added.
- The intake sandbox's AppArmor mounts are needed: under the profile-fetch profile, which
  keeps `deny mount,`, it exits 3 ("mount(MS_REC | MS_PRIVATE): Permission denied").
- Calls outside the profiles are refused. In each image, under its pod's profiles,
  `keyctl` and `userfaultfd(UFFD_USER_MODE_ONLY)` answer `EPERM` (both `ok` under the old
  pods' settings), `clone3` answers `ENOSYS`, and an `unshare` with flags other than the
  allowed ones answers `EPERM`. Under the profile-fetch AppArmor profile alone (seccomp
  unconfined) a `mount` of a tmpfs in a new user and mount namespace answers `EACCES`; under
  the old profile it succeeded.
- Two informational results: Chromium starts under the pod's seccomp file with containerd's
  own default AppArmor profile too, since that profile's ABI 3.0 does not mediate user
  namespaces, and fails ("No usable sandbox!") under AppArmor `unconfined`, which the
  restriction sysctl moves into `unprivileged_userns`. The pods name their own ABI 4.0
  profiles, so the `userns` grant is explicit.

What stays unverified: the runner is not a node. Its kernel (7.0) and Docker differ from the
nodes' kernel 6.8 and the kubelet with containerd 2.2.7; containerd reads a Localhost file
into the OCI seccomp struct (`contrib/seccomp/seccomp.go` `WithProfile`) as Docker does, but
no pod has run these profiles yet. The intake sandbox's profiles were measured with its
check of one small STL file, not every format.

CI keeps it measured. ci.yml's `profile-fetch-image` job runs the driver tests
(`tests/profile_fetch/test_site.py`, Chromium with its sandbox on) under
`seccomp/profile-fetch.json` and the AppArmor profile `scadbuddy-profile-fetch`, and
`backend-pytest` shard 1 runs the intake confinement tests under
`seccomp/intake-sandbox.json` and then the sandbox and one check under both its profiles,
each with the restriction sysctl at 1. A change under `deploy/security/` selects both
lanes. Change a profile here first, then copy it to eh-homelab/clusters with its sha256
(the loader's lists; that repo's policy check fails a build where they differ).

## Known gaps

1. One process is given a Postgres secret, the owner's: the API (the table above). The agent
   sidecar and the agent worker hold neither it nor the KEK since eh-homelab/clusters#3965
   (#5299 step 12), and agent-durable holds neither. The render, print
   and projects workers hold none, and their roles are gone (#5298; measured 2026-11-14,
   after eh-homelab/clusters#3555, #3566 and #3578). Of the workers, only the projects
   worker mounts the KEK, until #5342. The API still revokes `scadbuddy_render`,
   `scadbuddy_print` and `scadbuddy_projects` at every start where they exist; the agent
   revokes nothing since #6501.
2. The agent runs no SQL (#5299 step 12): its data and its reads of the backend's tables go
   through CRUD routes. Its old role is dropped (eh-homelab/clusters#3965), and the API
   would revoke it at a start where it exists again (PR #6906).
3. Template Python shares a pod and a uid with the render worker, so it can reach the
   worker's credential (`crud.render`, and `crud.blobs` since #8584) and the S3 keys (not tested); the CRUD route
   answers it no Bambuddy key (#7882). With the S3 keys it can overwrite or delete any object in the bucket. The
   pod holds no database secret, and its egress policy names no Postgres peer. #5296.
4. An `allow_refused` plugin package can read the `agent` credential and the Temporal client
   in the agent's pods (#5299 D10); they hold no owner URL or KEK since eh-homelab/clusters#3965.
5. The API runs in `off`, so `/api/v1/internal/*` and the agent's 8081 routes are open to
   any pod that reaches them.
6. Postgres has no ingress policy. The API pod has no egress policy.
7. agent-durable runs no worker, and mounts no owner URL and no KEK.
8. All render jobs share one key space in the blob index, and every render worker uses
   one credential, so the API cannot tell which job sends a write. #6233 narrowed what
   that credential writes (`api/crud_render.py`). A put, swap or mark of an
   `output-<job>-<n>` key is refused unless that job is pending or running
   (`_open_jobs_only`), so a settled job's outputs, which a person saves and prints,
   are not rewritten. A put or swap of a ref is refused unless the ref names the object
   its bytes are stored as (on S3 `object_key(prefix, kind, sha256)`, on the local
   backend `kind/sha256`; on Bambuddy, whose ids the bytes do not name, a file that no
   row of another kind names), checked before any read, so a render key cannot be
   pointed at another service's object and read as a piece. Then the API reads the
   object from its own store and checks the ref's SHA-256 and size, unless a row the API
   verified (`store_blobs.verified_at`, set only by `_verified`, cleared when a write
   points the row at another object) names it. So the API checks a ref's bytes when it
   first reads its object, and a row from before #6233 is read once on its next reuse.
   After that check the S3 keys (gap 3) can still rewrite the object, and a verified row
   is not read again until a write points it at another object. On Bambuddy a library file that no row names at all (one a person put
   there) is not covered by that check. What is left: a piece's key is computable from
   its template, revision and parameters (`workflows/models.py` `piece_key`; an `act-`
   key likewise, `template_out_key`), not from its bytes, so a render credential can
   still point another template's piece, or an output of a job that runs at the same
   time, at true bytes of its own. A delete or stale delete of a render key is not bound
   to its job: the worker forgets a row whose object it cannot read, and a delete
   stores no bytes (with the S3 keys, gap 3, it can delete any object anyway). #5296
   removes the main way template code reaches the credential.

## The target and the order of work

The CRUD service is the only process with a database secret, and nothing untrusted runs in
its pod. Every other process calls it over HTTP with a short-lived service credential.
Untrusted code runs in a pod that holds no secret and has no route to Postgres. There are
two exceptions. The first is a token that authorizes calls to that sandbox and nothing else
(the intake sandbox's RPC token, #6133), so a leak reaches nothing beyond the sandbox. The
second is the profile-fetch browser pod (#6625, #6780): it runs untrusted web content (the
pages of 3dfilamentprofiles.com, in a Chromium that its own sandbox confines) and holds the
3DFP login, which its browser types, and an RPC token that authorizes calls to it and
nothing else. It holds no CRUD credential and reaches neither Temporal nor the API, so a
renderer exploit reaches the 3DFP account and the browser service, not Temporal, the CRUD
routes or Postgres. The profile-fetch worker, a Temporal worker with one `profile-fetch`
CRUD credential, runs no browser: it sends each step to the browser pod and reads every
answer as untrusted.

Today (each line into Postgres is a connection; the dotted one crosses into the other
service's tables; the render, print and projects workers call the API over HTTP, #5298, and
the agent services too, #5299 step 12):

```mermaid
flowchart LR
  API[API<br/>owner role] --> DB[(Postgres<br/>91 backend + 46 ai_* tables)]
  R[render worker<br/>no database client] -- HTTP + credential --> API
  P[print worker<br/>no database client] -- HTTP + credential --> API
  J[projects worker<br/>no database client] -- HTTP + credential --> API
  A[agent sidecar + worker<br/>no database client] -- HTTP + credential --> API
  API -.reads/writes 40 ai_* tables and two sequences.-> DB
```

The target:

```mermaid
flowchart LR
  subgraph untrusted[Sandbox pods: no secret but an RPC token to itself, no route to Postgres]
    T[template Python, openscad]
    C[Claude Code tools, plugins]
    X[intake sandbox<br/>customer file parser]
  end
  I -- HTTP POST /check + RPC token; answers read as untrusted --> X
  R[render worker] -- HTTP + credential --> CRUD
  P[print worker] -- HTTP + credential --> CRUD
  J[projects worker] -- HTTP + credential --> CRUD
  A[agent services] -- HTTP + credential --> CRUD
  S[storefront<br/>public host] -- HTTP + credential --> CRUD
  I[intake worker<br/>customer files] -- HTTP + credential --> CRUD
  subgraph web[Second exception: web content and the 3DFP login; no credential, no Temporal]
    FB[profile-fetch browser<br/>3DFP web content]
  end
  F[profile-fetch worker<br/>no browser] -- HTTP RPC + RPC token; answers read as untrusted --> FB
  F -- HTTP + credential --> CRUD
  CRUD[CRUD service<br/>the one database role] --> DB[(Postgres<br/>ingress: CRUD only)]
```

What changes:

| Process | Today | Target |
|---|---|---|
| render worker | no database client, so no table over SQL; the store settings, the job rows, their events and activity rows, their blob refs, the piece geometry, the blob index, the uploads' `assets` rows and the library leases, pin holds and install slots through CRUD routes, and only on a remote store (#5298). At every start the API revokes every grant it made its old role `scadbuddy_render` (#5298 Task 22). Its service credential is exchanged only (spec 2026-11-05 §11 D8); template Python and openscad in the same pod | render jobs, blob refs and assets through CRUD routes; template Python and openscad in a sandbox pod with no secret |
| print worker | no grant list and no pool, so no table over SQL; the settings (the Bambuddy key among them), its print runs, their outcomes, its operations, its events, its Bambuddy uploads, their slices, its slice starts, the print dialog's background slices, the projects' printers, the projects without their folder yet, the destinations' touches, the copy lease, its print links, its sends, its outputs' last prints, the printer registry, its LAN reports, the printers' access codes (opened by the API, which answers them to `crud.print` only), the rack hotends' usage, the SB spools in a native run's trays and what its LAN starts use of them (area `filament`, #6262), ScadBuddy's own filament and process presets (area `own-presets`), a native slice's start and a LAN print's read URL of its sliced file (minted by the API only for a key the content index holds live as a slicer's output, kind `slice` with the mark the slice's record step gives its `sliced_3mf`, under the content-addressed key of its bytes, `slice-<sha256>` (`store/content_models.py` `content_index_key`, #6179), and only a sliced file of a run in use: the run's `print_run` hold in `blob_refs` names it, or a completed slice row of the run's subject does while the run's result marks it a LAN run with prints still to start (`bambuddy/runs.py` `PrintRunStore.transferable`, #6122, #6586); never the print dialog's or a quote's slice of a subject with no such run, the slicer's inputs or another kind) and the files it laid out for a printer, which it keeps for the other print workers (core's shared area `blobs`, kind `layout` only, #10278, `tools/go/core/internal/blobstore` `LayoutCallers`) through CRUD routes, and no LISTEN (#5298). ScadBuddy strips print-host credential keys (`printhost_apikey`, `printhost_password`, `printhost_user` and every key naming an API key, password, secret or token, at any depth) whenever it parses a preset, and never stores, forwards or writes them into a slicer file (`core/credentials.py` `strip_credentials`, applied in `bambuddy/models.py` `LocalPresetDetail`). No copy of Bambuddy's local presets is kept any more (#7244). One window remains: preset files that older builds put in the content store keep the keys until the content sweep collects them. The print worker, which holds the Bambuddy key, can still read Bambuddy's local presets, including any such keys, in the bytes Bambuddy sends. What protects them is the Bambuddy key's scope. Its pod holds no database secret and no KEK (eh-homelab/clusters#3578, measured 2026-11-14). It exchanges its proof only (`exchange_source`, no view fallback), ignores the URL with a warning, holds no KEK, and refuses to start without a proof (#5298 Task 33). At every start the API revokes every grant it made its old role `scadbuddy_print` (#5298 Task 35). Its service credential is exchanged only: the API mints it no sealed one and revokes any left (`ServiceCredentialStore.revoke_retired_legacy`) | print runs, outcomes, slices and printer state through CRUD routes (it already reads outputs through `/api/v1/internal/outputs`) |
| projects worker | no database client, so no table over SQL; flow runs, decisions, grants, operations, tasks and payload keys (sealed) through CRUD routes, and no event bus (#5298). At every start the API revokes every grant it made its old role `scadbuddy_projects` (#5298 Task 11); the agent revoked its own until #6501. Its service credential is exchanged only: the API mints it no sealed one and revokes any left (`ServiceCredentialStore.revoke_retired_legacy`). It holds `flow.host` and `crud.projects`, not `api`: in `enforce` it reaches only the 13 public routes its flow host functions, grant checks and `flow_decide`'s printer read call (`backend/scadbuddy/auth/routes.py` `FLOW_HOST_ENDPOINTS`) | flow runs, decisions, grants, tasks and payload keys through CRUD routes |
| agent services | no SQL client and no KEK (#5299 step 12): every store, the input-hash key and the fetch grants through CRUD routes, its NOTIFY channels over the API's change stream, its schema applied by the API (D6); no database secret or KEK in its manifests since eh-homelab/clusters#3965 | Claude Code and plugins in a sandbox pod |
| agent-durable | no database secret or KEK, 0 replicas | as today |
| storefront (#4962, not built yet) | none | no database, Temporal, store or KEK secret; listings, drafts, renders and estimates through `/api/v1/internal/crud/storefront/*`, which scope every draft to the visitor id they are sent (storefront spec §5.1, amended 2026-11-07) |
| intake worker (#6133) | none: it refuses to start with a database secret or the KEK (`backend/scadbuddy/intake_worker/settings.py`), and holds no store credential | as today: it reads a customer's file only through a URL the CRUD service presigns (of the claim's frozen copy, a key of its own claim attempt, `If-Match` its ETag and its SHA-256 compared where the store gave one), parses it only in a child run by the intake sandbox, a Deployment of its own (`scadbuddy-intake-sandbox`: no ServiceAccount token, proof or database secret, its own `emptyDir`, no network namespace or volume shared with the worker, ingress from the worker's pods only and no egress; the worker hands each file over `POST /check` with the RPC token, `Authorization: Bearer`, from the Secret `scadbuddy-intake-sandbox-rpc` mounted in those two pods only, the one secret the sandbox holds because it authorizes calls to the sandbox and nothing else; 401 before any body byte is read; head and body within 60 s; a box directory per check; through a launcher that gives the parser its own network, mount and PID namespaces with no `/proc`, no capabilities, no new privileges and a seccomp filter, and that fails closed: the sandbox refuses to start where any step is refused; one check per pod at a time, so no other customer's file is there to reach), reads the answer as untrusted (status, echoed id, each length within its cap, the verdict validated, the preview's PNG header checked), and posts the verdict through `/api/v1/internal/crud/intake/*` (spec 2026-11-13 §7) |
| profile-fetch worker and browser service (#6625, #6780) | none: both refuse to start with a database secret or the KEK, the worker also with the 3DFP login, the browser service also with a proof, a Temporal or API address, a mounted ServiceAccount token or a `DEBUG` that turns on a Playwright channel (`backend/scadbuddy/profile_fetch/settings.py`, `browser.py`); neither imports Postgres code, the browser service imports no Temporal or CRUD client, and the worker imports no browser driver (#6815) (`backend/tests/profile_fetch/test_worker.py`, `test_browser.py`); neither holds a store credential or a Bambuddy key | as today: the browser service drives a headed Chromium on 3dfilamentprofiles.com, so every page it loads is untrusted web content, in a pod that holds the 3DFP login and the RPC token only and whose policy admits the worker's pods only and allows DNS and public TCP 443 only, with no rule to Temporal or the API (#6780; clusters `check-scadbuddy-intake-sandbox-policy.sh` keeps it so). The worker, which holds one `profile-fetch` CRUD credential and polls Temporal, runs no browser: it sends each step over the RPC (`backend/scadbuddy/profile_fetch/remote.py`; the token in `Authorization`, the exported file's bytes as the answer's body, capped, a failure as a kind the worker knows, its text the worker's own). That credential reaches the area `runs` of `/api/v1/internal/crud/profile-fetch/*`, and only runs the API opened (a file is checked for size, sha256, a JSON preset with a name and no printer or print settings, its G-code keys are dropped, and its key must be one of the run's targets; the API imports it into Bambuddy, the worker never does). Chromium's own sandbox stays on (never `--no-sandbox`); the browser pod runs the Localhost seccomp and AppArmor profiles that sandbox needs and no more (#6779, "Browser and parser pod profiles" below); both pods run non-root, with no privilege escalation, no capabilities and a read-only root; the browser pod's egress is DNS and public TCP 443 only, with the private ranges excepted, and the worker's is DNS, the API, Temporal and the browser service (plan 2026-11-18-profile-fetch-worker.md Decisions 6, 14; the pod specs are in eh-homelab/clusters). The browser service reads the 3DFP login from its secret and types it into the site's login form in the browser, so the browser page holds it for the login; Chromium gets an allowlisted environment with no login and no token path, and no log or error text carries the login. The browser's profile keeps the site's cookies, not the login: the browser service turns off Chromium's autofill, form saving, password manager and credentials service before each launch and sets autocomplete off on the login's fields. `backend/tests/profile_fetch/test_site.py` `test_the_profile_keeps_no_login_after_a_login` measures it: after a login to the local replica site in headed Chromium and the browser closed, no file under the profile directory holds the email or the password (UTF-8, UTF-16-LE or URL-encoded); without those changes the email was in `Default/Web Data`, `Default/Login Data` and `Default/Sessions`. The test does not check the profile while the browser runs (R-F12) |
| camera relay (printer camera recording, spec 2026-11-23 §6.8) | none: no database secret or KEK, no bucket camera keys. It holds the printers' access codes in memory only (never on disk or in a log), which the API answers to `crud.camera-relay` only, and gives them to MediaMTX through its control API, not a config file. Its credential is `crud.camera-relay` | as today: MediaMTX pulls each printer's RTSPS feed and copies H.264 with no re-encode; it runs no untrusted code. The RTSP port needs a read credential and a network policy that admits only the recorders and the live edge; the control and metrics ports listen on localhost only. It is the only part that reaches the printers' LAN |
| camera recorders (printer camera recording, spec 2026-11-23 §6.8) | none: no database secret or KEK, and no access codes. They hold the bucket camera keys and the presign key (`SCADBUDDY_CAMERA_PRESIGN_KEY`, which core holds too). Their credential is `crud.camera` | as today: a recorder reads only the relay's RTSP port, writes segments to its bucket and the index through CRUD routes; it runs no untrusted code. Since #7329 it is also a Temporal client, serving `camera_presign` on the queue `camera`. Temporal has no per-client authorization here: any client of the namespace, the render worker (template Python) among them, can start, poll or read an activity on that queue. So the activity signs only a request sealed under the presign key, seals its answer (the signed URLs) to that request, and signs only segment keys for at most 6 hours (`camera/presign_seal.py`, `docs/features/printer-cameras.md` "Playback and rewind"). Since #7333 it also serves `camera_delete` and `camera_list` there, for core's footage retention: each opens only a request sealed under its own label of that key, seals its answer to the request, and deletes or lists only segment objects of its own camera folder, never one that started less than a day ago (`camera/footage.py`, "Activities that any Temporal client can start"). The NetworkPolicy of Temporal's frontend admits the recorders, not the relay or the edge |
| camera live edge (live view, #7330, spec 2026-11-23 §6.7 and §6.8) | none: no database secret or KEK (`EdgeSettings.check_environment` refuses them, exit 2), no access codes and no bucket keys. It holds `crud.camera` (the recorders' whole scope, by the §6.8 table), the relay read secret (RTSP read of the relay's paths) and the edge read secret (`MTX_AUTHINTERNALUSERS_0_*`), and runs no untrusted code. Its credential is exchanged for the ServiceAccount `scadbuddy-camera-edge` | as today. WHEP (8889) and LL-HLS (8888) answer a request that names no HLS session id only with the edge read user's password, which only the API holds (it adds Basic auth in `api/camera.py`; measured 2026-11-25, MediaMTX v1.21.4: 401 without credentials and with a wrong password). The edge's NetworkPolicy must admit the API's pods only to those two ports (required in eh-homelab/clusters; not applied yet), so that a session id does not work from another pod. An HLS session id acts as a bearer key once made: MediaMTX admits a request that names it without credentials (same date). The browser gets it in the playlists, which the proxy passes through unchanged, and sends it back in the query. So the read password does not guard a request that names a session id; only the NetworkPolicy (the API's pods only on 8888) keeps it from being used outside the proxy. The browser also gets the WHEP session id in the rewritten `Location`; whether MediaMTX admits a `PATCH` or `DELETE` that names it without credentials is not measured, so the NetworkPolicy is the guard there too. WebRTC media (UDP 8189) is open to browsers and carries no secret of ours. The control and metrics ports listen on localhost only |
| API | reads and writes 40 `ai_*` tables and two sequences; applies the agent's migrations (#5299 D6); runs the LSP and openscad | the CRUD service: the only database role, every route authenticated, nothing untrusted in its pod |
| Postgres | no ingress policy | an ingress policy that admits the CRUD service only |

The agent reads no credential view since #5299 step 12: like every caller with no database
secret, it gets its credential as
[the service-credentials spec](../superpowers/specs/2026-11-05-service-credentials-without-db-design.md)
(#5325) decides: a projected ServiceAccount token, checked by TokenReview and exchanged at
the CRUD service for a 15-minute credential, scoped per caller and denied by default.

Do the steps in this order. Split the APIs out first. Lock down the network last, so its
policies admit only the CRUD service.

1. #5298 (done; the secrets and roles were gone from prod on 2026-11-14): give each
   worker's SQL a CRUD route, one area per PR. Then remove that worker's database secret,
   role and grant list. Every new route needs a service credential from its first PR.
2. #5299 (done; the agent's secret, KEK and role were gone from prod on 2026-11-22, after
   eh-homelab/clusters#3965): move the agent's data behind CRUD routes, then remove the
   agent's database secret and KEK mount.
3. #5297: require a service credential on the remaining `/api/v1/internal/*` routes in
   every mode, then on the agent's 8081 routes (part 2). Prod never runs `enforce` (the
   owner's decision of 2026-11-17).
4. #5296: move template `pipeline/` Python and openscad out of every pod with a database
   secret.
5. eh-homelab/clusters#3182: a Postgres ingress policy for the CRUD service only, egress
   policies on every pod.
