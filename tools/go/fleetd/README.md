# fleetd

The fleet's machine service (#7987, part of #7981). It runs on each Linux machine that runs
Claude Code sessions. It finds the sessions, live and ended, keeps ScadBuddy's session
registry up to date (#7985), and uploads every session's transcripts and files to
ScadBuddy's blob store (#8612) when the server's setting turns uploads on (off by default;
see "Uploads are off by default"). Design:
`docs/superpowers/specs/2026-11-26-fleet-session-registry-and-rotator-design.md` §6.3, §6.4
and §6.6.

**What it uploads is stored in plain text.** Transcripts, pasted uploads, pastes,
scratchpads and task outputs hold tool output and may hold secrets; fleetd scrubs nothing.
Anyone who can read ScadBuddy's bucket, or who holds a presigned URL of an object, can read
them (`docs/security/trust-boundaries.md`).

It also reads each live session's transcript for credential events and sends them to core
(#7988). When a config dir's login hits a rate limit, it moves the dir to another working
Claude login of the pool (#7989): a lease when one is free, else a shared use (a lease is
optional). See "Transcript events" and "Login rotation" below.
`--no-rotate` turns the rotation off.

## Build and install

The module is in the Go workspace at the repo root. Build it from there:

```bash
go install ./tools/go/fleetd     # into $(go env GOPATH)/bin; do it again after a pull
fleetd scan                      # a dry run: print what run would send, and send nothing
```

Run it as a systemd **user** service, for the user who runs Claude Code. Make a personal
access token of scope `fleet` in ScadBuddy (Settings › Access & security › Tokens, #8041). Put
it in a file that only you can read:

```bash
install -d -m 0700 ~/.config/fleetd
install -m 0600 /dev/null ~/.config/fleetd/token
$EDITOR ~/.config/fleetd/token    # paste the token
```

Write `~/.config/systemd/user/fleetd.service`:

```ini
[Unit]
Description=ScadBuddy fleet machine service (fleetd)
After=network-online.target

[Service]
ExecStart=%h/go/bin/fleetd run
Environment=FLEETD_TOKEN_FILE=%h/.config/fleetd/token
# Environment=FLEETD_API=https://scadbuddy.example.com/api/v1
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

Then start it, and keep it running when you are not logged in:

```bash
systemctl --user daemon-reload
systemctl --user enable --now fleetd
loginctl enable-linger "$USER"
journalctl --user -u fleetd -f
```

## Commands and flags

```
fleetd run  [--api <url>] [--token-file <file>] [--config-dir <dir>]... [--interval 10s] [--refresh 5m] [--backfill-rate <bytes/s>] [--backfill-commits <n/min>] [--tmp-root <dir>] [--no-upload] [--otel-endpoint <url>] [--no-telemetry] [--update-interval 15m] [--no-update] [--state-dir <dir>] [--no-rotate] [--no-tmux] [--pprof 127.0.0.1:6061]
fleetd scan [--config-dir <dir>]...
fleetd archive [--api <url>] [--token-file <file>] [--wait 2m] <session-id>...
fleetd unarchive [--api <url>] [--token-file <file>] <session-id>...
fleetd version
```

`fleetd --help` prints the usage and exits 0. An unknown command exits 2.

| Flag | Meaning |
|---|---|
| `--api` | ScadBuddy's API root, like `https://host/api/v1`. Default `$FLEETD_API`, else the deployed ScadBuddy. It must be https. Plain http is allowed only to localhost (`localhost`, `127.0.0.1`, `::1`). |
| `--token-file` | A file that holds a personal access token of scope `fleet` (#8041). fleetd sends it as `Authorization: Bearer`. It reads the file again for each request. Default `$FLEETD_TOKEN_FILE`. `run` needs it. Use one token per machine: core records the token that registered a machine first and refuses another token's writes to it while that token lives (403 `machine-token-live` for a token of the same person). To replace a token, revoke the old one (or let it expire) and put a new `fleet` token of the same person in the file, with no restart: core moves the machine to it at fleetd's next machine `PUT`, at most `--refresh` later; until then session writes get 403. A token of another person never takes the machine (403 `machine-of-another-person`), nor does any token while the old token lives. If the old token was deleted, core cannot tell whose the machine was and refuses every token (403 `machine-of-unknown-owner`); a person forgets the machine with core's `DELETE /api/v1/fleet/machines/{machine_id}`, with the setting `fleet_forget_any_machine` on (core's README, "Area `fleet-logins`"), and fleetd registers it again at its next machine `PUT`. A revoked token gets 401; a `read` or `write` token gets 403 `out_of_scope` (core's README, "fleet-rotator"). |
| `--config-dir` | A Claude Code config dir to watch. Give it again for each other dir. Default `$CLAUDE_CONFIG_DIR`, else `~/.claude`. |
| `--interval` | How often `run` scans. Default `10s`. |
| `--refresh` | How often `run` sends every live row again, changed or not, so the registry's `last_seen` stays fresh. A row core refused with 422 waits until it changes. Default `5m`. |
| `--backfill-rate` | Bytes a second for uploading the ended sessions' files. Default 1048576 (1 MiB/s); `0` is no cap. The live sessions' files have no rate cap. |
| `--backfill-commits` | Commits a minute for uploading the ended sessions' files (`…/files/commits`). Default 12; `0` is no cap. The live sessions' commits are never capped. |
| `--tmp-root` | Claude Code's temporary dir, which holds each session's scratchpad and task outputs. Default `/tmp/claude-<uid>`. |
| `--no-upload` | Upload no session files, whatever core's setting says (see "Uploads are off by default"). The scans and the registry rows still run. |
| `--otel-endpoint` | OTLP/HTTP collector base URL for traces, metrics and logs (see "Telemetry"). |
| `--no-telemetry` | Send no traces, metrics or logs. |
| `--update-interval` | How often `run` looks for a new signed release (see "Auto-update"). Default `$FLEETD_UPDATE_INTERVAL`, else `15m`. At least `1m`. |
| `--no-update` | Never replace this binary. |
| `--wait` | `archive` only: how long to wait for `run` to send the sessions' unsent files (see "Archive and unarchive"). Default `2m`; `0` asks once. |
| `--state-dir` | Where the rotator and the uploads keep their files (see "What it writes"). Default `$XDG_STATE_HOME/fleetd`, else `~/.local/state/fleetd`. |
| `--no-rotate` | Turn the rotation off. fleetd then never leases, shares or adopts a login and never writes `.credentials.json` or `.claude.json`. It still sends credential events. A lease or shared use that an earlier run holds is still written back (and a lease renewed), so the pool keeps the live refresh token. |
| `--no-tmux` | Type nothing into tmux: no `/remote-control` after a rotation, no Remote Control server started or stopped in the listed folders (one that runs is still reported), and every spawn, send, adopt, restart, copy and live terminal a person asks for fails with reason `tmux-off` (see "tmux sessions"). |
| `--pprof` | Serve Go's pprof profiles at this address (see "Profiling"). Default `$FLEETD_PPROF`; off when empty. The host must be loopback (`127.0.0.1`, `::1` or `localhost`); `run` refuses any other address and exits. |

## Archive and unarchive

(#11410) `fleetd archive` sets ScadBuddy's archive mark (`archived_at` in core's registry) on
sessions of this machine, and `fleetd unarchive` clears it:

```bash
fleetd scan | jq -r '.sessions[] | select(.live | not) | .session_id'   # the ended sessions
fleetd archive --token-file ~/.config/fleetd/token <session-id> <session-id>
fleetd unarchive --token-file ~/.config/fleetd/token <session-id>
```

Each prints a line per session, goes on after one that core refuses, and exits 1 when any
failed. Core refuses to archive a session that still runs (409 `session-live`), so end it first,
and a session it has no row of on this machine (404 `unknown-session`). Archiving stops nothing
and deletes nothing: the session leaves the Fleet page's list of ended sessions for the archived
one, stays readable, and comes back with `unarchive` or by running again. The commands use the
same token file as `run`, and set the mark with no running service. ScadBuddy also archives a
session by itself a day after it ends (#11820); one you `unarchive` stays out until it runs again.

**Archiving sends the session's unsent files first.** Archived here or on the Fleet page, core asks
`run` for the session's files, and `run` sends them with none of the backfill's limits
(`internal/upload/asked.go`). It reads what core asks for at a pass, between the live sessions'
files and before each write of a backfill, at most every 10 s. A person waits for the answer, so the
pass ends once a newer full scan can give it, and the next one begins with the session's files: they
go before the live sessions' for up to 30 s, and the rest right after those. It
then tells core how many files the session has here and how many are not sent, but only from a full
scan that began after the archive: an older one can list a file as it was before the session's last
lines, and would count it as not sent though core has all of it. A file it never sends (too large, too deep, or with
a name core does not keep) counts as not sent, and `run` logs which file and why; a symlink is not
followed and not counted. Files outside the places in "What it uploads", such as the repository's
own, are not sent and not counted.

`archive` waits up to `--wait` for that and prints `sent <session-id>: …`. When files are still on
this machine only, or `run` gives no answer (it is stopped, older, or runs with `--no-upload`), it
says so on stderr and exits 1; the session is archived all the same, and `run` goes on trying. With
core's upload setting off it says that and exits 0.

**It does not archive the session on claude.ai or in the Claude app.** A machine has no supported
way to do that: Claude Code 2.1.356's `claude --help`, `claude remote-control --help` and the
[Remote Control docs](https://code.claude.com/docs/en/remote-control) name none (read 2026-12-22),
and [anthropics/claude-code#113026](https://github.com/anthropics/claude-code/issues/113026) asks
for one. fleetd does not call claude.ai's undocumented endpoints with a login's token. The ids
differ too: these commands take Claude Code's local session id, a UUID, not the `session_…` id of
a claude.ai address.

## What `run` does

1. At start, it reads the machine's facts and registers the machine:
   `PUT /api/v1/internal/crud/fleet-rotator/machines/{machine_id}` with `hostname`, `os`,
   `os_user`, `service_version` and `address`, the address it reaches ScadBuddy from, for the
   machine's remote desktop (#11900). It is read again for each `PUT`, and left out for a core that
   does not know the field.
2. It scans every `--interval`. It also scans 250 ms after a change in any
   `<config dir>/sessions` (inotify). A dir that does not exist yet is watched when it
   appears.
3. For each live session it sends
   `PUT …/machines/{machine_id}/sessions/{session_id}`, but only when the row changed since
   it was last sent. Every `--refresh` it sends the machine and every live row again, except a
   row core refused with 422, which waits until it changes.
4. Once a minute a scan also reads every session under `<config dir>/projects` (#8612; about
   a second for some thousands of sessions on a WSL2 machine, measured 2026-11-28; the scans
   between read the live sessions, and once more each one that ended since the scan before). A session whose process has ended is sent as
   `live: false`, with the cwd, version and branch of its transcript's first line that names
   a cwd, once, and again only when it changes. fleetd starts with no memory of what core has, so
   the sessions that had ended before its first scan, thousands on some machines, are all sent
   again after each restart. They wait for everything else: at most 20 of them go after each scan,
   the last written first, once the uploads have the scan, and a change ends their turn after 2 s.
   Their files do not wait for that: `sessions-known.json` (see "What it writes") says which sessions core
   took a row of in an earlier run, and only the others' files wait for their row (#11565).
   A session that ends later is news and does not wait behind them. Such a row has no git facts (worktree root, HEAD, remote): core keeps the ones a
   live row sent before, so a session first seen ended never has them. A row core refuses waits `--refresh` before it is tried again; one refused with 422 waits until it changes. A transcript's
   `{"type":"continued-in","continuedInSessionId":…}` entry, in its last 64 KiB, is sent as
   `continued_in_session_id`.
5. Beside the scans, when uploads are on (see "Uploads are off by default"), it uploads each
   session's files (see "What it uploads"). At its start it
   reads where each upload stands from core (`GET …/machines/{machine_id}/files`), so a
   restart resumes from core's offsets. A file that was all in core when the last run saved
   `uploads-done.json` (see "What it writes"), whose size, mtime and inode have not changed
   since, and whose generation, offset and SHA-256 in core are still what that run saved, is
   not read again. What fleetd keeps of a file or a session that a scan no longer lists is
   dropped. A transcript goes up in chunks of at most 8 MiB that
   end on a line: only the bytes past core's offset. A live session's last line that has no
   newline yet waits; an ended session's goes up once the file has not changed for 10
   minutes, or at once when it is archived or refreshed ("Archive and unarchive"). A transcript that is shorter than core's bytes, or whose bytes under core's last
   chunk changed, starts a new generation at offset 0. A whole file goes up when its SHA-256
   is not core's. Each upload is `POST …/sessions/{session_id}/files/uploads`, a `PUT` of the
   bytes to the presigned URL it answers (which carries no token), and `…/files/commits`;
   each is tried again on a transient failure, and core takes each chunk once, so a resend
   is safe. The files of an archived or refreshed session go first, once a scan can answer for it
   ("Archive and unarchive"), then the live sessions' transcripts, then their other files for at most a minute
   a pass (those core holds first, as most need only a read to be known as sent; the rest go at the next pass:
   a clone in a scratchpad can be a hundred thousand files, #11541),
   then those an ended session changed in the last 10 minutes, so a session
   too short to be seen live does not wait for the backfill, all with no rate or commit limit; the other ended ones follow at `--backfill-rate`,
   for at most two minutes a pass from when the pass reaches them, checked before each chunk. Among
   the files of one of these steps the sessions take turns, a file each and a session's own transcript first, so
   one with very many files holds no other back. A newer scan that comes meanwhile has its
   files that go first sent at once, between the backfill's writes and during its waits, and the
   two minutes go on after them; a long transcript goes on from core's offset at the next pass. The rate
   is charged only for bytes that are PUT, after core began the upload, and the ended ones'
   commits are capped at `--backfill-commits`, a live commit counted too. The backfill gives way to core (#9108): after
   an answer of core's that took 500 ms or more, the next backfill write waits as long as that
   answer took (a file that needs no write does not wait); after a 5xx or a 429 (from core or the blob store) it waits 5 s, twice as
   long for each such answer in a row up to 5 minutes, or the answer's `Retry-After` when that
   is longer (up to 10 minutes), and that write is not tried again in place. A wait that
   ends past the pass's backfill time ends the backfill for that pass. A live file's
   writes never wait for this; a live write that core answers with a 5xx or a 429 is tried
   again after its `Retry-After`, up to 30 s, when that is longer than the usual 1 s, 2 s,
   4 s. A session's files wait until core took its row, in this run (step 3 or 4) or in an
   earlier one (`sessions-known.json`), unless core already holds a file of the session, so the first backfill sends no upload that core would answer 404
   `unknown-session`. A session core still has no row of (404 `unknown-session`) is left for
   a minute. Core refuses a file for good with a 4xx that is not a 429, a 409 `file-busy`, a
   401 or a 403 about the credential. A 403 refuses for good only when it names the owner of
   the session or the machine (`session-of-another-person`, `machine-of-another-person`,
   `machine-of-unknown-owner`). A 401, and any other 403 (no reason,
   `out_of_scope`, or `machine-of-another-proof` until core moves the machine to a new token),
   is about the credential: fleetd tries the file again at the next pass. Every other file
   of the pass sends the same credential, so such an answer ends the pass, for a live file
   or an ended one, and the next pass waits, as after a failed pass.
   A 409 `file-busy` (core got no row lock or commit slot in time) is transient, as a 5xx and
   a 429 are: fleetd tries it again at once and at the next pass. A failed upload of an ended
   session's file is logged and tried at a next pass, or after 10 minutes when core refused
   it for good. A live file core refused for good is logged once and not read again until its
   size, mtime or inode changes, or until its session ends: then it waits the 10 minutes of an
   ended file. Only a live file's failure that core did not refuse for good
   (or a refusal of the credential, or a failure of the whole pass) makes the next pass
   wait, from 5 s up to 5 minutes.

Core's answers:

- **404 with no problem `reason`** (or a plain not-found text): the route is not there. An
  older core pod answers so during a rollout. fleetd stops that scan, logs it once, and
  tries again at the next scan.
- **404 `unknown-machine`**: fleetd registers the machine again, then sends the row again.
  If core refuses that registration, fleetd stops the scan as for a failed machine send. The
  row is not taken as refused, so the next scan registers the machine and sends it.
- **422 on a session's row**: core refuses the row as it is. fleetd logs it once and does
  not send that row again until the row changes (or the session goes and comes back).
- **Any other failure**: fleetd logs it and sends the row again at the next scan.

`fleetd scan` prints the same machine and rows, ended ones included, as JSON and exits. It
sends nothing, uploads nothing and needs no token.

## Uploads are off by default

fleetd uploads no file unless core's setting `fleet_session_files_upload` (Settings ›
System › Administration, "Upload fleet session files") is on. It reads the setting at start:
`GET /api/v1/internal/crud/fleet-rotator/settings`, which answers
`{"session_files_upload": bool, "capture_logins": bool}` (core's README, "A session's files").
A transient failure (no answer, a 5xx, a 429) is tried again, up to 5 times, from 1 s to 8 s
apart. fleetd reads it in the background, beside the registry and the rotator, so a core that
does not answer never holds them up. The uploads start when the read ends, and fleetd logs one
line that says which:

- `true`: uploads are on.
- `false`, a 404 (a core that does not serve the setting), a refusal, or a failure that lasts:
  uploads are off. fleetd reads the setting again every minute, so uploads start by themselves once
  core answers or a person turns the setting on (#11763). It logs a reason again only when it changes.
- `--no-upload`: uploads are off. Core is still asked, for `capture_logins` (Login rotation,
  "Capture").

With uploads off, fleetd still finds every session, live and ended, and sends the registry
rows, and, unless `--no-upload` is given, queues the files on its disk ("The queue"). Core also refuses each upload while the setting is off (409
`uploads-off`). When it answers that during a run, fleetd stops uploading at once, and goes on when
the setting reads as on again.

## The queue

fleetd sends each file that core does not hold without being asked. `uploads-queue.db` in
`--state-dir`, a SQLite database in WAL mode, holds what waits: each such file that a scan listed, by session
and path (a paste by its path alone), with when it was first queued (`internal/upload/queue.go`, `store.go`, #11763, #11769). fleetd writes a
row when it changes, and during a pass at most once a second (`flushEvery`). It fills the queue with no answer from core, so it
is there while core is down and while the setting is off. Before core's states are read, a file whose
size, mtime and inode are those `uploads-done.json` keeps counts as sent.

A file leaves the queue when core holds it, when core's retention swept its session, or when a full
scan no longer lists it and the queue has no copy of it. In the last case fleetd logs how many files were
gone before they were sent. A file core refuses stays queued.

A session's scratchpad and task files can be deleted before core takes them. So while core cannot take
uploads (reading its setting fails, a pass fails, or core is overloaded), and its setting was on when fleetd last
read it, also in an earlier run, the queue also keeps a copy of
the files under `--tmp-root` that wait (`internal/upload/copy.go`, #11769):

- A copy is at most 1 MiB, and all copies together at most 256 MiB. The live sessions' files go first, then
  the newest. When a file no longer fits, fleetd logs it once. Measured on one machine on 2026-12-25 (`.git` and
  `node_modules` left out): 99.7 % of the files under the tmp root were at most 1 MiB, and those of them
  that changed in 24 hours were 256 MB together.
- It copies only what a scan listed, opened as an upload opens it, so it follows no symlink. It copies no
  transcript, and no file from outside `--tmp-root`.
- A file that changes is copied again at the next scan. After a failed pass fleetd looks for a newer scan
  every 30 seconds while it waits.
- When the file is gone, the copy is sent in its place, in the same order and within the same limits. fleetd drops
  the copy once core holds the file or refuses it for good, or its session is swept.
- While core's setting is off fleetd makes no copy, and drops the ones it has: their bytes are overwritten, and
  the database's WAL is emptied. A copy dropped while the setting is on can stay in the WAL until SQLite writes over it. Until fleetd has read once that the setting is on, it makes none.
- A file that became a symlink after it was copied goes from its copy. What the link names is never read.

A file that is made and deleted between two scans, or while core still answers, has no copy.

A damaged database never stops fleetd: it is removed with a warning, and the next scan fills a
new one. Its copies are lost. When the database cannot be opened at all, the queue
is in memory only for that run. fleetd reads an `uploads-queue.json` that an earlier fleetd wrote once,
and removes it.

After a restart the files that an earlier run left in the queue go before core's states of all files
are read, which takes minutes on a machine with tens of thousands of files. fleetd reads the states of
those sessions only, at most 50 of them, the live ones first. The rest goes in the order of
"What `run` does", step 5. A refresh or an archive that a person asked for is a row in core, so a restart
does not lose it either.

Core keeps everything of one session under one prefix, `fleet/sessions/<session>/`, and
builds every key itself; fleetd sends only the paths below.

## What it uploads

Paths are relative to the session, as core keeps them (core's README, "A session's files"):

| Path | From |
|---|---|
| `transcript.jsonl` | `<config dir>/projects/<slug>/<session>.jsonl` |
| `subagents/agent-<id>.jsonl` | `<config dir>/projects/<slug>/<session>/subagents/agent-<id>.jsonl` (not the `.meta.json` beside it) |
| `uploads/…` | `<config dir>/uploads/<session>/`, with each file's media type by its extension |
| `paste-cache/<hash>.txt` | `<config dir>/paste-cache/<hash>.txt` when `<config dir>/history.jsonl` names it for the session (an entry's `sessionId` and the `contentHash` of each value in its `pastedContents`); a transcript names no paste, so a paste no history entry names is not uploaded. A paste several sessions used goes up once: under the one of them core already holds it under, else under the first of them the history names that fleetd has a row of |
| `scratchpad/…`, `tasks/…` | `<tmp root>/<project slug>/<session>/scratchpad/` and `tasks/`, for each project the session ran in. Files of one path in two of those projects each go under `scratchpad/<project slug>/…` or `tasks/<project slug>/…` |
| `images/…` | the pictures a person pasted: `images/` in those dirs (and by the project likewise), and `<config dir>/image-cache/<session>/` of an older Claude Code |
| `tool-results/…` | `<config dir>/projects/<slug>/<session>/tool-results/`: tool outputs too large for the transcript, which only points to them |
| `mcp-tasks/…` | `<config dir>/projects/<slug>/<session>/mcp-tasks/` |
| `remote-control/…` | `<config dir>/projects/<slug>/<session>/remote-control/`, and the log a `claude remote-control` server may keep of the session, `<config dir>/child-logs/bridge-transcript-cse_….jsonl`, by the `session_id` its lines name. Both once the session ended: they are sent whole at each change |
| `set-aside/…` | `<config dir>/projects/<slug>/<session>.orphaned-….jsonl` and `<session>.jsonl.superseded-…`, earlier transcripts that Claude Code set aside |
| `plans/<name>.md`, `plans/<name>-agent-….md` | `<config dir>/plans/`, by the last `slug` read from the transcript's entries |
| `task-lists/<list>/…` | `<config dir>/tasks/<session>/` and `tasks/session-<its first 8 characters>/`. A list with a name of its own is no session's, and is not uploaded |
| `memory/…` | `<config dir>/projects/<slug>/memory/`, the project's auto memory. It goes with the project's session whose transcript changed last, so each session keeps the memory as it was when another one took over |

The rows from `images/…` on are in `internal/discover/beside.go` (#11880). A core that does not know them refuses them with 422, so
it is deployed first.

It never uploads `<config dir>/file-history/`, or a dir named `node_modules` in a walked dir, at
any depth: installed packages are not the session's own files. In `scratchpad/` and `tasks/` it also leaves out
what can be had again (#11595, `internal/discover/checkout.go`), and counts none of it as unsent:

- a dir named `site-packages` or `__pycache__`;
- a dir with a valid `CACHEDIR.TAG`, which cargo, uv, pytest and other tools write in their caches and build
  output, and a dir named `target` with cargo's `.rustc_info.json`. The tag is not looked at in `scratchpad/`
  and `tasks/` themselves;
- a dir with a `zig` binary and `lib/std/std.zig`: an unpacked Zig release, which has thousands of files;
- outside a git checkout, a dir that `go mod vendor` or `go work vendor` wrote: its `modules.txt` names modules, and
  the first package it names is a dir there. A file a session changed in such a dir is left out too;
- in a git checkout or worktree, a file whose content is the content its path has in a commit that is on a remote
  (a remote-tracking ref) on another machine. A file that is changed, staged, new, ignored, or committed and
  not pushed is uploaded, and so is `.git`. fleetd reads that again when the checkout's `HEAD` or index changes, and
  after an hour, so a file can stay listed for up to an hour after a push. A copy of a repo without its `.git` is
  uploaded but for the dirs above, because nothing says what the session changed in it.

What was uploaded before stays in core. fleetd and `git` read the checkout's git dir for this (`HEAD`, `index`, refs and
objects), which for a worktree is the one its `.git` file names, outside the walked dir. Apart from that, in the walked dirs it follows no symlink and
reads nothing outside the dir, at most 8 levels deep. A walked dir (`uploads/<session>`,
`scratchpad`, `tasks`, `tool-results` and the others) and each dir above it under `<config dir>/uploads/` or the tmp root
(`uploads/` itself, `<project slug>`, `<session>`) must be a dir and not a symlink, or it
is not walked. It reads the tmp root only when the tmp root is a dir (not a symlink) owned
by fleetd's user and of mode `0700`, as Claude Code makes it. Otherwise it logs that once and
uploads no scratchpad or task file, because another local user could have made
`/tmp/claude-<uid>` first. At upload it opens each walked file again from that root, one
dir at a time with `O_NOFOLLOW`, and reads it only when it is a regular file, so a file or
dir that became a symlink after the scan is not read. It skips a file larger than 32 MiB
(core's limit, a paste too) and a name with a character core does not keep, and logs each
once. An empty file is not uploaded.

A person can refresh one session on ScadBuddy's session page. Core then lists it with the archived
sessions' pushes ("Archive and unarchive"): fleetd reads core's states of its files again
(`GET …/machines/{machine_id}/files?session_id=`, not every session's, which can take minutes), compares
each file with them, and sends what core lacks as for an archived one, with no
backfill limit. A session with very many files takes several passes: in each, its files have 30 seconds of their own and
then share the live files' minute, so the ended sessions still get their turn (#11651), and core hears the new count. Once only
files are left that are not sent as they are (too large, refused or swept), the session's files wait as any other ended session's do. A session core's retention swept is sent again by a refresh or an archive after that.

Core deletes old uploads only while a limit is set (core's README, "Retention (#9617)"). fleetd reads core's
`GET …/machines/{machine_id}/swept-sessions` at a pass, at most every 30 minutes
(`internal/upload/swept.go`), and uploads no file of a session on that list while the session
has ended. A failed read keeps the last list. A 404 (a core without the route) is an empty list.
A swept session that runs again is uploaded again, and so is one that leaves the list, which is empty
while no limit is set.

After a pass fleetd tells core how many files of each session are not in core
(`PUT …/machines/{machine_id}/unsent-files`, #11588, `internal/upload/unsent.go`), and how many of those it does not
send as they are (too large, refused or swept), for the badge on the session's row. It sends only the
sessions whose count changed, at most every 15 s, and nothing but the time when none did for 5 minutes. At
its start it reads the counts core holds, so a restart sends only what differs. It counts from a scan that lists the ended
sessions' files. A core without the route (404) is asked again now and then.

## What it reads

- **The machine id:** `/etc/machine-id`. fleetd sends only `sha256(<machine id> ":" <OS user>)`,
  in hex. It never sends or logs the raw id.
- **The machine's facts:** the hostname, `/etc/os-release`'s `PRETTY_NAME`, the OS user and
  fleetd's version.
- **Sessions:** `<config dir>/sessions/<pid>.json` (`pid`, `sessionId`, `cwd`, `procStart`,
  `version`, `kind`, `entrypoint`, `name`, `status`). It ignores the other fields, such as
  `messagingSocketPath`.
- **Liveness:** `/proc/<pid>/stat`. A session is live only when its process exists and the
  process's start time (field 22) equals the file's `procStart`. So a reused pid is not taken
  for the session.
- **The transcript path:** only file names. The path is
  `<config dir>/projects/<slug>/<sessionId>.jsonl`. The slug is the cwd with each character
  that is not an ASCII letter or digit changed to `-` (Claude Code 2.1.332's code, read
  2026-11-26; it agrees with each name under this machine's `~/.claude/projects`). Claude
  Code cuts a slug longer than 200 characters and adds `-` and a hash. fleetd finds that
  directory by its first 200 characters. It sends the path only when the file exists.
- **Git facts:** it runs `git -C <cwd> rev-parse` and `git -C <cwd> config --get-regexp`,
  each with a 5 s timeout. It sends the worktree root, HEAD, the branch (none when detached)
  and the URL of `origin` (else the first remote).
- **The account:** `<config dir>/.credentials.json`. For the registry, fleetd decodes only
  `claudeAiOauth.accountUuid`.
- **Transcripts:** the new lines of each live session's transcript, from its end, for
  credential events (#7988; it keeps only what `claudecreds.ParseEntry` keeps, see
  "Transcript events"); the first 256 KiB and last 64 KiB of every transcript under
  `projects/`, for an ended session's row and `continued_in_session_id` (#8612); and, when
  uploads are on, each session's files in full (see "What it uploads").
- **Pastes (#8612):** `<config dir>/history.jsonl`, only each entry's `sessionId` and the
  `contentHash` of each value in its `pastedContents` (an object).
- **The login (#7989):** in a config dir where fleetd holds a lease or a shared use, the whole
  `claudeAiOauth`, into memory only, to write it back to the pool (see "Login rotation"). To
  adopt a dir's login, fleetd sends only the SHA-256 of its refresh token, never the token.
  With capture on (#9063), a dir's login that is not in the pool is read the same way and sent
  once to core's capture route. Its name is the profile endpoint's `display_name` or `email`
  when fleetd learned the login's account there (next item). Otherwise its name is the dir's
  `.claude.json` `oauthAccount` `displayName` or `emailAddress`, only when that file names the
  login's own account (see "Login rotation", "Capture").
- **The account of a login that names none (#9293):** when a login fleetd sends to core has no
  `claudeAiOauth.accountUuid`, fleetd sends its access token to Anthropic's OAuth profile
  endpoint and reads the account's `uuid`, `email` and `display_name` and the organization's
  `uuid` from the answer (see "Login rotation", "A login that names no account").

## What it never reads or sends

- It reads a transcript's contents only to upload them, to read credential events, and
  for an ended session's row (its first 256 KiB and last 64 KiB). It never logs them.
- It sends no transcript line but in an upload. An event carries only a credential event's
  fields.
- It never logs a token or a login, and never writes one to its own files. A login leaves
  the machine only in a write-back to core's lease route, or in a capture to core's capture
  route while core's setting `fleet_capture_logins` is on (#9063), over https. Apart from a
  capture, it never sends a token from a config dir where it holds no lease or shared use.
  A login's access token goes to one other place: Anthropic's OAuth profile endpoint
  (`rotator.ProfileURL`, https, no redirect followed), and only for a login that names no
  account, just before that login goes to core (#9293).
- It never sends the raw machine id.
- It never sends a secret in a git remote. A URL remote loses its user info, query and
  fragment (`https://user:token@host/r.git` becomes `https://host/r.git`). Only http(s),
  ssh and git URLs are sent. The scp-like form `user@host:path` keeps its user name (such
  as `git@`), which core requires and which holds no password. A remote in another form,
  or with a password in the scp-like form, is not sent.
- A value that core would refuse (a control character, too long) is left out of the row,
  so one odd field does not lose the whole row. `testdata/registry-vectors.json` holds
  values core takes and values it refuses; core's registry tests and fleetd's discover tests
  both read it, so the two sets of limits cannot drift apart.

## Transcript events

Design §6.4 (#7988). The rotator runs in its own goroutine beside the scan, so a rotation
that waits on Claude Code's locks never holds up the registry. It takes each scan's rows.

- For each live session with a transcript, it follows the file with `claudecreds.Tail`,
  by inode and offset, from the file's end. So only lines written while fleetd runs count.
- `rate_limit`: the reset is `apiErrorParams.rate_limit_info.resetsAt`, else
  `quotaLimits.resetsAt` (`reset_source` `epoch`), else the text (`text`), else 1 minute
  from now, the agent's `DEFAULT_COOLDOWN_MS` (`default`). Core takes an `until` from now
  to 7 days on, so fleetd holds it inside that.
- The permanent categories (`billing_error`, `authentication_failed`, …, as `claudecreds`
  maps them): kind `permanent`. A permanent failure does not start a rotation.
- `server_error` and the other transient kinds are dropped.
- Each event goes to `POST …/fleet-rotator/events` with `machine_id`, `entry_uuid`,
  `session_id`, `credential_id`, the row's health `epoch`, `kind`, `reason` (the category,
  the `apiError` and the text, at most 500 bytes of text), `config_dir`, and for a rate limit
  `until` and `reset_source`.
- `config_dir` is the dir whose transcript has the entry: the same string fleetd sends to
  `POST /leases`. Core applies the lease's rules or the shared use's rules by what that dir
  holds (#8611). Without it, core applies the shared rules to a machine with any shared use of
  the row. A held `authentication_failed` that a state file kept from before this field has
  no `config_dir`, and fleetd sends it without one. A core that does not take the field yet
  answers 422 with `loc` `["body", "config_dir"]`; fleetd then sends the event again without
  it, once.
- The credential is the lease or shared use whose login was in the dir when the entry was
  written. An entry from the first 10 s after a rotation is the login before's (a request in
  flight during the rename). A dir where fleetd holds neither sends no events: core takes
  events only for a login the machine leases or uses.
- `authentication_failed` of the dir's current login is held first. fleetd asks core again for
  the dir's login (`POST /leases {machine_id, config_dir, holding_only: true}`, which answers
  the row's current login and takes nothing new), because another machine's refresh may have
  rotated the refresh token. When that is a login the dir did not have, fleetd installs it and
  sends no failure. Otherwise it sends the failure. When core answers 409 `holds-nothing` (it no
  longer holds the dir's use), fleetd installs nothing, treats the use as ended and sends the
  failure. A core before #8751 refuses `holding_only` with a 422 that names it; fleetd then asks
  without it, and when that core answers another row, fleetd releases that answer and does the
  same. When core answers the dir's own
  row withheld (`withheld: true`, `login: null`: the row or its account is disabled or cooling
  down, so core reveals nothing, #8611), fleetd installs nothing, keeps the dir's login and sends the failure
  at once. When core cannot be reached, the failure waits up to 10 minutes, then goes out.
- A shared use's permanent failure carries `holds_sha256`, the SHA-256 of the refresh token in
  the dir. Core disables the row only when that is the stored login's (else 409 `stale-copy`,
  which fleetd logs and drops).
- A transient failure (no answer, a 5xx, 408, 429, a missing route) is sent again with
  backoff, from 10 s up to 10 minutes, for up to a day. Core keeps one event per
  `entry_uuid`, so a resend is safe. A refusal (a 409 `not-leased`, a 422) is logged and
  dropped.

## Login rotation

Design §6.6 (#7989). fleetd calls core's lease routes (#7984; core's README, "Area
`fleet-logins`").

**Leases are optional.** The owner decided on 2026-11-28: "login is shared across machines. we
try to lease, but we fall back to a working one. a lease should be optional". Core leases a free
login. When none is free, the dir shares a working one with no lease (`mode: "shared"`). fleetd
treats both alike, except that a shared use is never renewed (core keeps it while the machine's
registry `PUT` is under 15 minutes old) and its write-back follows the rules below.

**Which dirs.**

- A dir with no login (no `.credentials.json`, or no `claudeAiOauth` in it) gets a lease or a
  shared use: `POST /leases {machine_id, config_dir}`. fleetd writes the login under Claude
  Code's locks. It checks again under the locks that no `/login` wrote one meanwhile.
- A dir with a login is adopted when that login is the pool's: `POST /leases {machine_id,
  config_dir, holds_sha256}`, the SHA-256 of the dir's refresh token. Core answers the row as a
  lease (when it is free) or a shared use, with no login, and fleetd does not touch the file.
  An adopted lease's login is written back at the next step. A shared use's is written back
  after the next refresh. An adoption core marks `withheld: true` (the row is cooling down, or a
  held one is disabled, #8751) is kept the same way, but fleetd treats it as a rate limit until
  its `recovers_at`: it rotates the dir to a usable login at the next attempt, and once
  `recovers_at` passes the dir keeps its own. A login that a person chose while it cooled down is the
  exception ("A person's choice and lock", below).
- A dir whose login is not the pool's (409 `not-held`) is captured when core's setting
  `fleet_capture_logins` read on at start or at the last rescan (below). Otherwise, or when the capture fails, it is
  left as it is. fleetd logs that once and asks again every 10 minutes, so a login added to the
  pool later is adopted.

**Capture** (#9063). With `capture_logins` true at start or at the last rescan, a dir whose login core answers 409
`not-held` sends that login to `POST …/machines/{machine_id}/logins {config_dir, login, name,
email, account_uuid, organization_uuid}` and then adopts it by its hash as above. Core keeps one
row per machine, account and organization, never per email: one account can sign in to a Team
seat and to a personal Max plan, and each sign-in is a login of its own. Core stores it as a fleet login
bound to this machine: no other machine leases, shares or adopts it (core's README, "Area
`fleet-logins`"). Capture is off until the settings read ends, so the rotator never waits for
it. When a rescan reads the settings before the start read ends, fleetd keeps the rescan's
answer and does not use the start read's (#9372). A transient failure (no answer, a 5xx, 408 or 429) is sent again at the next due adoption.
So is a 401 or 403, which refuses fleetd's own token, not the login; fleetd logs it as the
token's refusal, a warning once per dir and then a debug line at each repeat. A 403 `machine-bound` is the one 403 about the login (it is bound to another
machine), and it is final. Once core answers anything else but `capture-cap`, that login is not sent again until fleetd restarts, a person asks for a rescan, or core answered another login of the dir. A `/login` to another account or organization in the same dir is a new login, and fleetd sends it, and so is a later `/login` back. When core answers `outcome: "kept"`
(this machine's row of the account holds a newer login than the dir's), fleetd logs that once,
adopts nothing and leaves the dir as it is until it restarts or a person asks for a rescan. Core's final refusal of the login
does the same, logged once as what it is: 422 `expires-too-late` (its `expiresAt` is more than
24 hours on), 409 `login-disabled` (a person disabled this machine's row of the account), or
another 4xx, such as a 400 for an `email` core refuses. The login is the dir's `.credentials.json` `claudeAiOauth`, read into memory
as the rotator reads it, and never logged. `account_uuid` is the login's own `accountUuid`, and
`organization_uuid` its own `organizationUuid` (left out when it names none). A
login with none gets its access token's account first (below), and then the profile endpoint's
`display_name`, else its `email`, names the person. Otherwise the dir's `.claude.json`
`oauthAccount` `displayName`, else its `emailAddress`, names the person, and `email` is that
`emailAddress`; both only when that `oauthAccount` is of the login's account. Else the person
is "Claude login". The name is the person, then " (<subscriptionType>)" when the login names
one, then " on <hostname>", at most 60 characters (the person's part is cut first). So a
person's Team and Max logins read apart: "Ann (team) on devbox" and "Ann (max) on devbox".
fleetd writes neither file. Core's 409 `capture-off` (the setting went off
since the start) or a 404 (a core with no such route) stops captures until fleetd restarts or a
person asks for a rescan, logged once. Its 409 `capture-cap` (the pool holds as many captured
logins as it takes) is logged once, and fleetd sends the login again at each due adoption, so it
takes a place that comes free.
Off, or with no setting read, fleetd does as before. To start captures after the setting is
turned on, ask the machine for a rescan (below), or restart fleetd.

**Rescan** (#9297). A person asks one machine to look at its logins again with "Check logins"
on the Fleet page (core's `POST /api/v1/fleet/machines/{machine_id}/rescan`; core's README,
"Area `fleet-logins`"). fleetd reads the machine's request every `--interval` (`GET
…/machines/{machine_id}/rescan`, a read that writes nothing). For a pending request it:

1. Reads core's settings again (`GET …/settings`) and takes `capture_logins` from that read.
   A failed read leaves the request pending, and fleetd tries it again at the next interval.
2. Forgets, for each config dir, what the run learned about its login: that its login was
   sent to the capture route, that core refused fleetd's token on it, core's `capture-off`
   for the run, the wait after a 409 `not-held` or a no-lease answer (only for
   a dir that holds nothing), and the logs it writes once a run. A dir that holds a lease or
   a shared use writes its login back at the next step, so a `/login` to another account is
   seen at once (409 `another-account`). It keeps every lease, shared use, pending release and
   rotation as they are, and so keeps the locks and leases as above.
3. Steps the rotator at once: a dir with no holding asks core to adopt its login, and captures
   it while `capture_logins` is on.
4. Tells core it ran the request (`POST …/machines/{machine_id}/rescan {seq}`). Core takes
   each `seq` once. When that call fails, fleetd sends it again at the next interval and does
   not run the rescan again.

A request made while one is pending joins it. A core with no such route answers 404, which
fleetd logs once and asks again at each interval.

**A person's choice and lock** (#11537, #11538, `internal/rotator/choice.go`). The rescan read also
answers `login: {locked, lock_to, seq, chosen}`, what a person set for the machine on the Fleet page (core's
README, "A person chooses and locks a machine's login").

- `chosen` is a login fleetd moves every config dir to, by the rotation's own path: the old login is
  written back inside Claude Code's locks, the rotation is recorded with the reason `chosen by a
  person`, and sessions that stopped on the old login's limit are told to continue. A dir with no
  login gets the chosen one. A dir whose own login is not in the pool, and cannot be adopted or
  captured now, is left as it is (`not-in-pool`), since the move would replace that login's only
  copy. A dir that fails for a passing reason is tried again at each interval for
  `choiceRetryFor`, then reported `failed`. With `--no-rotate` every dir is `no-rotate`. The login may
  be at its usage limit (#11623). A dir then stays on it, also when a restart adopts it `withheld`, until a
  session meets that limit: an unlocked machine rotates from there, and a locked one waits. Once that
  cooldown is over (an adoption is not `withheld`, or the `recovers_at` of the last one has passed), a
  later one that a restart meets rotates the dir as any other.
- `locked` is core's to keep: `POST /leases` gives a locked machine's rotation no login, and fleetd
  waits until core's `recovers_at`. Events, renewals and write-backs go on. When a read says the
  machine is unlocked, fleetd forgets the wait, and a dir at its limit rotates at once. So it does
  when `lock_to`, the logins a locked machine still rotates among (#11548), becomes another set: core
  picks from them, and fleetd only asks again.

**A login that names no account** (#9293). An older Claude Code writes a login with no
`claudeAiOauth.accountUuid` or `organizationUuid` (measured 2026-12-01: a machine whose
sessions ran Claude Code 2.1.283 to 2.1.330 had neither; 2.1.333 writes both). Core takes a
capture, and a write-back to a row of an account, only with the account in the login. So before
fleetd sends such a login (a capture, or a write-back, also the one inside a rotation's locks),
it asks Anthropic's OAuth profile endpoint which account the login's own access token is of:
`GET https://api.anthropic.com/api/oauth/profile` with `Authorization: Bearer <accessToken>`,
the call Claude Code itself makes (read with `strings` from the Claude Code 2.1.333 binary on
2026-12-01). It adds that `account.uuid` as `accountUuid`, and `organization.uuid` as
`organizationUuid` when the login has none, to the login it sends. It never takes the account
from `.claude.json` `oauthAccount`, which can name another account than the token's. A login
whose `organizationUuid` is not the token's organization is not sent. The answer is kept for
each access token, so fleetd asks once per token. A transient failure (no answer, a 5xx, 408 or
429) is asked again after `rotator.ProfileRetry`, and is logged each time fleetd needs the
account and does not have it. Any other answer (a 401 for an expired
token, or an answer with no account uuid) is not asked again for that token, and is logged
once: Claude Code's next refresh brings a new token, which fleetd asks about. Until fleetd
knows the account, it sends no capture and no write-back of that login: a write-back is tried
again at the next step, and a rotation keeps the old login. A rotation asks before it takes a
lease (with `profileTimeout`), so a rotation that cannot write the live login back takes no
lease. Inside the locks the kept answer is used; only a token that Claude Code refreshed in
between is asked again, bounded by `lockedProfileTimeout`, which with the write-back's own 10 s
stays under the 15 s stale time of `.storage-write.lock`. The dir's `.credentials.json` is not
changed.

**On a rate limit** of the dir's current login (spec §6.6, in the order of #8016):

1. Send the event. Then `POST /leases` with `replacing: {credential_id, lease_epoch}` (a
   shared use: `replacing: {credential_id}`). Core answers a free login as a lease, else a
   working one as a shared use, so a dir is never left with no login while one works.
2. Take Claude Code's locks (`.oauth_refresh.lock`, `<realpath(dir)>.lock`,
   `.storage-write.lock`), with `claudecreds.Rotate`.
3. Inside them, read the live login back and write it to the old row
   (`PUT /leases/{old}`, 10 s timeout). A 409 `older-login` or `leased-elsewhere` there is no
   failure: the row keeps a newer login, or its lessee's. If it fails otherwise, the file and
   the old lease stay as they are, and fleetd releases the new lease (`DELETE /leases/{new}`).
4. Still inside, write the new login to `.credentials.json` (0600 temp file, rename).
5. Release the locks. Only then release the old lease.
6. Set `oauthAccount` in `.claude.json`, best effort, at most 3 tries
   (`claudecreds.UpdateOAuthAccount`): `accountUuid`, `organizationUuid` and
   `emailAddress`. For `~/.claude` that file is `~/.claude.json`; for another dir it is
   `<dir>/.claude.json`, as Claude Code 2.1.332 reads it (`join(CLAUDE_CONFIG_DIR || home,
   ".claude.json")`, read 2026-11-28 with `strings` on its binary). Then approve Claude
   Code's account moves to the new login (`claudecreds.ApproveAccountMoves`, #10960):
   without them, a live session of another account sends nothing and waits at Claude
   Code's account dialog. fleetd approves the move from every account and organization in
   the file's `knownAccounts`, in any organization. A login with no organization uuid gets
   no approval.
7. Record the rotation: `POST /rotations`. Then tell the sessions that stopped on the limit
   to continue (below). Core refuses a `rotated_at` too far after its own clock with 422
   `rotated-at-in-future` (core's README). fleetd does not send that rotation again: it logs
   that the machine's clock is probably ahead of core's, and the rotation is not recorded
   and not checked.

**Continue and the check (#7990, design §6.7).** The sessions that stopped on the limit are
the ones whose transcript had a rate limit of the dir's current login since the last
rotation, each by its registry row's session id (the id core keeps host rows by, and the one
fleetd reads answers by), even when the transcript's entries carry another id. At the next step after the rotation is recorded, fleetd names them in it
(`PUT /rotations/{id}`, each `pending`), then asks core to tell them
(`POST /rotations/{id}/continue {machine_id}`). Core posts its own fixed text from the
virtual sender `rotator` ("The Claude login on <machine> moved to <credential name>. Continue
the task you were doing."); fleetd sends no text. A session with no fleet agent is marked
`unreachable` by core. fleetd then reads each told session's transcript for answers too
(`claudecreds` `Tail.Answers`): the first answer after the message is `passed`, a new rate
limit is `failed` (its event cools the login and asks for the next rotation, as any rate
limit does, and that rotation tells the session again), and no answer in 10 minutes is
`no-answer`. Each result is written with `PUT /rotations/{id}`, with `verified_at` at the
first pass. A call core refuses ends the check; one that may succeed is tried at the next
step. When core refuses the continue (such as 409 `rotation-too-old`), fleetd writes each
named session that is still `pending` as `unreachable` before the check ends. When an earlier
continue failed after core may have got it (a 5xx, 408 or 429, or no reply), core may have told
sessions, so fleetd writes no result and leaves each session as core holds it. A continue that
failed before it was sent (such as a token file that does not read), or that core answered
`unknown-machine`, told no session and does not count. While a continue is tried again (its reply may have been lost after core told the
session), fleetd still reads the named sessions' answers and holds them, and counts each one
after core's told time once the continue answers. Each rotation's check runs out its own window: a later rotation of the dir starts a check
of its own and ends none. The checks live in memory: a restart ends it, and the rotation keeps the results core
last stored; once the rotation is over, core's read shows a session still `pending` as
`no-answer` when it was told and as `unreachable` when it was not (core's README, the
`GET /rotations` read). Core keeps a told session's stored result when a PUT names it
`unreachable`. A dir whose login is not the pool's, or `--no-rotate`, never rotates, so it is
never told anything.

**Limits.** At most one lease attempt a minute per config dir. When core answers no lease,
fleetd changes nothing and waits until `recovers_at` (10 minutes when core names none). When it
asked for a new login (a dir with no login, or a rotation) and core answers `withheld: true`,
that holding is one the dir already had from an answer fleetd never got: a withheld answer takes
nothing new (#8751). fleetd releases it, changes nothing else, and asks again a minute later,
when core picks a usable row. It stops wanting a
rotation once the limit's reset has passed: the dir's own login is usable again.

**While it holds a lease or shared use**, fleetd writes the login back after each change of
`.credentials.json` that it did not cause (a refresh by Claude Code), and once at start. It
renews a lease every hour (`POST /leases/{credential}/renew`; core ends a lease after 24 hours
with neither). A shared use's write-back is `{machine_id, config_dir, previous_sha256, login}`:
`previous_sha256` is the SHA-256 of the refresh token core stores, as fleetd last knew it (the
state file keeps it as `stored_sha256`, never the token). Core takes it only when that is the
stored login, the new login is of the same account and organization, ends later, and ends
within 24 hours. Before any write-back fleetd checks the dir's login against the account and
organization it holds (the state file's `account_uuid` and `organization_uuid`, as core
answered them): a login of another account or organization, or one that names no organization
for a row that names one, is never sent. fleetd releases the lease or use as for 409
`another-account` below, and the next step adopts that login, or, with captures on, captures it as its own row.

**Core's answers.**

- **404 with no `reason`**: core has no rotator routes yet (#8611 not deployed). fleetd logs
  "rotator routes not on this server yet" once, keeps the registry going, and tries again at
  each scan.
- **409 `lease-stale`** (on a renew, write-back, release or a rotation's lease): the lease or
  shared use has ended. fleetd stops using it and never sends that call again, but keeps its
  `stored_sha256` (as `lost_stored_sha256`). At the next step it adopts the row again, and the
  file is kept. A use can lapse (core unreachable, or fleetd stopped, for over 15 minutes) while
  Claude Code refreshes the dir's login. Then core's stored refresh token is dead, and core's
  adoption matches only the stored token's hash. So fleetd first adopts with `holds_sha256` set
  to the stored hash it kept, then writes the dir's newer login back: a shared use names that
  hash as `previous_sha256`, a lease its `lease_epoch`. Only when core answers 409 `not-held` to
  that too does fleetd adopt by the file's own hash. A restart does the same with the
  `stored_sha256` of the use in its state file. fleetd installs a login only in a dir with none.
- **409 `older-login`** on a shared write-back: another machine refreshed the login. fleetd asks
  core for the stored login and installs it, only while the dir still holds the login fleetd
  read. With `--no-rotate` fleetd installs nothing: it logs this once and keeps the dir's login.
- **409 `leased-elsewhere`** on a shared write-back: a machine leases the row now, and only its
  write-backs count. fleetd logs it once and keeps the dir's login.
- **409 `another-account`** or **422 `account-changed`** on a write-back: a person logged the dir
  in to another account or organization (such as a Team seat to a Max plan of one account).
  fleetd releases its lease or use and leaves the login as it is.
- **Any other failure**: logged, and tried again at the next scan.

## tmux sessions

(#9413, spec `docs/superpowers/specs/2026-12-01-fleet-tmux-sessions-design.md`.) Each session row
fleetd sends names its tmux pane (`tmux_pane`, such as `%4`) when the session's process has
`TMUX` and `TMUX_PANE` in `/proc/<pid>/environ` (for a background session, in its `claude attach`
client's); the socket path is never sent. A session that a program runs through pipes (`entrypoint`
`sdk-cli` or `sdk-py`: a `claude remote-control` server, the Agent SDK) names no pane, though its
environment has that program's: the pane shows the program, not the session (#11596). A core that does
not know the field yet answers 422 naming `tmux_pane` ("Extra inputs are not permitted"); fleetd
then sends the row again without it, and sends every row without it until it next sends the
machine (at the refresh, or when core asks it to register again), when it tries the field again
(`internal/report` `putSession`). So core and fleetd roll out in either order, and no row is held
back.

**Remote Control after a rotation.** While core's setting `fleet_remote_control_after_rotation`
is on (read at start and at each rescan; a rescan's value wins), fleetd types `/remote-control`
and Enter into each live session of the rotated config dir after it rotates the login, and records
each session's result on the rotation (`PUT …/rotations/{id}/remote-control`): `sent`,
`not-in-tmux` (the session runs outside tmux, or its pane is not its process's) or `failed`.
Claude Code 2.1.333 names the command `remote-control` with the alias `rc` (measured
2026-12-01 with `strings` on the binary); fleetd types the full name. A result whose call fails is
sent again with the next record; nothing is typed again.

**Commands.** A person starts a session or types into one from the Fleet page while core's
settings `fleet_tmux_spawn` and `fleet_tmux_send` allow it (core's README, "tmux commands").
core's rescan read (`GET …/machines/{machine_id}/rescan`, every `--interval`) also answers how
many commands wait. Only when that count is above zero, and the first scan after its start has
ended, does fleetd list them
(`GET …/machines/{machine_id}/commands`, with no text), and for each it:

1. Claims it (`POST …/commands/{id}/claim`). The claim answers a send's text or a spawn's prompt once; core then
   clears it. A command that another run claimed, or that waited too long, is skipped.
2. Runs it. A send finds the session's live row on this machine, checks with `tmux list-panes`
   that the pane holds the session's process or one of its parents, and types the text
   (`load-buffer` from stdin, `paste-buffer -d -p`, then `send-keys Enter`). A spawn checks that
   the folder is a directory under the user's home after links are resolved, finds `claude`
   (`PATH`, then `~/.local/bin/claude`, then `~/.claude/local/claude`), and runs
   `tmux new-session -d -s <name> -c <dir>` with `CLAUDE_CONFIG_DIR` set when the first
   `--config-dir` is not `~/.claude`, then pastes the `claude` command line into the new
   pane's shell and presses Enter. The line has `--session-id <id>` when core named the new session
   (`copy_session_id`). A spawn with a prompt loads it into a tmux buffer of its own
   from stdin and pastes `claude -- "$(tmux show-buffer -b <buffer> && tmux delete-buffer -b <buffer>)"`
   (`internal/tmux` `NewSession`), so Claude Code starts with the prompt as its first message,
   and neither the pasted line, the shell's history nor its line editor gets any of the prompt.
   The line needs a shell that expands `"$(…)"`: measured with bash and `zsh -f` under tmux 3.4
   (2026-12-19); fish before 3.4 does not expand it ([fish 3.4.0 release notes](https://fishshell.com/docs/current/relnotes.html)). The shell drops the prompt's trailing new lines.
   The prompt is still an argument of the `claude` process: another user of the machine can read
   it with `ps`. A fleetd older than #10869 ignores a spawn's prompt and starts Claude Code with
   none. A capture (#9904, the session page's read-only Terminal view)
   finds the pane as a send does and reads it with `tmux capture-pane -p -e -t <pane>`; it
   types nothing. An adopt brings a live session fleet did not start into a new tmux session
   (`internal/tmuxcmd/adopt.go`, the spec's §5b): a background session through `claude attach`, which
   stops nothing; one in a terminal by SIGTERM, then `claude --resume <id>` with the options it was
   started with (`flags.go`), and only while it is idle unless the person confirmed. It checks
   everything it can before it ends the process, and never opens the session while the old process
   lives. A session with no terminal of its own (`claude remote-control`, the Agent SDK) is refused.
   A restart (`internal/tmuxcmd/restart.go`, the spec's §5c, #11598) opens a session's conversation again:
   one that ended with `claude --resume <id>` in its folder, found by the last scan's ended sessions, and one
   that runs in a terminal as an adopt does. It never resumes a session that a process runs.
   A copy (§5d, #11599) runs `claude --resume <id> --fork-session --session-id <new>` there, which writes a
   conversation of its own, so whoever runs the session keeps it.
3. Reports `done` or `failed` with a reason code (`POST …/commands/{id}/result`): `not-in-tmux`,
   `pane-gone`, `no-tmux`, `name-taken`, `tmux-failed`, `session-not-live`, `outside-home`,
   `no-claude` or `tmux-off`; for a restart also `no-conversation`, `already-running` or `background-session`; for a copy `no-conversation`, `dir-gone` or `not-seen-in-tmux`; for an adopt or a restart also `already-in-tmux`, `no-terminal`, `working`,
   `launch-flags`, `dir-gone`, `end-refused`, `not-ended`, `ended-not-opened` or `not-seen-in-tmux`. A capture's `done` carries the pane's text; a text over
   `CaptureTextMax` (`internal/tmuxcmd`, the bound core takes) keeps only its last whole lines. A report that fails is
   sent again at the next poll, except a capture's, which is dropped so the pane's text is not
   kept; a command is never run twice. fleetd never logs a send's text, a spawn's prompt or a capture's text.

When fleetd runs as a systemd service, it starts new tmux sessions through `systemd-run --user
--scope`, so that a tmux server it starts does not stop with the service, and falls back to plain
`tmux` (`internal/tmux` `ownScope`).

The rescan watch reads the count, so fleetd runs no command when the rotator's state does not
read (it logs "the rotator is off", and then that tmux commands, Remote Control servers and opening sessions after a reboot are off for that reason). `--no-rotate` does not stop them; `--no-tmux` does.

**Remote Control servers.** (#11804, spec §5f, `internal/remotecontrol`.) core's rescan read also carries the
folders a person listed for this machine (`remote_folders`). fleetd keeps one `claude remote-control --spawn
<mode>` running in each, in the tmux session `fleet-rc-<first 8 of the folder's id>`, and reports how each stands (`PUT
…/machines/{machine_id}/remote-folders`). At each read it moves each folder on by at most one step:

- **Starts** a server where none runs, and again after it ended, 30 s after the first start and then twice as
  long each time, up to 5 minutes. Claude Code then brings the sessions back itself, for about four hours
  ([Remote Control](https://code.claude.com/docs/en/remote-control#resume-sessions-after-stopping-the-server)).
  A folder where a `claude remote-control` runs that fleetd did not start gets none (`other-server`), and fleetd
  does not stop that server (`TestAFolderTakenOffTheListLosesOnlyFleetdsServer`).
- **Reads its screen** for `connected`, or for a prompt, which it does not answer (`TestAPromptIsReportedAndNotAnswered`): `waiting-for-person` with
  `folder-trust`, `first-use`, or `look-at-terminal` when a minute shows neither. Answer it with
  `tmux attach -t <name>`. The report to core holds the state and the code, not the screen's text.
- **After a login change** (the config dir's account or organization; a login that does not name its account
  shows none) it waits until each session of the server is idle (`waiting-for-idle`), stops the server
  with SIGINT, Ctrl+C's signal, starts one under the new account, and then opens each of the old one's conversations with
  `claude --resume <id> --remote-control` in a tmux session of its own. The new account's server cannot bring them
  back. Each gets a new claude.ai link. One that a process runs is left to it. One that could not be opened is
  logged, and the state's reason is `sessions-not-reopened`.
- **A new mode** stops and starts the server the same way, and Claude Code brings the sessions back.
- **Off the list**, a folder loses the server that fleetd started once its sessions are idle.

`remote-control.json` in `--state-dir` holds which servers are fleetd's and which conversations wait to be
opened, so a restart of fleetd changes nothing. While it does not read, fleetd starts and stops none. All
servers use the first `--config-dir`.

**After a reboot.** (#11817, spec §5g, `internal/afterboot`.) Each scan writes the running sessions to
`sessions-running.json` in `--state-dir`, with the kernel's boot id, their folder and the options to give them
again. When fleetd starts under another boot id, it opens those sessions in tmux, a few on their way at
a time (`atOnce`), once core says that `fleet_tmux_spawn` is on (`reopen_sessions` in the rescan read) and sends the
machine's `remote_folders`: `claude --resume
<id>` with those options, `claude attach <job>` for a background session, and `--remote-control` for a session
of a Remote Control server in a folder that is not listed. The sessions of a listed folder are left to its server.
A session that ended right before the reboot (`endedWithin`) counts as running. When fleetd's last scan was long before the
machine went down (`seenWithin`, against the last entry of that boot in the journal, or else the start of this boot),
none opens, and one that waited for a day (`waitsFor`) does not either. The journal names each session that was opened,
each one that fleetd gave up on, with why, and each one that ran and ended within `openWithin`, which fleetd does not
open again: a person may have ended it. Until the journal says when the machine went down, nothing opens. One that runs already, has no conversation, or is left to its folder's
server is dropped without a line. fleetd must have run before the reboot, and must start at
boot: enable the unit and lingering ("Build and install").

**Live terminals.** (#11247, spec `docs/superpowers/specs/2026-12-21-fleet-live-terminal-design.md`
§7.) While core's setting `fleet_tmux_terminal` allows it, a person can type into a session's
tmux window from the session page (core's README). fleetd holds one WebSocket to core for this,
the control socket (`GET …/machines/{machine_id}/terminal-control`, with the token), from its
first scan on, and dials it again after it ends: 1 s later, doubling up to 1 minute while each
dial fails or its socket ends within a minute, and 1 s again after a socket that stayed open
a minute or more (`internal/terminal` `Run`). It carries JSON frames only: core's `open` (a terminal id, the
session, a one-time secret and the size) and `close`. For each `open`, fleetd:

1. Finds the session's pane as a send does. It refuses a terminal id that is not a lower-case
   UUID, and drops a second `open` of a terminal it holds.
2. Makes the viewer session `fleet-view-<first 12 hex of the terminal id>` on the pane's tmux
   server: it links in the session's window and holds no other (`internal/terminal`
   `MakeViewer`). Its keys are in two key tables of its own, named after the work session's
   prefix (`bindKeys`): the prefix works for panes, layouts, zoom, copy mode and paste, and the
   mouse scrolls, selects and copies. The keys that would switch windows or sessions, or open
   tmux's prompt or menus, only say that they do not work there. The work session's options and
   the person's key tables do not change, and fleetd does not zoom the pane.
3. Runs `tmux attach-session` on the viewer in a PTY of the browser's size, with
   `TERM=xterm-256color` and, from tmux 3.2 on (`takesFeatures` asks `tmux -V` at each attach),
   `-T hyperlinks`, so that tmux passes a program's links (OSC 8) on; an older tmux attaches without
   them. It sets `destroy-unattached on` on the viewer once it is attached (`AttachArgs`), so the
   viewer ends with its client.
4. Dials the terminal's stream (`GET …/machines/{machine_id}/terminals/{terminal_id}`, with the
   token and the secret in `X-ScadBuddy-Terminal-Secret`). Binary frames are the PTY's bytes,
   both ways. A `resize` frame resizes the PTY. A `history` frame asks for the pane's last lines
   (at most `historyLinesMax`); fleetd answers `history` with `tmux capture-pane -p -e -J`,
   never copy mode, keeping only the last whole lines that fit in `streamMessageMax`.

A terminal that does not open is a stream that fleetd closes at once with status 4000 and the
reason: `not-in-tmux` (no live row of the session, or its pane is not its process's),
`pane-gone`, `no-tmux`, `tmux-failed` or, with `--no-tmux`, `tmux-off`. Core's `close`, the
stream's end, a refused stream dial and fleetd's stop each end the terminal: fleetd kills the
attach client and the viewer session, also when the `close` came while it made the viewer. When
the session's window closes, the attach client exits, and fleetd closes the stream with 4000
`pane-gone`. At start, after the first scan and unless `--no-tmux` is given, fleetd kills every `fleet-view-*` session on each
tmux server a live session runs on, which a crash can leave behind. Log lines carry the
terminal id and the reason; they hold no terminal bytes, history text or secret. A history
whose capture fails is answered with an empty text, so the page does not wait for it.

**Recorded shells.** (#11495, spec `docs/superpowers/specs/2026-12-23-fleet-machine-shell-design.md`.)
While core's setting `fleet_tmux_shell` allows it, a person can open a shell, or run one command, on
this machine from the Fleet page. It runs as the user fleetd runs as. An `open` that has `shell`
names the shell's id where a session's is. When the tmux session `fleet-shell-<first 12 hex of the
id>` is not on the default server and `shell.start` is true, fleetd makes it, in the home directory
or `shell.dir` (which must be under it, else `outside-home`), and then shows it as any live
terminal, whose keys start no other pane (`MakeShellViewer`): the shell's own pane is the one that
is recorded and that a stop ends. A shell whose session is gone is `shell-ended`.

The pane's program is `fleetd shell --api … --token-file … <id>` (`internal/shell`), a process of
its own that a stop, restart or update of `fleetd run` does not touch:

1. It takes the shell from core once, with the command and whether input is recorded. The command
   is in no process list but its own shell's.
2. It runs the login shell (`$SHELL`, else `/bin/sh`), or the command with `$SHELL -l -c`, in a PTY,
   without fleetd's `FLEETD_*` variables, and passes the bytes both ways.
3. It records the output, the resizes, the exit status and, only when asked, what is typed, as
   asciicast v3, and sends what is new to core about every second. Nothing goes to the disk. While
   core is away, up to 16 MiB waits in memory; past that, output is left out of the recording (the
   shell itself never waits), and a marker says how much. The end is tried for 2 minutes.
4. It ends the process when a person asks core to stop the shell, tmux closes the pane, or core
   refuses the recording for good (such as for a shell deleted while the machine slept), since
   nobody could read or stop it from then on: SIGHUP and SIGTERM to its process group, then SIGKILL after 5 seconds.

`--no-tmux` refuses shells. No log line holds a command, output or input.

## What it writes

In `--state-dir` (mode 0700), per config dir, named by the first 16 hex of the SHA-256 of
the dir's path. No file holds a token or a login.

- `<key>.json` (0600): the dir's lease (`credential_id`, `lease_epoch`, the row's `epoch`,
  when its login went in, its `account_uuid` and `organization_uuid`, `stored_sha256`). After a lease or use ended, the
  `stored_sha256` it had (`lost_stored_sha256`), until the dir holds a row again. The
  authentication failures that wait for the pool's login to be fetched again (`auth_held`,
  `auth_since`), so a restart does not drop them. During a rotation it also holds the successor
  and the SHA-256 of its login. At start, the file's login says whether a stopped rotation
  got to its rename: then the old lease is released, else the new one.
- `<key>.pending.json` (0600): the leases whose release failed. fleetd releases them at
  start and at each scan, before it asks for another lease for that dir, and removes the
  file once they are released (or core answers that they are gone).

In each config dir where fleetd holds a lease (never with `--no-rotate`):
`.credentials.json`'s `claudeAiOauth` (the other keys keep their bytes), Claude Code's
three lock directories while it writes, and `oauthAccount` and `approvedAccountMoves` in
`.claude.json`.

`sessions-running.json` (0600) in `--state-dir`: the sessions to open again after a reboot ("After a reboot"). It
holds ids, folders and options, and no text of a conversation.

`uploads-queue.db`, with SQLite's `-wal` and `-shm` beside it (0600), in `--state-dir`: the files that core
does not hold yet, and copies of small tmp files from when core could not take them ("The queue"). Without
it, the next scan fills it again, and only the times and the copies are lost. `--no-upload` makes none.

When uploads are on, `uploads-done.json` (0600) in `--state-dir`: each file that was all in
core, by session and path, with its size, mtime and inode then, and core's generation,
offset and SHA-256 of it (see "What `run` does", step 5). fleetd writes it at most once a
minute while it changes, and when the uploads stop. It holds no file's bytes.

`sessions-known.json` (0600) in `--state-dir`: the machine's id and the ids of its sessions that core took a
registry row of. fleetd writes it at most once a minute while it changes, and at its end. Without it, a restart holds a session's
files back until its row went out again.

To turn rotation off, add `--no-rotate` to the unit's `ExecStart`.

## Auto-update

fleetd updates itself from signed GitHub releases (#8588, refs #7993).

**The releases.** `.github/workflows/fleetd-release.yml` runs on each push to main that
changes fleetd or a module it builds from, and on a dispatch of main. It cross-compiles
fleetd for linux/amd64 and linux/arm64, stamped with the full commit sha (`fleetd version`
prints it). It publishes the release `fleetd-<sha7>` with `fleetd-linux-amd64`,
`fleetd-linux-arm64`, `SHA256SUMS` and `SHA256SUMS.sig`. The release is never the repo's
"latest". Its tag is a lightweight tag at the commit. `SHA256SUMS`'s first line is
`commit <full sha>`. Then comes one `sha256sum` line per binary.

The workflow has two jobs. `build` holds no secret and only reads the repo. It builds,
writes `SHA256SUMS` and uploads both as an artifact. `release` runs in the environment
`fleetd-release`. It checks the artifact's sha256 against the one `build` output. It checks
the commit line and the binaries' sums. Then it signs and publishes. Only this job may
write releases.

**The key.** `SHA256SUMS.sig` is an ed25519 signature of `SHA256SUMS`: the raw 64 bytes, in
base64. The private key is `FLEETD_RELEASE_SIGNING_KEY` (PEM, PKCS#8). It is a secret of the
environment `fleetd-release`, not of the repo. That environment's deployment branch policy
allows only `main`, so a workflow on another branch cannot read the key. The job also
checks `github.ref` itself. The signature covers the commit line, so a signature for one
commit cannot vouch for the release of another commit. The public key is compiled into fleetd (`internal/update`, `publicKey`):
`XLVoFjOOmaMxLpAg41zfmZ661BVZkwb3MSOMTGXP0h0=`. The workflow fails, and publishes nothing,
when the secret is empty or its public half is not that key. To change the key, change both
in one PR. A fleetd with the old key refuses releases signed by the new one, so install the
new build by hand on each machine.

**What `run` does.** At start and every `--update-interval`:

1. It lists the repo's releases and takes the newest `fleetd-` release by `created_at`.
2. It does nothing when that release is the running commit. Else it resolves the release's
   tag with GitHub's git refs API. The tag must be a lightweight tag of the release's
   target commit (`target_commitish`, which the tag name also names). Then it asks GitHub's
   compare API whether that commit is ahead of the running one. A release that is behind,
   or on another line, is never taken.
3. It downloads `SHA256SUMS` and `SHA256SUMS.sig` and verifies the signature. The signed
   first line must be `commit <that commit>`. It refuses a manifest signed for another
   commit, or one with no commit line.
4. It downloads `fleetd-<GOOS>-<GOARCH>` and checks its sha256 against the signed list.
   Downloads go only to `github.com`, `objects.githubusercontent.com` and
   `release-assets.githubusercontent.com`, over https, redirects included.
5. It writes the binary next to the running one, with mode 0755, and runs `<new> version`
   (10 s). It must print the release's commit.
6. It renames the running binary to `<name>.old` and the new one to `<name>`.
7. It stops its loops and telemetry, and re-execs the new binary with the same arguments and
   environment. The pid stays the same, so systemd keeps the service.

A failure at any step keeps the running binary. fleetd logs it once per release and reason,
and tries again at the next check. A network error or a 5xx is retried twice, with backoff.
A GitHub rate limit (`Retry-After`, or `X-RateLimit-Remaining: 0`) stops all checks until it
resets. The calls are unauthenticated and carry no trace headers.

A dev build (`go install`, so `fleetd version` prints `dev…`) never updates. To get updates,
install a release binary:

```bash
tag=$(gh release list -R eh-homelab/ScadBuddy --json tagName,createdAt \
  -q '[.[] | select(.tagName | startswith("fleetd-"))] | sort_by(.createdAt) | last | .tagName')
gh release download "$tag" -R eh-homelab/ScadBuddy -p "fleetd-linux-$(dpkg --print-architecture)" -p 'SHA256SUMS*'
head -n1 SHA256SUMS   # commit <the full sha of $tag>
grep -v '^commit ' SHA256SUMS | sha256sum --ignore-missing -c -
install -m 0755 "fleetd-linux-$(dpkg --print-architecture)" ~/.local/bin/fleetd
```

Then point the unit's `ExecStart` at `%h/.local/bin/fleetd run`. The directory must be
writable by the service's user. Else each check logs why and fleetd keeps running.

**Roll back.** The binary before the last update is `<name>.old`:

```bash
systemctl --user stop fleetd
mv ~/.local/bin/fleetd.old ~/.local/bin/fleetd
# Add --no-update to ExecStart, or the next check takes the newest release again.
systemctl --user daemon-reload && systemctl --user start fleetd
```

## Profiling

`--pprof <addr>` (or `FLEETD_PPROF`) serves `net/http/pprof` under `/debug/pprof/` at a
loopback address, on a mux of its own. It is off by default. fleetd logs the bound address
at start (`fleetd: pprof listening`). The server stops with `run`'s loops, also before a
re-exec into a new release, so the new binary binds the same port.

To turn it on, add the flag to the unit's `ExecStart`, then restart the service:

```ini
ExecStart=%h/.local/bin/fleetd run --pprof 127.0.0.1:6061
```

Then read the profiles on the same machine:

```bash
go tool pprof http://127.0.0.1:6061/debug/pprof/heap                # live heap
go tool pprof -sample_index=alloc_space http://127.0.0.1:6061/debug/pprof/heap   # all allocations
go tool pprof 'http://127.0.0.1:6061/debug/pprof/profile?seconds=30'  # 30 s of CPU
curl -s 'http://127.0.0.1:6061/debug/pprof/goroutine?debug=1' | head
```

The profiles show the process's memory and stacks, so they never listen on another
interface. To read them from another machine, use an SSH tunnel
(`ssh -L 6061:127.0.0.1:6061 <machine>`).

## Telemetry

Telemetry is on by default, as for bambuddy-fs. fleetd sends OpenTelemetry traces, metrics
and logs, with this machine's host name as `service.instance.id`, to eh-homelab's collector
(`https://otlp.internal.nullreference.io`). Pass `--no-telemetry` (or set
`OTEL_SDK_DISABLED=true`) to send nothing. The endpoint rules and the `OTEL_*` variables are
those of the shared `tools/go/telemetry` module; bambuddy-fs's README describes them. The
resource is `service.name=fleetd`.

- **Spans:** `fleetd.scan` (INTERNAL) for each scan, with `fleetd.sessions`,
  `fleetd.sessions.ended`, `fleetd.sent` and `fleetd.failed` (counts), and `fleetd.backlog`
  (INTERNAL) for each turn of the rows that a restart sends again, with the last two. Each request to core has a CLIENT span with the method, the
  status code and the API's host, never the URL's path.
- **Metrics:** `fleetd.sessions` (a gauge, the live sessions at the last scan),
  `fleetd.sessions.ended` (a gauge, the ended sessions at the last scan, #8612) and
  `fleetd.registry.writes` (by `result`, `ok` or `failed`), and the Go runtime's and the
  process's metrics. With uploads on, by `kind` (`live` or `ended`): `fleetd.uploads.files` and
  `fleetd.uploads.sessions` (gauges at the end of each upload pass, by `state`: `sent`; `waiting`,
  not known to be all in core; `refused`, by core for good; `swept`, deleted by core's retention),
  `fleetd.uploads.writes` (by `result`, `ok` or `failed`; one for each transcript chunk or file),
  `fleetd.uploads.bytes` (what core took) and `fleetd.uploads.last_success` (a gauge, the Unix time
  of the last upload core took). `deploy/grafana/scadbuddy-fleet.json` charts them.
- **Logs:** a text line on stderr for each record. The OTLP copy keeps only the attributes
  `session` (an id), `sessions`, `sent`, `failed`, `config_dirs` (counts) and `version`.
  A path, a remote, a token and an error's text stay on stderr.

No span or metric attribute holds a path, a token, a remote or an account id.

## Container image

`build-go-image.yml` publishes `ghcr.io/eh-homelab/scadbuddy-fleetd`, as it does for each Go
CLI. fleetd is meant to run on the machine itself, as a systemd user service (above): in a
container it would need the user's config dirs, the host's `/proc` and `/etc/machine-id`.
Build it from the repo root:

```bash
docker build -f tools/go/fleetd/Dockerfile -t scadbuddy-fleetd:dev .
```
