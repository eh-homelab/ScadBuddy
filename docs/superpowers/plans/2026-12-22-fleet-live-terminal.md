# Fleet live terminal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The fleet session page's Terminal tab becomes a live xterm.js terminal attached to the session's tmux window, so a person controls the session from the browser.

**Architecture:** fleetd holds a control WebSocket to core. A browser WebSocket to core makes a terminal; core tells fleetd over the control socket (forwarding to the pod that holds it); fleetd builds a one-window viewer tmux session, attaches it in a PTY and dials a per-terminal stream WebSocket with a one-time secret; core joins that stream to the browser socket, forwarding between pods over an internal port authenticated by an HMAC under a KEK-derived key.

**Tech Stack:** Go (core `tools/go/core`, fleetd `tools/go/fleetd`), `github.com/coder/websocket`, `github.com/creack/pty`, Postgres migrations (`backend/scadbuddy/migrations/`), Python settings (`backend/scadbuddy`), React + `@xterm/xterm` + `@xterm/addon-fit`, msw.

**Spec:** `docs/superpowers/specs/2026-12-21-fleet-live-terminal-design.md` (issue #11247).

## Global Constraints

- Setting `fleet_tmux_terminal`: stored, off by default, changed only by a person; any value but JSON `true` is off.
- Gate = `mayCommand(ctx, tx, machine, principal, TmuxTerminalSetting)` + `inTmux(ctx, tx, session, machine)` (`tools/go/core/internal/fleet/tmux.go`), as `capture` does with `TmuxSendSetting`.
- fleetd with `--no-tmux` refuses every terminal with reason `tmux-off`.
- The bytes never pass through the database. No new database client: every new route is in core.
- No keystroke or output is stored or logged. Audit and logs carry the terminal id only.
- Viewer session name: `fleet-view-<terminal id without dashes, first 12 hex>`; options `prefix None`, `prefix2 None`, `mouse off`, `destroy-unattached on`.
- History uses `capture-pane`, never copy mode. fleetd never zooms the pane.
- Docs and comments follow the root `CLAUDE.md` "Writing docs and comments" (no counts, no line numbers, no "currently").
- New Go dependencies are vendored (`go work vendor` at the repo root); locally run gofmt, `go vet`, `go build`; tests run in CI (no local test Postgres).
- UI work loads the `frontend-design` skill first.
- One PR per task group below (A to E), each opened ready against `main` after the one before it merged (no stacked auto-merge). Titles are conventional commits; bodies say `Part of #11247` (the last says `Fixes #11247`).

## Wire protocol (every task uses these names)

Paths (core):

- Browser: `GET /api/v1/fleet/sessions/{session_id}/terminal?machine_id=<id>&cols=<n>&rows=<n>` (WebSocket, class `person`, `PersonAlso: true`).
- fleetd control: `GET /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/terminal-control` (WebSocket, fleet token or proof; `OwnMachine`).
- fleetd stream: `GET /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/terminals/{terminal_id}` with header `X-ScadBuddy-Terminal-Secret: <secret>` (WebSocket; `OwnMachine`).
- Pod to pod (internal listener only): `POST /relay/open` (body `openFrame` JSON) and `GET /relay/terminals/{terminal_id}` (WebSocket), each with header `X-ScadBuddy-Relay: <mac>`.

Frames. Binary messages are terminal bytes, both ways. Text messages are JSON with `type`:

| Direction | `type` | Fields |
|---|---|---|
| browser → core → fleetd | `resize` | `cols`, `rows` (1..1000) |
| browser → core → fleetd | `history` | `lines` (1..`historyLinesMax`) |
| fleetd → core → browser | `history` | `text` (capture-pane output with SGR) |
| core → browser | `state` | `state` (`connecting`, `open`, `closed`), `reason` (when closed) |
| core → fleetd (control) | `open` | `terminal_id`, `session_id`, `secret`, `cols`, `rows` |
| core → fleetd (control) | `close` | `terminal_id` |

fleetd reports a failure to open by dialing the stream and closing it at once with status 4000 and the reason as the close reason. Close reasons (shown by the page; the tmux ones are core's existing codes): `pane-gone`, `not-in-tmux`, `unknown-session`, `no-tmux`, `tmux-off`, `tmux-not-allowed`, `tmux-failed`, `machine-offline`, `idle`, `too-many-terminals`, `relay-off`, `closed`.

A browser cannot read the HTTP status of a refused upgrade, so the browser socket refuses only a caller that is not a person before the upgrade (the gate wrapper's 401/403). Every other refusal accepts the socket, sends `state closed` with the reason, and closes with 1000.

Constants (`tools/go/core/internal/fleet/terminal.go`): `terminalsPerMachineMax = 4`, `terminalsPerPersonMax = 8`, `browserMessageMax = 64 << 10`, `streamMessageMax = 1 << 20`, `terminalIdle = 30 * time.Minute`, `terminalSecretAge = 30 * time.Second`, `terminalRecheck = 15 * time.Second`, `historyLinesMax = 5000`. fleetd copies `historyLinesMax` in `tools/go/fleetd/internal/terminal`.

## Review Focus

- A person closes the tab while fleetd is still building the viewer: the viewer session must still be killed (no `fleet-view-*` left behind) — test in Task C2.
- The session's window closes while attached: the browser must get `state closed` with `pane-gone`, not hang — test in Task C2 and B3.
- The setting is turned off, or the machine's token changes owner, while a terminal is open: it closes within `terminalRecheck` with `tmux-off` / `tmux-not-allowed` — test in Task B2.
- fleetd's stream reaches a pod that is not the browser's pod: bytes still flow both ways (forward) — test in Task B3 with two relays in one test.
- A replayed or late stream secret: a second dial with the same secret, or one after `terminalSecretAge`, is refused 403 — test in Task B2.

---

## Group A — the setting and the gate (PR A: `feat(fleet): the setting fleet_tmux_terminal for live terminals`)

### Task A1: the stored setting end to end

**Files:**
- Modify: `backend/scadbuddy/library/settings_store.py` (the model with `fleet_tmux_send: bool = False`, and the patch model with `fleet_tmux_send: bool | None = None`)
- Modify: `backend/scadbuddy/api/settings.py` (the view field, the mapping from `stored`, and the person-only name list beside `"fleet_tmux_send"`)
- Modify: `backend/scadbuddy/core/setting_docs.py` (a `SettingDoc` beside `"fleet_tmux_send"`)
- Modify: `frontend/src/pages/settings/values.ts`, `frontend/src/pages/settings/sections/administration.tsx`, `frontend/src/mocks/features/settings.ts`, `frontend/src/mocks/fixtures.ts` (each place `fleet_tmux_send` appears)
- Test: `backend/tests/api/test_fleet_tmux_settings.py`, `frontend/src/pages/settings/sections/administration.test.tsx`

- [ ] **Step 1: Write the failing tests.** In `test_fleet_tmux_settings.py`, mirror each `fleet_tmux_send` test for `fleet_tmux_terminal`: default `False`; a person's PATCH `true` reads back `true`; a non-person caller's PATCH is refused as the send's is. In `administration.test.tsx`, the switch `#setting-fleet_tmux_terminal` renders unchecked and saves `true`.
- [ ] **Step 2: Implement** the field in each file beside `fleet_tmux_send`. Doc label: "Live terminals in the browser". Help: "A person may open a live terminal on a fleet session's tmux window from the session page. It types every key into the session, as at the machine. Off by default."
- [ ] **Step 3: Verify locally:** `cd backend && uvx uv@<Dockerfile version> run ruff check . && uvx uv@<Dockerfile version> run mypy scadbuddy`; `cd frontend && pnpm gen:api && pnpm typecheck && pnpm lint`. Expected: clean.
- [ ] **Step 4: Commit** `feat(settings): fleet_tmux_terminal, off by default (#11247)`.

### Task A2: the tables and the Fleet page read

**Files:**
- Create: `backend/scadbuddy/migrations/<UTC stamp>_fleet_terminals.sql`
- Modify: `tools/go/core/internal/fleet/tmux.go` (`TmuxTerminalSetting`, the `read` answer)
- Modify: `frontend/src/api/fleetTmux.ts` (the `terminal` field), `frontend/src/mocks/features/fleetTmux.ts`
- Test: `tools/go/core/fleet_tmux_test.go`

**Interfaces:**
- Produces: `const TmuxTerminalSetting = "fleet_tmux_terminal"`; `GET /api/v1/fleet/tmux` answers `terminal: bool`; tables below.

- [ ] **Step 1: Write the failing test** `TestTmuxReadSaysTerminal`: with `fleet_tmux_terminal` unset the read answers `"terminal": false`; set to `true`, `"terminal": true`.
- [ ] **Step 2: Migration** (new file only, `$(date -u +%Y%m%dT%H%MZ)_fleet_terminals.sql`):

```sql
CREATE TABLE fleet_terminal_controls (
  machine_id text PRIMARY KEY REFERENCES fleet_machines(id) ON DELETE CASCADE,
  pod text NOT NULL,            -- the relay address of the pod holding the control socket
  connection_id uuid NOT NULL,  -- which socket: a reconnect replaces the row
  connected_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE fleet_terminals (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL,
  machine_id text NOT NULL REFERENCES fleet_machines(id) ON DELETE CASCADE,
  requested_by text NOT NULL,
  browser_pod text NOT NULL,
  secret_sha256 bytea NOT NULL,
  secret_used boolean NOT NULL DEFAULT false,
  opened_at timestamptz NOT NULL DEFAULT now(),
  attached_at timestamptz,
  closed_at timestamptz,
  close_reason text
);
CREATE INDEX fleet_terminals_open ON fleet_terminals (machine_id) WHERE closed_at IS NULL;
CREATE INDEX fleet_terminals_open_by ON fleet_terminals (requested_by) WHERE closed_at IS NULL;
```

- [ ] **Step 3: Implement** `TmuxTerminalSetting` in the const block of `tmux.go`, and `Terminal bool \`json:"terminal"\`` in `read`'s answer from `SettingOn(ctx, tx, TmuxTerminalSetting)`. Frontend: `terminal: boolean` on the tmux read type; the mock answers `false` unless a scenario sets it.
- [ ] **Step 4: Verify locally:** `cd tools/go/core && gofmt -l . && go vet ./... && go build ./...`; frontend `pnpm typecheck`. Push; CI runs the test.
- [ ] **Step 5: Commit** `feat(fleet): the terminal tables and the tmux read's terminal flag (#11247)`.

## Group B — core's relay (PR B: `feat(fleet): core relays live terminals between the browser and fleetd`)

### Task B1: WebSocket routes on the CRUD router

**Files:**
- Modify: `tools/go/core/internal/crud/crud.go`
- Modify: `go.mod` of `tools/go/core`, root `vendor/` (`github.com/coder/websocket`)
- Test: `tools/go/core/internal/crud/crud_test.go`

**Interfaces:**
- Produces: `crud.Route.Upgrade func(w http.ResponseWriter, r *http.Request, p Params)`. When set, `ServeHTTP` runs the same credential check as `answer` (token or service, with `auth.WithCaller` / `auth.WithService` on the context) and then calls `Upgrade` with the raw writer instead of writing an answer; a refusal is written as a problem before any upgrade. `Handle` is nil on such a route; `Method` is `GET`.

- [ ] **Step 1: Write the failing tests** `TestUpgradeRouteRefusesNoCredential` (401 problem, `Upgrade` not called) and `TestUpgradeRouteGetsCallerAndWriter` (a fleet-scope token reaches `Upgrade` with `auth.CallerOf(r.Context()).TokenScope == auth.FleetScope` and a writer that implements `http.Hijacker`).
- [ ] **Step 2: Implement** by splitting `answer` into `guard(route, r) (*http.Request, error)` and the body bound; `ServeHTTP` branches on `route.Upgrade != nil` after `guard`.
- [ ] **Step 3: Vendor** `github.com/coder/websocket` (latest release) in core's `go.mod`, then `go work vendor` at the root.
- [ ] **Step 4: Verify locally:** gofmt, vet, build. Commit `feat(crud): routes that upgrade to a WebSocket after the credential check (#11247)`.

### Task B2: the terminal hub, the gate and the three sockets on one pod

**Files:**
- Create: `tools/go/core/internal/fleet/terminal.go` (constants, `Terminals`, routes)
- Create: `tools/go/core/internal/fleet/terminal_join.go` (joining two sockets, byte counts, idle)
- Modify: `tools/go/core/main.go` (case `secrets.FleetLoginsArea`: `router.AddForToken(fleet.RotatorCaller, auth.FleetScope, terms.Routes()...)` and the `public.Handle` of `terms.Public()`)
- Test: `tools/go/core/fleet_terminal_test.go` (needs `SCADBUDDY_TEST_DATABASE_URL`)

**Interfaces:**
- Consumes: `crud.Route.Upgrade` (B1); tables and `TmuxTerminalSetting` (A2); `mayCommand`, `inTmux`, `person`, `audit`, `OwnMachine` (package `fleet`).
- Produces:
  - `type Terminals struct { Pool *pgxpool.Pool; Relay Relay; Now func() time.Time }`
  - `func NewTerminals(pool *pgxpool.Pool, relay Relay) *Terminals`
  - `func (t *Terminals) Routes() []crud.Route` (control and stream)
  - `func (t *Terminals) Public() []auth.Public` (the browser socket)
  - `type Relay interface { Self() string; Open(ctx context.Context, pod string, f openFrame) error; Join(ctx context.Context, pod, terminalID string) (*websocket.Conn, error) }` — `localRelay` (one pod: `Self()` is `"local"`, `Open`/`Join` to another pod answer `errRelayOff`) here; the pod-to-pod one is B3.
  - `type openFrame struct { Type, TerminalID, SessionID, Secret string; Cols, Rows int }` (JSON names as in the protocol table).

- [ ] **Step 1: Write the failing tests** (a fake fleetd is a goroutine with `websocket.Dial` against `httptest.NewServer(buildHandler(...))`, the way `main_test.go` builds core):
  - `TestTerminalRefusals`: each refusal is an accepted socket that sends `state closed` with its reason and closes 1000: setting off → `tmux-off`; another person's machine → `tmux-not-allowed`; no pane → `not-in-tmux`; no host row → `unknown-session`; past `terminalsPerMachineMax` or `terminalsPerPersonMax` → `too-many-terminals`. A caller that is not a person gets the gate's HTTP refusal and no upgrade.
  - `TestTerminalBytesBothWays`: a control socket is open; the browser opens; the fake fleetd receives `open` with `cols`/`rows` from the query, dials the stream with the secret, echoes binary; the browser reads its own bytes back and a `state open`.
  - `TestTerminalSecretOnce`: a second stream dial with the same secret → 403 `terminal-secret`; a dial after `terminalSecretAge` (use `Now`) → 403.
  - `TestTerminalNoControlSocket`: no control row → browser gets `state closed` `machine-offline` at once.
  - `TestTerminalClosesWhenSettingGoesOff`: open, then set `fleet_tmux_terminal` false; within `terminalRecheck` (tests set it short through an unexported var) the browser gets `closed` `tmux-off` and the fake fleetd gets `close`.
  - `TestTerminalAudit`: one `ai_audit` row `fleet.tmux-terminal` with `"phase":"open"` and one with `"phase":"close"`, `bytes_in`, `bytes_out`, `reason`; no row holds the echoed bytes.
  - `TestTerminalBrowserFramesChecked`: a browser text frame other than `resize`/`history`, or out of range, closes with 1008; a browser message past `browserMessageMax` closes with 1009.
- [ ] **Step 2: Implement.** Browser handler: `person`, parse `session_id`, `machine_id` (`machinePattern`), `cols`/`rows`; `websocket.Accept`; in one transaction: gate, limits (a refusal: `state closed` with the error's reason, `httpx` reason codes as they are), insert `fleet_terminals` (secret = 32 random bytes hex, store SHA-256), read `fleet_terminal_controls.pod`; then send `state connecting`, `Relay.Open(pod, openFrame)` (own pod: write to the control socket held in memory, keyed by machine). Control handler: `OwnMachine`, accept, upsert the control row with this pod and a new `connection_id`, keep the conn in `t.controls[machine]`, ping every 20 s, delete the row on close only if `connection_id` still matches. Stream handler: `OwnMachine`, check the secret (`UPDATE … SET secret_used = true WHERE id = $1 AND NOT secret_used AND secret_sha256 = $2 AND opened_at > now() - $3 RETURNING browser_pod`), accept; a close 4000 from fleetd ends the terminal with its reason; else join with the browser conn (`Relay.Join` when `browser_pod != Self()`). Join: copy both ways, count bytes, reset an idle timer on any byte, re-run the gate every `terminalRecheck` in a read-only transaction, end on the first error; at the end set `closed_at`, `close_reason`, send `state closed`, send `close` to fleetd's control socket, write the close audit.
- [ ] **Step 3: Verify locally:** gofmt, vet, build. Commit `feat(fleet): core's terminal sockets, gate and audit on one pod (#11247)`.

### Task B3: across pods

**Files:**
- Create: `tools/go/core/internal/fleet/terminal_relay.go`
- Modify: `tools/go/core/main.go` (the relay listener from `SCADBUDDY_CORE_RELAY_LISTEN` and the advertised `SCADBUDDY_CORE_RELAY_ADDR`; without both, `localRelay`)
- Test: `tools/go/core/fleet_terminal_relay_test.go`

**Interfaces:**
- Consumes: `Relay` (B2), `seal.Keys.Derive`.
- Produces: `func NewPodRelay(keys *seal.Keys, self string, t *Terminals) *PodRelay` implementing `Relay`, and `func (p *PodRelay) Handler() http.Handler` for the internal listener. MAC: HMAC-SHA256 under `keys.Derive("scadbuddy fleet terminal relay v1")` over `"<method>\n<path>\n<expires unix>"`, header `X-ScadBuddy-Relay: <expires>.<base64url mac>`, 30 s life; the receiver also accepts the previous KEK's key during a rotation, as `blobstore` tickets do.

- [ ] **Step 1: Write the failing tests:** `TestRelayForwardsStream` (two `Terminals` on two `httptest` servers sharing one database, each with a `PodRelay`; the control socket on pod 1, the browser on pod 2, the stream dialed to pod 1; bytes flow both ways); `TestRelayRefusesBadMAC` (no header, a wrong MAC, an expired one → 403); `TestRelayOffClosesCrossPod` (with `localRelay`, a browser on another pod's row gets `closed` `relay-off`).
- [ ] **Step 2: Implement** `Open` as an HTTP POST to `http://<pod>/relay/open`, and `Join` as `websocket.Dial` to `ws://<pod>/relay/terminals/{id}`; the receiving pod joins that conn with its browser conn exactly as a local stream.
- [ ] **Step 3: Verify locally** and commit `feat(fleet): forward live terminals between core's pods (#11247)`.
- [ ] **Step 4: Docs** in the same PR: `tools/go/core/README.md` "tmux commands" gets a "Live terminals" part (routes, frames, gate, limits, relay env, audit); `docs/architecture/` page for core's processes names the relay listener. Commit `docs(fleet): core's live terminal routes and relay (#11247)`.

## Group C — fleetd (PR C: `feat(fleetd): attach live terminals to a session's tmux window`)

### Task C1: the viewer session

**Files:**
- Create: `tools/go/fleetd/internal/terminal/viewer.go`
- Test: `tools/go/fleetd/internal/terminal/viewer_test.go` (real tmux on `-L fleetd-test-<random>`, skipped when `tmux` is not on `PATH`)

**Interfaces:**
- Consumes: `tmux.Runner`, `tmux.Pane` (`tools/go/fleetd/internal/tmux`).
- Produces: `func ViewerName(terminalID string) string`; `func MakeViewer(ctx context.Context, r tmux.Runner, p tmux.Pane, name string, cols, rows int) error`; `func KillViewer(ctx context.Context, r tmux.Runner, socket, name string) error`; `func KillLeftovers(ctx context.Context, r tmux.Runner, socket string) error`; `func History(ctx context.Context, r tmux.Runner, p tmux.Pane, lines int) ([]byte, error)`.

- [ ] **Step 1: Write the failing tests:** `TestViewerHoldsOnlyTheWindow` (a `work` session with two windows; the viewer's `list-windows` is exactly the pane's window id); `TestViewerOptions` (`show-options -t <viewer>` has `prefix None`, `mouse off`, `destroy-unattached on`; `show-options -A -t work prefix` is still `C-b`); `TestViewerEndsWithWindow` (kill the window → `has-session` exits 1); `TestKillLeftovers` (only `fleet-view-*` sessions go); `TestHistoryHasEscapes` (output carries `\x1b[`).
- [ ] **Step 2: Implement** with the commands of spec §4: `new-session -d -s <name> -x <cols> -y <rows> 'sleep 2147483647'`, `link-window -s <pane's window id> -t <name>:`, `kill-window -t <name>:^`, then the options. The pane's window id comes from `display-message -p -t <pane> '#{window_id}'`. Every command passes `-S <socket>`. History: `capture-pane -p -e -J -S -<lines> -t <pane>`.
- [ ] **Step 3: Verify locally** (gofmt, vet, build) and commit `feat(fleetd): a one-window viewer session for a live terminal (#11247)`.

### Task C2: the control loop, the PTY and the stream

**Files:**
- Create: `tools/go/fleetd/internal/terminal/terminal.go`
- Modify: `tools/go/fleetd/internal/registry/registry.go` (`func (c *Client) Dial(ctx context.Context, route string, header http.Header) (*websocket.Conn, error)`: the API root's `wss`/`ws` URL, the bearer from the token file, no redirects)
- Modify: `tools/go/fleetd/main.go` (start `terminal.Run` beside the tmux hooks; `--no-tmux` passes `Off: true`)
- Modify: `go.mod` of fleetd, root `vendor/` (`github.com/creack/pty`, `github.com/coder/websocket`)
- Test: `tools/go/fleetd/internal/terminal/terminal_test.go`

**Interfaces:**
- Consumes: C1; `discover.Row` and `tmux.Find` (as `tmuxcmd.Runner.paneOf` finds a session's pane); the protocol table.
- Produces: `type PTY interface { io.ReadWriteCloser; Resize(cols, rows int) error }` (Close ends the attach process); `type Options struct { Dial func(ctx context.Context, route string, h http.Header) (*websocket.Conn, error); MachineID string; Tmux tmux.Runner; Rows func() []discover.Row; Off bool; Attach func(ctx context.Context, socket, name string, cols, rows int) (PTY, error) }`; `func Run(ctx context.Context, o Options)` (reconnects with backoff 1 s doubling to 1 min).

- [ ] **Step 1: Write the failing tests** with a fake core (`httptest` + `websocket.Accept`) and a fake `Attach` whose `PTY` is a `net.Pipe` end that records `Resize` calls:
  - `TestOpenDialsStreamWithSecret` (the stream request carries `X-ScadBuddy-Terminal-Secret`).
  - `TestBytesAndResize` (binary both ways; a `resize` frame calls `PTY.Resize` with its cols and rows).
  - `TestUnknownSessionFails` (no row → the stream closes 4000 `not-in-tmux`); `TestOffFails` (`Off` → 4000 `tmux-off`).
  - `TestCloseKillsViewer` (a control `close`, or the stream ending, kills the viewer — fake runner records `kill-session`), including a `close` that arrives while `MakeViewer` is still running.
  - `TestStartKillsLeftovers` (`Run` calls `KillLeftovers` once per distinct socket of `Rows()`).
- [ ] **Step 2: Implement.** Real `Attach`: `exec.Command(tmuxPath, "-S", socket, "attach-session", "-t", "="+name)` with `TERM=xterm-256color`, `pty.StartWithSize`; its `Resize` is `pty.Setsize`, its `Close` closes the file and kills and waits for the process. Per terminal: find the pane, `MakeViewer`, attach, dial the stream, copy PTY ↔ stream, handle `resize` and `history` text frames (`History`, cap the answer at `streamMessageMax` keeping the end), and on any end kill the viewer and the attach process.
- [ ] **Step 3: Verify locally** and commit `feat(fleetd): open live terminals over core's control socket (#11247)`.
- [ ] **Step 4: Docs** in the same PR: `tools/go/fleetd/README.md` (the control socket, the viewer session, `--no-tmux`), `tools/go/CLAUDE.md` layout line for `internal/terminal`. Commit `docs(fleetd): live terminals (#11247)`.

## Group D — the page (PR D: `feat(fleet): a live terminal in the session page's Terminal tab`)

### Task D1: the live terminal component

**Files:**
- Modify: `frontend/package.json` (`@xterm/xterm`, `@xterm/addon-fit`; latest releases)
- Create: `frontend/src/api/fleetTerminal.ts` (`terminalURL(sessionId, machineId, cols, rows): string` from `window.location`; the frame types)
- Create: `frontend/src/components/fleet/session/LiveTerminal.tsx`, `frontend/src/components/fleet/session/TerminalKeys.tsx`
- Modify: `frontend/src/components/fleet/session/SessionTerminal.tsx` (`HostTerminal` shows `LiveTerminal` when `tmux.tmux.terminal`, else `PaneCapture`)
- Modify: `frontend/src/mocks/features/fleetTmux.ts` (an msw `ws.link` for the terminal path that echoes and answers `history`)
- Test: `frontend/src/components/fleet/session/LiveTerminal.test.tsx`, `frontend/src/pages/FleetSessionPage.test.tsx`

**Interfaces:**
- Consumes: the protocol table; `GET /api/v1/fleet/tmux` `terminal` (A2); `REASON_TEXT` (`TmuxControls.tsx`) for close reasons, extended with the new ones.
- Produces: `LiveTerminal({ sessionId, host }: { sessionId: string; host: SessionHost })`.

- [ ] **Step 1: Load `frontend-design`.** Then write the failing tests: with `terminal: true` the tab shows a terminal region named "Live terminal on <hostname>" and no capture `<pre>`; with `false` it shows the capture as before; a typed key reaches the mock socket as binary; a `state closed` `pane-gone` shows "The tmux pane is gone"; "History" opens a read-only view of the mock's `history` text rendered with `parseAnsi`; the key bar's Esc sends `\x1b`, Ctrl then `c` sends `\x03`, arrows send `\x1b[A`..`\x1b[D`.
- [ ] **Step 2: Implement.** xterm with the fit addon; a `ResizeObserver` sends `resize`; binary frames go to `term.write`; `term.onData` sends binary (TextEncoder); `state` frames drive one status line; reconnect is a button, never automatic; the key bar shows on `(pointer: coarse)`.
- [ ] **Step 3: Verify locally:** `pnpm gen:api && pnpm typecheck && pnpm lint && pnpm build`. Commit `feat(fleet): a live terminal in the Terminal tab (#11247)`.
- [ ] **Step 4: Docs:** `docs/features/fleet-session-page.md` Terminal tab: the live terminal, its setting, the fallback, History, the key bar. Commit `docs(fleet): the live terminal on the session page (#11247)`; this PR's body says `Fixes #11247`.

## Group E — deploy (PR in eh-homelab/clusters: `feat(scadbuddy): core's terminal relay port`)

### Task E1: the relay env and port

**Files:** the Deployment that runs core with the `fleet-logins` area (find it by `SCADBUDDY_CORE_AREAS` in eh-homelab/clusters).

- [ ] **Step 1:** Add `SCADBUDDY_CORE_RELAY_LISTEN=:8091`, `SCADBUDDY_CORE_RELAY_ADDR=$(POD_IP):8091` with `POD_IP` from `fieldRef: status.podIP`, and `containerPort: 8091` named `relay`. No Service and no Ingress route for it. If a NetworkPolicy selects core's pods, allow core's pods to reach port 8091 on each other.
- [ ] **Step 2:** Merge after PR B's image is the pinned core image, then check the pod images after the sync before the prod check.
- [ ] **Step 3: Verify on prod:** turn `fleet_tmux_terminal` on, open the Terminal tab of a live session from two browser tabs, type in each; `kubectl -n bambuddy logs` of core's pods show the forward on at least one open.

## Self-review notes

- Spec §5 to §10 each map to a task: §5 → D1; §6 → A1, A2, B2; §7.1–7.2 → B2, C2; §7.3 → B3, E1; §7.4 → C1, C2; §7.5 → B2 constants; §8 → B2; §9 → nothing changes in `tmux-send`; §10 → each task's tests.
- §11's choices made here: PTY library `creack/pty`; frames in the protocol table; forwarding by HTTP and WebSocket with a KEK-derived HMAC; the constants above; copy by xterm selection only (no OSC 52); the PR order A–E.
