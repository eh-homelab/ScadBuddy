# Fleet session page

## What it does

The Fleet session page (`/fleet/sessions/<session_id>`,
[#9414](https://github.com/eh-homelab/ScadBuddy/issues/9414)) shows one Claude Code session of
the fleet to the person who owns it. Each session row on the Fleet page links to it. The
address's `?tab=` names the tab it opens on (`?tab=terminal` for the terminal), and the page keeps
the shown tab there; with no `?tab=`, or one it does not know, it opens on Messages. Under its
title it links the issues and pull requests the session named most
(`components/fleet/session/SessionRefs.tsx`, `REFS_SHOWN` of them), and "All" opens the rest by
repository, the latest named first, with a filter (a row's details on the Fleet page show the same). It has these tabs:

- **Messages**: what the person and the assistant wrote, and each tool call as one line. The
  call's result, its changes (for an edit) and its subagent's messages fold under it. The
  tab opens at the newest message (#11673), in a pane that stays there as new ones come in, unless
  the person scrolled up. "Show older messages" at its top reads back a page
  (`GET …/events?before=`). The tab keeps what it read while another tab is shown.
- **Touched**: each file the session read or changed, with the tools and their counts. "Show
  changes" draws the Edit, MultiEdit, Write and NotebookEdit changes of a file as a line diff,
  built from the calls' input. An open row reads the changes again when the file's counts
  change.
- **Files**: the session's side files (scratchpad, task output, uploads, large tool outputs, pasted pictures, plans, task lists and the project's memory). A text file shows as
  text (its first `TEXT_SHOWN_MAX` bytes; the rest is not downloaded) and a picture as a
  picture; every file has a download link. A shown text file is read again when fleetd uploads
  more of it.
- **Chat** ([#11664](https://github.com/eh-homelab/ScadBuddy/issues/11664)): the fleet chat that concerns the
  session, its direct messages and the channels it is in ([agent-fleet-chat.md](agent-fleet-chat.md)).
- **Context** ([#9518](https://github.com/eh-homelab/ScadBuddy/issues/9518)): for each machine
  the session ran on, the machine (a link to the Fleet page), the directory, the repository,
  branch and head (links to GitHub when the remote is a GitHub one), the config dir, the login
  in it, its tmux pane, and when the machine first and last saw the session. Under it, the
  rotations of that config dir on that machine, the latest first: when, from which login to
  which, why, whether the rotation was verified, this session's result of the continue check,
  and what fleetd did with `/remote-control` for it after the rotation
  ([#9427](https://github.com/eh-homelab/ScadBuddy/pull/9427)). A live session in a tmux pane has
  "Type" and "Start Remote Control" at the top (`TmuxControls`). Both go through core's
  `tmux-send`, so they keep its rules: the setting `fleet_tmux_send`, the person check, the
  length limit and the audit. "Start Remote Control" types `/remote-control`. The tab shows a
  control only where core would take the send. Otherwise it says why: the caller is neither a person signed in themselves nor a caller the setting `person_routes_also_allow` names (core's tmux routes set `auth.Route.PersonAlso`, as the other fleet routes do), the session
  ended or is in no pane, the setting is off, or the machine is not one the person may command.
- **Terminal**: for each machine, the session's tmux window.
  - With the setting `fleet_tmux_terminal` on, it is a live terminal
    ([#11247](https://github.com/eh-homelab/ScadBuddy/issues/11247),
    `components/fleet/session/LiveTerminal.tsx`, which draws a machine's shell too, [fleet-shell.md](fleet-shell.md)): [xterm.js](https://xtermjs.org/) with its fit
    and web links addons, over core's WebSocket `GET /api/v1/fleet/sessions/{session_id}/terminal` on the page's
    own origin (`api/fleetTerminal.ts` `terminalURL`). Once core says the terminal is open, keys go
    to the session as typed, as binary messages of at most `MESSAGE_BYTES_MAX` bytes, so a long
    paste goes in pieces; the page sends no key before that. A paste, from the keyboard or
    the key bar, loses its control characters but tab, newline and carriage return
    (`LiveTerminal.tsx` `pasteSafe`), so a clipboard cannot end a bracketed paste and type the rest. The bytes that come back are drawn as
    they come. tmux's prefix works for the session's window (panes, zoom, copy mode, paste), the
    wheel scrolls back, and a drag copies
    (fleetd's [`internal/terminal/keys.go`](../../tools/go/fleetd/internal/terminal/keys.go)).
    tmux hands the copied text over as OSC 52, and the page puts it on the clipboard when the
    person used that terminal within `LiveTerminal.tsx` `COPY_MS`. It never answers a request to read the
    clipboard. Ctrl+V pastes, and Ctrl+C copies while text is selected with Shift held; otherwise it goes to
    the session. A click or a tap on a link opens it in a new tab ([#11806](https://github.com/eh-homelab/ScadBuddy/issues/11806),
    `session/terminalLinks.ts`): a URL in the text, or a link the program marks (OSC 8), which reaches the
    page because fleetd attaches with `-T hyperlinks` (`AttachArgs`) on tmux 3.2 or newer; on an older tmux
    a click opens only a URL in the text. A drag over a link only copies. The terminal takes the size of
    the tab and sends a `resize` frame when it changes and once core says the terminal is open. One
    status line follows core's `state` frames: connecting, waiting for fleetd to attach the pane,
    live, or closed with core's reason (`TmuxControls.tsx` `REASON_TEXT`: the pane gone, the machine
    offline, idle, a limit, the setting off, another person's machine). A closed terminal stays
    closed until the person presses "Reconnect". "History" asks core for the pane's scrollback (a
    `history` frame) and shows it read-only in a dialog, with its colors (`session/ansi.ts`). On a
    device with a touch screen (`(any-pointer: coarse)`), a key bar (`TerminalKeys.tsx`) adds Esc, Ctrl (held for the
    next key), Ctrl+C, Tab, the arrows and Paste. A phone's keyboard composes each word, and xterm.js sends
    it only when the word ends, so the page itself takes the letter after Ctrl as it is composed. The page shows the live terminal where the person may
    command the machine and the session is live in a pane; core checks the same and closes the
    terminal when that changes.
  - With the setting off, it is the read-only capture of
    [#9904](https://github.com/eh-homelab/ScadBuddy/issues/9904), and the tab says the live
    terminal is off: the session's tmux pane as `tmux capture-pane -p -e` shows it, with its
    colors (`session/ansi.ts` turns the SGR sequences into styled text and drops every other
    escape sequence; nothing renders as HTML). Typing stays "Type" on the Context tab. While the
    tab is open it reads core's `tmux-capture` again 2 seconds after each answer
    (`PANE_POLL_MS`), and fleetd answers at its next `--interval` poll. Each open tab reads as a
    view of its own (`view_id`), so two tabs of one pane each get every frame (#10356). A refusal
    the next read cannot change (`api/fleetTmux.ts` `refusedForGood`: a 4xx but a full queue or a
    limit) stops the reads until the tab opens again. It has the send's rules, and says why it
    shows no pane in the same way: not in tmux (ended, or in no pane), the setting
    `fleet_tmux_send` off, or another person's machine. A failed capture says fleetd's reason
    (pane gone), and 30 seconds with no answer (`PANE_OFFLINE_MS`) says the machine may be
    offline.
  - A live session in no tmux pane has "Open terminal" here, as on the Fleet page's list
    ([agent-fleet-chat.md](agent-fleet-chat.md)), while `fleet_tmux_spawn` and `fleet_tmux_send` are on.
    A session that a program runs with no terminal says so, and offers "Open a copy" instead. The session's pane
    shows here without a reload.
  - A session that ended on a machine has "Restart" here, and so does one in a tmux pane, beside the
    machine's name ([#11598](https://github.com/eh-homelab/ScadBuddy/issues/11598)): it opens the same
    conversation again in tmux, after a question when the session still runs.
  - With both settings off, the tab shows no terminal and says which settings turn one on.

Above the tabs, the page shows where the session ran (each host's machine, directory, branch and
head) and the `owner/repo#N` references it named, each linked to GitHub. For a machine where the
session ended, it also shows whether the session is archived there and offers "Archive" or
"Unarchive" ([#11414](https://github.com/eh-homelab/ScadBuddy/issues/11414)). For one where it still
runs, it offers "Archive when it ends" ([#11802](https://github.com/eh-homelab/ScadBuddy/issues/11802)):
core keeps the ask and archives the session once it ends there, and until then the page says so
and offers "Don't archive". A session opened again after it was archived is back in use, so the ask
is over. The Fleet page's
list has the ended sessions of the person's machines after the running ones, with the same buttons, and shows
the archived ones when they are asked for ([#11662](https://github.com/eh-homelab/ScadBuddy/issues/11662)). The mark is ScadBuddy's own, per machine: it
stops and deletes nothing, and it does not archive the session on claude.ai. An archived session
stays readable, and it is no longer archived once it runs again.

Core archives a session by itself a day after it ended
([#11820](https://github.com/eh-homelab/ScadBuddy/issues/11820)), and asks its machine for any file it
lacks. One that a person unarchives stays with the ended ones until it runs again.

Archiving asks the machine's fleetd to send the session's unsent files before the other ended
sessions' ([#11410](https://github.com/eh-homelab/ScadBuddy/issues/11410)). Beside the mark, both
pages say where the files are (`frontend/src/components/fleet/PushNote.tsx`): all in ScadBuddy,
being sent, some not confirmed yet, or none confirmed, as for a machine that is off. A refresh or an
archive makes fleetd compare every file with ScadBuddy's again, and a file it has not compared yet is not
confirmed, also when ScadBuddy has it. fleetd counts only the files it uploads: `tools/go/fleetd/README.md`, "What
it uploads", says what it leaves out. The
mark does not wait for the push. The Fleet page also counts the archived sessions whose files are
late (`pushSlow` in `tools/go/core/internal/fleet/archive_push.go`).

Every session says whether its files are in ScadBuddy, archived or not
([#11588](https://github.com/eh-homelab/ScadBuddy/issues/11588),
`frontend/src/components/fleet/UploadsMark.tsx`). On the Fleet page a row of a running or an ended session has a
badge, and a session whose files are all in ScadBuddy has none. The session's page says it in a sentence for each
machine, in that case too. The states (`frontend/src/api/fleetUploads.ts` `uploadsState`):

- **Not uploaded**: how many files the machine still has to send.
- **Won't upload**: only files that fleetd does not send as they are: too large, refused by core, or of an
  ended session whose uploads the retention deleted.
- **Not known**: the machine never told its counts (an older fleetd, or uploads that are off), or told
  them longer ago than `UPLOADS_OLD_MS` (it is off, say). It never reads as uploaded. Files that were left at
  the last count still show, with how old that count is, and a session that ended before the last count
  keeps what it said.

fleetd counts after each upload pass and tells core only the sessions whose count changed
(`tools/go/fleetd/internal/upload/unsent.go`), so a badge can lag by a pass. Core stores counts only, so
the pages say how many files wait, not which.

## How it works

1. The page reads core's routes under `/api/v1/fleet/sessions/{session_id}/`: `events`,
   `touches`, `touches/edits` and `files/content` (`frontend/src/api/fleetSession.ts`). The
   routes, their answers, the caps and the redaction are in
   [`tools/go/core/README.md`](../../tools/go/core/README.md) "The session page's reads (#9414)".
2. Core reads the transcript from its chunks in the blob store, line by line, and answers
   normalized events (`tools/go/core/internal/fleet/sessionlog.go` `ParseLine`). It replaces
   the shapes credentials have with `[redacted]` (`redact.go`). The raw `files/content` is not
   redacted. "Show passwords and keys" on the page reads events and changes with `unredacted=true`
   ([#11815](https://github.com/eh-homelab/ScadBuddy/issues/11815)), until it is turned off or the page is left.
3. At each transcript chunk commit, core counts the chunk's touches and references into
   `fleet_session_touches` and `fleet_session_refs`, once per blob key
   (`touches.go` `afterCommit`). A touches read first counts a few chunks that no count reached
   and answers `pending_chunks`; the page reads it again while that is above 0. That is the
   backfill. At the same moments it reads the session's claude.ai id and its cost from the
   transcript (`facts.go`, `fleet_session_facts`, [#11881](https://github.com/eh-homelab/ScadBuddy/issues/11881)),
   which the page shows above the references it named.
4. The touches read also answers each host's context (`session.go` `touches`): the registry's
   row (`fleet_session_hosts`, with the machine's hostname), the login by a fleet credential's
   name, kind and last 4 characters only (never a secret; an agent-only credential is not named:
   the host keeps its `credential_id`, and a rotation's login is null), and the latest rotations of the host's config dir (`fleet_rotations`, through
   `fleet.CloseStale`), each with this session's entry of the rotation's check. The Context tab
   draws it (`components/fleet/session/SessionContext.tsx`), with each rotation's
   `remote_control` entry for this session and the host's `tmux_pane`.
5. The tab reads core's `GET /api/v1/fleet/tmux` (`components/fleet/useFleetTmux.ts`, shared with
   the Fleet page) at start and on each signal: the send setting, `commandable` (the machines
   the person may command) and the commands, read again while one waits for fleetd.
6. After each commit core publishes `fleet.session_files` on the topic
   `fleet:session:<session_id>`. The page follows that topic on the realtime socket
   (`useSubscription`) and reads on from its last cursor.

## Data

- `fleet_session_touches`, `fleet_session_refs` and `fleet_session_indexed_chunks` (migration
  `backend/scadbuddy/migrations/20261201T1602Z_fleet_session_touches.sql`). They hold paths,
  references and counts, never file bytes.
- The transcript and files stay in the blob store (`fleet_session_file_chunks`).

## Tests

- Core: `tools/go/core/internal/fleet/sessionlog_test.go`, `tools/go/core/internal/realtime/fleet_test.go`, `tools/go/core/fleet_session_test.go` and `tools/go/core/fleet_tmux_test.go` (the last two need `SCADBUDDY_TEST_DATABASE_URL`).
- Frontend: `frontend/src/pages/FleetSessionPage.test.tsx`,
  `frontend/src/components/fleet/session/sessionView.test.ts`,
  `frontend/src/components/fleet/session/LiveTerminal.test.tsx`; mocks
  `frontend/src/mocks/features/fleetSession.ts` and `fleetTmux.ts` (`putInTmux`, `notAPerson`;
  the terminal socket echoes keys and answers `history`: `terminalInput`, `closeTerminal`).

## Open

- The machine link opens the Fleet page unfiltered. The Fleet page takes `?machine=<machine id>`,
  which the link does not send yet.
- A transcript rewritten as a new generation is counted again in the touches.
- Bash paths are counted only when the command names them beyond doubt.
