# Fleet tmux sessions: Remote Control after a rotation, spawn and send

Date: 2026-12-01. Issue: #9413. Builds on
`2026-11-26-fleet-session-registry-and-rotator-design.md` (§6.6 the rotation, §6.7 the
continue) and the rescan request of #9297.

## 1. The request

The owner (2026-12-01): "We also need a way to run /rc on each session after a login
rotation. Should be able to also spawn a new session via the tmux method so it stays and we
can send text to it directly as a user would."

## 2. Measured facts

- Claude Code 2.1.333 (`readlink -f $(which claude)` is
  `~/.local/share/claude/versions/2.1.333`; `strings` on that binary, 2026-12-01) defines
  the slash command `{type:"local-jsx", name:"remote-control", aliases:["rc"],
  immediate:!0}`. Its description is "Control this session from your phone or
  claude.ai/code", or "Disconnect Remote Control" while it is connected. The CLI also takes
  `claude remote-control` and its aliases `rc`, `remote`, `sync` and `bridge`. fleetd types
  the full name, `/remote-control`, so no other command's typeahead can take the Enter.
- The claude-conductor plugin's `scripts/conductor.sh` (the "tmux method") starts a session
  with `tmux new-session -d -s <name> -c <dir>`, then types the `claude` command line into
  the pane's shell, so the tmux session stays when `claude` exits. It submits text with
  `tmux load-buffer -b <buffer> -` (the text on stdin), `tmux paste-buffer -b <buffer> -t
  <target> -d` and `tmux send-keys -t <target> Enter`. It finds `claude` with `command -v
  claude` on the target.
