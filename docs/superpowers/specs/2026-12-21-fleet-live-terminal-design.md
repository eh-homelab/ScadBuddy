# Fleet live terminal: full control of a session from the browser

Date: 2026-12-21. Issue: #11247. Builds on `2026-12-01-fleet-tmux-sessions-design.md` (the
command queue, `tmux-send`) and the Terminal tab of #9904
([docs/features/fleet-session-page.md](../../features/fleet-session-page.md)).

## 1. The request

The owner (2026-12-19), about the Terminal tab of `/fleet/sessions/<session_id>`: "What i
want is a full interactive terminal like i am there." Then: "i want to have full control over
sessions from the browser." The owner chose the live relay (approach A in §3).

## 2. What is there, and why it is not enough

- The Terminal tab is a read-only snapshot. Each read is `POST
  …/sessions/{session_id}/tmux-capture`, which queues a capture command. fleetd claims it at
  its next `--interval` poll (default 10 s, `tools/go/fleetd/main.go`) and runs `tmux
  capture-pane -p -e`. The page reads again 2 s after each answer
  (`SessionTerminal.tsx` `PANE_POLL_MS`). So a frame can be about 10 s old.
- Typing is "Type" on the Context tab: `tmux-send`. Core's `SendTextProblem` refuses every
  control character but a new line and a tab, so there is no Ctrl-C, Esc, arrow key or
  Tab completion, and each send is one queued command with an audit row.
- Each keystroke through the queue would cost a database commit, and prod commits wait on
  their WAL write and flush. Measured 2026-12-22 on prod `scadbuddy-db-1` (PostgreSQL 18.4,
  read only): 50 samples of `pg_stat_activity` over 12 s caught 64 `COMMIT`s that waited on
  `WALWrite` or `WalSync`, a median of 0.18 s and at most 1.08 s into the wait when seen
  (`clock_timestamp() - state_change`), so each one took longer than that. The queue cannot
  carry an interactive terminal.

## 3. Approaches

- **A. Live relay through core (chosen).** fleetd keeps an outbound WebSocket to core. When a
  person opens the tab, fleetd attaches to the session in a PTY and streams its bytes. Core
  relays them to xterm.js in the browser. Every key, resize, the alternate screen and colours
  work, at network latency. It costs a new fleetd loop, a relay in core, a page part and a
  setting.
- **B. A faster queue.** Keep `capture-pane`, let `send-keys` take control keys, make fleetd
  long-poll. It reuses the gates, but it still shows snapshots, has no real cursor, and pays a
  commit per key. Rejected: it cannot feel like being at the machine.
- **C. A terminal server on each machine (ttyd), embedded.** It needs a way in to each
  machine and skips core's person check and audit. Rejected: it breaks the trust model
  ([docs/security/trust-boundaries.md](../../security/trust-boundaries.md)).

## 4. Measured facts

- tmux 3.4 on spark-c9d9 (2026-12-21, `tmux -V`); the global window option `window-size` is
  `latest` (`tmux show-options -gw window-size`).
- On a throwaway server (`tmux -L <name> -f /dev/null`, 2026-12-21): after `new-session -d -s
  view`, `link-window -s work:agent1 -t view:` and `kill-window` of view's first window,
  `list-windows` shows the same window id (`@0`) in `work` and in `view`, and `view` holds
  only that window. `set -t view prefix None` and `set -t view mouse off` change `view` only:
  `show-options -A -t work prefix` still answers the global `C-b`. After `kill-window -t
  work:agent1`, `has-session -t view` exits 1: the viewer session ends with its one window.
