# Fleet session registry and Claude credential rotator: design

Status: draft, 2026-11-26. Owner decisions are marked **(owner)**. Calls the author made are
marked **(call)** and stay open to correction. Facts measured for this design say where and
how they were measured.

## 1. Intent

The owner runs many Claude Code sessions on several Linux machines, under several Claude
accounts. When one account reaches a usage limit, a person today finds the reset time, logs
in to the next account, and tells each stopped session to continue. This design automates
that loop **(owner)**:

1. A **stand-alone Go service on each Linux machine** finds every Claude Code session there and
   reads their transcripts for rate-limit events **(owner)**.
2. It **rotates the machine's Claude login** to the next usable account from a list of
   credentials and kinds kept in the database on the primary cluster **(owner)**.
3. It **sends "continue" to the stopped sessions** through the fleet. The next turn of each
   session is also the check that the rotation worked **(owner)**.
4. The fleet can show **which session uses which credential**, and **which machine, path and
   other local facts** belong to each fleet session id **(owner)**.

Rate limits are per account, whoever uses it. So the fleet shares ScadBuddy's credential pool
(`ai_credentials`), through core's interfaces, as all data access does **(owner)**. A cooldown
is shared through a row and through an account (§6.1) **(call, #8209)**:
- A row of scope `both` is read by both and has one cooldown: a cooldown either side records on
  it is the row's. The agent's cooldown on such a row ends within an hour (#8587).
- A cooldown of a `claude_login` row cools every `claude_login` row of its account and
  organization (`fleet_logins.go` `accountCooling`).
- The agent's own kinds carry no `account_uuid` (`ai_credentials_account_check` allows one on a
  `claude_login` row only). So a cooldown does not cross between a fleet-only login and an
  agent-only row of the same account.

The touched items of a session (issues, PRs, runs, repos and files) are a **server-side**
concern **(owner)**: #7971 defines them, and the fleet server derives them. The machine service
only reports raw facts about a session (machine, cwd, git remote and branch, transcript). The
server turns those facts into touched items with #7971's logic (§6.3).

## 2. Goals, non-goals, anti-goals

Goals:
- A session id in the fleet maps to its machine, pid, cwd, config dir, transcript path, git
  facts, Claude Code version, kind and name, and to the credential it uses now.
- A rate limit is detected within seconds of its transcript entry, with the reset time.
- The machine's login moves to the next usable account, with no restart of any session.
- Every session that stopped on the limit is told to continue, and its next turn is checked.
- Every rotation, rate limit and check is recorded, with its time.

Non-goals:
- macOS or Windows machines. Claude Code stores the login in the keychain there. Linux (and WSL)
  only **(owner)**.
- Cloud sessions and GitHub-hosted runners. They do not use a local login.
- Choosing a model or plan. The service only picks an account.
- Changing ScadBuddy's agent rotation (`agent/src/harness/fallback.ts`). It keeps its gateway.

Anti-goals (a failure even if it works):
- A secret on a path with no authentication. The fleet chat server has no auth (its README),
  so no credential secret ever passes through it or through fleet chat.
- A second database client. The service and the fleet server stay HTTP clients of core (root
  `CLAUDE.md`, "Database access").
- ~~Two machines on one subscription login at once.~~ The owner reversed this on 2026-11-28:
  "login is shared across machines. we try to lease, but we fall back to a working one. a lease
  should be optional". Claude Code rotates the refresh token at each refresh (§3), so a machine
  that shares a login writes back each newer login and fetches the stored one again before it
  calls the login failed (§6.2, §6.6).
- A guessed reset time recorded as a measured one.

## 3. Measured facts

From Claude Code 2.1.332's embedded JavaScript, read on 2026-11-26 with `strings` on
`~/.local/share/claude/versions/2.1.332` (this session; the offsets were kept in the reading
notes, not here). "Code" means read in the code, not run.

- The login is `<config dir>/.credentials.json`. The config dir is `CLAUDE_CONFIG_DIR`, else
  `~/.claude`. It is written with mode 0600 (also seen on disk). Its `claudeAiOauth` object
  has `accessToken`, `refreshToken`, `expiresAt`, `refreshTokenExpiresAt`, `accountUuid`,
  `organizationUuid`, `rateLimitTier`, `scopes`, `subscriptionType` and
  `subscriptionTypeSource` (key names read on disk, values not read).
- Every write of that file takes a proper-lockfile lock on `<config dir>/.storage-write` and
  re-reads the file inside the lock. proper-lockfile adds `.lock`, so the lock on disk is the
  directory `<config dir>/.storage-write.lock`, stale after 15 s (Claude Code 2.1.332's code,
  read with `strings` in #8047; [proper-lockfile](https://github.com/moxystudio/node-proper-lockfile#lockfile-options)). A token refresh also takes
  `<config dir>/.oauth_refresh.lock` and the legacy `<realpath(config dir)>.lock` (code).
- A running session checks the file's mtime before each model request, and on a change drops
  its cached tokens and reads the file again. It also re-reads the file after a 401 and adopts a
  token that differs from the one refused (code). So a login written by another process is
  used on the session's next request, with no restart (code; measured live in #7982, below).
- Measured live (#7982, 2026-11-26, Claude Code 2.1.332, this machine): two long-lived
  `claude -p --input-format stream-json` processes shared a scratch `CLAUDE_CONFIG_DIR`. Between
  turns, `.credentials.json` was replaced through a 0600 temp file and a rename, with no
  `~/.claude.json` change and no lock. Each copied login had its refresh token removed, so the
  originals could not rotate. Login A: both processes answered. An invalid access token: both
  failed on their next turn with `authentication_failed` (401). Login B (a second account, at its
  weekly limit): both got `rate_limit` (429) with "You've hit your weekly limit · resets Nov 29,
  8am (America/New_York)", so B's token was used. Login A again: both answered. The
  file was read again within a second of the rename, and a 401 left no state that blocked the
  next login.
- Measured in the terminal UI too (#7982, 2026-12-24, Claude Code 2.1.357, a cloud machine): two
  interactive sessions in tmux shared a scratch `CLAUDE_CONFIG_DIR`, with made-up tokens and a local
  stand-in for the API (`ANTHROPIC_BASE_URL`) that wrote down the token of each request. The file was
  replaced between turns as above. Each session's next request had the new login's token, from login A to
  B and back, with no restart and no `~/.claude.json` change.
  - A token with no refresh token, as `claude setup-token` gives, was sent when the object had
    `scopes`, with or without `expiresAt`. Without `scopes` the session said "Not logged in · Please run
    /login", and the next login written worked again. Whether Anthropic's API takes a real setup token
    sent this way was not measured.
  - A login that expired made the session start a refresh, which held `.oauth_refresh.lock`. Another
    login was written during it, without that lock. The refresh got no answer (its host was cut off),
    and the session then sent the new login's token and left the file as it was. A refresh that succeeds
    after such a write was not measured: the rotator writes under Claude Code's locks (§6.6), so
    it does not meet one.
- `/login` also writes `oauthAccount` in `~/.claude.json` (with `accountUuid`,
  `organizationUuid`, `emailAddress` and `profileFetchedAt`). A running session re-checks at 1 s,
  3 s and 10 s after that entry changes, and on a change clears its caches and refreshes its
  account settings (code, behind a flag that defaults to on).
- A refresh starts 5 minutes before `expiresAt`, and writes the new tokens back to the file.
  The refresh token changes at a refresh, so a copy kept elsewhere goes stale (code).
- `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_AUTH_TOKEN` are fixed for the life of the process,
  and `apiKeyHelper` sends its value as an API key, not as a subscription login (code). None of
  them can switch a running session's subscription account.
- A rate-limit entry in a transcript has `isApiErrorMessage: true` and `error: "rate_limit"`.
  A usage limit also has `apiError: "usage_limit_reached"` and the reset as epoch seconds in
  `apiErrorParams.rate_limit_info.resetsAt` and `quotaLimits.resetsAt`, with
  `quotaLimits.rateLimitType` (such as `five_hour`) (one transcript, Claude Code 2.1.310). A plain
  429 ("API Error: Request rejected (429) …") has no epoch.
- The text names the reset in the machine's time zone: across this machine's transcripts
  (`~/.claude/projects/*/*.jsonl`, counted 2026-11-26) every usage-limit text ends in
  `(America/New_York)`, such as "You've hit your session limit · resets 1:30am
  (America/New_York)" and "You've hit your weekly limit · resets Nov 29, 8am
  (America/New_York)". ScadBuddy's reset parser accepts only `(UTC)`
  (`agent/src/harness/credentialErrors.ts` `rateLimitResetFromText`, held to
  `agent/test/fixtures/rate-limit-reset-vectors.json`).
- Other errors in the same transcripts: `billing_error` ("Credit balance is too low") and
  `server_error` (529 overloaded, a cut-off response).
- Each running session writes `~/.claude/sessions/<pid>.json` with `pid`, `sessionId`, `cwd`,
  `startedAt`, `procStart`, `version`, `kind`, `entrypoint`, `name`, `status`, `updatedAt` and
  `messagingSocketPath` (read on disk, 2026-11-26).

## 4. Approaches

How the machine's sessions move to the next account:

- **(a) Rewrite the login file (picked, owner: "look at what happens after a /login").** Write
  the next account's `claudeAiOauth` into `.credentials.json` the way `/login` does, under
  Claude Code's own locks, and update `oauthAccount` in `~/.claude.json`. Every session in the
  config dir uses it on its next request (§3). It works for sessions already running.
- (b) A loopback gateway, as ScadBuddy's agent uses. Sessions would need `ANTHROPIC_BASE_URL`
  and a fixed env token at start, so running sessions would not move, and subscription
  refresh is skipped behind a non-first-party base URL (code). Not picked.
- (c) `apiKeyHelper`. It sends an API key, not a subscription login (§3). Not picked.

Where the accounts live:

- **(a) ScadBuddy's pool, `ai_credentials`, through core's routes (picked, owner).** One
  cooldown state per account for every user of it.
- (b) A separate fleet table. Not picked: two cooldown states for one account.

## 5. Parts

| Part | Where | What |
|---|---|---|
| 1 | `backend/scadbuddy/migrations_agent/`, `tools/go/core/internal/secrets` | The pool learns a subscription-login kind, a scope and a machine lease (§6.1) |
| 2 | `tools/go/core` (`internal/secrets/fleet_logins.go`, area `fleet-logins`, #7984), the API's auth | A `fleet-rotator` caller and its routes (§6.2) |
| 3 | `tools/go/core/internal/fleet`, a migration | The session registry (§6.3) |
| 4 | `tools/go/claudecreds` (new library module) | Reading transcripts, the reset parser, and the login file writer (§6.4, §6.5) |
| 5 | `tools/go/fleetd` (new binary module) | The machine service (§6.6) |
| 6 | `tools/go/fleet`, `tools/go/fleetchat` | The registry and rotations in the fleet's HTTP API and MCP tools, and the continue message (§6.7, §6.8) |
| 7 | eh-homelab/clusters, the project-ops plugin | Routes, proofs and the install (§7) |

## 6. Design

### 6.1 The pool

- A new kind, `claude_login` **(call: name)**: a whole `claudeAiOauth` object, sealed like every
  other secret (envelope encryption, context bound to row id and kind). Its non-secret fields
  (`accountUuid`, `organizationUuid`, `subscriptionType`, `rateLimitTier`, the email) are
  stored in clear columns, so the registry and the UI can name the account without a reveal.
- A `scope` column: `agent`, `fleet` or `both`, default `agent` **(call)**, so no existing row
  changes meaning. ScadBuddy's agent reads `agent` and `both`; the rotator reads `fleet` and
  `both`. ScadBuddy's agent never picks a `claude_login` row: it cannot use one (§4 (b)).
- A machine lease on `claude_login` rows: `leased_to` (machine id), `leased_at`,
  `lease_epoch`. At most one machine holds a login's lease. The lease is optional (owner,
  2026-11-28, §2): when no login is free, a config dir shares a working one with no lease (a
  shared use, §6.2). The other kinds take no lease.
- Health writes stay the same conditional update the agent uses (`/credentials/events`): a
  rate limit from a transcript is a `cooldown` with the epoch reset, so both users skip it.
- A usage limit belongs to the account, not to one login. Two machines that each ran `/login`
  for one account hold two token families, so two rows with one `account_uuid` (measured
  2026-11-26: this machine and spark-c9d9 have the same account uuid hash). A cooldown of a
  `claude_login` row therefore cools every row with the same `account_uuid` **(call)**. The
  lease is per row (one token family), not per account.
- A machine's captured login (#9063; owner, 2026-11-29: "we should make it so fleetd can
  'capture it' and keep the cred specific to that machine. name it with the user's name in
  claude or something or email"). A person on the LAN host has no ScadBuddy session there, so
  `POST /api/v1/fleet/logins` refuses them. Instead, while the setting `fleet_capture_logins`
  is on (Settings → Administration, off by default, read by fleetd at start and by core on every
  capture), a config dir whose login is not in the pool (409 `not-held`) sends its
  `claudeAiOauth` to `POST …/fleet-rotator/machines/{machine_id}/logins`. Core stores a
  `claude_login` of scope `fleet`, sealed as every row, named from the dir's `oauthAccount`
  (the display name, else the email, then " on <hostname>"), and binds it to the machine
  (`fleet_login_machines`, one row per machine and account). fleetd then adopts it by hash, and
  writes no file. A later capture of the account on that machine replaces the stored login only
  when it is newer (the shared write-back's rule). A bound row is its machine's only: every
  other machine's pick and adoption skip it, and its direct calls on it are 403
  `machine-bound`. A login a person adds is bound to none and stays shared across machines.
  The route and its rules are in `tools/go/core/README.md`, "Area `fleet-logins`".

### 6.2 The `fleet-rotator` caller

- A new service caller `fleet-rotator`, separate from `fleet` **(call)**. The `fleet` caller
  runs the unauthenticated chat server and must never reveal a secret. The `fleet` PAT scope
  below is a third principal: a person's token for one machine, which these routes accept and
  the chat server never does.
- Proof on a machine: a personal access token of the scope `fleet`, read from `--token-file`
  and sent as `Authorization: Bearer`, as `bambuddy-fs` does (owner, 2026-11-26; #8041). One
  live token is one machine: the machine row records the token's id, and a person stops a
  machine's writes by revoking its token in Settings. A row moves to a new owner only when its
  owner is dead: to a new `fleet` token of the same person once the old token is revoked or
  expired. A machine whose token row is gone is refused to every token. A `fleet` token can call only
  these routes. #8367 retired #8003's per-machine bootstrap proofs (`fleet-rotator.<machine>`).
- Proof in the cluster: the GitHub secret worker (§6.9, #8194) keeps a `fleet-rotator` service
  credential from a Kubernetes ServiceAccount proof (`scadbuddy-fleet-rotator`), renewed like the
  other callers' (`tools/go/fleet/sbfleet` `NewExchange`). It names no machine.
- Routes under `/api/v1/internal/crud/fleet-rotator/`, each requiring the `fleet-rotator` caller
  or a `fleet`-scope token:
  - `PUT /machines/{id}`: register or refresh the machine (hostname, OS, user, service version).
  - `PUT /machines/{machine_id}/sessions/{session_id}`: write this machine's row for a session
    (§6.3), live or ended (`live: false`, #8612).
  - `GET /machines/{machine_id}/files`, `POST /machines/{machine_id}/sessions/{session_id}/files/uploads`
    and `…/files/commits`: upload a session's transcripts and files to the blob store through
    its presigned uploads, and read back where each upload stands, never a byte (§6.4, #8612;
    `tools/go/core/README.md` "A session's files"). Both writes are 409 `uploads-off` while
    the setting `fleet_session_files_upload` is off (§6.4).
  - `GET /settings`: `{session_files_upload: bool, capture_logins: bool}` and nothing else,
    read only (§6.4, §6.1).
  - `POST /machines/{machine_id}/logins`: capture a config dir's login into the pool, bound to
    this machine, while `fleet_capture_logins` is on (§6.1, #9063).
  - `POST /leases`: lease the best usable `claude_login` row with scope `fleet` for this machine
    (priority order, no cooldown, not disabled, not leased elsewhere), and reveal it. With none
    free, share the best usable one with no lease (below). Only
    `claude_login` rows are leased: `fleetd` writes only a `claudeAiOauth` login (§4, §6.6).
    Answers `recovers_at` when none is usable. A lease is for one config dir (`config_dir`): a
    dir holds one, and asked again the route answers the one it holds. A rotation names the
    lease it replaces (`replacing`), and the dir holds that lease's successor too until step 5
    of §6.6 releases the old one.
  - `PUT /leases/{credential}`: write back the current login (the refresh token changes) while
    the lease is held, keyed by `lease_epoch`. It never sets or changes the row's account: a row
    with an account takes only a login of that account.
  - `POST /leases/{credential}/renew`: extend the lease (§6.6, "Lease length").
  - `DELETE /leases/{credential}`: release. A lease whose login was installed is released after a
    final write-back; a lease that was never installed (§6.6 step 3) is released without one.
  - `POST /events`: a rate limit, a permanent or transient failure, or a recovery (`kind`
    `rate_limit`, `permanent`, `transient`, `recovery`: `claudecreds`' kinds and one more), with
    its source (transcript, session, entry uuid), deduplicated on the entry uuid. Only for a
    login the machine leases or uses. A rate limit's `until` is from now to 7 days on: Claude's usage
    windows are five hours and a week (`claudecreds` `Event.LimitType`), and the cooldown
    cools every login of the account, so a later one is refused.
  - `POST /rotations`, `PUT /rotations/{id}`: a rotation (from, to, reason, time) and its check
    (each session's result, `verified_at`).
  - Each of these names its `machine_id`, which the caller's token must own.
- Secrets travel only on these routes, on core's authenticated path, never through the fleet
  chat server.
- A person adds a fleet login (a `claude_login`, or another kind of scope `fleet` or `both`)
  with core's `POST /api/v1/fleet/logins`, which only a person signed in themselves may call
  (Settings, "Add a Claude login for the fleet"); the agent's caller writes no fleet row (#8009).
  The routes' bodies and answers are in `tools/go/core/README.md`, "Area `fleet-logins`".

As built (owner, 2026-11-28: "login is shared across machines. we try to lease, but we fall back
to a working one. a lease should be optional"):

- `POST /leases {machine_id, config_dir, replacing?}` answers `{mode, lease, shared,
  recovers_at}`. First it prefers a free usable login: scope `fleet` or `both`, not disabled, not
  cooling down (nor its account), no live lease, and no live shared use. That is an exclusive
  lease as before, `mode: "lease"`. Else it picks a usable login that other dirs lease or use,
  the same machine's other dirs too (one no machine leases first, then priority, then fewest
  holders), with no lease: `mode:
  "shared"`, `shared: {credential, epoch, login}`, a `fleet_login_uses` row (machine, dir,
  credential, since, last_seen) and the audit `fleet.reveal-shared`. Else `mode: null` and
  `recovers_at`. Only a dir that needs a login gets this fallback: one with no login, or one that
  rotates off a rate-limited login.
- A dir holds one lease or one shared use. During a rotation it holds the old one and its
  successor, until the old one is released. The per-(machine, dir) advisory lock still gives one
  dir one answer at a time. `replacing` names a lease with its `lease_epoch`, or a shared use with
  no `lease_epoch`.
- Asked again, the route answers what the dir holds, with the row's current login. That is how a
  machine fetches a login again after an `authentication_failed`: another machine's refresh may
  have rotated the refresh token. fleetd asks with `holding_only: true`, which takes nothing new:
  a dir that holds nothing is 409 `holds-nothing` (#8751).
- A shared use's write-back is `PUT /leases/{credential} {machine_id, config_dir,
  previous_sha256, login}` (security review, 2026-11-28). It needs a live use, and no live lease
  of the row (else 409 `leased-elsewhere`). `previous_sha256` is the SHA-256 of the refresh token
  the login replaced; it must be the stored login's (else 409 `older-login`), so the caller held
  the stored login. Both logins name one account (else 422 `account-changed`). The new
  `expiresAt` is later than the stored one (else 409 `older-login`; the machine then fetches the
  stored one) and at most 24 hours on (else 422 `expires-too-late`). Each one is audited, a
  refusal too. A lease's write-back keeps the epoch rule. It must also be later while another dir
  shares the row. A stored login that does not open fails closed (409 `credential-sealed`).
- `POST /leases` with `holds_sha256` adopts a dir that already holds a login: the SHA-256 of
  its refresh token, never the token. Core takes the row whose stored refresh token has that
  hash, leased when free, else shared, cooling down or not, and answers no login: an adoption
  never reveals. No match is 409 `not-held`, and fleetd leaves the dir alone. Asked again, a
  held row that is disabled or cooling down is answered with no login and its `recovers_at`,
  so an adopted cooling row is not revealed until it is usable (#8611).
- Such an answer is marked `withheld: true` (#8751), an adoption of a cooling row too. A withheld
  answer takes nothing new: it names a holding the dir already had, or the one an adoption took.
  fleetd releases a withheld holding it asked for as a new login (one from an answer it never
  got) and asks again a minute later; a withheld adoption it keeps, and treats as a rate limit
  until `recovers_at`.
- A machine may lease a row in one config dir and share it in another (#8611): a lease is
  optional, so a machine with more dirs than free logins gets a shared use for each extra dir.
- `POST /events` takes an event for a login the machine leases or uses, with an optional
  `config_dir`. With it, core decides by that dir: the dir's live lease of the row takes the
  lease rules, its live shared use the shared rules, and neither is 409 `not-leased`. Without it
  (an older fleetd), a machine with any live shared use of the row takes the shared rules, even
  if it also leases the row (fail closed); else the lease rules. Cooldowns stay
  account-wide: a shared use's `rate_limit` cools the account too. A shared use's `permanent`
  disables the row only when its `epoch` is the row's current one and its `holds_sha256` is the
  stored refresh token's hash; otherwise it is recorded and answered 409 `stale-copy`.
- A shared use ends on `DELETE /leases/{credential}?machine_id=&config_dir=`, or when its machine
  has made no registry `PUT /machines/{id}` and no call on the use for 15 minutes. fleetd sends
  that `PUT` every 5 minutes (`--refresh`). A lease still ends 24 hours after its last renew or
  write-back.

### 6.3 The session registry

- Tables (each with `created_at`, and `updated_at` where the row changes, #7968):
  - `fleet_machines`: id (the hash of `/etc/machine-id` and the user, never the raw id)
    **(call)**, the id of the `fleet` token that registered it (§6.2,
    `token_id`, #8041; #8367 dropped #8003's `proof_name`), hostname, OS, user, service version, first and last seen.
  - `fleet_session_hosts`: `session_id` (a fleet agent), machine, pid, `procStart`, cwd, config
    dir, transcript path, git remote, branch, worktree root and HEAD, Claude Code version,
    kind, entrypoint, name, status, the credential in use (id), the account uuid, the last rate
    limit and its reset, last seen. A row is keyed by session and machine: one session id can run
    on several machines at once (measured 2026-11-26: fleet session `b79d1dcc` posts from both
    spark and a laptop), and each machine writes only its own row
    (`PUT …/fleet-rotator/machines/{machine_id}/sessions/{session_id}`). A session that moves
    (`/clear` gives a new id under the same pid) gets a new row on that machine, linked to the
    old one by pid and `procStart`.
- The service writes through `fleet-rotator`'s routes; the fleet server reads through new
  `fleet` routes (`GET /sessions`, `GET /sessions/{id}`). They return each session once, with
  one host per machine, and give the credential's id, name, kind and last four characters, never
  the secret.
- **Touched items stay server-side (owner).** The registry feeds #7971: the session's git remote
  and worktree become its repo context (#7971 part 4, step 2), and its cwd links its files to a
  repo (part 5). The service sends no touched items of its own.

### 6.4 Reading transcripts

- The service follows each live session's transcript (from `~/.claude/sessions/<pid>.json` and
  the project dir) from its end, by inode and offset, and reads only new lines.
- An entry with `isApiErrorMessage` and `error` is an event:
  - `rate_limit`: a cooldown until `apiErrorParams.rate_limit_info.resetsAt`, else
    `quotaLimits.resetsAt`, else the reset in the text (§6.5), else the default cooldown.
    The source of the time is recorded (`epoch`, `text`, `default`).
  - `billing_error`, `authentication_failed` and the agent's other permanent categories
    (`credentialErrors.ts` `classifyFailure`): a failure of that credential, sent as an event;
    the row is disabled only as the agent's rules allow.
  - `server_error` and the like: ignored.
- Each event names the session, the machine and the credential in use at that time.
- **Every session and its whole transcript leave the machine (owner, 2026-11-28; #8612).** The
  service sends a registry row for every session it finds, live or not: the ended ones from
  `projects/*/*.jsonl` (`live: false`, the cwd from the transcript's start), and a
  `{"type":"continued-in","continuedInSessionId":…}` entry (written when a session is archived in
  claude.ai, seen 2026-11-28) as the row's `continued_in_session_id`. It uploads each session's
  transcript, its subagents' (`projects/*/<session>/subagents/agent-<id>.jsonl`), its pasted
  uploads (`uploads/<session>/`), the pastes its prompts named (`paste-cache/<hash>.txt`, which
  `history.jsonl` links to the session by `pastedContents[].contentHash`; a transcript names no
  paste), and its scratchpad and task outputs (`/tmp/claude-<uid>/<project slug>/<session>/`
  `scratchpad/` and `tasks/`). Since #11878 also what Claude Code keeps of the session elsewhere: `tool-results/`,
  `images/`, `plans/`, `task-lists/`, `mcp-tasks/`, `set-aside/`, `memory/` and `remote-control/`
  (`tools/go/core/README.md` "A session's files"). Never `file-history/`.
- The bytes go through the blob API (presigned upload, then commit; the service holds no S3
  credential) and are stored **in plain text** at readable keys, all of one session under one
  prefix `fleet/sessions/<session>/` (so deleting or exporting a session is one prefix): its
  transcript as `fleet/sessions/<session>/transcript/<generation>/<offset>.jsonl`, a subagent's
  as `fleet/sessions/<session>/subagents/agent-<id>/<generation>/<offset>.jsonl`, each chunk
  ending on a line so each object is JSONL, and files as `fleet/sessions/<session>/files/<path>`
  with their media type.
- Uploads are off by default (owner, 2026-11-28: "default to off. have it read the setting on
  startup"). The setting `fleet_session_files_upload` (Settings → Administration) turns them on.
  fleetd reads `session_files_upload` at start, and every minute while uploads are off (#11763)
  (`GET …/fleet-rotator/settings`); core also
  refuses uploads while it is off (409 `uploads-off`, read on every upload and commit), so
  turning it off stops them at once. Core keeps each transcript's uploaded offset and each chunk's SHA-256 and length,
  checks each commit against them, and takes a chunk once per (file, generation, offset). A
  transcript that shrank or was rewritten starts a new generation. The service sends only bytes
  past core's offset, live sessions first, at a capped rate, and resumes from core's offsets
  after a restart.
- An ended session is no agent of fleet chat: only a live row makes its `fleet_agents` row, so
  ended sessions take no handle and add nothing to the agents' list or their liveness. A
  session is the person's whose machine wrote it first (`fleet_session_owners`); another
  person's machine is refused it, and the same person's machines share it.
- Who reads: the session's person, signed in themselves or with an access token of scope
  `transcripts`, and the services that person granted (a grant row; none by default). A file is
  served as an inert attachment (a sandbox CSP, `nosniff`, an inert media type only). The service's `fleet` token writes and never reads back. Anyone who can read the
  bucket reads them too, and they may hold secrets from tool output: nothing is scrubbed
  (`docs/security/trust-boundaries.md`).
- ScadBuddy keeps its own archive mark on the row (`archived_at`), which a person sets and
  clears; Claude Code writes none on the machine (`~/.claude` diffed before and after an archive,
  2026-11-28). Since #11410 the machine's own service sets and clears it too, when asked
  (`fleetd archive` and `fleetd unarchive`), and a session that still runs is not archived. The
  service's scans neither send nor read it, and it does not archive the session on claude.ai:
  Claude Code 2.1.356 has no supported way for a machine to do that (#11410 lists what was checked).
- Since #11820 core archives every session a day after it ended, by itself, and asks its machine for
  the files that core lacks. An archive in Claude shows nowhere on the machine, and Claude archives a
  session itself when its process exits (measured 2026-12-25, #11820), so the end is the signal. A session
  a person unarchived stays out until it runs again.

### 6.5 The reset parser

- A Go port of `rateLimitResetFromText`, held to the shared vectors, in `tools/go/claudecreds`.
- It also reads an IANA zone in the parentheses (`America/New_York`), with the zone's rules for
  the date. New vectors, from the texts measured in §3, go into
  `rate-limit-reset-vectors.json`, and the TypeScript and Python ports pass them too, as the
  fixture requires.

### 6.6 The machine service, `fleetd`

- A Go binary run as a systemd user service on each Linux machine **(call)**, for the user who
  runs Claude Code. Config dirs to watch: `~/.claude`, and any more named in its settings.
- Every 10 s **(call)** and on a change in `~/.claude/sessions`, it reads the sessions, checks
  each pid is alive with the same `procStart`, and sends the registry rows.
- On a rate limit of the config dir's current credential:
  1. Send the event (§6.2). Ask for a lease on the next usable credential.
  2. Take Claude Code's locks: `.oauth_refresh.lock`, the legacy `<dir>.lock` and
     `.storage-write.lock`, with the proper-lockfile convention, and refresh their mtimes every
     5 s while they are held. While they are held, no session can
     refresh or write the login (§3). The 5 s refresh keeps the locks from looking stale
     (`.storage-write.lock`'s stale time is 15 s), so Claude Code does not take them over
     however long the steps below take.
  3. Inside the locks, read the current `claudeAiOauth` back. It holds the live refresh token.
     Write it to the old row (`PUT /leases/{credential}`), with a 10 s timeout, below the 15 s
     stale time of `.storage-write.lock`. The timeout is a bound on how long the sessions
     wait: while the locks are held, no session can refresh its token, so a slow API must not
     hold them without end. The refresh above covers a stall of this process; the timeout
     covers a slow API. If that write fails, release the locks, release the
     new lease (`DELETE /leases/{new}`) and stop: the file is not changed, the old lease is
     kept, and the new row is free for other machines. If that release fails too (the API is
     down), the service writes the new lease's id to a 0600 file beside its state, per config
     dir, and tries that release again on each 10 s scan, at its start, and on its next
     attempt for that dir, before it asks for another lease. It removes the file once the
     release succeeds (or the API answers that the lease is gone), so a lease is not held
     until the next rate limit.
     This state is the service's own; the API keeps no "installed" mark.
  4. Still inside the locks, write the new `claudeAiOauth` to a 0600 temp file in the dir and
     rename it over `.credentials.json`.
  5. Release the locks. Only then release the old lease (`DELETE /leases/{credential}`), so no
     other machine can take that login while this machine's sessions can still use or refresh
     it.
  6. Update `oauthAccount` in `~/.claude.json`, best effort (below).
  7. Record the rotation, then send continue (§6.7).
- Lease length (#7984): a lease lasts 24 hours from its start, its last write-back or its last
  renew (`POST /leases/{credential}/renew`). The service renews each lease it holds well inside
  that. A lease no one renews ends, and any machine may then lease the row; that moves
  `lease_epoch` on, so the old holder's write-back, renew and release are refused. 24 hours is
  a call: it frees an abandoned machine's login within a day and is far longer than any gap
  between renews.
- `~/.claude.json` has no lock that the service can share. No lock around its writes was found
  in Claude Code 2.1.332's code (read 2026-11-26), and Claude Code rewrites the file often. The
  service reads the file, changes only `oauthAccount` (other keys kept), writes a temp file and
  renames it. Then it reads the file again, and tries again (at most 3 times) if `oauthAccount`
  is not the new one. If it still loses the race, it logs that and goes on: sessions switch on
  the `.credentials.json` mtime alone, as #7982 measured, and the `oauthAccount` change only
  starts the faster sibling-login check (§3).
- While it holds a lease or a shared use it writes the login back after each refresh (a change
  of `.credentials.json`'s mtime that it did not cause), so the pool keeps the live refresh
  token.
- When no credential is usable, it records that, waits until the soonest `recovers_at`, and
  then rotates. It never loops faster than once a minute per config dir **(call)**.
- It never logs a token, and it reads secrets only into memory.
- As built (#7988, #7989; `tools/go/fleetd/internal/rotator`, README "Transcript events" and
  "Login rotation"), the builder's calls:
  - **A lease is optional** (owner, 2026-11-28: "login is shared across machines. we try to
    lease, but we fall back to a working one. a lease should be optional"). A dir holds a lease
    or a shared use; fleetd treats both alike, but never renews a shared use.
  - **A dir fleetd never leased.** A dir with no login gets a lease or a shared use, installed.
    A dir whose login is the pool's is adopted: fleetd sends the SHA-256 of its refresh token
    (`holds_sha256`), core answers the row with no login, and the file is kept. A dir whose
    login is not the pool's (409 `not-held`) is left as it is, logged once, and asked again
    every 10 minutes. This answers §8's "session started before the service".
  - **The credential of an event** is the lease whose login was in the dir at the entry's
    `timestamp`. An entry within 10 s after a rotation is the login before's (a request in
    flight during the rename).
  - **State.** fleetd keeps each dir's lease (ids and epochs, never a login) in a 0600 file in
    `--state-dir`, with the pending releases beside it. During a rotation it also keeps the
    successor and the SHA-256 of its login, so a stop between steps resolves at start: the
    file's login says which lease to release.
  - **409 `lease-stale`** (a lease or use that ended): fleetd stops using it, keeps its
    `stored_sha256`, and adopts the row again at the next step (the file is kept), or installs
    one in a dir with none. Claude Code may have refreshed the dir's login while the use lapsed
    (core unreachable, or fleetd stopped, for over 15 minutes), and core's adoption matches only
    the stored refresh token's hash. So fleetd adopts first with the stored hash it kept, then
    writes the dir's newer login back (`previous_sha256` that hash, or the lease's
    `lease_epoch`); only on 409 `not-held` does it adopt by the file's own hash. A restart does
    the same with the state file's `stored_sha256`. 409
    `another-account` or 422 `account-changed` on a write-back (a person's `/login`): it
    releases its lease or use and leaves the login.
  - **A shared use's write-back** names `previous_sha256`, the SHA-256 of the refresh token core
    stores as fleetd last knew it (`stored_sha256` in the state file). On 409 `older-login`
    fleetd installs the stored login; on 409 `leased-elsewhere` it keeps the dir's login and
    logs once. In a rotation's step 3 both are no failure.
  - **An authentication failure** of the dir's login waits until fleetd has asked core for the
    row's current login (another machine's refresh may have rotated the refresh token). A new
    login is installed and no failure is sent; the same login sends the failure. With core
    down, it is sent after 10 minutes. A shared use's permanent failure carries `holds_sha256`.
  - **Renew** every hour. The default cooldown is 1 minute (the agent's
    `DEFAULT_COOLDOWN_MS`), and `until` is held inside core's 7 days. When core names no
    `recovers_at`, fleetd asks again after 10 minutes. It stops wanting a rotation once the
    limit's reset has passed.
  - **Only a rate limit rotates.** A permanent failure is sent as an event and does not
    rotate. A withheld adoption (#8751) counts as a rate limit until its `recovers_at`.
  - `--no-rotate` turns the rotation off: no lease and no write of `.credentials.json` or
    `.claude.json`; events, and the upkeep of a lease an earlier run holds, go on.

### 6.7 Continue, and the check

- After a rotation, the service asks the fleet server to send each session that stopped on the
  limit a message from a virtual sender `rotator` (#7971 part 6): "The Claude login on <machine>
  moved to <credential name>. Continue the task you were doing." Fleet chat delivers it to the
  session's inbox, and the plugin's `fleet-watch` monitor raises it in the session.
- A person can send the same message to every live session, or to one machine's, from the fleet
  HTTP API (and later the UI, #7972).
- The check: the service watches each told session's transcript. The first assistant entry after
  the message with no error passes it; a new `rate_limit` fails it, cools that credential too, and
  starts the next rotation. A session that does not answer in 10 minutes **(call)** is marked
  `no-answer`. The rotation's `verified_at` is set when one session passes.
- A session not in the fleet (no fleet chat) cannot be told. The registry marks it
  `unreachable`, and the UI lists it for a person.
- As built (#7990; `tools/go/core/README.md` "Area `fleet-logins`", `tools/go/fleetd/README.md`
  "Continue and the check"), the builder's calls:
  - **Who sends (secure by default).** fleetd does not ask the fleet server: the fleet server's
    routes are open to the LAN, and its caller `fleet` posts as no virtual sender. fleetd asks
    core, with its own `fleet` token, at `POST …/fleet-rotator/rotations/{id}/continue
    {machine_id}`. Core checks that the token owns the machine and the rotation is that
    machine's, tells only the sessions that rotation names as `pending` and that have a row on
    that machine (a named session with no row there is marked `unreachable` and never told,
    and the others are told all the same), each once, within an
    hour of the rotation, and writes the text itself from the rotation's row (the machine's
    hostname and the to-credential's fleet name, else "another login"). The body takes no text
    and no session list. `POST /virtual-messages`, which takes free text to any agent, stays
    service-only. So a machine's token can never message another machine's session, a session
    its rotation does not name, or anything but the fixed text, whose hostname is the one the machine itself reported (up to 253 printable characters).
  - **Which sessions.** Those whose transcript had a rate limit of the dir's current login since
    the last rotation. fleetd names them (`PUT /rotations/{id}`, `pending`) before the continue.
  - **Unreachable** is a session with no fleet agent (no live registry row, so no fleet chat);
    core marks it.
  - **The check** reads answers (`claudecreds` `ParseAnswer`: an assistant entry with no API
    error) only while a told session waits for one. A rate limit after the message fails it; its
    event cools the login and asks for the next rotation, which tells the session again. The
    check lives in fleetd's memory: a restart ends it, with the results core last stored.
  - Only a dir fleetd rotated is told anything: a dir with no pool login, or `--no-rotate`, sends
    no message and runs no check.
  - The person's `POST /api/continue` on the fleet server is built (§6.8, #8693): it takes a
    target only, and core writes its own text, which names no login.

### 6.8 The fleet's API and tools

- The fleet server (`tools/go/fleet`) adds HTTP routes beside `/mcp`: `GET /api/sessions` (the
  registry, with credential names), `GET /api/rotations`, and `POST /api/continue` (all, one
  machine or one session).
- Their auth is that of `/mcp`, which is none: every path but `/github/webhook` is open to the
  LAN and the cluster only, never the internet, by the owner's decision of 2026-11-26
  (`tools/go/fleet/README.md`, "Binary"). The internet reaches only `/github/webhook`, through
  the SSO host's public Exact route (eh-homelab/clusters#4432), which the webhook's signature
  check (`X-Hub-Signature-256`, an HMAC with the webhook secret) guards; the NetworkPolicy also
  admits the SSO host's Pomerium proxy for that path. So these routes are held to what is safe to show on the LAN:
  - Reads give the session's machine, paths, git facts, and the credential's id, name, kind and
    last four characters. Never a secret, a token or an email.
  - `POST /api/continue` takes only a target (all, a machine id, or a session id). The text is
    the fixed continue message from `rotator` (§6.7); a caller cannot supply text. It is rate
    limited to once a minute per target **(call)**.
  - When sender authentication lands (#7927), these routes take it too.
- MCP tool `fleet_sessions`: the same registry, so a session can see who runs where and on which
  account.
- No route of the fleet server reveals or accepts a secret.
- Status: `GET /api/sessions` and `fleet_sessions` are built (#7991). `GET /api/rotations` is
  built (#8693): it reads core's caller-`fleet` route `GET …/crud/fleet/rotations?limit=&after=&machine_id=`
  (area `fleet-logins`), which answers each rotation's machine, config dir, from and to
  credential (id, name, kind, last 4), reason, times and check, newest first, and no secret
  column (`tools/go/core/README.md`, "Area `fleet-logins`"). `POST /api/continue` is built (#8693 part 2): it calls core's caller-`fleet` route `POST …/crud/fleet/continue`
  (area `fleet`) with exactly one of `{"all": true}`, `{"machine_id"}` or `{"session_id"}` and no other field
  (422). Core tells each target session with a live registry row and a fleet agent the fixed text
  "The Claude login may have changed. Continue the task you were doing." from `rotator`, with the
  machine's continue's send (`internal/fleet/continue.go` `tellAllFromRotator`). Since #9633 the
  route starts one Temporal workflow per target (`fleet-continue-<target>`) and answers at once,
  `{workflow_id, sessions}`. The **(call)** on the rate limit, as built: one continue a minute per
  target (`all`, a machine, a session, each its own): a workflow that told a session holds its id
  until a minute after its start, so every core replica shares the limit; a second request within
  the minute is a 429 `continue-too-soon` with `retry_at` and `Retry-After`, and tells no one. Each
  continue is audited `fleet.continue-person` (`tools/go/core/README.md`, area `fleet`). The machine's continue is built (§6.7, #7990).

### 6.9 GitHub Actions secrets as rotation targets

The owner asked for this on 2026-11-26 (#7981 step 6): the rotator also keeps the secret
`CLAUDE_CODE_OAUTH_TOKEN` of a GitHub repository or organisation set to a usable credential, so
the workflows that read it move to the next account as the machines do.

- **Targets (#8011).** A rotation target is a place a credential is set: `machine_login` (a machine's
  config dir) or `github_secret`. The secrets are rows of `fleet_rotation_targets`. **(call)** A
  `machine_login` has no row: its lease or shared use already says what it holds and since when, and
  core reads the target from them, so no second copy goes stale when a lease ends on its own.
- A `github_secret` takes `claude_oauth_token` rows, or `anthropic_api_key` rows if it says so, of
  scope `fleet` or `both`. They take no lease: a token does not rotate when it is used, so one can be
  set in several targets. Their cooldown is the pool's, shared as §1 says.
- **(call)** A person adds each target, and it is off until a person turns it on.
- **Who gets the secret.** Only a `fleet-rotator` service credential (§6.2), which one
  worker in the cluster holds. No machine's token, and never the chat server's caller `fleet`.
- **(call)** Core decides when a target moves and to what; the worker only carries the value to GitHub
  and says what it wrote. A claim per target keeps two replicas apart, and a pending credential covers
  a worker that stops between the write and its record.
- **(call)** A secret that someone else wrote or deleted is left alone until a person resumes the
  target, so the rotator does not replace a value a person set by hand. The one exception is a value set
  in the minutes after a worker stopped between its write and its record: core cannot tell the two
  writes apart.
- **(call)** The worker (#8194) is a process of its own of the fleet image, never the chat server's:
  anything on the LAN may call the chat server, while the worker holds the App's key and gets
  credentials. It takes no request but `/healthz` (`tools/go/fleet/README.md`, "The secret worker").
- **A limit in a run (#8013).** The worker lists the failed runs of each target's workflows every two
  minutes. **(call)** It reads the errors that the failed jobs reported (their check runs'
  annotations), not their logs: a log comes from another host, and holds whatever a pull request put
  in it. A run of a fork's code is left out. Core cools the credential that the job read, for the
  whole pool, and the target moves as it does for any credential that cools down.
- **Continue and check.** Core lets each failed attempt be re-run once, when the target holds a usable
  credential, and keeps what the re-run came to. A re-run that meets a new limit is a failed attempt of
  its own, so the next credential is set and it is re-run again, up to a last attempt.
- The routes are in `tools/go/core/README.md`, "Rotation targets".

## 7. Deploying

- The `fleet-rotator` routes must be reachable from the machines, on ScadBuddy's LAN host, with a
  `fleet` token (§6.2) required. Machines do not use the exchange route; only the in-cluster
  GitHub secret worker (§6.9) does, inside the cluster. The ingress change is in
  eh-homelab/clusters, dry-run on the server before merge.
- Core's `SCADBUDDY_CORE_AREAS` names `fleet` and `fleet-logins` (the leases need core's KEK,
  `SCADBUDDY_SECRET_KEY_FILE`).
- Each machine gets a `fleet` token (§6.2), made in Settings → System → Access tokens and
  written to a 0600 file on the machine.
- `fleetd` is published as a binary for linux/amd64 on a release tag, beside its image (every Go
  CLI has a Dockerfile, root `CLAUDE.md`). The project-ops plugin documents the systemd user unit.

## 8. What is left to the builder

- Names of tables, routes and the kind, where they read better.
- Any proper-lockfile detail not named in §3 and §6.6, matched to what Claude Code does.
- How the service learns a transcript's credential when the session started before the service.
  The account uuid in `.credentials.json` at the time is enough.

## 9. Issues
Epic: #7981. Item 12 is under the fleet UI epic #7972.


1. #7982: Measure: two live sessions in one config dir; rewrite the login from outside; check both use
   the new account on their next request. Also measure a `claude setup-token` token written as
   `accessToken` with no refresh token. This gates part 5's rotation.
2. #7983: The pool: `claude_login` kind, `scope`, machine lease (§6.1).
3. #7984: The `fleet-rotator` caller, proofs and routes (§6.2).
4. #7985: The session registry tables and routes (§6.3).
5. #7986: The reset parser in Go with IANA zones, and the shared vectors in all three ports (§6.5).
6. #7987: `fleetd`: session discovery and the registry (§6.6, first half).
7. #7988: `fleetd`: transcript events (§6.4).
8. #7989: `fleetd`: rotation and write-back (§6.6, second half).
9. #7990: Continue and the check (§6.7), after #7971's virtual senders.
10. #7991: The fleet's HTTP API and `fleet_sessions` (§6.8).
11. #7993: Deploying (§7).
12. #7994: The UI's session, machine and credential view, under the fleet UI epic #7972.
