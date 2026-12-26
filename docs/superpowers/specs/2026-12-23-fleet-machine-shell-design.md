# Fleet machine shell: open a shell on a machine from the browser, and record it

Date: 2026-12-23. Issue: #11495. Builds on `2026-12-21-fleet-live-terminal-design.md` (the
control socket, the streams, the relay) and `2026-12-01-fleet-tmux-sessions-design.md` (the
person rule, the known directories).

## 1. The request

The owner (2026-12-23): "Add functionality to machine to spawn a shell in the terminal.
basically we can run a process in tmux and record it like we can a session. ascinima is fine. it
would be cool if we could have ascinima stream instead of writing to disk." Then: "have an option
to record input as well for debug purposes." Then: "allow for a snippet library for frequently
used ones. be sure to raise events for crud and emit metrics etc." On picking a snippet:
"default to run right away, but allow optional config value".

"Machine" is a fleet machine, one that runs fleetd. "Ones" are commands for the shell.

## 2. What changes on purpose

The live terminal's design says that no keystroke and no output is stored. That holds for the
terminals of Claude Code sessions. A shell is recorded, and says so where it shows.

## 3. The flow

1. A person opens a shell: `POST /api/v1/fleet/machines/{machine_id}/shells {dir?, command?,
   record_input?}`. Core checks the setting, the person and the directory, and writes a row of
   `fleet_shells`. Nothing runs yet.
2. The page opens the shell's terminal: `WS /api/v1/fleet/shells/{shell_id}/terminal`. It is a
   live terminal like a session's (§5 to §8 of its design), whose `open` on the control socket
   has `shell: {start, dir}` and the shell's id as `session_id`. The start needs no polling and
   no queued command: a machine with no control socket says so at once.
3. fleetd starts the tmux session `fleet-shell-<first 12 hex of the id>` when `start` is true and
   the session is not there, with `fleetd shell … <id>` as the pane's program, and attaches the
   viewer. The session is on the default tmux server, so a person at the machine can use it too.
4. `fleetd shell` takes the shell from core once (`POST …/shells/{id}/start`), which answers the
   command and whether input is recorded. So a command never goes through the control socket, a
   tmux command line or a process list. It runs the login shell, or the command in it, in a PTY,
   passes the bytes both ways, and records them.
5. It sends the recording as it grows (§4). Each answer says whether a person stopped the shell.

A shell that did not start within 10 minutes of its open can no longer start.

## 4. The recording

[asciicast v3](https://docs.asciinema.org/manual/asciicast/v3/), so the `asciinema` program plays
a downloaded one: a header line, then a line per event with the seconds since the one before.
`o` is output, `i` is input (only with `record_input`), `r` a resize, `m` a marker, `x` the exit
status.

**Why fleetd writes it.** asciinema would be one more program to install and update on each
machine. `tmux pipe-pane` cannot see input. A recorder inside `fleetd run` would lose output each
time fleetd replaces itself with a release: `fleetd shell` is a process of its own, and the
binary's replacement does not touch it.

**Streamed.** `POST …/shells/{id}/recording {offset, text, missing, end?}` carries whole lines, at
most 256 KiB, about once a second while there is output and every 15 s when there is none.

- A send names its offset. Core stores it when it holds exactly that many bytes, answers it as
  stored when it holds the same bytes already (a lost answer), and refuses anything else (409
  `shell-offset`). The recorder keeps a part unchanged until it is acknowledged.
- While core is away the shell goes on and up to 16 MiB waits in memory. Past that, output is left
  out of the recording, never held back from the person. Once core is back, a marker says how much
  is missing and the pane's screen as it is then follows, so playback is right again.
- The end is tried for 2 minutes. Nothing is ever written to the machine's disk. If the recorder
  or the machine dies, what waited is lost: core shows the shell as unreachable after 2 minutes
  unheard, and the retention's sweep ends it as `lost` after 24 hours. A recorder that comes back
  later (a laptop that slept) makes it run again.
- When core refuses the recording for good, as for a shell that was deleted meanwhile, the recorder
  ends the shell: nobody could read or stop it from then on.

**Stored** as blobs of kind `fleet_shell` at `fleet/shells/<id>/<offset>-<size>-<sha>.cast`, in plain
text as a session's files are. Sixty small parts are merged into one, and an end merges the rest,
so a long recording is few objects. A read streams the parts in order.

## 5. Who may do what

- `fleet_tmux_shell`, off by default, changed only by a person. The person rule is the other tmux
  settings': the machine's person, or anyone signed in while `fleet_tmux_any_person` is on. **With
  both on, every person signed in gets a shell on every machine.**
- Only a person signed in themselves: the routes do not take `person_routes_also_allow`'s callers.
  Since #11773 a direct MCP client may ask for a shell or a command, and such a person approves each
  ([fleet-shell.md](../../features/fleet-shell.md), "An MCP client's shells and commands").
- Core checks the setting and the person at the open, at the start and every 15 s of an open
  terminal. Turned off, terminals close and nothing opens or starts. A shell that runs goes on,
  is still recorded, and can be stopped: ending it because of a setting would kill the person's
  work.
- The person who opened a shell reads it, and so does the machine's person, since their token
  writes the recording. A grant to read transcripts does not cover shells.
- `fleetd run --no-tmux` refuses shells.
- The shell runs as the user fleetd runs as, in a directory under that user's home, with fleetd's
  own variables removed. That user can already read fleetd's token file; a shell gives them
  nothing more.

## 6. What typed input holds

Output only, by default. `record_input` is chosen at the open and never changes. A password typed
at a prompt that hides it is input all the same, so the choice says that, and the terminal and the
recording both say that input is recorded.

## 7. Retention

The two settings of the session uploads count shells and sessions together, the oldest first. A
shell that runs is never deleted. A person can delete one that does not run. A delete marks the
row, deletes the blobs, then the row, and the sweep finishes one that broke off, also with both
limits off.

## 8. The player

The page's own xterm.js draws the recording. asciinema's player runs WebAssembly, which the
page's content security policy does not allow (`backend/scadbuddy/api/static.py`). A recording is
untrusted text: its output reaches only the terminal emulator, and its marks and what was typed
show as plain text. All of it is hidden from the assistant's view of the page.

## 9. Snippets

A person's own saved commands: a name, a note, the command, and "Run right away", on by default.
With it off, a pick only fills the command in for the person to edit. They are private, since a
saved command can hold a secret. The most used come first.

## 10. Events, audit, metrics

- Events: `fleet.shell` (`opened`, `started`, `ended`, `archived`, `unarchived`, `deleted`) and `fleet.snippet` (`created`,
  `updated`, `deleted`, `used`), with ids, the machine and a snippet's name. Never a command,
  output or input. A read raises none, as nowhere in ScadBuddy: reads are counted in the metrics.
- Audit: each open, stop, archive, delete and read of a recording, and each change of a snippet. A command
  appears as its length and SHA-256.
- Metrics: `scadbuddy.fleet.shells.*` and `scadbuddy.fleet.snippets.*`, on the dashboard
  "ScadBuddy / Fleet". No attribute holds a name or a command.

## 11. The parts

1. Core and fleetd: the setting, the shell, its recording and its retention.
2. The page: "Shell" on a machine, the terminal, the playback; and the snippets.