- `prefix` and `mouse` are session options, and `window-size` is a window option
  ([tmux(1), OPTIONS](https://man.openbsd.org/tmux.1#OPTIONS)).
- Core runs as more than one pod (`kubectl -n bambuddy get deploy`, 2026-12-19: `scadbuddy`
  and `scadbuddy-fleet` at 3 replicas each). The browser's socket and fleetd's socket can
  reach different pods.

## 5. What the person gets

- The Terminal tab shows one live terminal per machine where the session runs in a tmux pane
  ([xterm.js](https://xtermjs.org/), with its fit addon). Keys go to the session as typed:
  control keys, Esc, arrows, function keys, paste.
- The terminal takes the size of the tab and follows it. tmux sizes the window by the client
  that was active last (`window-size latest`, §4), as when a second terminal attaches on the
  machine. So typing in the browser can resize the window on the machine's own screen, and
  typing on the machine resizes it back.
- tmux's prefix works for the session's window: panes, zoom, copy mode and paste. The wheel
  scrolls back, and a drag copies to the clipboard (§7.4).
- "History" shows the pane's scrollback read-only (§7.4).
- On a touch screen, a key bar adds Esc, Ctrl (held for the next key), Ctrl+C, Tab, the arrows
  and paste.
- A click or a tap on a link opens it in a new tab (#11806).
- Where the live terminal is not allowed (§6), the tab keeps the read-only capture of #9904
  and says why.
- Status lines for connecting, the machine being offline, the pane being gone, and the
  terminal closed by another cause.

## 6. Who may open one

- A new stored setting, `fleet_tmux_terminal`, off by default, changed only by a person
  (Settings › System › Administration, with the other `fleet_tmux_*` settings). Its label and
  help go in `backend/scadbuddy/core/setting_docs.py`.
- The person check of `tmux-send`: the caller is a person (or a caller that
  `person_routes_also_allow` names), and the machine is one they may command (their token
  registered it, or `fleet_tmux_any_person` is on).
- The session has a live host row on that machine with a `tmux_pane`.
- fleetd started with `--no-tmux` refuses every terminal (`tmux-off`).
- Core reads the setting and the person check when the terminal opens, and again on a short
  timer while it is open (the builder picks the period). A setting turned off, or a person
  check that fails, closes every open terminal it covers.

## 7. How it works

### 7.1 fleetd's control socket

fleetd keeps one WebSocket open to core, `GET
/api/v1/internal/crud/fleet-rotator/machines/{machine_id}/terminal-control`, with the
machine's token, as on the other `fleet-rotator` routes (another machine's token is
403). It reconnects with backoff. Core records which pod holds each machine's control socket
and how other pods reach that pod (§7.3). The socket carries only small JSON frames: "open
terminal T for pane P with secret S", "close T", and fleetd's answers. No terminal bytes go
over it.

### 7.2 One terminal

1. The browser opens `GET /api/v1/fleet/sessions/{session_id}/terminal?machine_id=…` as a
   WebSocket (class `person`), on whichever pod the ingress picks: the browser's pod.
2. That pod checks §6, makes a terminal id T and a one-time secret S, and records the
   terminal (who, which session, pane and machine, which pod holds the browser). It sends
   "open T" to the pod with the machine's control socket, which passes it to fleetd.
3. fleetd checks that the pane still exists, then builds a viewer session that holds only
   the session's window (§7.4), and runs `tmux attach -t <viewer>` in a PTY at the size the
   browser asked for.
4. fleetd dials `GET …/fleet-rotator/machines/{machine_id}/terminals/{T}` as a WebSocket,
   with its token and S. S works once and only for T, and only for a short time after step
   2. The ingress picks any pod. If that is not the browser's pod, it forwards the stream
   to the browser's pod (§7.3).
5. Bytes then flow both ways as binary WebSocket messages. The browser also sends resize
   frames; fleetd applies them to the PTY.
6. Either side closing ends the terminal: the tab closes, the PTY's client exits, the
   pane's window closes (the viewer session then ends, §4), fleetd or a pod restarts, or §6
   stops passing. fleetd kills the viewer session at the end. At its start, fleetd kills
   any viewer session a crash left behind (they share a name prefix).

Core uses the database to record the control sockets and the terminals, never for the bytes.

### 7.3 Across pods

A pod that is not the browser's pod forwards to it, and a pod that does not hold the
machine's control socket forwards the "open" to the pod that does. Each pod learns its own
address from the downward API (`status.podIP`) and serves the forwarding on an internal port
that the ingress does not route. Each forwarded call carries a credential that only core's
pods hold. The network policy of eh-homelab/clusters#3182 must allow core's pods to reach
each other on that port. The builder may use another way to meet across pods, if the bytes
never pass through the database and no new process needs a database secret.

### 7.4 The viewer session

- fleetd makes `fleet-view-<T>` with a placeholder window, links the session's window into
  it with `link-window`, and kills the placeholder (§4). The viewer then holds only that one
  window, the same window object as in the person's own tmux session. So the browser sees
  and types into the session, and cannot reach the other windows of that tmux session (on
  spark-c9d9 the session `remote` holds other agents' windows).
- The viewer has tmux keys and a mouse of its own (changed 2026-12-23: the first version had
  neither, and Ctrl+B and the wheel did nothing). fleetd sets `prefix None`, `prefix2 None`,
  `mouse on` and `key-table fleet-view-keys-<prefix>` on it, where the prefix is the one the
  work session has. That table and the one the prefix leads to hold only what acts on this
  window: panes, layouts, zoom, copy mode, paste, the wheel, a drag and a double or triple
  click (`internal/terminal/keys.go`). Every other key after the prefix answers one line that
  says so, so the browser still cannot switch windows or sessions, or open the tmux command
  prompt or menus. Key tables are the server's: these have names of their own, and the
  person's tables and `tmux.conf` do not change. A root binding of that `tmux.conf`
  (`bind -n`) does not work in the viewer. Its copy mode keys do, as copy mode has key tables of
  its own: one the person bound there to a window or session command would leave the window.
- The viewer sets `assume-paste-time 0` (#11605). By default tmux takes keys that arrive within
  1 ms of each other for a paste, and types them into the program. Over a slow connection that is
  a person's `Ctrl+B` and the key after it. A browser's real paste comes in brackets.
- A new pane is a shell on the machine. That gives the person nothing new: Claude Code runs a
  shell command typed after `!`, in the same terminal.
- If the session's pane shares its window with other panes, the browser sees the whole
  window. fleetd does not zoom the pane, because zoom is the window's state and would show
  on the machine too.
- "History" asks fleetd, on the stream, for `capture-pane -p -e -S -<lines> -t <pane>`, and
  the page shows the answer read-only with `session/ansi.ts`. It does not enter copy mode.
- The wheel and the prefix with `[` do enter it. Copy mode is the pane's state, so it shows on
  the machine too. fleetd leaves it before it types a send or `/remote-control` (`tmux.Submit`,
  `TypeKeys`).
- What a drag copies goes to the attached terminals as OSC 52. The page puts it on the
  clipboard only when the person has just used that terminal (`LiveTerminal.tsx` `COPY_MS`), and never answers a
  request to read the clipboard.

### 7.5 Limits

Named constants, values chosen by the builder: the most open terminals per machine and per
person, the largest message, an idle time after which a terminal with no bytes either way
closes, and the secret's lifetime. A terminal past a limit is refused with a reason the page
shows.

## 8. Audit and logs

- One `ai_audit` row `fleet.tmux-terminal` at open and one at close: who, which session,
  machine and pane, how long it was open, bytes each way, and why it closed.
- No keystrokes and no output are stored or logged. Traces and logs carry the terminal id,
  never the bytes.

## 9. What does not change

- `tmux-send` and its control-character rule stay as they are; "Type" on the Context tab
  stays.
- The read-only capture of #9904 stays as the fallback (§5).
- No new database client and no untrusted code in a pod with a database secret: fleetd's
  routes are on core, as the other `fleet-rotator` routes are.

## 10. Tests

- fleetd: the viewer session against a real tmux on a private socket (`-L`): it holds only
  the session's window, its prefix, keys and mouse are its own and the person's do not change, it ends when the window closes, and leftovers are killed at start.
- Core: the §6 gate (each refusal), the secret (once, only for its terminal, expiry), the
  relay with a fake fleetd, the forward between two core instances, the close when the
  setting goes off, and the audit rows.
- Frontend: the tab with a mocked socket (msw's WebSocket support), the fallback to the
  read-only capture, the key bar, and each status line.
- An end-to-end run that types into a `cat` pane and reads the echo back.

## 11. Left to the builder

- The PTY library for fleetd, and the framing of resize and history frames on the stream.
- The forwarding protocol between pods (§7.3).
- The values in §7.5 and the re-check period in §6.
- Whether the terminal tab copies with xterm.js selection only, or also takes tmux's OSC 52
  clipboard.
- How the PRs split. A sensible order: the setting and core's gate, fleetd's control socket
  and viewer session, the relay, then the page.