- tmux 3.4 on this machine (2026-12-01): a pane's process has `TMUX=<socket>,<server
  pid>,<session index>` and `TMUX_PANE=%<n>` in `/proc/<pid>/environ`, and `tmux
  list-panes -a -F '#{pane_id} #{pane_pid}'` names the same pane. Text pasted from a buffer
  and `send-keys -l -- '/remote-control'` then `send-keys Enter` reach the pane's process
  as typed (a `cat` pane, read back with `tmux capture-pane -p`). `kill-session -t <name>`
  ends it, and `has-session` then exits 1.

## 3. The command path

The rescan request (#9297) is a counter on `fleet_machines`. A counter carries no text and
no directory, so spawn and send need a small per-machine command queue,
`fleet_machine_commands`. It reuses the rescan's poll: fleetd already reads `GET
…/fleet-rotator/machines/{machine_id}/rescan` every `--interval`, and that answer now also
says `commands`, the number of commands waiting. fleetd reads the queue only when it is not
zero, so a machine with no command sends no extra request.

1. A person asks core (class `person`, signed in themselves):
   `POST /api/v1/fleet/machines/{machine_id}/tmux-sessions {dir}` (spawn) or
   `POST /api/v1/fleet/sessions/{session_id}/tmux-send {machine_id, text}` (send). Core
   checks the setting, the person and the target, writes the command (`pending`) and an
   `ai_audit` row.
2. fleetd sees `commands > 0` in its rescan read, then `GET …/machines/{machine_id}/commands`
   lists the waiting commands with no text.
3. For each, fleetd claims it: `POST …/commands/{id}/claim`. Core moves it from `pending` to
   `claimed` and answers it; a send's answer is the only place its text leaves core, and core
   clears the text in the same statement. A claim that core refuses (another claim took it,
   or it expired) is skipped. So each command runs at most once.
4. fleetd runs it, then reports `POST …/commands/{id}/result {result, reason, tmux_session}`
   (`done` or `failed`). A report that fails is sent again at the next poll, never the run.

A command waits at most 5 minutes (`commandMaxAge`). An older `pending` one reads as
`expired` and is never claimed; a `claimed` one with no result after that reads as `lost`.
Core clears the text of every expired command at each spawn or send, each list, each fleetd
rescan read and each Fleet page read (#9525), and every 5 minutes on a Temporal Schedule (#9527,
§7). A machine
holds at most 20 waiting commands (409 `too-many-commands`).

## 4. Remote Control after a rotation

After fleetd rotates a config dir's login (§6.6), and only while core's setting
`fleet_remote_control_after_rotation` is on, fleetd types `/remote-control` and Enter into
each live session of that dir that runs in tmux. It reads the setting at start and at each
rescan, as `fleet_capture_logins`. For each session it reads `TMUX` and `TMUX_PANE` from
`/proc/<pid>/environ`, checks with `tmux -S <socket> list-panes -a` that the pane exists and
that its process is the session's process or one of its parents, and sends the keys. A session that a
`claude remote-control` server or the Agent SDK runs has the pane of that program in its environment;
it counts as not in tmux, so nothing is typed into that program's window (#11596). The
result per session is `sent`, `not-in-tmux` (no keystrokes) or `failed`. fleetd stores them
on the rotation, `PUT …/rotations/{id}/remote-control`, in the new column
`fleet_rotations.remote_control` (beside `sessions`, the continue's check, which keeps its
own rules). The Fleet page shows them on the rotation.

The keys go out before the continue message, which needs core. A session that is busy takes
the command at once (`immediate`), a session that waits on a dialog may not.

## 5. Spawn and send

- **Spawn.** The person picks a directory from the machine's known directories: each `cwd`
  and `worktree_root` of the machine's session rows (live or ended), at most 50, the newest
  first. Core refuses any other path (422 `unknown-dir`); there is no free path from the web.
  Core names the tmux session `fleet-<8 hex>`. fleetd checks the directory again: absolute,
  a directory, and under `$HOME` after it resolves every symbolic link (else `failed`
  `outside-home`). It finds `claude` as the conductor does (`PATH`, then `~/.local/bin/claude`
  and `~/.claude/local/claude`), runs `tmux new-session -d -s <name> -c <dir>`, with
  `-e CLAUDE_CONFIG_DIR=<dir>` when fleetd's first `--config-dir` is not `~/.claude`, then
  pastes the quoted path of `claude` into the pane's shell and sends Enter. The session shows
  in the registry at fleetd's next scan, with its pane.
- **Send.** Only a live session of that machine whose row names a pane (`tmux_pane`, which
  fleetd now reports from the session's environment). The text is 1 to 8000 characters, with
  no control character but newline and tab, so no escape sequence reaches the terminal.
  fleetd finds the pane again from the session's live process (never from core's copy),
  loads the text into a tmux buffer of its own, pastes it with `paste-buffer -p` (bracketed
  paste, so a newline does not submit early) and sends Enter.

## 5a. Capture: a read-only view of a pane (#9904)

The session page's Terminal tab shows a live session's pane, read-only. A capture is a third
command kind on the same queue (migration `20261210T1733Z_fleet_tmux_capture.sql`); it adds no
setting and no permission:

- The page asks core `POST /api/v1/fleet/sessions/{session_id}/tmux-capture {machine_id}` 2 seconds
  after each answer while the tab is open. Core checks it exactly as a send: `fleet_tmux_send` on,
  the machine's person unless `fleet_tmux_any_person`, the same route auth (class `person`,
  `PersonAlso`), and a live row with a pane (422 `not-in-tmux`). A claim checks the same setting
  and person again.
- Core answers the newest capture of that pane that this person asked for from this view and
  fleetd answered, and deletes its row in the same statement (`done` with the pane's text,
  `failed` with fleetd's reason), or `waiting`. Then it queues the next capture, unless one of
  this view's is in flight, so a view holds at most one waiting command, or `capturesInFlightMax`
  of this person's views of the pane are, so reloads while fleetd is offline cannot fill the
  machine's queue (#10500). A view is the body's `view_id`, a UUID the page keeps, so two views of
  one pane each get every frame (#10356). The read also deletes this person's answered captures
  of the pane that another view left for `closedViewAfter`, which a closed or hidden tab leaves (a hidden tab does not read).
- fleetd finds the pane as for a send (§5), reads it with `tmux -S <socket> capture-pane -p -e
  -t <pane>` (the visible screen, colors as SGR sequences), types nothing, and reports the text in
  the result's `text`. It does not send a failed capture report again.

A capture waits for fleetd's next rescan poll, so the view lags by up to `--interval` (10 s by
default). A stream (`pipe-pane` over a connection fleetd holds open) would be smoother; fleetd
holds no connection to core today, so polling on the queue reuses every existing check.

## 5b. Adopt: bring a session fleet did not start into tmux

Most sessions on a machine were started by hand, so they are in no tmux pane, and the Fleet page
can neither show them nor type into them. An adopt, the page's "Open terminal", brings one in (`POST
/api/v1/fleet/sessions/{session_id}/tmux-adopt {machine_id, stop_work?}`, a command of kind `adopt` on the
queue of §3; `tools/go/fleetd/internal/tmuxcmd/adopt.go`). A process cannot change terminals, so what
fleetd does depends on who runs the session. Measured with Claude Code 2.1.357 and tmux 3.4,
2026-12-23:

| The session | What fleetd does | What stops |
|---|---|---|
| Background (`kind` `bg`, from `claude --bg` or agent view) | `claude attach <job>` in a new tmux session. The pane is found through that attach client, since the session itself runs on a terminal of the daemon's | nothing |
| In a terminal (`entrypoint` `cli`, with a controlling terminal) | SIGTERM, waits until the process is gone, then `claude --resume <id>` in a new tmux session in the session's directory | whatever runs in it: the turn, background commands, subagents |
| Run through pipes (`sdk-cli`, `sdk-py`: `claude remote-control`'s server, the Agent SDK) | refused, `no-terminal`: the program that runs it would start it again beside ours, and two processes would write one transcript | nothing |

- **When it asks.** A background session stops nothing, so one press opens it. For any other the page says
  first that fleetd closes it and opens it again, and what stops (#11599); it sends `stop_work: true` on a yes
  unless the session is idle, which has nothing to stop. fleetd decides by the status in the
  session's own file, read again right before it ends the process: without `stop_work`, a session
  that is not `idle` is left alone (`working`).
- **Nothing ends before the rest can work.** fleetd first finds `claude` and the directory, reads the
  options the session was started with, and starts the tmux session. When the process has not ended 15
  seconds after the SIGTERM, fleetd closes the tmux session and reports `not-ended`: it never starts a
  second process beside a living one, and never sends SIGKILL. The process was asked to end and may
  still do so later, so the page then gives the `claude --resume` line.
- **Options.** Claude Code restores the conversation, the model and the permission mode, except
  `bypassPermissions`, but [not the other options](https://code.claude.com/docs/en/sessions#flags-to-pass-again-when-you-resume).
  fleetd passes those again (`flags.go`). With an option it does not know, a file that is not there, or inline JSON, which can hold
  a secret and would be typed into a shell, it leaves the session as it is (`launch-flags`). The
  environment of the old shell is not copied: the new one reads the user's own shell files.
- **The end.** The command is `done` once the session's process runs in the new pane. Claude Code can
  ask something before it opens a conversation: how to resume an old, long one, or whether to trust
  a folder of `--add-dir`. It has written no session file then, so fleetd's scan finds the session by
  the command line (`claude --resume <id>` in a tmux pane, `internal/discover` `resuming`) and reports
  it as waiting, with its pane. The page shows the question in the session's terminal, and the
  command is `done`. When Claude Code did not stay open, the command fails with `not-seen-in-tmux`,
  the tmux session stays, and the page gives the `tmux attach` line.

It needs both `fleet_tmux_spawn` and `fleet_tmux_send` on, at the request and at the claim, and the
person rule of a send. The audit `fleet.tmux-adopt` names the session, the tmux session and whether
running work could stop.

## 5c. Restart: open a session's conversation again (#11598)

A session ends when its terminal or tmux window closes, and its conversation stays on the machine's disk.
"Restart" opens it again (`POST /api/v1/fleet/sessions/{session_id}/tmux-restart {machine_id, stop_work?}`,
a command of kind `restart`; `tools/go/fleetd/internal/tmuxcmd/restart.go`):

| The session | What fleetd does |
|---|---|
| Ended, whatever ran it | `claude --resume <id>` in a new tmux session, in the folder and config dir its transcript names, with no other option: what it was started with went with its process |
| Running in a terminal, a tmux pane included | as an adopt (§5b): idle, or `stop_work`, then SIGTERM, then resumed with its options. The old tmux session stays, with its shell |
| In the background | refused, `background-session`: an adopt opens it and stops nothing |
| Run through pipes | refused, `no-terminal` |
| Running on another machine | core refuses, `live-elsewhere` |

Two processes must never write one conversation, so fleetd looks for a process of the session again right
before it resumes (`already-running`), and never resumes beside one. A program that ran an ended session,
such as `claude remote-control`, may open it again itself when it starts in the same folder
([Remote Control](https://code.claude.com/docs/en/remote-control)); fleetd cannot stop that, so the page asks
first for such a session. The transcript gone is `no-conversation`, the folder gone `dir-gone`. Settings, person rule
and result are an adopt's; the audit is `fleet.tmux-restart`.

## 5d. Copy: the way into a session a program runs (#11599)

A session that `claude remote-control` or the Agent SDK runs has no terminal, and an adopt or a restart of it
would put two processes on one conversation. "Open a copy" (`POST
/api/v1/fleet/sessions/{session_id}/tmux-copy {machine_id}`, kind `copy`) has fleetd run `claude --resume <id>
--fork-session --session-id <new>` in a new tmux session, in the session's folder. Claude Code reads the
conversation so far and writes one of its own under the new id, which core names (`copy_session_id`), so the page
links to the copy at once. The session itself goes on. Checked with Claude Code 2.1.358 on 2026-12-24: it takes
`--session-id` with `--resume` only beside `--fork-session`. The dialog says that both work in the same folder.
Settings, person rule and the reasons `no-conversation` and `dir-gone` are a restart's; the audit is
`fleet.tmux-copy`, with the new id.

## 5e. The tmux server outlives fleetd

fleetd runs as a systemd user service, and the first `tmux new-session` starts the tmux server. So that a
stop of fleetd does not end that server with every session in it, fleetd starts new sessions through
`systemd-run --user --scope` when it runs as a service (`internal/tmux` `ownScope`), and falls back to
plain `tmux`.

## 5f. Remote Control servers fleetd keeps running (#11754)

A person starts `claude remote-control` by hand in each folder. When its terminal or the machine stops,
nothing starts it again, and after a login change it goes on under the account it registered with. The
owner (2026-12-25): "Fleetd should also maintain its own remote control runs in each folder. Should be able
to specify it", on the Fleet page, and on a login change: "Don't restart it until the sessions are idle, but
we want to make sure those sessions are continued."

- **The list.** A person puts a folder of a machine on its list, with the session mode `same-dir` or
  `worktree` (`--spawn`), under a spawn's rules (§5): the setting `fleet_tmux_spawn`, the person rule and a
  known directory. Taking one off needs no setting. fleetd reads the list with its rescan poll and reports
  a state for each folder. While the setting is off, or the person who set the folder may no longer command
  the machine, the folder is paused: fleetd starts nothing there and leaves what runs.
- **The server.** fleetd starts one server per folder in a tmux session, and starts it again, with a
  backoff, when it stops. It stops only a server that it started. Where a person's own server runs in the
  folder, it starts none (`other-server`).
- **Prompts.** fleetd answers none (folder trust, the first use of Remote Control). The state is
  `waiting-for-person`, and the page says what to do on the machine.
- **A login change.** fleetd leaves the old server until each of its sessions is idle
  (`waiting-for-idle`), stops it, and starts one under the new account. It then opens each of those
  conversations again as a restart does (§5c), with Remote Control on. The history stays, and each gets a
  new claude.ai link. A conversation that a process already has open is left alone.
- **The same account.** Claude Code brings a stopped server's sessions back when the next one starts in the
  folder, for about four hours ([Remote Control](https://code.claude.com/docs/en/remote-control)). So after a
  crash or a change of the mode fleetd opens no conversation itself. A server started with
  `--no-create-session-in-dir` archives them instead, so fleetd does not pass it.

## 5g. After a reboot (#11817)

A reboot ends every session on the machine. The owner (2026-12-25): "after a reboot, [fleetd] should come back
online and restart all of those sessions and the remote controls."

- **What ran.** fleetd keeps the running sessions on disk with the kernel's boot id. When it starts under
  another boot id, those are the sessions to open. One that ended in the last three minutes counts, because a
  shutdown ends the sessions before fleetd. So one that a person ended right before the reboot opens too.
  When fleetd did not run in the 15 minutes before the machine went down, by the journal's last entry of that boot, none opens:
  a person may have ended them since. Where the journal does not say, the start of the new boot counts.
- **How it opens.** In tmux, as a restart does (§5c): `claude --resume` with the options it was started with. A
  background session gets `claude attach <job>`, which starts it from its saved conversation. At most three are
  on their way at a time. Each opens idle: work that the reboot cut off goes on when a person continues it.
- **Remote Control.** The servers of the listed folders start again (§5f), and Claude Code brings their
  sessions back. fleetd does not open those. A session of a server in a folder that is not listed opens with
  `--remote-control` and its server's options, and that server does not start again.
- **What stays closed.** A session that a process runs already, one that a program runs through the Agent SDK,
  one with no conversation, one whose folder is gone, one of a paused folder's server, and one that was
  started, or whose server was, with an option fleetd does not know (such as `--sandbox`) or a file that is
  gone: it would come back with fewer limits.
- **The setting** is `fleet_tmux_spawn`. While it is off, the list is dropped, so that turning it on
  later opens no old session. While core does not answer, the sessions wait, for a day at most.

## 6. Settings (all off by default; Settings → Administration)

| Setting | On means |
|---|---|
| `fleet_remote_control_after_rotation` | fleetd types `/remote-control` into a rotated dir's tmux sessions |
| `fleet_tmux_spawn` | a person may ask a machine for a new tmux session, and, with `fleet_tmux_send`, to adopt (§5b), restart (§5c) or copy (§5d) a session. A person may also list the folders where fleetd keeps a Remote Control server (§5f). fleetd opens the machine's sessions again after a reboot (§5g) |
| `fleet_tmux_send` | a person may send text to a machine's tmux session, and view its pane (§5a) |
| `fleet_tmux_any_person` | any person signed in may spawn, send or view a pane (§5a) on any machine, not only the person whose token registered it |

A machine's owner is the person whose `fleet` token registered it, as for the rescan. A
machine whose token row is gone has no owner, so only
`fleet_tmux_any_person` lets anyone spawn or send there. Only a person changes any of the four
settings: an agent's write is 403 `person_only` (`backend/scadbuddy/api/settings.py`
`FLEET_TMUX`). `fleetd --no-tmux` refuses every spawn and send on that machine (`failed`
`tmux-off`) and types no `/remote-control` after a rotation, whatever core says.

## 7. Trust boundary

Send is remote code execution on the machine by design: the text is typed into a Claude Code
session, which may run tools. The boundary is:

- Only a person signed in themselves (class `person`) asks, never a token, the agent or
  fleet chat, and only while the setting is on and only on a machine they own (or any, with
  `fleet_tmux_any_person`).
- The text travels only core → fleetd, over the machine's own authenticated
  `…/fleet-rotator/` routes (its `fleet` token), never through fleet chat. Only the
  machine that owns the command claims it.
- The text is stored until the claim; once the command has expired, core clears it at the next spawn or send, list, fleetd rescan read (any machine's) or Fleet page read. The same clearing is one activity, `fleet.clear_expired_texts`, which the Temporal Schedule `scadbuddy-fleet-text-expiry-<queue>` runs every 5 minutes on core's fleet worker (#9527, `tools/go/core/internal/fleet/text_expiry.go`). So an expired text stays at most 5 minutes past its expiry, plus one run's time, even with no fleetd poll and no reader. `ai_audit` (`fleet.tmux-send`)
  keeps its length and SHA-256, never the text.
- fleetd types only into a pane whose process is the named session's live process (or its
  parent), found from `/proc` at the time of the send.
- Spawn types no text of the person's: only the quoted path of `claude`, in a directory the
  registry already knows and fleetd finds under `$HOME`.
- An adopt (§5b) or a restart (§5c) types only the quoted path of `claude`, the session's id and the options its own
  process was started with. It signals only the process that the session's file and `/proc` name, with
  the same start time.
- A capture (§5a) reads what the terminal shows, which can hold secrets. Whoever may send to a
  pane may read it, and no one else. The pane's text travels fleetd → core in the result, and
  core → the person in the read that deletes its row. A closed view's answered capture is deleted
  by the person's next read of the pane from another view once `closedViewAfter` has passed, and an
  unread capture at its expiry by the same clearing as an expired send's text. No audit and no log holds it.

## 8. Failure modes

| Case | What happens |
|---|---|
| Session not in tmux | rc result `not-in-tmux`; send or capture refused by core (422 `not-in-tmux`), or `failed` `not-in-tmux` when the pane went away; the Terminal tab says "Not in tmux" |
| Adopt of a session another program runs through pipes | core 422, or `failed` `no-terminal`; the row says that a program runs it, and offers "Open a copy" (§5d) |
| Adopt of a session that is working, not confirmed | `failed` `working`, nothing touched; the next press asks |
| Restart of a session that runs through pipes, in the background or on another machine | core 422 `no-terminal`, 422 `background-session` or 409 `live-elsewhere` |
| Restart of a session with no transcript or no folder on the machine | `failed` `no-conversation` or `dir-gone` |
| fleetd stops during an adopt or a restart | it finishes the resume first |
| tmux fails after the session ended | `failed` `ended-not-opened`; the page gives the `claude --resume` line |
| A fleetd older than adopt or restart | `failed` `unknown-kind`, nothing touched |
| Pane gone, or its process is not the session's | `failed` `pane-gone` |
| `tmux` or `claude` not found | `failed` `no-tmux` or `no-claude` |
| A tmux session of that name exists | `failed` `name-taken` |
| fleetd restarts after a claim | the command reads as `lost`; it is never run again |
| No fleetd poll in 5 minutes | the command reads as `expired`; its text is cleared at core's next spawn or send, list, rescan read by any fleetd, or Fleet page read, and at the latest by the text expiry Schedule's next run, at most 5 minutes later |
| Temporal out of reach, or no `SCADBUDDY_TEMPORAL_ADDRESS` | the Schedule does not run; an expired text is cleared only by those requests. Core logs the missing address at start, or, when Temporal is out of reach, each failed try to make the Schedule |
| Remote Control was still connected after the rotation | `/remote-control` opens its disconnect choice in that session; a person answers it with Send |
| Setting turned off while a command waits | core refuses the claim (409 `tmux-off`), the command fails |
| `fleet_tmux_any_person` turned off, or the machine's owner changed, while another person's command waits | core refuses the claim (403 `tmux-not-allowed`), the command fails |
