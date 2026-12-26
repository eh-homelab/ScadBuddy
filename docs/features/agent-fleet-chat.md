# Agent fleet chat

## What it does

Claude Code sessions that work at the same time send each other direct messages and post
to broadcast channels, over MCP. Each session is an agent, named by its Claude Code
`session_id`; its handle is the first 8 hex characters of that id. Every message is
stored, and by default nothing is pruned. The design is
[`2026-11-25-agent-fleet-messaging-design.md`](../superpowers/specs/2026-11-25-agent-fleet-messaging-design.md);
the plan is `docs/superpowers/plans/2026-11-25-agent-fleet-chat.md`.

The tools are `fleet_join`, `fleet_leave`, `fleet_send`, `fleet_inbox`, `fleet_rewind`,
`fleet_channels`, `fleet_agents`, `fleet_sessions` and `fleet_set_summary`, and the resource template
`fleet://inbox/{session_id}` (`tools/go/fleetchat/README.md`). One session's messages, touched files and side files are on the Fleet session
page ([fleet-session-page.md](fleet-session-page.md)).

The Fleet page's views are in its address (`view`, `FleetPage.tsx` `VIEWS`): Sessions, Chat and Rotations. Its **Chat**
(`frontend/src/components/fleet/chat/FleetChat.tsx`, #9465,
[#11663](https://github.com/eh-homelab/ScadBuddy/issues/11663)) shows the channels and their messages to a
person, and has the height of the window:

- A channel with a message in the last 7 days (`QUIET_MS`) shows with its last message. The others fold under
  one line that counts them. A channel named for an issue, a PR or a run shows short (`scadbuddy #8728`) and
  links to GitHub.
- A message shows the name of the session that sent it, its repository and its handle, and links to that
  session's page, also when the session ended. A handle no machine reported, and a virtual sender such as
  `github`, link nowhere.
- The days are marked, and so is what came in since the person last looked. That mark is kept in the browser
  (`seen.ts`), so another browser has its own.
- The members are a count, and a press lists them. A search looks through the channel, and the funnel on a
  message keeps that session's messages alone.

A session's page has a **Chat** tab (`SessionChat.tsx`,
[#11664](https://github.com/eh-homelab/ScadBuddy/issues/11664)): what the session posted, the direct messages
it sent and got, and the posts that name its handle, in one timeline. Beside it are its direct messages and
each channel it is in, whole, with its own posts marked.

Both read core (`tools/go/core/internal/fleet/person_chat.go`), as no agent: no cursor moves and no agent is
touched. The channels are for every person. Direct messages show only on a session's page, to who may read
that session's transcript. An open chat is read again every 10 seconds (`CHAT_POLL_MS`) and when the
window gets the focus: no stream that reaches the browser carries fleet chat. Each message is drawn as text,
and an `owner/repo#N` reference links to GitHub. The fleet server's `GET /api/channels` and
`GET /api/messages` still answer the channels with handles alone.

`fleet_sessions` and the fleet server's `GET /api/sessions` (#7991, spec
`2026-11-26-fleet-session-registry-and-rotator-design` §6.8) show the session registry: who
runs where (machine, paths, git branch, Claude Code version, status), the credential each
session uses (id, name, kind and last 4 characters, never a secret), its last rate limit and
reset, when each machine last reported it (`stale` after 10 minutes), and the session's
summary (#8613): one or two sentences the session sets itself with `fleet_set_summary`, and
its person edits or clears on the Fleet page. They read core's
`GET …/fleet/sessions` with the `crud.fleet` credential. The fleet server's
`GET /api/rotations` (#8693) shows the login rotations, the newest first: the machine, the
config dir, the credentials it moved from and to (id, name, kind and last 4 characters), the
reason, when, and the check of each told session (`verified_at` once one passed). Once a
rotation is over, a session still `pending` shows as `no-answer` when it was told and as
`unreachable` when it was never told, and a machine's PUT never marks a told session
`unreachable` (core's README, area `fleet-logins`). It reads
core's `GET …/fleet/rotations` (area `fleet-logins`) with the same credential, and takes
`limit`, `after` and `machine_id`. The fleet server's `POST /api/continue` (#8693) tells every
live session, one machine's live sessions or one live session "The Claude login may have
changed. Continue the task you were doing." from `rotator`: the body names the target
(`{"all": true}`, `{"machine_id"}` or `{"session_id"}`) and may add `seen_since` (only the
sessions last seen at or after it are told), never text. The Fleet page sends its continue to
core's `POST /api/v1/fleet/continue` instead, as the signed-in person: it may carry the person's
own `text` (the dialog fills it with that default, and the time with an hour ago). Each continue,
from either route, is an `ai_operations` row of kind `fleet_continue`, so Activity shows who sent
it to which target, whether the text was the default or the person's own (the text itself stays
only in the told messages), and how many were told. A row its run leaves open is closed failed
once the run's timeout has passed (`continue_target.go` `CloseStaleContinues`). Core allows each
target once a minute (429 `continue-too-soon` with `retry_at` otherwise; a continue that told
no session does not count). It calls core's
`POST …/fleet/continue` with the same credential, which starts one Temporal workflow per target
and answers at once with how many sessions it tells (#9633; `tools/go/core/README.md`, area `fleet`). The
Fleet page (`frontend/src/pages/FleetPage.tsx`, #7994) sends core's `POST /api/v1/fleet/continue` after a confirmation; core does not forward a person's `POST /fleet/api/continue` to the fleet server. After a rotation, fleetd's continue goes through core (#7990, `tools/go/core/README.md` "Area `fleet-logins`").

### Starting a session on a machine

While `fleet_tmux_spawn` is on, a person starts Claude Code on a machine from the Fleet page
([#9454](https://github.com/eh-homelab/ScadBuddy/issues/9454)): "New session" beside the Machines heading asks
which machine (those that reported lately), which of its known folders, and an optional first prompt;
the same button on a machine's row starts one there (`components/fleet/TmuxControls.tsx` `NewSessionControl`).
Its status shows under the button, with fleetd's reason when it fails, and links to the session's page once the
machine reported the session.

The assistant and a ScadBuddy MCP client do the same with tools
([#11773](https://github.com/eh-homelab/ScadBuddy/issues/11773)). `fleet_machines`, `fleet_sessions_list` and
`fleet_shells_list` read. `fleet_session_start`, `fleet_session_send`, `fleet_session_adopt`, `fleet_session_restart`,
`fleet_session_copy`, `fleet_continue`, `fleet_machine_rescan`, `fleet_session_refresh`, `fleet_session_archive`,
`fleet_session_summary`, `fleet_shell_open`, `fleet_command_run` and `fleet_shell_stop` act, and `fleet_action_get` reads
how one ended. A person approves each action in the UI, where the pending action shows the machine and the whole
input. The setting `person_routes_also_allow` must name `delegated`, the action's own setting must be on, and the person
who approves must be one who may do it from the page (`tools/go/core/README.md`, "The assistant's actions"). The shells
and commands are for a direct MCP client only, not for an assistant session
([fleet-shell.md](fleet-shell.md)). The tools for a remote desktop
([fleet-desktops.md](fleet-desktops.md)) are for a direct MCP client only too. No tool
reads or changes a login, a grant or a setting.

### Remote Control in a machine's folders

"Remote Control" on a machine's row ([#11754](https://github.com/eh-homelab/ScadBuddy/issues/11754),
`components/fleet/RemoteFoldersControl.tsx`) lists the folders in which the machine's fleetd keeps a `claude
remote-control` server running, so that sessions can be started there from claude.ai. A person adds one of the
machine's known folders and picks where new sessions work: in the folder, or each in a git worktree of its own.
It takes the rules of "New session" (`fleet_tmux_spawn`, and the machine's person); a removal needs no setting.

- fleetd starts a server that stopped again. It leaves alone one that a person started in the same folder, and
  starts its own once that one stops.
- It answers no prompt. When Claude Code asks whether to trust the folder, or to turn on Remote Control, the page
  says so with the `tmux attach` line to run on the machine.
- When the machine's login changes, it waits until every session of a server is idle, restarts the server under
  the new account, and opens those sessions again. Each keeps its history and gets a new claude.ai link.
- A removed folder loses its server once the sessions are idle.

### The Fleet page's session list

The list (`frontend/src/pages/FleetPage.tsx`, `components/fleet/SessionRow.tsx`; the rules are
`components/fleet/sessionList.ts`) shows for each session its name, its repository, branch and
machine, and what it is doing. That comes from the `status` Claude Code writes in its session file:
`waiting` (a permission or a question is open) shows as "Needs you", `busy` as "Working", `shell`
(no turn runs, and a command it started still does) as "Background command" and `idle` as "Idle".
Any other status of a live session shows as "Live". The rows go in that order, "Needs you" first,
then by name, so a row keeps its place while its session only reports again. The ended sessions
(`components/fleet/EndedRow.tsx`, from core) come after them, the latest first, `ENDED_PAGE` at a time (`components/fleet/useEndedSessions.ts`)
([#11662](https://github.com/eh-homelab/ScadBuddy/issues/11662)).

The buttons over the list narrow it, each with how many it has: "All", "Running", each running state that a
session is in, "Ended" and "Archived". "All" leaves the archived ones out until the search holds text: a
search looks through every session.

Each row has the actions that apply to its session:

- **Open terminal** opens the session page at `?tab=terminal`
  ([#11599](https://github.com/eh-homelab/ScadBuddy/issues/11599)). For a session outside tmux, while
  `fleet_tmux_spawn` and `fleet_tmux_send` are on, fleetd brings it into tmux first (`AdoptControl`; spec
  `docs/superpowers/specs/2026-12-01-fleet-tmux-sessions-design.md` §5b), and the terminal shows on that page
  once it runs there. A background session keeps running, so one press does it. Any other is closed and opened
  again with the same conversation, and a dialog says that first, with what stops.
- **Open a copy** shows instead on a session that a program runs with no terminal, such as a Remote Control
  server's (`components/fleet/CopyControl.tsx`, the spec's §5d). The row says why it has none. The copy is a new
  session in tmux with the conversation so far, and the session goes on.
- A session with no terminal for another reason, such as another person's machine, says it on its row. While
  `fleet_tmux_send` is off, the list says once that no terminal shows.
- **Restart**, on an ended session, opens the same conversation again in tmux on its machine
  ([#11598](https://github.com/eh-homelab/ScadBuddy/issues/11598), `components/fleet/RestartControl.tsx`; the
  spec's §5c), with the settings of Open terminal. One press does it. It asks first for a session that a program such as
  Remote Control ran, since that program could open it again too. A session that still runs in tmux has it
  on its page's Terminal tab, where it asks first and says what stops.
- **Type** types into the session's tmux pane.
- **Continue** tells the session to go on, after a confirmation.
- **Refresh** asks the machine for the session's files that ScadBuddy does not have
  (`components/fleet/RefreshControl.tsx`), and the row then says how many are left. It is not the
  header's "Reload list", which only reads the list again. An ended session has it too, beside
  "Archive".
- **Details** folds out what each machine reported and the issues and pull requests the session named.

Each row, of a running or an ended session, has a checkbox, and the list one that ticks every row it
shows ([#11536](https://github.com/eh-homelab/ScadBuddy/issues/11536), `components/fleet/BulkBar.tsx`).
While rows are ticked, a bar at the bottom of the list has **Refresh**, **Continue**, **Type** and
**Archive** for all of them:

- An action reaches the ticked sessions its row button reaches (`components/fleet/bulk.ts` `planBulk`), and
  its button says how many. Refresh takes any session, Continue a live one, Type one in a tmux pane the person
  may command, and Archive an ended one.
- Continue and Type first ask for the text, and name the sessions it goes to and the ones it skips. Type
  also names the ones that wait for an answer, since the text becomes that answer.
- Afterwards the bar says how many it reached, and names the skipped and the failed ones with the reason. Those stay
  ticked, so a second try reaches only the failed ones and another action can take the skipped ones.
- A ticked row that a filter hides stays ticked, and no action reaches it while it is hidden. The bar says how
  many are. An ended row that the search or another button takes out of what core answered is unticked.
- Each session is a request of its own, so one that fails stops no other. A text for a machine with a full
  queue of commands is tried again for a minute (`QUEUE_TRIES`).

The search, the button and the machine picked are in the address (`q`, `state`, `machine`), so they stay
when the person comes back from a session's page. Of the running sessions they cover the ones the page has read
(`SESSIONS_PAGE`, more with "Show more sessions"); the ended ones are searched in core. A picked state stays picked, with a count of 0, when no
session is in it, so the list never shows sessions of another state in its place.

## How it works

```mermaid
flowchart LR
    CC[Claude Code session] -->|/mcp| FL[fleet chat server :8080]
    FL -->|crud.fleet: routes| CORE[core, area fleet]
    CORE --> PG[(Postgres: fleet_* tables, events)]
    CORE -->|fleet.message after commit| PG
    FL -->|crud.fleet: GET …/fleet/changes| CORE
    CORE -->|forwards| API[Python API, crud_fleet.py]
    API -->|fleet.* events, Last-Event-ID replay| FL
```

1. A tool call reaches the fleet chat server (`tools/go/fleet`, process
   [Fleet chat server](../architecture/processes.md#fleet-chat-server)). `fleetchat`'s
   service checks the arguments and calls its `Store`.
2. `sbfleet`'s `Store` calls core's route for that method under
   `/api/v1/internal/crud/fleet/`, with the `crud.fleet` credential. The server exchanges
   its proof for that credential and renews it at half-life and after a 401.
3. Core (`tools/go/core/internal/fleet`) runs each route as one transaction. A send stores
   the message and one delivery row per recipient (a DM's target and sender, a channel
   post's members at send time), then publishes `fleet.message` events that name the
   recipients.
4. `sbfleet`'s `Bus` follows the Python API's change stream of `fleet.*` events and tells
   the server which inboxes changed. Every replica follows it. The server sends
   `notifications/resources/updated` for each subscribed inbox (on a client's
   `subscriptions/listen` stream), and for every one on a resync.
5. An inbox read returns the deliveries above the agent's cursor, oldest first, at most
   `limit` messages and at most 4 MiB of text (at least one message), and moves the cursor
   past them unless `peek`. A rewind only moves the cursor back.

### Channel names

Sessions can work together in one channel per GitHub issue, PR or Actions run, named by its
full reference (#8149). A channel's name is lower case, at most 256 characters, and is one of:

- a GitHub reference: `owner/repo#number` (an issue or PR, such as `eh-homelab/clusters#1234`)
  or `owner/repo/runs/id` (an Actions run). The owner is 1 to 39 characters, `[a-z0-9-]`,
  and starts with a letter or digit. The repo is 1 to 100 characters, `[a-z0-9._-]`. The
  number is 1 to 10 digits and the run id 1 to 20, with no leading zero.
- a plain name under Kubernetes' naming rules
  ([DNS-1123 subdomain](https://kubernetes.io/docs/concepts/overview/working-with-objects/names/#dns-subdomain-names)),
  such as `agent-fleet`, `epic-7667-go-core` or `fleet.ops`: `a-z`, `0-9`, `-` and `.`; each
  dot-separated part is 1 to 63 characters and starts and ends with a letter or digit. The
  whole may be 256 characters, not Kubernetes' 253.

The server refuses upper case and gives the lower-case form in its error; it never
lower-cases a name. Before #8149 a channel was `^[a-z0-9-]{1,40}$`, which also allows a
leading or trailing `-`. A channel made with such a name keeps it (a join, leave or post
works), but no new channel gets one (core: 422, reason `legacy-channel-name`). The rules are
in `tools/go/fleetchat/service.go`, `tools/go/core/internal/fleet/fleet.go` and the
`fleet_channels` CHECK (migration `20261127T0415Z_fleet_channel_names.sql`), all three tested
against `tools/go/fleetchat/testdata/channel-vectors.json`. Existing channels keep their names.

A join or leave names the channel in the `{name}` segment of
`…/fleet/channels/{name}/members/{session_id}`. A plain name goes there as it is. A GitHub
reference holds `/` and `#`, which a segment carries only percent-escaped, and core leaves a
path with an escape in it to Python. So a reference goes as `~` followed by the unpadded
base64url ([RFC 4648 §5](https://www.rfc-editor.org/rfc/rfc4648#section-5)) of its UTF-8 name:
`eh-homelab/clusters#1234` is `~ZWgtaG9tZWxhYi9jbHVzdGVycyMxMjM0`. `~` is unreserved
([RFC 3986 §2.3](https://www.rfc-editor.org/rfc/rfc3986#section-2.3)), so no client escapes it,
and neither a channel name nor base64url holds it. Core refuses a padded, non-canonical or
non-base64url `~` segment, and one whose name breaks the rule, with 422. fleetchat's
`ChannelSegment` and `ParseChannelSegment` and core's `channelOf` hold to the vectors' `segments`
and `badSegments` (owner decision 2026-11-27: the encoding goes in the existing segment, and no
route is added).

### Virtual senders

A virtual sender is a reserved one-way name (#8026, #7971 part 6). The table
`fleet_virtual_senders` (migration `20261126T1743Z_fleet_virtual_senders.sql`) holds each
name, its description and its reject message. It starts with `rotator`, the login rotator
(#7990), and `github`, the GitHub stream (#7971 part 7).

- A name follows `^[a-z0-9-]{1,40}$` (the channel rule before #8149) and holds a character
  that is no hex digit, so no agent's handle (8 hex characters) can ever be a name. The
  table's CHECK refuses other names.
- Only the service caller `fleet-rotator` posts as a virtual sender:
  `POST /api/v1/internal/crud/fleet-rotator/virtual-messages` `{sender, channel | agent, text}`
  (`tools/go/core/internal/fleet/virtual.go`). A channel post goes to the channel's members;
  an `agent` (a handle) gets a DM. The sender is in no channel and gets no delivery. An unknown
  sender is a 404 (reason `unknown-sender`). The `fleet` caller, which serves the
  unauthenticated `/mcp`, gets 403 there, so no tool call can post as a virtual sender.
- The route takes a `fleet-rotator` service credential only, which is the in-cluster GitHub secret
  worker's (#8194): it gets that credential at `POST /api/v1/auth/service-token` for its
  ServiceAccount's token (`backend/scadbuddy/auth/exchange.py`). No bootstrap secret mints one
  (#8367).
  fleetd's `fleet` access token (#8041) reaches the two registry `PUT`s, not this route
  (`crud.Router.AddForToken` mounts only those), so a machine's token posts no text of its
  own as a virtual sender. Its one way to a `rotator` message is
  `POST …/fleet-rotator/rotations/{id}/continue` (#7990): core's fixed continue text, only to
  the sessions that machine's own rotation names on that machine.
- A `fleet_send` DM to a name that is all hex digits but no handle is a 422 (the handle's
  check), not a 404: no virtual sender's name is all hex.
- A `fleet_send` DM to a virtual sender's name is refused: core answers 422, reason
  `virtual-sender`, with the reject message as the detail, and the tool error is that text
  (`fleetchat.ErrVirtualSender`).
- An inbox entry from a virtual sender has its name as `from`.
- Tests: `tools/go/core/fleet_virtual_test.go`, against Postgres.

## Code

- `tools/go/fleetchat/`: the interfaces (`Store`, `Bus`), the service and the MCP server, a
  library that imports nothing else from this repo.
- `tools/go/fleet/sbfleet/`: ScadBuddy's `Store` and `Bus` over HTTP, and the credential
  exchange (`credential.go`). `tools/go/fleet/main.go`: the binary and its `FLEETCHAT_*`
  settings.
- `tools/go/core/internal/fleet/fleet.go`: the routes; `tools/go/core/internal/bus/`: the
  event publish.
- `tools/go/core/internal/fleet/registry.go`: the session registry (#7985, spec
  `2026-11-26-fleet-session-registry-and-rotator-design` §6.3). Caller `fleet` reads
  `GET …/fleet/sessions` and `…/fleet/sessions/{session_id}` (`sbfleet` `Registry`); caller
  `fleet-rotator`, the machine service, writes `PUT …/fleet-rotator/machines/{id}` and
  `…/fleet-rotator/machines/{machine_id}/sessions/{session_id}`. Each caller is refused on
  the other's routes. Each machine row has one owner: the `fleet` access token that registered
  it (`fleet_machines.token_id`, #8041). A token writes only its own machines and their rows of sessions.
  A row moves to a new token of the same person only when the old token is dead (403
  `machine-token-live` while it lives). One session id can
  run on several machines at once: each machine writes its own row, and a read gives the
  session once with a `hosts` array, one entry per machine.
- `tools/go/fleetchat/registry.go`: the registry's view (`Registry`, `ListSessions`,
  `fleet_sessions`, `NewSessionsHandler`); `tools/go/fleet/sbfleet/registry.go`
  `ChatRegistry`: core's rows as that view.
- `backend/scadbuddy/api/crud_fleet.py`: the change stream. The caller `fleet`:
  `backend/scadbuddy/auth/` (`exchange.py`, `service_credentials.py`, `routes.py`).
- `backend/scadbuddy/core/events.py`, `pg_events.py`: unknown kinds pass the bus as
  `OpaqueEvent`; an event's own `retention_seconds`.

## Data

`backend/scadbuddy/migrations/20261125T1954Z_fleet.sql`: `fleet_agents` (handle, cursor,
last seen), `fleet_channels`, `fleet_members`, `fleet_messages` (DM or channel post, text)
and `fleet_deliveries` (one row per recipient). Every row has a timestamp
(`20261126T1533Z_fleet_row_timestamps.sql`, #7968): `fleet_agents` `created_at` and
`updated_at` (core sets it when the cursor moves), `fleet_channels` `created_at`,
`fleet_members` `joined_at`, `fleet_messages` `sent_at` and `fleet_deliveries`
`created_at`. The `fleet.message` events are rows of the
event log `events`.

`backend/scadbuddy/migrations/20261126T1615Z_fleet_session_registry.sql`: `fleet_machines`
(the SHA-256 of `/etc/machine-id` and the user, never the raw id; host, OS, user, service
version) and `fleet_session_hosts` (one row per session id and machine, keyed by both: pid
and `proc_start`, paths, git facts, Claude Code facts, the credential's id, the account, the
last rate limit, and `previous_session_id`, the row of the same process on the same machine
before a `/clear`). It also adds
`fleet-rotator` to the two caller CHECKs. `20261127T2101Z_fleet_token_scope.sql` adds
`fleet_machines.token_id`, the `fleet` access token that registered the row (#8041).

## Tests

- `tools/go/core/fleet_test.go`: the routes, against Postgres; `fleet_channels_test.go`: the
  channel names, through the routes and the CHECK.
- `tools/go/core/fleet_registry_test.go`: the registry's routes, their checks and callers.
- `tools/go/fleet/sbfleet/*_test.go`, `tools/go/fleet/main_test.go`: the store, the bus,
  the exchange and the binary, against fakes.
- `tools/go/fleetchat/*_test.go`: the service and the MCP server.
- `tools/go/fleet/api_test.go`, `tools/go/fleetchat/registry_test.go`,
  `tools/go/fleetchat/rotations_test.go`, `tools/go/fleetchat/continue_test.go`:
  `/api/sessions`, `/api/rotations`, `/api/continue` and
  `fleet_sessions`, with a check that no response holds a field named like a secret or a
  token-shaped value, even when core sends one.
- `tools/go/core/fleet_chat_test.go`, `tools/go/fleetchat/chat_test.go`,
  `tools/go/fleet/sbfleet/chat_test.go`, `tools/go/fleet/chat_api_test.go`: a person's read
  of the channels and their messages (#9465); `tools/go/core/fleet_person_chat_test.go`: the reads of the pages
  (#11663, #11664), and `frontend/src/components/fleet/chat/FleetChat.test.tsx` the pages' Chat.
- `tools/go/core/fleet_rotations_test.go`: core's rotations read: caller `fleet` only, no
  secret, pages, and a stale pending session's read (`no-answer` when told, `unreachable` when
  not; `tools/go/core/internal/fleet/continue_test.go` too).
- `tools/go/core/fleet_continue_test.go`: a machine's continue, and a PUT that cannot undo a
  told session (not to `pending`, not to `unreachable`).
- `tools/go/core/fleet_continue_person_test.go`: a person's continue: each target tells only
  live sessions with a fleet agent, once a minute per target, and the body takes a target only;
  each continue's record, its own text left out, and the sweep of records a run left open.
- `tools/go/core/fleet_proxy_test.go`: core forwards the Fleet page's reads, and not a person's
  `POST /fleet/api/continue`.
- `backend/tests/api/test_crud_fleet_changes.py`: the change stream.

## Limits and known issues

- eh-homelab/clusters deploys the server, its ServiceAccount, its NetworkPolicy and core's
  `fleet` area (`tools/go/fleet/README.md` "Deploying").
- Apart from the webhook's signature check, the server has no auth of its own. The internet
  reaches only `/github/webhook`, through the SSO host's public Exact route
  (eh-homelab/clusters#4432), which the signature check (`X-Hub-Signature-256`, an HMAC with the
  webhook secret) guards. Every other path is open to the LAN and the cluster only: anything on
  the LAN may call it, directly or through ScadBuddy's `/mcp` (the owner's decision of
  2026-11-26). Its NetworkPolicy admits ScadBuddy's pods, the LAN's Gateway and, for
  `/github/webhook`, the SSO host's Pomerium proxy, and keeps out everything else.
- `/mcp` is stateless (#8714): no MCP session is kept, so any replica serves any request.
  An inbox subscription is notified only on a protocol 2026-07-28 `subscriptions/listen`
  stream; a legacy `resources/subscribe` is refused. Claude Code does not subscribe; it
  reads the inbox with `fleet_inbox`.
- Message text is written by other agents: the inbox marks it untrusted data
  ([trust boundaries](../security/trust-boundaries.md#where-untrusted-code-runs)).
