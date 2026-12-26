# The browser bridge

The browser tools of issue #254. They let an agent act *in the user's own tab*,
including inside the Bambuddy iframe, through the same state and `onChange` paths that
user input takes. The tab's side merged in PR #339; the agent's side (the `browser_*`
tools, the tab's socket to the agent, and pairing) is the follow-up PR for #254. The design is in spec §5.2 and §8.5 of
[`docs/superpowers/specs/2026-09-27-ai-integration-design.md`](../superpowers/specs/2026-09-27-ai-integration-design.md).
The code is in [`frontend/src/agent/`](../../frontend/src/agent/).

Sessions that have **no** user tab can use a different tool: Microsoft's Playwright
MCP server added as a remote plugin ([headless-browser.md](headless-browser.md)). The
two do not overlap: that browser never sees the user's tab, and the bridge stays the
only way to act in that tab. It does not honour `data-agent-user-only` (it clicks like
a user would).

> **Status.** The bridge has three callers: the agent service, over the tab's socket
> (below, [The agent's side](#the-agents-side-browser_-tools)); WebMCP, which is opt-in
> ([WebMCP opt-in](#webmcp-opt-in)); and `window.__scadbuddyBridge`, which exists in dev
> and mocked-e2e builds only (`installAgentBridge()`,
> [`frontend/src/agent/index.ts`](../../frontend/src/agent/index.ts)). The tab opens its
> socket only while the assistant is available (`useAiAvailability()`), so a production
> tab is driven only once the agent sidecar is deployed.

## Pieces

| File | Role |
|---|---|
| [`catalog.ts`](../../frontend/src/agent/catalog.ts) | `TOOLS`: every tool declared once, with its description, zod input schema, risk tier and scope. It is loaded lazily, so zod stays out of the entry chunk. |
| [`bridge.ts`](../../frontend/src/agent/bridge.ts) | `AgentBridge`: `register()`, `listTools()`, `call()` and `snapshot()`. `call()` validates arguments against the schema and runs the **newest** mounted handler. It always answers a typed result and never throws. |
| [`useAgentHandlers.ts`](../../frontend/src/agent/useAgentHandlers.ts) | `useAgentHandlers()`: a page registers its handlers for as long as it is mounted. |
| [`global.ts`](../../frontend/src/agent/global.ts) | The global tools (`navigate`, `snapshot`, `highlight`, and the `click`/`fill` fallbacks). |
| [`snapshot.ts`](../../frontend/src/agent/snapshot.ts) | `takeSnapshot()`: the route, dialogs, form values, errors, page state and interactive elements. |
| [`dom.ts`](../../frontend/src/agent/dom.ts) | Role and accessible-name lookup, `USER_ONLY` and `isUserOnly()`, and `setControlValue()`. |
| [`highlight.ts`](../../frontend/src/agent/highlight.ts) | `touch()`: scrolls to and briefly outlines what the agent touched. The pulse is dropped under `prefers-reduced-motion`. |
| [`webmcp.ts`](../../frontend/src/agent/webmcp.ts), [`webmcpPreference.ts`](../../frontend/src/agent/webmcpPreference.ts) | WebMCP registration and its per-browser opt-in. |
| [`types.ts`](../../frontend/src/agent/types.ts) | `Risk`, `Scope`, `ErrorCode`, `CallResult` and `AgentToolError`. |
| [`link.ts`](../../frontend/src/agent/link.ts), [`linkProtocol.ts`](../../frontend/src/agent/linkProtocol.ts) | `createTabLink()`: the tab's socket to the agent (`/api/v1/ai/bridge`) and its wire protocol. It runs each call through `bridge.call()`. |
| [`tabId.ts`](../../frontend/src/agent/tabId.ts) | `TAB_ID`: 128 random bits per page load, in memory only. |
| [`AgentLink.tsx`](../../frontend/src/components/AgentLink.tsx), [`PairingPrompt.tsx`](../../frontend/src/components/PairingPrompt.tsx) | The shell holds the link while the assistant is available and shows the pairing prompt. |
| agent [`bridge/hub.ts`](../../agent/src/bridge/hub.ts), [`bridge/protocol.ts`](../../agent/src/bridge/protocol.ts), [`routes/bridge.ts`](../../agent/src/routes/bridge.ts) | The agent's side: the connected tabs (`TabHub`), which tab a call goes to, the timeout, and the socket route. |
| agent [`bridge/pairings.ts`](../../agent/src/bridge/pairings.ts) | Pairing requests and pairings, in Postgres (`ai_browser_pairings`). |
| agent [`tools/browser.ts`](../../agent/src/tools/browser.ts) | The `browser_*` tools, in the registry of both projections. |

## The tools

From `TOOLS` in [`catalog.ts`](../../frontend/src/agent/catalog.ts). The tier follows
spec §8.1.

| Scope (where it is live) | Tool | Tier |
|---|---|---|
| global (any page) | `navigate`, `snapshot`, `highlight` (points, changes nothing), `screenshot` (fallback) | read |
| | `click`, `fill` (fallbacks) | write |
| catalogue (`/`) | `search`, `open_model` | read |
| customize (`/m/<slug>`) | `get_params`, `render` | read |
| | `set_param`, `set_params`, `reset_param`, `generate`, `select_plate` | write |
| | `open_print_dialog` | **outward** |
| source (`/m/<slug>/source`, `/new`) | `get_editor_text`, `get_problems` | read |
| | `replace_range` (not saved) | write |
| settings (`/settings/…`) | `get_form`, `test_connection` | read |
| | `set_field` (not saved; `SETTINGS_FIELDS` only, and never the API key) | write |
| a Gooey page (`/printers/status`) | `get_gooey_page` | read |
| | `set_gooey_value`, `change_gooey_page`, `reset_gooey_page` (nothing is saved) | write |

Notes, each from the tool's own entry:

- `open_print_dialog` only opens the Print or Send dialog. "The user reviews it and
  presses the confirmation themselves."
- `screenshot` is the fallback for what `snapshot` cannot say (a layout, a colour, the
  3D preview). The tab draws its own viewport with
  [modern-screenshot](https://github.com/qq15725/modern-screenshot) (DOM to SVG
  `foreignObject` to canvas, keeping scroll positions), loaded as its own chunk only when
  a screenshot is asked for, at most 1568 px on its long side, as a PNG (a JPEG past
  the agent's 3.75 MB image cap). The preview's WebGL canvas keeps its drawing buffer
  (`Preview.tsx` `preserveDrawingBuffer`), so it is drawn as shown. What `snapshot`
  never reads back is painted over grey before the image leaves the page: password
  fields, every user-only element (the pairing code being typed, a new MCP token) and
  what a user-only trigger controls, and the assistant panel with what it portals, so a paired agent is not
  shown the user's chats ([`screenshot.ts`](../../frontend/src/agent/screenshot.ts)
  `hiddenElements`). WebMCP does not offer it: its content would carry the image as
  base64 (#2479).
- `test_connection` is `read` although it reaches Bambuddy. `POST /settings/test` only
  runs `GET /printers/` with the stored settings, and the handler refuses while the form
  has unsaved changes (comment in `catalog.ts`; `test_settings` in
  `backend/scadbuddy/api/settings.py`).

### Changing a Gooey page while it is open (#11905)

The `*_gooey_*` tools are Gooey's control plane (`gooey.control.v1`: `ListValues`,
`SetProperty`, `PatchMarkup`, `SwapMarkup`) for a page whose engine runs in the tab. The page
has no address that a control client could dial, so they come in through this bridge, and the
bridge's rules say who may use them: the assistant of a chat the person started in this tab,
or an agent that they [paired](#pairing-spec-85) with it by typing its code.
[`GooeyPage`](../../frontend/src/gooey/GooeyPage.tsx) provides them for every page it draws.

An agent on `/mcp` changes one element of the open page like this:

```text
browser_pair                                   → a code; the person types it in the tab
browser_navigate         {"route": "/printers/status"}
browser_get_gooey_page   {}                    → the markup, with each element's Name
browser_change_gooey_page {
  "element": "Activity",
  "markup": "<Gooey xmlns=\"wonderforge.io/gooey/2026\"><Text Name=\"Activity\">Now: {{.Activity}}</Text></Gooey>"
}
browser_reset_gooey_page {}
```

- The program runs on, with its data and its commands. New markup passes what Gooey asks of the
  page's own (the role set, the page's commands and no others). What it refuses changes nothing,
  and the answer says why.
- Nothing is saved. It changes this tab alone, and a reload brings the page back. To change a
  page for everybody, change its markup in `tools/go/gooeypages`.
- New markup can say anything to the person, and can put any command of the page on any button.
  So the page says "An agent changed this page in this tab", outside of what the agent can
  change, beside a button that puts it back. The printer status page's commands,
  `open` and `read` (`tools/go/gooeypages/printers`), open a printer and read again. **A Gooey page with a command that sends, prints or deletes needs a
  confirmation outside the Gooey page** (`{...USER_ONLY}`) before it is drawn by `GooeyPage`.

**Stable tool list** (spec §5.2): the catalogue is the same on every route. A tool whose
page is not mounted answers `unavailable` instead of disappearing (`call()` in
`bridge.ts`). The error codes are `unknown_tool`, `unavailable`, `invalid_args`,
`refused`, `timeout`, `failed` and `stale_tab` (`ErrorCode`, `types.ts`).

`stale_tab` (#4884) answers a call on a tab from an older build whose lazy tool
catalogue the server no longer has. `installStaleChunkReload`
([`staleChunks.ts`](../../frontend/src/lib/staleChunks.ts)) `preventDefault()`s Vite's
`vite:preloadError` and reloads, which makes the import resolve `undefined`; without
that reload the import rejects. Both are answered as `stale_tab`, and `listTools()`
answers `{ ok: false, error }` the same way. The message tells the agent the tab is
reloading (or must be reloaded) and that, since a reload is a new tab, an agent that
paired by code must pair again with `browser_pair`.

## `data-agent-user-only`

Outward actions (spec §8.1: send, print, delete, settings or credential writes) must
be confirmed by a human (§8.2). In the tab, their confirmation controls carry the
`data-agent-user-only` attribute, spread from `USER_ONLY` in
[`dom.ts`](../../frontend/src/agent/dom.ts).

- `click` refuses any element inside a `[data-agent-user-only]` ancestor, with the code
  `refused`. The message says only the user can press it (`USER_ONLY_MESSAGE` in
  [`global.ts`](../../frontend/src/agent/global.ts)).
- `fill` refuses a user-only field: "This is for the user to fill in." It refuses any
  other `type="password"` input: "Credentials are for the user to type; an agent never
  fills them."
- `snapshot` never reads a password back, nor the text typed in a user-only field. It
  reports `(typed, hidden)` or an empty string (`valueOf()` in `snapshot.ts`). It reports
  the state of a user-only checkbox or radio button.
- The fallbacks search only inside an open modal dialog while one is up, as a user could
  only reach what is in it (`activeDialog()` and `findByRole()` in `dom.ts`).

Controls marked user-only on `main` (`grep -rn "{...USER_ONLY}" frontend/src`):

| Where | Control |
|---|---|
| [`SendDialog.tsx`](../../frontend/src/components/SendDialog.tsx) | Send confirmation |
| [`PrintPicker.tsx`](../../frontend/src/components/PrintPicker.tsx) | Print confirmation |
| [`ProjectPicker.tsx`](../../frontend/src/components/ProjectPicker.tsx) | Create project (in Bambuddy) |
| [`PresetPicker.tsx`](../../frontend/src/components/PresetPicker.tsx) | Delete preset |
| [`DeleteModelButton.tsx`](../../frontend/src/components/DeleteModelButton.tsx) | Delete model |
| [`HistoryPage.tsx`](../../frontend/src/pages/HistoryPage.tsx) | Delete output |
| [`PendingCard.tsx`](../../frontend/src/components/flows/PendingCard.tsx) | A flow run's approvals, and the form of a text answer |
| [`TaskCard.tsx`](../../frontend/src/components/flows/TaskCard.tsx) | The form of a prompt's answer (#7364) |
| [`SettingsPage.tsx`](../../frontend/src/pages/SettingsPage.tsx) | Test connection button, WebMCP toggle, Add to Bambuddy sidebar, Save changes |

A confirmation of a change that stays in the page is not outward and carries no
`USER_ONLY`: the assistant can press "Replace my changes", which a preset pick over
unsaved edits asks for (#359). Nothing in the page tells whose edits those are, so the
guard is the instruction, not the code: when `fill` leaves a control's value unchanged
because it opened a dialog, its result carries a `confirm` note naming the dialog and
telling the agent to ask the user before confirming over changes the user made
(#1445). The `customize` skill says the same. A dialog that was already open when
`fill` ran never produces the note.

**When you add an outward confirmation**, spread `{...USER_ONLY}` on it, or on a wrapper
around it. `isUserOnly()` uses `closest()`, so a wrapper covers everything inside.

This is a guard against the agent's own fallback tools, not a security boundary against
arbitrary script in the page. Any script running in the page can click anything. That
is why `window.__scadbuddyBridge` is compiled out of production bundles
(`installAgentBridge()`).

## WebMCP opt-in

[WebMCP](https://github.com/webmachinelearning/webmcp) lets an agent built into the
browser call a page's tools. `connectWebMcp()` in
[`webmcp.ts`](../../frontend/src/agent/webmcp.ts) works as follows.

- **API shape.** It feature-detects `document.modelContext.registerTool`, following the
  explainer's "Imperative Tool Registration" and the
  [draft spec](https://github.com/webmachinelearning/webmcp/blob/main/index.bs) as read
  on 2026-09-27. Issue #254 named `navigator.modelContext`; the current explainer puts it
  on `document`. Where the API is missing, WebMCP support does nothing.
- **Off by default.** Nothing is registered until the user turns on "Let this browser's
  built-in agent use ScadBuddy tools (WebMCP)" on the Settings page. The setting is per
  browser: `localStorage` key `scadbuddy.webmcp` = `on` (`WEBMCP_STORAGE_KEY`,
  [`webmcpPreference.ts`](../../frontend/src/agent/webmcpPreference.ts)). Storage that
  throws (private mode, a sandboxed iframe) reads as off. The reason (spec §8.5): an
  outside agent must pair before it drives a tab, and a browser's own agent is external
  to ScadBuddy.
- **What it registers.** Only the tools that are **live** on the current route. They are
  re-registered on every route change, and all are unregistered, by aborting their
  signal, when the toggle is turned off. Each call goes through `bridge.call()`, the same
  validation and error path as every other caller.
- **Annotations.** `readOnlyHint` is set for `read` tools and `consequentialHint` for
  `outward` tools.
- **The toggle is user-only**, so the `click` fallback cannot turn it on (PR #339
  commit "make WebMCP registration opt-in").
- **Inside Bambuddy's iframe it is expected to fail.** `registerTool` rejects with
  `NotAllowedError` in a cross-origin iframe without `allow="tools"`. Bambuddy's iframe
  sets `sandbox` and no `allow` ([`CLAUDE.md`](../../CLAUDE.md), "Bambuddy iframe
  facts"), so the rejection is ignored. This is from the `webmcp.ts` header, and has
  **not been measured** in a browser that ships WebMCP.

## The agent's side: `browser_*` tools

Spec §5.2: "The SDK runs tools in the service process ([custom
tools](https://code.claude.com/docs/en/agent-sdk/custom-tools)), so a browser tool is
an ordinary registry tool whose handler forwards the call over the paired tab's
WebSocket and awaits the result, with a timeout." That is
[`agent/src/tools/browser.ts`](../../agent/src/tools/browser.ts): one `browser_<name>`
tool per tool in `TOOLS`, plus two of its own. They are in `ALL_TOOLS`
([`tools/index.ts`](../../agent/src/tools/index.ts)), so both projections serve them:
in-process as `mcp__scadbuddy__browser_*`, and over `/mcp`. There are no browser-only
tools, so the two lists stay equal (`test/projections.test.ts`).

| Tool | Tier | Tab tool |
|---|---|---|
| `browser_status` | read | (the agent's own: attached or not, why not, the route and the live tools) |
| `browser_pair` | write | (the agent's own: ask the user to pair, [Pairing](#pairing-spec-85)) |
| `browser_snapshot`, `browser_screenshot`, `browser_highlight`, `browser_get_params`, `browser_render`, `browser_get_editor_text`, `browser_get_problems`, `browser_get_form`, `browser_search`, `browser_test_connection`, `browser_get_gooey_page` | read | same tier |
| `browser_navigate`, `browser_open_model` | **write** | `read` in the tab |
| `browser_click`, `browser_fill`, `browser_set_param`, `browser_set_params`, `browser_reset_param`, `browser_generate`, `browser_select_plate`, `browser_replace_range`, `browser_set_field`, `browser_set_gooey_value`, `browser_change_gooey_page`, `browser_reset_gooey_page` | write | same tier |
| `browser_open_print_dialog` | **outward** (gated) | same tier |

- **Tiers.** A `browser_*` tool is never below the tab's tier. Anything that moves or
  changes the user's tab is at least `write`, so `navigate` and `open_model` are raised
  from the tab's `read` (they change no data, but they change what the user is looking
  at). `open_print_dialog` is `outward` in both, so it stops at the approval gate of
  §8.2 like every outward tool: in a session it parks for the user's approval, and over
  `/mcp` it answers `pending_approval` until `confirm_action`. Even then it only opens
  the dialog. The Print and Send confirmations stay user-only in the tab, so the same
  human presses them, exactly as in the UI.
- **Arguments** are the tab's, with the same defaults. `test/browserTools.test.ts` loads
  the tab's own `catalog.ts` and fails if a tool, an argument or a default drifts, or a
  tier drops below the tab's.
- **Timeouts.** A call waits 30 s for the tab (`CALL_TIMEOUT_MS`,
  [`bridge/hub.ts`](../../agent/src/bridge/hub.ts)). A tool with its own `timeout_ms`
  (`render`, `generate`, `get_problems`) waits that long plus 10 s
  (`ROUND_TRIP_MARGIN_MS`). A call that times out says the tab "may still finish, so
  take a snapshot before trying again". A cancelled call (the MCP request's signal)
  stops waiting.
- **Errors.** The hub's own answers are ScadBuddy's words, returned as they are: `no
  browser attached: …` (with why: no tab for this session, no pairing for this caller,
  the paired tab is not connected, or no pairing store from the API), a timeout, a tab that
  disconnected mid-call, or more than 8 calls waiting on one tab (`MAX_CALLS_PER_TAB`).
  `browser_status` on a tab whose replica did not answer in time says `no answer from the
  paired ScadBuddy tab in time: …` instead, a prefix of its own on purpose: the tab may
  still be connected, so it is not one of the `no browser attached` reasons (#5962).
  In a session the browser user owns, `no browser attached` does not fail the call at
  once (#815 §2): the call parks as a `tab_disconnected` attention request (the panel's
  card and the Assistant badge), and calls that fail together share one request, as does
  the model's own `request_user_attention(tab_disconnected)` in the same turn: whichever
  asks second joins the open card rather than opening another. When
  the session has a connected tab again (its tab reconnects, or the user opens the chat
  from another tab, which pairs it), the hub resolves the request as `reconnected`; the
  user's "I'm back" reply also ends the wait. A read-tier call (`browser_snapshot`,
  `browser_get_params`, …) then runs once more. A write or outward call (`browser_click`,
  `browser_set_param`, `browser_open_print_dialog`, …) is never re-run: the page may have
  reloaded or changed while the tab was away, and an outward call's approval was given for
  the page as it was. It fails with "the session has a connected tab again, but <tool> was
  not run …" (or, after "I'm back", "the user said they are back (a tab may not be
  attached yet), but <tool> was not run …"), ending "Re-check the page (browser_status,
  then browser_snapshot) and call <tool> again if it is still what you want", and the
  model decides. Any other typed reply is passed to the model as the user's words ("The
  user replied "…" instead; the call was not run. Act on their reply."), and the call is
  not run. After 5 minutes with no reply the call fails with `timed_out`, and the agent
  carries on with what needs no tab; a timeout never approves anything. A call already
  aborted opens no wait. Only once per call: a read retry that still finds no tab fails
  with the hub's usual `no browser attached: …` error followed by why — "The session's tab
  reconnected, but it cannot be reached now: it may have dropped again." or
  "The user said they were back, but no tab is attached here yet." A write or outward call
  whose wait ended `reconnected` is not run; when the tab's replica was only slow to answer
  its status read, it fails with "… take a snapshot to see the page, then call again."
  (`WHY_SLOW`, #5974). A turn waits for its tab at most 3 times (`TAB_WAITS_PER_TURN`), and
  after "Carry on without the tab", a typed reply, a timeout, or a reconnect to a replica
  that cannot be reached it does not ask again that turn. Before it opens a new wait, and
  only when the turn may still wait (no latch, waits left), the call checks the tab's status
  once (`WaitForTab`'s `slow`, #5981): when the tab's replica is only slow to answer, no wait is
  opened (it would show no card and still use up the turn's and the user's tab waits), and
  the call fails with "… so the user was not asked to reopen it: take a snapshot, then call
  again." (`WHY_SLOW_NO_WAIT`, #5974 review). At the 3rd such call in a turn
  (`TAB_WAITS_PER_TURN`) the turn carries on without the tab, and that call says so itself. Past the user's cross-session
  limit of tab waits, a slow owner still gets this message, not "The user was not asked for the
  tab: …"; both are true. A replica that turns slow during the wait
  counts as back: a read runs once more (if it still finds no tab it fails with "The
  session's tab may be connected … take a snapshot, then call again.", `WHY_SLOW_READ`),
  the call that opened the wait does not ask for the slow answer again (a call that joined
  that wait checks once more), and the turn may still wait for its tab later. Across the user's sessions at most 10 tab waits are opened in 10 minutes
  (`TAB_WAIT_RATE_LIMIT`, apart from the model's own attention limit); past it a call
  fails at once with "The user was not asked for the tab: …". Every wait opened counts,
  including ones withdrawn because their calls stopped.
  The tab's own errors (`unavailable`, `invalid_args`, `refused`, `failed`,
  `stale_tab`) come back as `the tab answered <tool> with <code>: …`, with the tab's
  message in the untrusted-data envelope (#258), because it can quote the page.
- **Results** are what `bridge.call()` returned, as JSON, in the untrusted-data
  envelope with the source "the user's open ScadBuddy tab". A result over 200 000
  bytes of UTF-8 (measured with `TextEncoder`, not string length) is answered by the tab
  as a `failed` error that asks for less (`MAX_RESULT_BYTES`,
  [`link.ts`](../../frontend/src/agent/link.ts)), because the agent's tab socket takes
  frames up to 256 KiB (`routes/bridge.ts` `BRIDGE_FRAME_MAX`).
- **Images** (`browser_screenshot`) never go as base64 in a JSON frame (#2479). The tab
  sends an `image` frame with the image's type and size, its bytes in binary frames of at
  most 128 KiB (`IMAGE_CHUNK_BYTES`), then the `result`, whose `image` is `{mediaType}`.
  The replica holding the tab checks the bytes against the type's signature, names them by
  their sha256 (the tab needs no `crypto.subtle`, which a plain-http origin lacks, as
  `tabId.ts`), stores them before the call's answer resolves (`ai_tab_images`,
  [`bridge/tabImages.ts`](../../agent/src/bridge/tabImages.ts); in memory without a
  database), and writes the name into the answer's `image`. So the answer crosses the relay
  as a pointer, and the tool, on whichever replica it runs, takes the bytes by name (the
  read deletes them) and returns them as MCP image content with the rest of the answer as
  JSON. One never read (its call gave up) is dropped after ten minutes, by the next read or
  write. A result holding an image whose bytes did not arrive, or could not be stored,
  fails `not_stored`.
- **Not here:** the Playwright MCP plugin ([headless-browser.md](headless-browser.md)), a separate
  browser whose tools are `mcp__playwright__browser_*`.

## The tab's socket

`GET /api/v1/ai/bridge` ([`agent/src/routes/bridge.ts`](../../agent/src/routes/bridge.ts)),
a WebSocket carrying one JSON object per text frame, and an image's bytes as binary
frames after the `image` frame that names them, version 1
([`agent/src/bridge/protocol.ts`](../../agent/src/bridge/protocol.ts) and the tab's
[`linkProtocol.ts`](../../frontend/src/agent/linkProtocol.ts)).

| From | Frame | Meaning |
|---|---|---|
| tab | `hello {tabId, route, live}` | First frame. Nothing else is taken before it. |
| tab | `state {route, live}` | The route or the live tools changed (issue #254: "The tab reports its live handlers on each route change"). |
| tab | `image {id, mediaType, size}` | The image the next `result` of call `id` holds; its `size` bytes follow as binary frames, and the agent names it (#254). |
| tab | `result {id, outcome}` | The answer to a `call`: `CallResult`, never a throw. |
| tab | `pairing.accept {id, code}`, `pairing.deny {id}`, `pairing.end {id}` | The user's answers in the pairing prompt. |
| agent | `call {id, tool, args}` | Run one tool of `TOOLS`. |
| agent | `pairings {pending, paired}` | The requests waiting (every tab sees them) and this tab's own pairings. Sent when they change. |
| agent | `pairing.result {id, ok, message}` | How an accept went ("That is not the code. 4 tries left."). |

- **Who may connect.** The upgrade passes the chat socket's gate (`uiRequestProblem`,
  [`routes/guard.ts`](../../agent/src/routes/guard.ts)): HTTPS through the trusted
  ingress, and an `Origin` on the UI's allowlist (spec §8.4). A socket that passes is
  the browser user's tab.
- **When the tab connects.** [`AgentLink.tsx`](../../frontend/src/components/AgentLink.tsx)
  holds the link while `useAiAvailability()` says the assistant is available, whether or
  not the chat panel is open, and closes it when it is not. The mocked build links only
  when a Playwright test sets `window.__scadbuddyTabLink`.
- **Reconnects.** The link reconnects with back-off (0.5 s doubling to 15 s) with the
  same tab id, so a pairing survives a dropped socket. A second socket with the same id
  replaces the first (close code 4000); calls waiting on the old one fail as
  "disconnected".
- **Tab id.** 128 random bits from `crypto.getRandomValues`, made once per page load and
  kept in memory only ([`tabId.ts`](../../frontend/src/agent/tabId.ts)).
  `sessionStorage` would survive a reload, but a duplicated tab copies it and would
  answer for the original. So a reload is a new tab, and an agent that paired by code
  must pair again.
- **Keep-alive.** The bridge socket is on the same `ws` server as the chat socket, so
  the 25 s ping of `startHeartbeat` (`routes/chat.ts`) covers it
  ([operating.md §1.1](operating.md#11-routing-the-uis-origin-to-the-agent)).

## Pairing (spec §8.5)

"The browser user's own chat sessions pair with their tab automatically. An external
agent needs a pairing token that the user accepts **in the tab**, in every auth mode."

- **Chat sessions.** The panel names its tab on every connection of the chat socket
  (`tab.bind`, sent first by `useAgentChat`). From then on, each session the panel
  starts or sends a message to is paired with that tab, and so is one it attaches to
  that has no connected tab yet (`ChatConnection` in
  [`routes/chat.ts`](../../agent/src/routes/chat.ts), `TabHub.pairSession`). The last
  tab the user sent from wins. Each turn's harness tools are bound to the session
  (`tools/harness.ts`), so a turn drives only its own session's tab. These pairings are
  in memory: they follow live sockets, which are this process's anyway.
- **External agents (MCP).** `browser_pair` stores a pending request and returns a code
  like `K7QP-2M9X`, once ([`bridge/pairings.ts`](../../agent/src/bridge/pairings.ts)).
  Every connected tab shows the request, naming the MCP token that asked
  ([`PairingPrompt.tsx`](../../frontend/src/components/PairingPrompt.tsx)). The user
  types the code into the tab the agent should drive and presses Allow. Typing the
  code, not just clicking, shows that the user is pairing the agent they are talking
  to, as in the device authorization grant
  ([RFC 8628 §3.3](https://www.rfc-editor.org/rfc/rfc8628#section-3.3)). That pairs the
  principal with that tab; its `browser_*` calls, over `/mcp` or from a session it
  owns, go there.
- **The code.** 8 symbols from a 30-letter alphabet without look-alikes (about 39 bits),
  from `crypto.randomInt`. Only its SHA-256 is stored, like the MCP bearer tokens. It
  can be accepted once, for 5 minutes (`REQUEST_TTL_MS`), and 5 wrong codes deny the
  request (`MAX_ATTEMPTS`). A principal may have 3 requests waiting and everyone 20
  (`MAX_PENDING_PER_PRINCIPAL`, `MAX_PENDING`), so a LAN client cannot fill the prompt.
- **The pairing.** One tab per principal: accepting a new pairing ends the old one in
  the same transaction, and a partial unique index enforces it
  ([`20260929T1330Z_browser_pairings.sql`](../../backend/scadbuddy/migrations_agent/20260929T1330Z_browser_pairings.sql)).
  It lasts until the user presses Disconnect in that tab, 8 hours pass
  (`PAIRED_TTL_MS`), or the tab reloads (a new tab id). Rows a day past their use are
  deleted on the next request.
- **Only the user.** The prompt is user-only (`{...USER_ONLY}` on the whole section), so
  a paired agent's `click` and `fill` cannot accept another agent, deny one, or keep
  itself paired. `disabled` MCP auth mode does not skip pairing.
- **The browser user** never pairs by code: `browser_pair` refuses in the user's own
  chat, which is already paired.

## Replicas

The tabs are held by the process their socket reached. A session's turn runs on the worker
replica that took its `session_turn` activity, a tool call on whichever replica's
`agent-tools` worker took the activity, and an `/mcp` call on the replica holding its session
([mcp-resources.md](mcp-resources.md#sessions-across-replicas-2086)), so the tab a
call is for may be connected to another replica. A chat session's tab is therefore kept
in Postgres as well as in the hub (`ai_session_tabs`,
[`bridge/sessionTabs.ts`](../../agent/src/bridge/sessionTabs.ts), #2086): a call that runs
where the session's messages never arrived reads it there. The row is written on every
message the user sends and is what every replica uses; a replica's own copy answers only
when there is no row or it cannot be read. Then the call goes to the replica holding
the tab through Temporal (#4780, [`bridge/relay.ts`](../../agent/src/bridge/relay.ts),
[`temporal/bridgeCall.ts`](../../agent/src/temporal/bridgeCall.ts)):

```mermaid
sequenceDiagram
  participant B as replica holding the tab
  participant PG as Postgres
  participant A as caller replica
  participant T as Temporal
  B->>PG: hello: ai_tab_owners row (tab → agent-tools.<B>)
  A->>PG: read the tab's owner queue
  A->>T: start BridgeCall on agent-tools.<A> (A's own host worker runs it)
  T->>B: activity bridge.tab on agent-tools.<B> (B only, one attempt)
  B->>B: run the call on the tab, as a local call
  B-->>T: the answer, as the activity's result
  T-->>A: the workflow's result
  A->>PG: delete the call's payload key
```

- **The owner is a row** in `ai_tab_owners`, the queue of the replica whose socket the
  tab reached (`agent-tools.<identity>`, `main.ts` `HOST_QUEUE`, which that replica's
  host worker polls). A tab's hello claims it; its socket's close releases it only while
  the row still names that replica, so a reconnect to another replica that overtakes the
  old socket keeps the newer owner. A replica drops its own rows at start (a container
  restart keeps its identity). A replica claims tabs only while its host worker serves
  `bridge.tab`, and only with the payload codec, whose data keys the API releases (#4949,
  #5299 step 12): without it, it could not open the sealed calls that other replicas send it, so its tabs are reached only by calls made on it. Every 30 s (`OWNER_REFRESH_MS`) it refreshes the rows of the tabs it holds
  and makes a missing one again: a claim lost while the database was down, or a row that
  a missed call dropped. It never takes back a row that names another replica.
- **One replica runs a call:** the activity is scheduled on the owner's queue only, with
  one attempt, so the other replicas do no work for it.
- **No shared queue on the way (#5862):** the workflow's own tasks run on the caller's queue,
  `agent-tools.<A>`, which only the caller's host worker polls (with `BridgeCall` alone,
  `dist/temporal/bridge-bundle.js`). Both queues are unversioned. The shared `agent-tools`
  is versioned, and in prod a `BridgeCall` started there waited 3.4 s for its first
  workflow task, so the status probe (then 6 s) ran out before the activity started. A call or
  a status check between two healthy replicas now answers in well under a second on a dev
  server (`agent/test/bridgeRelay.temporal.test.ts`). In prod each hop is slower while Temporal's
  matching is CPU-throttled (eh-homelab/clusters#3418): status reads took 2.3–4.0 s on 2026-11-10.
- **Every call is sealed:** the arguments and the tab's result (page snapshots, form
  contents, the editor's text) are the workflow's payloads, and each `BridgeCall`
  workflow, `bridge-<uuid>`, is a subject of its own with a key the API makes for it under
  its KEK ([`temporal/payloadCodec.ts`](../../agent/src/temporal/payloadCodec.ts)
  `subjectOf`), whether or not the call is for a session. The caller deletes the key
  once it has the answer, so the history cannot be read again. No replica caches a bridge
  key (`CrudPayloadKeys` asks the API each time), so no copy outlives the row in memory. A
  key that a cancelled call
  left is deleted by the hourly sweep (older than an hour). The API deletes both
  (`POST …/crud/agent/payload-keys/{subject}/drop` and `…/payload-key-sweeps`,
  `backend/scadbuddy/api/crud_agent_forget.py`, area `forget`, #5299 step 6). Without the
  payload codec no call goes through Temporal: it is refused (`no_browser`, asking the
  operator to check the agent's service credential), and is never sent another way.
- **Inline, capped:** a bridge payload is never kept in the payload store (only a
  session's are), so nothing is left on the data share. The request and the answer are
  each capped at 256 KiB of JSON (`MAX_BRIDGE_BYTES`), past a tab's own 200 000 bytes and
  its envelope; sealing adds about a third (base64 inside JSON), so a sealed payload stays
  under Temporal's 512 KB warning. Past the cap the call answers `too_large`.
- **No replica holds the tab:** there is no row, or no worker takes the activity within
  3 s (`ACK_TIMEOUT_MS`, its schedule-to-start timeout: the owner's pod is gone), and the
  call answers the usual "the paired ScadBuddy tab is not connected". The row is then
  deleted only if nobody claimed or refreshed it after the call read it, so a live owner
  that was only slow keeps its row, or makes it again at its next refresh.
- **A failed call answers, never throws:** if the owner's row cannot be read or Temporal
  refuses the start, the call ran nowhere, and it answers `no_answer`. Once the workflow has started, a failure or a timeout answers
  `no_answer` and is never sent again: the owner may have run it, and a click must not
  run twice. If the owner's run throws, the workflow completes with a `no_answer`
  outcome.
- **Timeouts:** the replica holding the tab applies the call's own timeout and answers
  `no_answer`, as for a local call; the caller gives up on that replica after the timeout
  plus 3 s (the activity's start-to-close). `browser_status` asks the same way for the
  tab's route and live tools, but waits at most 10 s for the answer (`STATUS_PROBE_MS`,
  #4950); the check behind a chat attach waits 6 s (`ATTACH_PROBE_MS`), since it pairs the
  session with the sending tab when the owner is slow. Past it `browser_status` answers not
  attached with its own reason: the tab's replica did not answer in time, the tab may still
  be connected, and a call may still reach it. It does not say "not connected", which is
  kept for a tab no replica holds. The 10 s cover the ack (3 s), the status activity's
  start-to-close (3 s), and one workflow task that Temporal never delivered and that is
  retried after `BRIDGE_WORKFLOW_TASK_TIMEOUT_MS` (3 s). At 6 s, prod cut off two of five
  status reads in one turn while the same tab answered every navigate and snapshot
  (2026-11-10, #5939, eh-homelab/clusters#3418). The probe still does not wait for the
  workflow's slack (#5421).
  A workflow that ends on its own execution timeout is logged as one ("timed out as a
  workflow (is this replica's host worker … polling?)"), apart from an owner's failure: its
  15 s of slack covers the workflow tasks on a loaded caller and its host worker's
  reconnect.
- **The Postgres relay is gone (#4868):** the relay of #1916 (rows in
  `ai_bridge_messages`, NOTIFY `scadbuddy_bridge`) ran beside this path for one release
  of #4780. No replica of this build sends or answers it. While a replica of the build before
  #4868 still runs, a call it sends that way finds nobody to take it and answers "not
  connected" after 3 s; the tabs of both builds have `ai_tab_owners` rows, so that is
  only a tab that no replica holds. The table stayed for one more release, because a
  replica of the build before #4868 still wrote it; #5109 drops it
  ([`20261102T0038Z_drop_bridge_messages.sql`](../../backend/scadbuddy/migrations_agent/20261102T0038Z_drop_bridge_messages.sql)).
- **Not covered:** a cancelled call cancels its workflow, but is not withdrawn from the
  tab, as with a local call. Without the payload codec (the data keys the API releases)
  there is no relay, and only tabs on the same process can be reached.

Pairing requests reach every tab whatever the replica: each replica re-reads them from
Postgres every 3 s (`PAIRINGS_POLL_MS`).

## Inside Bambuddy's iframe

`e2e/agent-link.spec.ts` runs the same calls and the pairing prompt in the replica of
Bambuddy's frame that `e2e/downloads.spec.ts` uses (`sandbox="allow-scripts
allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"`, a different
host). The socket opens and the tools work there, and the prompt takes the code. The
tab id needs no storage, so a sandbox that refuses storage changes nothing. The socket
URL is the frame's own origin; that the frame's `Origin` passes the agent's allowlist
follows from `allow-same-origin`, as for the chat socket
([`CLAUDE.md`](../../CLAUDE.md), "Bambuddy iframe facts"), and is **not measured**
inside a live Bambuddy: in these tests Playwright routes the socket, so no `Origin`
reaches an agent.

## Testing

- Unit tests: [`bridge.test.tsx`](../../frontend/src/agent/bridge.test.tsx),
  [`global.test.tsx`](../../frontend/src/agent/global.test.tsx) and
  [`webmcp.test.tsx`](../../frontend/src/agent/webmcp.test.tsx).
- e2e: [`frontend/e2e/agent-bridge.spec.ts`](../../frontend/e2e/agent-bridge.spec.ts)
  drives `window.__scadbuddyBridge` in the msw-mocked bundle.
- The link and the prompt: [`link.test.ts`](../../frontend/src/agent/link.test.ts),
  [`PairingPrompt.test.tsx`](../../frontend/src/components/PairingPrompt.test.tsx) and
  [`AgentLink.test.tsx`](../../frontend/src/components/AgentLink.test.tsx).
- The agent's side without a socket:
  [`agent/test/browserTools.test.ts`](../../agent/test/browserTools.test.ts) (parity
  with `catalog.ts`, tiers, forwarding, "no browser attached", the timeout, a dropped
  or replaced tab, the harness and `/mcp` projections, `tab.bind`, pairing by code, and
  the `scadbuddy://browser/paired/snapshot` resource), and
  [`browserScreenshot.test.ts`](../../agent/test/browserScreenshot.test.ts) (an image's
  frames, the checks on its bytes, and its store); the tab's side is
  [`screenshot.test.tsx`](../../frontend/src/agent/screenshot.test.tsx) and `link.test.ts`,
  and `e2e/agent-bridge.spec.ts` takes one in Chromium under the page's CSP.
  The pairings store over the API's routes: [`crudStores.test.ts`](../../agent/test/crudStores.test.ts).
  Two replicas through Temporal:
  [`bridgeRelay.temporal.test.ts`](../../agent/test/bridgeRelay.temporal.test.ts), and the
  relay alone: [`bridgeRelay.test.ts`](../../agent/test/bridgeRelay.test.ts).
- The round trip in Node:
  [`agent/test/bridge.e2e.test.ts`](../../agent/test/bridge.e2e.test.ts) runs the tab's
  own `bridge.ts` and `link.ts` over a real socket against the agent's real server: an
  MCP client pairs by code and drives the tab (a screenshot's bytes included), and a chat turn's
  `mcp__scadbuddy__browser_set_param` (the real SDK against the fake Anthropic
  endpoint) runs the tab's handler and hands its answer to the model.
- The DOM, in a real browser:
  [`frontend/e2e/agent-link.spec.ts`](../../frontend/e2e/agent-link.spec.ts)
  (Playwright plays the agent over the socket, at the top level and in the iframe) and
  [`frontend/e2e/agent-link.real.spec.ts`](../../frontend/e2e/agent-link.real.spec.ts)
  (a real agent service, `E2E_AGENT_BRIDGE_URL`; skipped without one, so not in CI):
  `/mcp` → agent → tab socket → DOM and back, at the top level and in the iframe.
