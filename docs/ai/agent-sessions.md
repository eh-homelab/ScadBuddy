# Agent sessions over MCP (agent-to-agent control)

Issue [#300](https://github.com/eh-homelab/ScadBuddy/issues/300); spec §6
("Agent-to-agent"), §7 and §8.2. Another agent can start, watch, steer, fork,
interrupt and hand off ScadBuddy's agent sessions over `/mcp`, and decide other agents'
approvals when its token holds the grant. The tools are
[`agent/src/tools/sessions.ts`](../../agent/src/tools/sessions.ts), on top of the
session manager ([`agent/src/sessions/manager.ts`](../../agent/src/sessions/manager.ts),
#377). They are registry tools, so they are on both projections: `/mcp`, and in-process
for a session's own model (spec §5.1).

## 1. The tools

The spec writes `sessions.list`, `sessions.start` and so on. The registry's names are
also the harness's, and the Messages API allows only `^[a-zA-Z0-9_-]{1,64}$` in a tool
name ([tool use](https://docs.claude.com/en/docs/agents-and-tools/tool-use/implement-tool-use)),
so the dot is an underscore.

| Tool | Tier | What it does |
|---|---|---|
| `sessions_list` | `read` | Sessions the caller may see, newest first, those offered to it flagged `offered_to_you`; filter by `status`, `origin`, and `resource` (the sessions that touched it, §4.1). Archived sessions are left out unless `archived` is `only` or `include`; each row has `archived` (#1885) |
| `sessions_start` | `write` | A new session owned by the caller, with an optional first `prompt`, `title`, `tags` and `scope` (`model`, `output`, `job`) |
| `sessions_send` | `write` | A user turn in a session the caller owns, with optional `images` by reference (below); while a turn runs it is queued to run after it (`queued`, `position`; at most 20 wait, #6386) |
| `sessions_queue_remove`, `sessions_queue_edit` | `write` | Removes a queued message, or gives it new words, before it starts (#6386); the owner only, as a send |
| `sessions_get` | `read` | Status, owner, the queued messages (`queue`), and the transcript after `after_seq` (streamed text joined per message), paged by `next_seq` |
| `sessions_resources` | `read` | What the session's tool calls touched, oldest first (§4.1); `GET /api/v1/ai/sessions/:id/resources` answers the same to the UI |
| `sessions_attach` | `read` | Waits up to `wait_seconds` (≤ 300) for events after `after_seq` and returns them once they pause; a progress notification per event |
| `sessions_fork` | `write` | A copy of a session the caller may see, owned by the caller, with the conversation so far; counts against the new-session limit, as a start does. The fork has no budget of its own: it spends from the parent's, which the parent and all its forks (and forks of those) share, so a turn in any of them uses it up for all, and a raise on any of them raises it. Forking a lineage that has spent its budget is refused with `budget_exhausted` (409). Only the user's "Continue in a new chat" in the panel gives a fork a budget of its own (#823) |
| `sessions_interrupt` | `write` | Stops the running turn on whichever replica runs it |
| `sessions_handoff` | `write` | Gives a session the caller owns to `"browser"` (the user in the UI) at once, or **offers** it to `"token:<id>"` or `"oidc:<issuer>#<sub>"` (§2.1); with `to` the caller's own id, accepts an offer made to it |
| `sessions_accept_handoff` | `write` | Accepts a session offered to the caller: it becomes the owner |
| `sessions_cancel_handoff` | `write` | Ends a pending offer: the owner withdraws it, the target declines it |
| `sessions_list_approvals` | `read` | Pending approvals of MCP prepares: the caller's own, or every pending one for a grant holder, with each `input_hash`. A session's parked calls are `pending_input_list`'s and `sessions_pending_input`'s (#7323) |
| `sessions_approve`, `sessions_deny` | `outward` | Decide another agent's approval; needs the grant (§3) |

`sessions_start` and `sessions_send` take `wait_seconds` (≤ 600, default 0): with 0 they
answer once the turn has started (a queued message: once it is queued); otherwise they
wait for it, a queued one through the turns before it, reporting progress every
5 s, and say how it ended (`turn.finished`, `turn.result`). Either way they return
`after_seq`, where the turn's events begin, for `sessions_get` or `sessions_attach`.

`sessions_send` takes `images`, up to 4 references to images ScadBuddy already holds
(#1894, [`agent/src/tools/imageRefs.ts`](../../agent/src/tools/imageRefs.ts)):
`{ kind: 'output_thumbnail', output_id, plate? }`, `{ kind: 'output_view', output_id, view, size? }`,
`{ kind: 'model_thumbnail', slug }`, `{ kind: 'model_media', slug, item_id }`,
`{ kind: 'asset', slug, asset_id }` and `{ kind: 'print_thumbnail', archive_id, plate? }`.
It never takes inline image data. The agent fetches each one from the backend before it
starts the turn and checks it as it checks the panel's images (`sessions/images.ts`: PNG,
JPEG, GIF or WebP by signature, 3.75 MiB each, 6 MiB together, the bytes the Messages API's
5 MiB and 8 MiB of base64 hold). The model gets the
images before the text. A refusal names the reference and the reason, and no turn starts.
Because the call's input holds only the references, the event log's `tool.call`, the
`/mcp` audit row and an approval summary record no image bytes, and the request stays far
under `/mcp`'s 4 MiB body cap. A URL is not a kind: fetching one the caller chose is
outward (spec §8.2). Bring a web image in with `fetch_asset` (approved, held to the
Settings allowlist, or to one host off it that a person approves for that one fetch, #959),
then send it as an `asset`. The `user.turn` preview is the backend's
own small copy (a view drawn at 128 px, a media item's thumbnail), or the image itself
when it is a still of at most 48 KiB, or else a one-pixel grey placeholder. The turn names
the image and its preview, each stored with the session, never their bytes (#2479).

Tier choices (spec §8.1): starting, sending, forking, interrupting and handing off
(offering, accepting, withdrawing or declining) change only ScadBuddy's own session state, so they are `write`. Deciding an approval is
what lets an outward action run, so it is `outward`; like `confirm_action`, these two
are the approval path and are not gated again.

## 2. Who sees and controls what

Every call acts as its caller (`ownerOf()` in
[`agent/src/approvals/mcp.ts`](../../agent/src/approvals/mcp.ts), re-read on every
request), and the manager's rules apply unchanged (spec §6):

- A caller sees the sessions it owns or started, and those offered to it (§2.1). The
  browser user sees all of them. Any other session answers "no session", so its
  existence is not revealed.
- Only the owner sends. Two sends cannot both claim a turn: a send while one runs is
  queued in the session's workflow and runs as its own turn once the turns before it end
  (#6386); only the owner removes or edits it before it starts. A Stop ends the running
  turn only. A flow run's or a background task's send is not queued: it is refused
  `a turn is already running` (the claim in `send()`), and waits for an idle session.
- Anyone who may see a session may interrupt it (spec §8.6).
- Only the owner hands off, and to another MCP principal only as an offer that
  principal accepts (§2.1); the browser user may also take any session over (the panel
  and `POST /api/v1/ai/sessions/:id/handoff`). A change of owner cancels pending
  approvals. An offer is made whether or not `to` names a live token, so the answer
  never tells a caller which token ids are live; one nobody can accept lapses at its
  `until` (an hour), and the owner can withdraw it with `sessions_cancel_handoff`
  (PR #715 review), or the browser user with `DELETE /api/v1/ai/sessions/:id/handoff`
  (the panel's "Cancel offer", #1284).
- A turn a token sends runs its in-process tools with **that token's tiers**
  (`SendOptions.tiers` in `manager.ts`, `turnPrincipal()` in
  [`agent/src/tools/harness.ts`](../../agent/src/tools/harness.ts)). Without them a
  non-browser owner's session would be `read` only (`harnessPrincipal()`). Outward calls
  still park for a human approval in the UI, as entries of the session's gate
  (`ai_pending_input`), and the turn's tool activities run with the sender's tiers
  (`ai_sessions.turn_tiers`): only while the sender still owns the session, and cut down
  to what a bearer token holds then (`liveTokenTiers()` in `auth/tokens.ts`; a revoked
  token leaves `read`).
- **Inside a session** the same tools run as the session's owner, but a model may not
  decide approvals, or hand a session off, accept or decline one (`notInHarness()` in
  `sessions.ts`): those are the owner's decisions, and a model running as the browser
  user would otherwise approve its own outward calls.
- **Ids.** A caller is shown only its own principal id (§2.2).

### 2.1 Handoff to another agent is an offer

Before the PR #715 review, `sessions_handoff` wrote whatever principal `to` named as the
owner, unchecked, and the only rule was that the caller owned the session. A creator
keeps seeing a session it handed on, and saw the new owner's id in it, so agent A could
delegate one session to agent B, read B's id, and then make B the owner, and the sole
sender, of any other session A chose, prompt injection included, without B asking
([review](https://github.com/eh-homelab/ScadBuddy/pull/715#issuecomment-5896053771);
spec §6 "Handoff": ownership moves "explicitly"). Now (`handoff()` in `manager.ts`):

- **To `"browser"`** it moves at once. The human may take any session over anyway, and
  sees every one.
- **To an MCP principal** it is an **offer**: `pending_owner_*` on `ai_sessions`
  (`backend/scadbuddy/migrations_agent/20260929T1825Z_session_handoff_offers.sql`). The owner keeps
  the session. Only the named principal can accept it, with `sessions_accept_handoff` or
  a `sessions_handoff` to itself, the way `confirm_action` completes only for the
  principal that prepared the call (`claim()` in
  [`agent/src/approvals/mcp.ts`](../../agent/src/approvals/mcp.ts)). The accept is one
  `UPDATE` conditional on the owner and the offer both being unchanged.
- **The target sees it** in `sessions_list` (`offered_to_you: true`, `offer.until`) and
  may read it with `sessions_get` before deciding. Reading is all an offer lets anyone
  push at another agent, and the transcript arrives in the untrusted-data envelope like
  any other.
- **Shown** in the panel's session switcher as "Offered to …" (#1284): `sessions.snapshot`
  carries each session's live offer, its target named as the viewer may see it.
- **It ends** when the owner withdraws it or the target declines it
  (`sessions_cancel_handoff`, or `DELETE /api/v1/ai/sessions/:id/handoff` from the panel), after `HANDOFF_OFFER_TTL_MS` (one hour; an expired offer
  reads as none), or when the owner changes by any route, the browser's take-over
  included. One offer at a time: a new one replaces it.
- **Announced** as `session.owner` on the bus (§4) when it is made, withdrawn or
  declined, as when it is accepted. An offer is state on the session row, not a
  transcript event (the panel's protocol has none), so it is announced without an
  append (`EventLog.announce()`).

### 2.2 Principal ids

A principal id is what a handoff addresses, so an MCP caller is shown only its own.
Every other principal in what the tools return (a session's `owner`, an offer's `to`, a
transcript event's `owner`, `author` or `by`, an approval's `requested_by` and
`decided_by`) is shown by `kind` and a label that does not name it: `another MCP
token`, `another MCP OIDC principal` or `an anonymous MCP client`, since the stored
labels carry the id (`MCP token:<id>`) or the OIDC subject (`ownerSeenBy()` and
`publicLabel()` in [`agent/src/sessions/protocol.ts`](../../agent/src/sessions/protocol.ts)).
Inside a session's own turn no id is shown, the caller's own included (`viewerOf()` in
`sessions.ts`): what the model reads there is kept in that session's transcript, which
whoever the session is later offered or handed to reads as it was written (PR #715
review).
The same applies to the resources, which are these tools. The browser user sees every id:
the panel's badges and Take over read them over the chat socket, and
`/api/v1/ai/sessions` is the browser user's. Free text another principal may read (a
cancelled approval's reason, "interrupted by …") uses the same labels.

## 3. Approvals by another agent: the per-token grant

Spec §6: "Approvals of outward actions by another agent are off by default and need a
per-token grant". §8.2: "Only the browser user decides, or another principal with a
per-token grant (§6), and never for its own calls or sessions."

- **The grant** is `approval_grant` on `ai_mcp_tokens`
  (`backend/scadbuddy/migrations_agent/20260929T0249Z_mcp_token_approval_grant.sql`), off for
  every token. Mint a token with it through `POST /api/v1/ai/mcp-tokens`
  (`{"name":…, "tier":"outward", "approval_grant":true}`,
  [operating.md §4.1](operating.md#41-mcp-access-tokens)), or in Settings › Access & security › MCP access ›
  **Tokens**, whose checkbox shows only for Outward and is labelled with the grant's whole
  scope, "This token can approve or deny any agent's outward action, in any session"
  (#804); a token holding it carries an "Approves for any session" badge. Only an `outward` token can
  hold it: the route answers 400 otherwise, and the table's `CHECK` refuses it. It
  cannot be changed on an existing token; mint another.
- **The check** is `approvalGrantCheck()` in
  [`agent/src/auth/tokens.ts`](../../agent/src/auth/tokens.ts), read on every decision,
  so revoking or expiring the token withdraws the grant at once. OIDC subjects and
  `anonymous` callers never hold one.
- **The rules** are `authorize()` in
  [`agent/src/approvals/service.ts`](../../agent/src/approvals/service.ts): without the
  grant a decision is refused; with it, never for an approval the caller requested. A
  grant holder sees every pending approval (`sessions_list_approvals`). A session's own
  `ai_approvals` rows, which only a release before plan Step 6.3 wrote, are not listed,
  read or decided (#7323). Passing the `input_hash` it was shown
  makes the decision fail if the approval is for a different input.

## 4. The session resources and `session.*` events

`scadbuddy://sessions` (`sessions_list`) and `scadbuddy://sessions/{session_id}`
(`sessions_get`) are MCP resources ([mcp-resources.md](mcp-resources.md)). Subscribing
to one session reads it first, so a session the caller may not see answers `-32002`.

Every batch a session appends to its event log is published on `scadbuddy_events` as
one ids-only event
([`agent/src/sessions/busEvents.ts`](../../agent/src/sessions/busEvents.ts)):

| Kind | When |
|---|---|
| `session.started` | Created (start, fork) |
| `session.owner` | Handed off, or a handoff offer made, withdrawn or declined (§2.1) |
| `session.waiting` | Waiting for a human (`waiting_approval`, `waiting_input`) |
| `session.done` | A turn or the session ended (`idle`, `done`, `failed`) |
| `session.message` | Anything else (streamed text, tool calls), at most one per 100 ms per session |

The payload is `{ id, at, kind, session_id, seq, status?, replica }`. Every API replica
hears it on its one LISTEN connection, and hands it to the agent replicas over their change
streams (#5299 D4, `agent/src/events/changeStream.ts`):

- **Agent replicas** wake their event-log followers (`followSessionEvents()` →
  `EventLog.wake()`), so a watcher on replica B sees a turn on replica A at once rather
  than at the next poll (`agent/test/sessionTools.pg.test.ts` sets the poll to 60 s and
  still sees it). A replica skips its own events, which it woke locally.
- **MCP subscribers** get `notifications/resources/updated` for the session, and for
  `scadbuddy://sessions` on the lifecycle kinds.
- **The backend** decodes them (`SessionBusEvent` in
  `backend/scadbuddy/core/events.py`) and sends them to no WebSocket topic: the UI
  follows sessions over the agent's own chat socket, which knows who may see which.

They are not written to the backend's `events` log, so a reconnecting listener cannot
replay them. It reports the reconnect instead (`onReconnect` in
[`agent/src/events/bus.ts`](../../agent/src/events/bus.ts)), and followers and session
subscriptions re-read. The event log's one-second poll remains the fallback.

### 4.1 What a session touched (#931)

Every ScadBuddy tool call a session makes that succeeds (and a `render_model` that
fails, since its job was made all the same, and a `print_output` whose run failed with
`may_have_queued`, recorded as its `print_run` since a print may have gone out, #1017) is mapped to the resources it created,
changed or deleted, one
`ai_session_resources` row each (`agent/src/sessions/touched.ts`). A per-tool
extractor reads the call's parsed input and its result: models, revisions (the new
commit, and its parent when the call names one, as `apply_patch`'s `base` does), presets, assets, render jobs, outputs, print runs and prints (a `print` is always a Bambuddy queue item id, whichever tool queued it).
Also: libraries by name (a pin is a revision of its model plus a `library` row with that
model; removing the shared checkout is a `library` row with none), installed fonts,
stored settings and remembered choices (`setting`, by what they are for:
`print_options:<scope>[:<key>]`, `print_choices:<slug>`, `last_project`,
`bed_type:<printer>`), and Bambuddy's projects, library files (`bambuddy_file`, with the
output sent as `before`, and `library_file` for ScadBuddy's own library's, whose ids are
at or above `NATIVE_ID_BASE`, `agent/src/sessions/touched.ts`; `created` only when the answer says Bambuddy made one, since a
send reuses a copy already in the inbox) and print archives (`print_archive`, an archive
id, not a queue item; filing an output under a project also records the queue items and
archives it filed). A `font` row means "asked to install": an installed family is
answered again without a download, and the answer does not say which. The browser tools
that only change the open page (navigate, open a model, set or reset parameters, pick a
plate, open the print dialog, edit the source or a Settings field without saving) record
nothing; `browser_generate` records the output it saved, with its model, and the
Bambuddy file and project it filed it in when a project is remembered.
`browser_click` and `browser_fill` stay `unclassified`: they can press anything, Save
included. Every other `write` or `outward` tool has an extractor; one added without one
is listed as `unclassified` with its tool, so the gap stays visible
(`test/touched.test.ts` pins that only those two are). A `read` tool records nothing,
and neither does session control (`sessions_*`), `browser_pair` or `confirm_action`
itself (the call it ran is recorded). It is recorded in `runToolWithOutcome`
(`agent/src/tools/registry.ts`) whenever the call carries a session, not in a
projection, so the tool activities a durable session would run record the same way
(proposed in PR #972,
`docs/superpowers/specs/2026-10-01-durable-printing-agents-flows-design.md` §5.3).
Rows go with their session. Calls
over `/mcp` outside a session record nothing. Revision commits already name their
session in a git trailer (#252, `agent/src/tools/authorship.ts`).

The assistant panel shows this list for the active session: **Touched** in the session
strip opens it (`frontend/src/components/assistant/SessionTouched.tsx`), one entry per
resource with every way it was touched, grouped by kind, and reads it again whenever
the session's status moves or one of its tool calls finishes, so a running turn's
changes show as they land. Each entry links to its page: a model to `/m/{slug}`, a
revision to `/m/{slug}?version={commit}`, a preset, asset or render to its model's
page, an output to `/edit/{id}`, a print run or print to `/history`, a print archive to
`/history/{id}`, a library to its model's page (the shared checkout to Settings › Library › Libraries, `/settings/library/libraries#libraries`; one entry per model it is pinned on) and a
setting to `/settings`; fonts and Bambuddy's projects and files have no page here. A deleted
resource, anything of a model the session deleted after last touching it (even if it
made one of that slug again), and an `unclassified` row (shown by its tool) link
nowhere.

The reverse direction answers which sessions touched a resource:
`GET /api/v1/ai/resources/{type}/{id}/sessions` (`?status=`, `?limit=` as on the list),
the same filter as `GET /api/v1/ai/sessions?resource_type=&resource_id=`, and
`sessions_list`'s `resource` (`ResourceRef` in `touched.ts`; `listQuery()` in
`manager.ts`). `{type}` is any kind but `unclassified`. A `model` matches every row of
that model (`model_slug`: the model itself, its revisions, presets, assets, renders and
outputs); any other kind matches its own id. Prints, print runs and deleted outputs
carry no model, so a model's lookup misses them. The filter is one `EXISTS` beside the
visibility filter, so each caller sees only the sessions it may see (§2), each once
however often it touched the resource. A model's page shows **Changed by assistant
(N)** in its toolbar, and **Output changed by assistant (N)** too when it reopened an
output (`/edit/{id}`); picking a session opens it in the assistant panel
(`frontend/src/components/assistant/ResourceSessions.tsx`, through `AppShell`'s
`AssistantOpener`). It shows nothing when no session touched the resource, or the
assistant is off. On a model's page the assistant panel's session picker offers
**Only sessions that changed {slug}**, which narrows its list to the sessions the same
route returns for that model (`AssistantChat.tsx`, #1340):

- **When it reads:** each time the picker opens or the box is ticked, and while both
  stay so, again on the model's realtime changes (`model:<slug>`) and on every tool
  result the panel sees, so a session that changes the model meanwhile is listed.
- **While it loads:** the picker shows "Finding the sessions that changed {slug}…", not
  the unfiltered list.
- **When the agent cannot answer:** an alert gives its reason and the list is shown
  unfiltered, saying so. Reopening the picker asks again.
- **At the cap:** it asks for the route's maximum, 500 sessions, most recently updated
  first. At 500 it says it checked only those; a session that changed the model and is
  not among the panel's loaded sessions is not listed, and with none loaded it says
  "None of the loaded sessions changed {slug}" rather than "No session".
- **Per page:** the box starts unticked on every model page, the one just left included.

### 4.2 Forks and the session switcher in the panel (#792)

Design: `docs/superpowers/specs/2026-10-09-session-switcher-design.md`.

- **Fork** in the open session's bar forks the whole chat
  (`POST /api/v1/ai/sessions/:id/fork`) and opens the fork. It is disabled until the
  chat has a reply. A fork's bar reads **Forked from {parent}**, which opens the
  parent.
- **Fork from here** on a reply forks up to that reply (`up_to`, the reply's message
  id; the agent cuts both the SDK transcript and the event log there,
  `agent/src/sessions/forkPoint.ts`). A fork copies neither: it reads its parent's
  transcript, events and images through the cut (#4212).
- **Fork from here** on a user message forks up to the reply before it, and puts the
  message back in the composer to edit and send. The first message has none.
- **Budget:** every panel fork is the user's, so it gets a budget of its own. An
  agent's `sessions_fork` shares its parent's (§1).
- **Sessions** lists forks under their parent, with each session's status (Out of
  budget included), spend and last activity, from `sessions.snapshot`'s `parentId`,
  `updatedAt`, `costUsd` and `budgetUsd`. A fork whose parent is not listed stands on
  its own, marked "fork".
- **Rename** and **Done** (`PATCH /api/v1/ai/sessions/:id`,
  `agent/src/sessions/edits.ts`) are offered on the user's own chats. Another
  principal's chat is taken over first.
- **Done ends a chat:** it takes no more messages, and Fork continues it. Done is
  refused while a turn runs, and on a durable session.
- **Archive** (#1885, the same `PATCH` with `archived`) puts one of the user's chats
  away: it leaves **Sessions** (the snapshot leaves it out) for the **Archived** view,
  which reads `GET /api/v1/ai/sessions?archived=true` and offers Open and Unarchive.
  An archived chat is read-only: a send or a handoff is refused with `archived` (409),
  its composer is locked with an Unarchive button, and Fork still continues it.
  Archiving is refused while a turn runs or anything waits on the user; an undismissed
  done summary is dismissed with it. Archiving also ends the chat's workflow
  (best-effort); after an unarchive, the next message starts a new one, which picks the
  conversation up from its transcript (#7031). The decisions are in the switcher spec's
  "Archive (#1885)".

## 5. Not built yet

- **Skills on start.** The issue's `sessions.start` takes an optional skill
  (`/scadbuddy:…`). Session queries load ScadBuddy's plugin and have the Skill tool
  (#896), so the model can use a skill, but `sessions.start` does not take one yet.
- **A2A** is deferred (spec §6).
- **The rest of #931**: a backfill from `ai_audit`, and "restore to before this
  session".
