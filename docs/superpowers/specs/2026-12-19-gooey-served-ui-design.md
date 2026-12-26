# Gooey served UI: a semantic-tree backend, phone and web clients, activity notifications first

Date: 2026-12-19. Base: ScadBuddy main at `919583b8b`; Gooey (`WonderForgeLabs/gooey`) main
as read on 2026-12-19. Status: approved by the owner on 2026-12-19. Step 1 (the Gooey backend) is built; §10 records
what it settled and where it differs from §5. §11 (2026-12-25) adds pages whose engine is in the
browser.

Issues: epic #10887 (ScadBuddy half), WonderForgeLabs/gooey#44 (Gooey half, a sub-issue of
the epic). Each step in §6 names its issue.

## 1. Intent

The owner (2026-12-19) wants the phone app to grow (quick scan entry, native spool screens,
printer status, print notifications), but not as hand-built screens. The owner wants "a
framework that allows for dynamic UX/UI", modelled on what Gooey has for agents, "reusable"
and "deeply integrated with the agent stuff we have". The backend is already being split
into public Go packages for reuse (`tools/go/fleetchat`, `pgkit`, `pluginpkg`), and
"ultimately we should be able to make new harnesses like in SB for other projects". Every
function must also be validated on the web, and the web side must be reusable too. It ties
into `WonderForgeLabs/forge` later (C#/.NET, a Next.js web app, SignalR, Temporal). Activity
notifications come first.

The owner's decisions, 2026-12-19:

- Build on Gooey (`WonderForgeLabs/gooey`), the owner's own UI framework, not on A2UI and
  not by growing ScadBuddy's task blocks.
- "I also do not want to have a DSL on top of React or MAUI." The clients do not parse or
  interpret Gooey markup.
- The shape: Gooey runs on the server and clients draw a **semantic tree with diffs**
  ("flexible and powerful"), chosen over running Gooey's Go engine on each client (§4).
- One notification path: the new activity notifications replace today's "needs you" alerts
  ("do the single path replace").

## 2. What exists

**Gooey** (`WonderForgeLabs/gooey`, Go, Apache-2.0 per its LICENSE) is a XAML-like UI
framework. The parts this design builds on:

- **Markup** (`.gooey` XML, `docs/markup-reference.md`): elements map to components,
  attributes to dependency properties, `{{.Path}}` to bindings resolved once at build time.
  [`markup/property.go`](https://github.com/WonderForgeLabs/gooey/blob/54b008c77a21bcd5686ad30ace7b3629609d8918/markup/property.go) `propKinds` is the type system.
- **Handler and value namespaces:** `{{net:Get .Url | into .Body}}`. Registering a
  namespace is the capability grant: markup reaches only what its host registered.
- **Workflow-served apps** ([`handlers/temporal`](https://github.com/WonderForgeLabs/gooey/tree/54b008c77a21bcd5686ad30ace7b3629609d8918/handlers/temporal),
  [`cmd/wizardui`](https://github.com/WonderForgeLabs/gooey/tree/54b008c77a21bcd5686ad30ace7b3629609d8918/handlers/temporal/cmd/wizardui), epic WonderForgeLabs/gooey#44, open, unclaimed
  on 2026-12-19): a Temporal workflow answers a `ui` query with `{Version, Revision,
  Markup, Values}`. A `Version` change rebuilds the tree; a `Revision` change sets only the
  changed sources. Markup and values travel together. The one workflow the markup may
  signal is host configuration.
- **The control plane** (`control` package, [`proto/gooey/control/v1`](https://github.com/WonderForgeLabs/gooey/tree/54b008c77a21bcd5686ad30ace7b3629609d8918/proto/gooey/control/v1), MCP in `mcp/`, gRPC in
  `grpc/`, generated Python and TS clients): read the tree and screen, set properties,
  invoke commands, swap or patch markup, validate markup, read the declared schema. Agents
  already drive running apps through it (`apps/kanban`, `apps/dynamic-activities`).
- `TreeNode` ([`types.proto`](https://github.com/WonderForgeLabs/gooey/blob/54b008c77a21bcd5686ad30ace7b3629609d8918/proto/gooey/control/v1/types.proto)) carries Go types and
  Go props. Fields 12-15 are reserved for the semantic tree of WonderForgeLabs/gooey#101 (roles, names,
  states), which is open.
- The one renderer is the terminal (cell plane plus pixel graphics). `gooey.App` owns a
  terminal.

**ScadBuddy** already serves UI in a small, private vocabulary:

- Flow `prompt()` fields with `x-sb-widget` and context blocks, defined in
  `backend/scadbuddy/tasks/widgets.py` and copied by hand into core Go
  (`internal/devices/tasks.go` `Native`), the web (`frontend/src/components/flows/`) and
  the app (`app/ScadBuddy/TaskForm.cs`, `ContextViews.cs`). The phone draws a task natively
  only when it knows every field, else it opens the web page.
- The phone app (.NET MAUI, Android) holds the realtime socket's device path through a
  foreground service (`TaskService`, `DeviceLink`) and posts Android notifications on its
  `questions` channel (`TaskNotifications.cs`), with no Firebase.
- Activity records (`backend/scadbuddy/activity`, Go `internal/activity`): each write
  NOTIFYs `activity.changed` on the realtime topic `activity`.
- Realtime frames carry kinds and ids, never content (`backend/scadbuddy/api/realtime.py`,
  core `internal/realtime`); `pg_notify` payloads are capped (`activity.go` `payloadMax`).
- "Needs you" alerts go out two ways: the agent dispatcher's Web Push, ntfy and Home
  Assistant sends (`agent/src/notify/`, deduplicated by `ai_notifications_sent`; core
  `internal/notify/waiting.go` serves the list), and the phone's `questions` channel.

## 3. Goals, non-goals, anti-goals

Goals:

- G1. Gooey gains a **semantic backend**: a headless Gooey app, on the server, renders its
  retained tree as a semantic tree, emits diffs as state changes, and applies acts from a
  client. This is Gooey's new renderer, in Go.
- G2. A served-UI contract (`gooey.serve.v1`), transport-neutral: snapshots, diffs, acts,
  client hello.
- G3. Two reusable thin clients: a .NET MAUI library and a React library. Each maps a fixed,
  versioned set of roles to native controls, applies diffs and sends acts. Neither knows
  markup or ScadBuddy. forge can import both unchanged.
- G4. A conformance suite in Gooey that every client runs in CI. This is how every function
  is validated on the web too.
- G5. Capabilities stay grants: a client lists what it can do (NFC, code scan, camera,
  notify), and only those are reachable from markup for that client.
- G6. ScadBuddy hosts surfaces in core and carries the contract over its own routes and
  socket. Activity notifications are the first feature, and they become the one
  notification path.
- G7. Agents read and change a live surface through Gooey's control model, the same tree the
  person sees.

Non-goals (this design):

- iOS; Play Store distribution (tracked separately, low priority).
- Moving the existing web app or the existing task blocks onto Gooey. They keep working;
  moving them is later work once the clients have proved out.
- Offline use. Every surface needs the server.
- Building the forge integration. The design only keeps its path open (§7).

Anti-goals (a failure even if it works):

- A markup parser, binding engine or property graph in a client: that is the DSL the owner
  rejected.
- A per-feature native screen, or a second UI model beside Gooey's.
- Markup that reaches a capability, workflow or route its host did not grant.
- A client that silently draws half a surface. A client that lacks a role refuses the whole
  surface, and the server sees why.
- Anything ScadBuddy-specific inside the Gooey libraries.

## 4. Approaches considered

Earlier (owner's choice): build on Gooey, not on Google's A2UI (a second UI model with no
capability grants or control plane) and not by growing ScadBuddy's task blocks
(ScadBuddy-only).

Then, how clients draw Gooey without a DSL on top of React or MAUI:

1. **Gooey's Go engine on each client** (gomobile on Android, WASM in the browser); MAUI and
   React are thin backends. Instant local interaction and offline use, but Go-to-.NET
   interop, a WASM bundle of a few MB (not measured), the engine inside the notification
   service, and every new platform must host Go. Agents would have to reach into a device to
   see the tree.
2. **Server-side Gooey, semantic tree with diffs (chosen).** Markup never leaves the server;
   agents and the person share one tree; clients are small and need no Go; notifications map
   straight onto platform notifications. Costs: a round trip per interaction that changes
   the tree, no offline use, and server-held state across pods (§5.4).
3. **Gooey draws its own pixels** on a canvas everywhere. Identical output, but no native
   controls or accessibility, and the MAUI app shell goes.

## 5. Design

### 5.1 The semantic backend (Gooey, Go)

- A headless `gooey.App` variant that owns no terminal: it builds the tree from markup and
  values, runs the property graph and the Dispatcher as the terminal app does, and renders
  to a **semantic tree** instead of cells. Layout (Measure/Arrange) does not run; clients
  lay out natively.
- The semantic tree is WonderForgeLabs/gooey#101's, landed in `control.v1` `TreeNode` fields 12-15 first (step 1),
  because a .NET or React client cannot use Go types and Go props. Each node: a stable `id`,
  a `role`, a `name` (accessible label), a `value` (`TypedValue`), `states` (enabled,
  checked, selected, busy, invalid with its message), `hints` (role-specific, §5.2),
  `actions` (§5.3), `style` tokens, and `children`.
- Node ids are deterministic: the same markup and values always build the same ids (the
  element path, plus the item key for each `ItemsView` row). §5.4 depends on this.
- After each change the backend compares the new tree with the last one it sent and emits a
  **diff**: `insert(parent, index, node)`, `remove(id)`, `move(id, parent, index)`,
  `update(id, fields)`. Only changed fields travel.
- Each component declares its semantics (role, name, value, states) the way it declares
  paint; a component with no role is sent as a vertical `stack` (the wire never carries an
  empty role).

### 5.2 The role set (versioned, fixed)

v1, the set every client must draw in full. Gooey's record
`docs/specs/2026-12-19-role-set-v1.md` is the authority; this table is its summary:

| Role | From Gooey | Hints |
|---|---|---|
| `stack` | `VStack`, `HStack` | axis, gap |
| `grid` | `Grid` | rows and columns as track specs (`Auto`, `2*`, `10`), cell of each child |
| `group` | `Border` | title |
| `tabs`, `tab` | `Tabs` | none: the tabs value is the selected index; each `tab` has the selected state |
| `text` | `Text` | text style token |
| `button` | `Button` | |
| `check` | `Checkbox`, `Toggle` | switch or box |
| `choice` | `Segmented` | options |
| `field` | `TextBox` with `Validate` | kind (text, number, multiline), required, min and max length, pattern |
| `image` | `Image` | blob reference (`{name, mediaType}`), never inline bytes |
| `progress` | `ProgressBar`, `Gauge`, `Spinner` | determinate or not, range |
| `list`, `item` | `ItemsView` | item key |

- `style` tokens (`accent`, `warn`, `muted`, `success`) are defined, but v1 servers send none
  yet (WonderForgeLabs/gooey#614); each client maps them to its platform theme.
- Inputs inside an `ItemsView` row are read-only in v1: served markup with one is refused
  (WonderForgeLabs/gooey#612).
- Adding a role or hint means a new role-set version, landed in the Go backend, both
  clients and the conformance fixtures in one change.
- Terminal-only Gooey features (`Canvas`, pixel graphics, `KeyBinding`, `MenuBar`, mouse
  cell hit-testing, `Companion`, `FileWatcher`) have no role. Markup served to a role-set
  client may not use them: the server refuses it at validation.

### 5.3 The contract (`proto/gooey/serve/v1`)

A sibling of `gooey.control.v1`, as its contract record
([`docs/specs/2026-08-10-grpc-contract.md`](https://github.com/WonderForgeLabs/gooey/blob/54b008c77a21bcd5686ad30ace7b3629609d8918/docs/specs/2026-08-10-grpc-contract.md)) anticipated. Same evolution rules:
additive within v1, `buf breaking` in CI, generated clients committed. Gooey's record
`docs/specs/2026-12-19-serve-contract.md` is the authority for the messages and errors.

- **Open and sessions.** A client opens a surface by id with its hello; it never sends markup
  or values. The host resolves the stored surface and authorizes every call. Each open gets
  its own unguessable `session_id`, and later reads and acts name that session. ScadBuddy's
  own routes keep no such session (§5.7).

- **Hello** (client): `{client, role_set_version, capabilities[]}`.
- **Surface**: `{surface_id, kind, version, revision}` where `kind` is `page`, `sheet` or
  `notification` (§5.6). `version` changes when the markup changes, `revision` when the
  state changes, as in WonderForgeLabs/gooey#44.
- **Snapshot**: the whole semantic tree at a revision. **Diff**: the ops from one revision to
  the next.
- **Act** (client): `{session_id, revision_seen, node_id, oneof {invoke(action),
  set_value(value), capability_result(request_id, result), dismissed}}`. A client mistake
  (no such action, a disabled node, a value that does not parse) is refused as an invalid
  argument; a host fault never shows its text.
- **Commands.** Markup binds a button to a command the server registers, through a `serve`
  namespace (``Click="{{serve:Command `approve`}}"``), as WonderForgeLabs/gooey#44 binds `wf:Signal`. It appears
  as an `invoke` action on the node. Markup never names a target; the serving host decides.
- **Capabilities.** On the server, the host registers a proxy namespace for each capability
  the client's hello lists (``{{nfc:Read | into .Tag}}``). Invoking it puts a capability
  request on the node; the client runs it (reads the tag, scans a code, takes a photo) and
  answers with `capability_result`, which lands in the `into` target. A capability the
  client did not list is never registered, so markup naming it fails to load.
- **Lists.** `ItemsView` items come from a new `propKinds` row and `TypedValue` case,
  `records` (a list of maps of `TypedValue`), added row first as the contract record
  requires. Records travel only from server to client; an inbound records value is refused.
- **Sealed sessions.** Served markup may declare only the default namespace, the `serve`
  namespace and the capabilities the client's hello grants; the process-wide handler and
  value registries are not reachable from a served page.
- **Inputs.** A `field` keeps its own text while the person types and sends `set_value` when
  it loses focus, on submit, or after a short pause. Its hints give quick checks on the
  device; the server's `Validate` result comes back as the node's `invalid` state.
- **Stale acts.** The server applies an act whose node still exists at the current revision
  and answers with the diff; an act on a node that is gone is refused with a fresh snapshot.

Gooey ships a reference gRPC binding. ScadBuddy carries the same messages over its own
routes (§5.7); forge can carry them over SignalR.

### 5.4 Server state

- A surface's state is its markup (by blob reference and `version`), its values and its
  `revision`. The host stores them after each act or update.
- Any server process can serve any surface: it rebuilds the headless app from the stored
  markup and values, which gives the same tree and the same ids (§5.1). A process may cache
  a built app by `(surface_id, revision)`; the cache is never the source of truth.
- The last tree sent is not stored: a diff is computed by building both revisions'
  trees, or from a cached tree when the process still holds it.
- Gooey's reference gRPC server resolves a surface only at Open and keeps capability
  requests in the session's memory (WonderForgeLabs/gooey#613); it reports changed values to
  the host through a hook (ordering fix: WonderForgeLabs/gooey#615). ScadBuddy's own routes
  (§5.7) follow this section, not that server.

### 5.5 Clients and conformance (Gooey)

- **`clients/dotnet/Gooey.Maui`** (NuGet package, net10.0; its core has no Android types, so
  it unit-tests on Linux): role to MAUI control, diff application, acts, and a capability
  registration API the host app fills. No parser, no bindings, no property graph.
- **`clients/web/gooey-react`** (npm package, React 19, TypeScript): the same for the
  browser.
- **Conformance** (`conformance/`): two halves.
  - Server: markup, values and a script of acts produce expected snapshots and diffs (Go
    golden files).
  - Clients: a snapshot and a run of diffs produce an expected drawn tree (each client's own
    accessibility dump: React through the DOM's roles and names; MAUI through its semantic
    properties), and scripted taps produce the expected acts.
  - A fixture that a client fails blocks the change. Refusals are fixtures too (unknown
    role, newer role-set version, capability not granted).
- **Publishing**: GitHub Release assets of Gooey (a `.nupkg` and an npm tarball, each with
  its SHA-256), so ScadBuddy's public CI, fork PRs included, fetches them with no token and
  no npm or NuGet account. ScadBuddy pins each by version and checksum. Core imports Gooey's
  Go module through the root `go.work` and `vendor/`.

### 5.6 Notification surfaces

A `notification` surface may hold only: a title `text`, a body `text`, an optional `image`,
an optional `progress`, and up to three `button`s. Each client maps it to its platform:

- Phone: an Android notification on a channel the surface names (from the channels the host
  registers: `activity`, `questions`, …). Buttons become notification actions; a tap with no
  button opens the surface's page if it has one. A new `revision` updates the posted
  notification in place (one per `surface_id`); a close cancels it.
- Web: a toast in an open page, and a Web Push through the existing push channel when no
  tab is open. A push carries ids only, never text; the page fetches the surface.

### 5.7 ScadBuddy as the host

- **Surface server (core, Go):** `tools/go/core/internal/surfaces` holds each person's
  surfaces (kind, person, markup blob reference, values, version, revision, closed_at) and
  uses Gooey's semantic backend. Core is the CRUD service, so this adds no database client
  (root CLAUDE.md "Database access").
- **Realtime:** the socket carries only `surface.changed` with the surface id and revision on
  a topic `surface:<person>`, keeping the ids-only rule. The client then fetches
  `GET /api/v1/surfaces/{id}?since=<revision>`, which answers with a diff, or a snapshot when
  the gap is too old. Acts go to `POST /api/v1/surfaces/{id}/acts` and answer with the diff.
  The phone uses its device token; the web uses the person's session.
- **No serve sessions:** these routes keep no per-open session (§5.4). Each call names the
  surface by the id in its path, and core authorizes it by the caller's device token or
  session against the surface's person. A client sends an act's `session_id` empty, and core
  ignores it. Each read and each act carries the client's hello (`client`, `role_set_version`,
  `capabilities[]`) in a request header, and core seals that call's markup to it (§5.3
  "Sealed sessions"), so nothing about the client is stored between calls. A hello can only
  narrow what the markup may ask of the client: it grants no host authority. (My call: one
  less secret to mint, store and expire, and any process serves any call.) An act's
  `capability_result` counts only under a hello that lists the capability it answers: when
  the act's own hello does not, core refuses the act as an invalid argument (§5.3 "Act") and
  leaves the request on the node, so a capability a later hello dropped never lands in an
  `into` target. (My call: the result is the client's word, so it needs the same grant the
  request did.)
- **Fallback:** a client whose role-set version is too old gets, for a page, a notification
  that opens the web page, the same rule as the native task fallback.
- **Phone host:** the app hosts `Gooey.Maui` for `page`, `sheet` and `notification` surfaces
  and lists its capabilities (`nfc.read`, `nfc.write`, `scan.code`, `camera.photo`) backed by
  the `DeviceLink` code it already has. The native task screens stay as they are.
- **Web host:** the frontend hosts `gooey-react` for the same kinds, so every surface the
  phone shows also opens and runs on the web.

### 5.8 Activity notifications (the first feature)

- **Rules.** Each person's rules say which activities reach them and where:
  `{activity kind pattern, statuses, channels}`, where the channels are phone, web, push, ntfy
  and Home Assistant. Defaults (my call): everything in "needs you" (questions, approvals,
  grants, attention requests), a print run finishing or failing, and a long operation
  (render, slice, arrange) finishing or failing. Rules are remembered settings with a toggle
  each, like every other ScadBuddy choice.
- **Who receives it.** Each person whose rule matches and who may see the activity,
  including an activity no person started (a sync, a scheduled flow, a service write). (My
  call.)
- **Notifier.** A subscriber in core on `activity.changed` reads the record, matches the
  rules, and serves or updates one `notification` surface per activity (`surface_id` from the
  activity id), so progress updates the same notification and completion replaces it.
- **Markup per kind.** An activity kind may ship a notification markup file beside its kind
  registration (`ACTIVITY_KINDS` gains an optional markup path); others use a generic one
  (title, status, open). The markup is data in the repo, checked by Gooey's
  `ValidateMarkup` in CI.
- **Actions.** "Open" opens the activity's page. On the phone, a command may only do what a
  device can do: answer a task through the existing device task-answer routes and their
  assertions. Approving an agent action, a grant or a pairing is never done with a device
  credential: those buttons open the web page where the person approves. On the web, a
  command acts with the signed-in person's own authority. (My call, secure by default.)
- **One notification path** (owner, 2026-12-19). These surfaces replace the agent
  dispatcher's Web Push, ntfy and Home Assistant sends and the phone's own `questions`
  posts. Questions, approvals, grants and attention requests become activity kinds the
  notifier serves. Each kind moves over in one change that also retires its old sender, so
  no kind is ever sent both ways.

### 5.9 Agents and flows

- Agent tools over the surface server mirror `control.v1`, acting on the same server-side
  app the person sees: read the semantic tree, set a property, invoke a command, swap or patch
  markup, validate markup, read what a client supports, serve and close a surface. They go
  through core's CRUD routes with the agent's service credential and act for the session's
  person only.
- Flows get a `surface()` call in `flow_tools` next to `prompt()`, so a workflow can own a
  page the way `wizardui`'s workflow does.
- Markup from an agent is untrusted input: it is validated against the role set and the
  client's capabilities before it is served, and it can never name a target.

## 6. Order of work

1. Gooey (built in Gooey's repo, with PRs there):
   - the semantic tree, WonderForgeLabs/gooey#101;
   - the headless semantic backend with diffs, WonderForgeLabs/gooey#596;
   - the `gooey.serve.v1` proto and record, with the `records` value case, the `serve`
     command namespace and capability proxies, WonderForgeLabs/gooey#597;
   - the role-set v1 record and role-set validation, WonderForgeLabs/gooey#598;
   - the conformance suite, WonderForgeLabs/gooey#599.
2. Gooey: `gooey-react` (WonderForgeLabs/gooey#600), then `Gooey.Maui`
   (WonderForgeLabs/gooey#601), each against the client half of the suite; release assets
   (WonderForgeLabs/gooey#602).
3. ScadBuddy: the surface server in core, its routes and `surface.changed` (#10888); the web
   host (#10889); the phone host (#10890).
4. ScadBuddy: rules, the notifier, generic and per-kind notification markup (#10891). **The
   first thing the owner sees.** Then each "needs you" kind and each old channel moves over,
   retiring its old sender in the same change (#10892).
5. ScadBuddy: agent tools and the flow `surface()` call (#10893).
6. Then, each as a served surface: quick scan entry, an app shortcut and a tile that open a
   served page (#10894); spool screens (#10895); printer status (#10896); print
   notifications (#10897).

Each step is its own issues and PRs in the repo it touches, with the usual review gate.

## 7. forge

forge reuses `Gooey.Maui` (or its platform-neutral core under another .NET UI) and
`gooey-react` unchanged, carries the contract over SignalR, and serves surfaces from a Go
surface host beside its .NET services, or from its Temporal workflows through Gooey's
reference binding. Nothing here is built in forge; keeping the libraries free of ScadBuddy
names keeps that path open.

## 8. Left to the builder

- How components declare their semantics in Go, and the diff algorithm, as long as ids are
  deterministic and the conformance suite passes.
- Each client's style token mapping and its accessibility dump format for conformance.
- The input debounce interval.
- Table and column names for the surface store, inside root CLAUDE.md's migration rules.
- The name and encoding of the hello's request header on the surface routes (§5.7).
- How long a cached built app lives, and when the server answers with a snapshot instead of
  a diff.

## 9. Calls made without the owner (from the builder check)

Each is marked in the text above; listed here to check while reading.

- Buttons bind through a `serve` command namespace; lists get a `records` value case.
- Step 1 lands WonderForgeLabs/gooey#101 first, and conformance compares that tree.
- This session builds the Gooey half in Gooey's repo (no session held WonderForgeLabs/gooey#44 on 2026-12-19).
- The libraries ship as GitHub Release assets with checksums, not npm or NuGet.
- The socket carries `surface.changed` ids only; content comes over HTTP.
- ScadBuddy's surface routes keep no serve session; a client sends an act's `session_id`
  empty and core ignores it, and each call carries the hello in a header (§5.7).
- Phone notification buttons can open things and answer tasks only; approvals stay on the
  web.
- Activities no person started reach each person whose rule matches and who may see them.
- Default notification rules as in §5.8.

## 10. Step 1 as built (2026-12-19)

Step 1 shipped as a chain of Gooey PRs, each closing its issue: WonderForgeLabs/gooey#603
(WonderForgeLabs/gooey#101), WonderForgeLabs/gooey#604 and WonderForgeLabs/gooey#611 (WonderForgeLabs/gooey#597), WonderForgeLabs/gooey#605 (WonderForgeLabs/gooey#598), WonderForgeLabs/gooey#608
(WonderForgeLabs/gooey#596), WonderForgeLabs/gooey#616 (WonderForgeLabs/gooey#599). The plan is
`docs/superpowers/plans/2026-12-19-gooey-semantic-backend.md`. Gooey's records are the
authority for what was built: `docs/specs/2026-12-19-role-set-v1.md` and
`docs/specs/2026-12-19-serve-contract.md`, with the fixture format in `conformance/README.md`.

What step 1 settled beyond §5, each a ruling made while building (the full list, with what each
costs if wrong, is on WonderForgeLabs/gooey#44):

- Security: served markup is an allowlist, so `Include`, UserControls and host-registered
  elements are refused; sessions are sealed to their granted namespaces; every RPC is
  authorized by the host; sessions are keyed by an unguessable id; pending capability requests
  and sessions are capped, and a server at its cap refuses rather than evicts another surface's
  session.
- Ids: a name segment is `n:`, a row segment `k:` (key) or `i:` (index), `%` and `/` escaped;
  hidden and collapsed parts are left out; an empty child list is always nil.
- Concurrency: Gooey's property graph keeps evaluation state per process, so sessions' graph
  work runs one at a time behind one lock (WonderForgeLabs/gooey#607); host commands run after
  that lock is released; a panic closes only its own session.

Known limits, each with a follow-up: the element catalog still marks `Image` `Src` as required
(WonderForgeLabs/gooey#606); sessions run graph work one at a time (WonderForgeLabs/gooey#607); no per-person
session quota (WonderForgeLabs/gooey#610); list rows are read-only (WonderForgeLabs/gooey#612); no push into a live session, and
capability requests do not survive a rebuild (WonderForgeLabs/gooey#613); no style tokens (WonderForgeLabs/gooey#614); the value
hook's ordering (WonderForgeLabs/gooey#615).

## 11. Pages whose engine is in the browser (2026-12-25)

The owner asked on 2026-12-25 to start the web pages now, on Gooey's WebAssembly build, and
then to use them in the Android app. This is §4's option 1 for the browser only. It does not
replace option 2; it adds a second place for the engine of a page that needs nothing from
option 2.

**What is the same.** The markup, the role set, the semantic tree, the messages and the React
renderer. The browser still parses no markup itself: Gooey's Go engine does, and `gooey-react`
draws the tree it gives, with the browser's own controls. So a page can move to core later with
its markup unchanged.

**What was measured.** §4 rejected option 1 partly for "a WASM bundle of a few MB (not
measured)". The printer status page's program is 8.4 MB, and 2.2 MB gzipped, which is how it is
sent. It is one hashed file for all these pages, fetched when the first one opens and then
cached. §4's other reasons against option 1 concern a phone's native client, the notification
service and agents, and still hold there.

**Which pages run where:**

| A page | Engine | Why |
|---|---|---|
| shows what the signed-in person can already read, and only starts what the web app can | the browser | no surface store, no round trip per tap, nothing new for core to hold |
| is a notification, or updates while no page is open | core | something has to run when no browser does |
| belongs to a flow, or is changed by an agent for more than one open tab | core | the agent and the person must share one tree (G7) |

**Trust.** Everything in such a page is in the person's hands: the program, its values and its
commands. It calls the API with their own session, as the rest of the page does, and the API
decides. It holds no credential and grants nothing. The page's policy gains
`'wasm-unsafe-eval'`, which allows WebAssembly and no JavaScript `eval`.

**An agent and an open page (2026-12-26, #11905).** The owner asked to change the running page
through Gooey's control API. The engine is in the tab, so the way in is the tab: the browser
bridge's `get_gooey_page`, `set_gooey_value`, `change_gooey_page` and `reset_gooey_page`, for the
assistant of a chat in that tab or an agent the person paired with it. The agent and the person
then share the tree of that one tab, until it is closed. Nothing is stored
([browser-bridge.md](../../ai/browser-bridge.md#changing-a-gooey-page-while-it-is-open-11905)).

**The first page** is the printer status page (`/printers/status`, #11784), in
`tools/go/gooeypages`. It reads `GET /api/v1/print/printers/now` itself. The React page around
it passes on the `printers` topic of the tab's one realtime socket, as a window event, and
opens a printer's own page when the program asks.

**Print notices, first in the bell (2026-12-26, #11910).** The owner asked for more in the
notifications, on the web and then in the app with the same logic. The first ones are the
printers': a print that runs, with its progress; one that paused, failed or finished; an error; a
plate to clear. `tools/go/gooeypages/printers/notice.go` decides which printer has one and words it.
The bell's list is a page of that package (`notices.gooey`), run by the same program as the status
page, which loads as the bell first opens. The phone's (#11911) are `notification` surfaces of the package
(`notice.gooey`), which core runs for `GET /api/v1/devices/notices`, as nothing in the package knows
a browser. The app reads them with its heartbeat and draws each as an Android notification. This is a part of
step 6's print notifications without steps 3 and 4: nothing is stored, and nobody sets rules for it
yet. (The choice of prints, and of the bell, is the builder's.)

**In the Android app** (#11785) the same page opens in the app's WebView, with the app's own
sign-in. The app needs no `Gooey.Maui` for it. `Gooey.Maui` stays the plan for native
notifications and for surfaces that use the phone's tag reader and camera.

Gooey's own record is its `docs/specs/2026-12-25-serve-in-the-page.md`
(WonderForgeLabs/gooey#813).
