# fleetd

The fleet's machine service (#7987, part of #7981). It runs on each Linux machine that runs
Claude Code sessions. It finds the sessions, live and ended, keeps ScadBuddy's session
registry up to date (#7985), and uploads every session's transcripts and files to
ScadBuddy's blob store (#8612). Design:
`docs/superpowers/specs/2026-11-26-fleet-session-registry-and-rotator-design.md` §6.3, §6.4
and §6.6.

**What it uploads is stored in plain text.** Transcripts, pasted uploads, pastes,
scratchpads and task outputs hold tool output and may hold secrets; fleetd scrubs nothing.
Anyone who can read ScadBuddy's bucket, or who holds a presigned URL of an object, can read
them (`docs/security/trust-boundaries.md`). Transcript events (#7988) and login rotation
(#7989) come later.

## Build and install

The module is in the Go workspace at the repo root. Build it from there:

```bash
go install ./tools/go/fleetd     # into $(go env GOPATH)/bin; do it again after a pull
fleetd scan                      # a dry run: print what run would send, and send nothing
```

Run it as a systemd **user** service, for the user who runs Claude Code. Make a personal
access token of scope `fleet` in ScadBuddy (Settings → System → Access tokens, #8041). Put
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
fleetd run  [--api <url>] [--token-file <file>] [--config-dir <dir>]... [--interval 10s] [--refresh 5m] [--backfill-rate <bytes/s>] [--tmp-root <dir>] [--otel-endpoint <url>] [--no-telemetry]
fleetd scan [--config-dir <dir>]...
fleetd version
```

`fleetd --help` prints the usage and exits 0. An unknown command exits 2.

| Flag | Meaning |
|---|---|
| `--api` | ScadBuddy's API root, like `https://host/api/v1`. Default `$FLEETD_API`, else the deployed ScadBuddy. It must be https. Plain http is allowed only to localhost (`localhost`, `127.0.0.1`, `::1`). |
| `--token-file` | A file that holds a personal access token of scope `fleet` (#8041). fleetd sends it as `Authorization: Bearer`. It reads the file again for each request. Default `$FLEETD_TOKEN_FILE`. `run` needs it. Use one token per machine: core records the token that registered a machine first and refuses another token's writes to it while that token lives (403 `machine-of-another-proof`). To replace a token, revoke the old one (or let it expire) and put a new `fleet` token of the same person in the file, with no restart: core moves the machine to it at fleetd's next machine `PUT`, at most `--refresh` later; until then session writes get 403. A token of another person never takes the machine (403 `machine-of-another-person`), nor does any token while the old token lives. A machine a bootstrap proof registered never moves to a token (403 `machine-of-a-proof`); ask an admin to delete the machine's row. If the old token was deleted, core cannot tell whose the machine was and refuses every token (403 `machine-of-unknown-owner`); ask an admin to delete the machine's row. A revoked token gets 401; a `read` or `write` token gets 403 `out_of_scope` (core's README, "fleet-rotator"). |
| `--config-dir` | A Claude Code config dir to watch. Give it again for each other dir. Default `$CLAUDE_CONFIG_DIR`, else `~/.claude`. |
| `--interval` | How often `run` scans. Default `10s`. |
| `--refresh` | How often `run` sends every live row again, changed or not, so the registry's `last_seen` stays fresh. Default `5m`. |
| `--backfill-rate` | Bytes a second for uploading the ended sessions' files. Default 1048576 (1 MiB/s); `0` is no cap. The live sessions' files are never capped. |
| `--tmp-root` | Claude Code's temporary dir, which holds each session's scratchpad and task outputs. Default `/tmp/claude-<uid>`. |
| `--otel-endpoint` | OTLP/HTTP collector base URL for traces, metrics and logs (see "Telemetry"). |
| `--no-telemetry` | Send no traces, metrics or logs. |

## What `run` does

1. At start, it reads the machine's facts and registers the machine:
   `PUT /api/v1/internal/crud/fleet-rotator/machines/{machine_id}` with `hostname`, `os`,
   `os_user` and `service_version`.
2. It scans every `--interval`. It also scans 250 ms after a change in any
   `<config dir>/sessions` (inotify). A dir that does not exist yet is watched when it
   appears.
3. For each live session it sends
   `PUT …/machines/{machine_id}/sessions/{session_id}`, but only when the row changed since
   it was last sent. Every `--refresh` it sends the machine and every live row again.
4. Once a minute a scan also reads every session under `<config dir>/projects` (#8612; about
   a second for some thousands of sessions on a WSL2 machine, measured 2026-11-28; the scans
   between read the live sessions only). A session whose process has ended is sent as
   `live: false`, with the cwd, version and branch of its transcript's first line that names
   a cwd, once, and again only when it changes; at most 20 such rows a scan, after the live
   ones. A row core refuses waits `--refresh` before it is tried again. A transcript's
   `{"type":"continued-in","continuedInSessionId":…}` entry, in its last 64 KiB, is sent as
   `continued_in_session_id`.
5. Beside the scans, it uploads each session's files (see "What it uploads"). At its start it
   reads where each upload stands from core (`GET …/machines/{machine_id}/files`), so a
   restart resumes from core's offsets. A transcript goes up in chunks of at most 8 MiB that
   end on a line: only the bytes past core's offset. A live session's last line that has no
   newline yet waits; an ended session's goes up once the file has not changed for 10
   minutes. A transcript that is shorter than core's bytes, or whose bytes under core's last
   chunk changed, starts a new generation at offset 0. A whole file goes up when its SHA-256
   is not core's. Each upload is `POST …/sessions/{session_id}/files/uploads`, a `PUT` of the
   bytes to the presigned URL it answers (which carries no token), and `…/files/commits`;
   each is tried again on a transient failure, and core takes each chunk once, so a resend
   is safe. The live sessions' files go first; the ended ones follow at `--backfill-rate`,
   for at most a minute a pass, so the next pass starts with the live ones again. A session
   core has no row of yet (404 `unknown-session`) is left for a minute.

Core's answers:

- **404 with no problem `reason`** (or a plain not-found text): the route is not there. An
  older core pod answers so during a rollout. fleetd stops that scan, logs it once, and
  tries again at the next scan.
- **404 `unknown-machine`**: fleetd registers the machine again, then sends the row again.
- **Any other failure**: fleetd logs it and sends the row again at the next scan.

`fleetd scan` prints the same machine and rows, ended ones included, as JSON and exits. It
sends nothing, uploads nothing and needs no token.

## What it uploads

Paths are relative to the session, as core keeps them (core's README, "A session's files"):

| Path | From |
|---|---|
| `transcript.jsonl` | `<config dir>/projects/<slug>/<session>.jsonl` |
| `subagents/agent-<id>.jsonl` | `<config dir>/projects/<slug>/<session>/subagents/agent-<id>.jsonl` (not the `.meta.json` beside it) |
| `uploads/…` | `<config dir>/uploads/<session>/`, with each file's media type by its extension |
| `paste-cache/<hash>.txt` | `<config dir>/paste-cache/<hash>.txt` when `<config dir>/history.jsonl` names it for the session (an entry's `sessionId` and `pastedContents[].contentHash`); a transcript names no paste, so a paste no history entry names is not uploaded |
| `scratchpad/…`, `tasks/…` | `<tmp root>/<project slug>/<session>/scratchpad/` and `tasks/` |

It never uploads `<config dir>/file-history/`. In the walked dirs it follows no symlink and
reads nothing outside the dir, at most 8 levels deep. It skips a file larger than 32 MiB
(core's limit) and a name with a character core does not keep, and logs each once. An
empty file is not uploaded.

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
- **The account:** `<config dir>/.credentials.json`. fleetd decodes only
  `claudeAiOauth.accountUuid`.

## What it never reads or sends

- It reads a transcript's contents only to upload them, and an ended session's first lines
  and last 64 KiB for its row. It never logs them.
- It never reads, sends or logs a token from `.credentials.json` (`accessToken`,
  `refreshToken`), and no other field of that file but `accountUuid`.
- It never sends the raw machine id.
- It never sends a secret in a git remote. A URL remote loses its user info, query and
  fragment (`https://user:token@host/r.git` becomes `https://host/r.git`). Only http(s),
  ssh and git URLs are sent. The scp-like form `user@host:path` keeps its user name (such
  as `git@`), which core requires and which holds no password. A remote in another form,
  or with a password in the scp-like form, is not sent.
- A value that core would refuse (a control character, too long) is left out of the row,
  so one odd field does not lose the whole row.

## Telemetry

Telemetry is on by default, as for bambuddy-fs. fleetd sends OpenTelemetry traces, metrics
and logs, with this machine's host name as `service.instance.id`, to eh-homelab's collector
(`https://otlp.internal.nullreference.io`). Pass `--no-telemetry` (or set
`OTEL_SDK_DISABLED=true`) to send nothing. The endpoint rules and the `OTEL_*` variables are
those of the shared `tools/go/telemetry` module; bambuddy-fs's README describes them. The
resource is `service.name=fleetd`.

- **Spans:** `fleetd.scan` (INTERNAL) for each scan, with `fleetd.sessions`, `fleetd.sent`
  and `fleetd.failed` (counts). Each request to core has a CLIENT span with the method, the
  status code and the API's host, never the URL's path.
- **Metrics:** `fleetd.sessions` (a gauge, the live sessions at the last scan) and
  `fleetd.registry.writes` (by `result`, `ok` or `failed`), and the Go runtime's and the
  process's metrics.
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
