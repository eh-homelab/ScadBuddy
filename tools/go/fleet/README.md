# fleet

ScadBuddy's agent fleet chat server: `fleetchat`'s MCP server (`tools/go/fleetchat`)
over ScadBuddy's own store and bus. The design is
`docs/superpowers/specs/2026-11-25-agent-fleet-messaging-design.md` §5 and §6.5-6.6.
It also holds the "ScadBuddy Fleet" GitHub App's parts (#8012, #8014, #8194;
`docs/superpowers/specs/2026-11-26-fleet-session-registry-and-rotator-design.md` §6.9): the
webhook receiver (`ghwebhook`), which the chat server serves, and the Actions secret writer
(`ghsecrets`) with the worker that calls it (`ghrotate`), which the same binary runs as a process
of its own ("The secret worker").

The image is `ghcr.io/eh-homelab/scadbuddy-fleet`, published by
`.github/workflows/build-go-image.yml`. It runs as uid 10003 and listens on 8080.

## Telemetry

The server exports traces, metrics and logs over OTLP/HTTP with the shared
`tools/go/telemetry` (service name `scadbuddy-fleet`), set by the standard `OTEL_*`
variables; with no endpoint every signal is off. Each request it serves is a SERVER span
(not `/healthz`); a request to `/github/webhook` comes from outside, so its `traceparent`,
`tracestate` and `baggage` are dropped first and its span starts a new trace. Each request to core (the store, the bus stream and the credential
exchange) a CLIENT span whose traceparent core continues, and the Go runtime and process
are measured. Its JSON log lines stay on stderr; with logs on, each also goes over OTLP
without its path, error or credential fields. The `log` package's lines (net/http's) stay
on stderr only.
A setting telemetry cannot use (such as a malformed endpoint URL) is logged as
"telemetry is off", and the server runs with every signal off.

## Package `sbfleet`

`sbfleet` imports `fleetchat` and nothing from `tools/go/core`: it reaches core only
over HTTP (`TestNoCoreImports` checks it; the binary also imports `tools/go/telemetry`, and
`ghrotate` `tools/go/claudecreds`).
`WrapTransport` wraps the transport of its requests to core (the binary passes
telemetry's `Transport`); `(*Exchange).WrapTransport` does the same for the exchange.

- `NewStore(coreURL, token)`: a `fleetchat.Store` over core's routes under
  `/api/v1/internal/crud/fleet/` (caller `fleet`; `tools/go/core/internal/fleet`):

  | Method | Route |
  |---|---|
  | `Touch` | `POST /agents/{session_id}/touch` |
  | `Agents` | `GET /agents` (`{"agents"}`) |
  | `Join` / `Leave` | `PUT` / `DELETE /channels/{name}/members/{session_id}`, `{name}` from `fleetchat.ChannelSegment`: a plain name as it is, a GitHub reference as `~` and its unpadded base64url, since core cannot take an escaped `/` or `#` in a path (#8149) |
  | `Channels` | `GET /agents/{session_id}/channels` (`{"channels"}`) |
  | `Send` | `POST /messages` `{"from", "channel" or "agent", "text"}` (`{"seq", "recipients"}`) |
  | `Inbox` | `GET /agents/{session_id}/inbox?limit=&peek=` (`{"messages", "more"}`; a page holds at most 4 MiB of text, and at least one message) |
  | `Rewind` | `PUT /agents/{session_id}/cursor` `{"seq"}` |

  A problem's `reason` maps to an error that `errors.Is` finds: `unknown-agent` (404)
  to `fleetchat.ErrUnknownAgent`, `unknown-channel` (404, a post to or a leave of a
  channel nobody has joined) to `fleetchat.ErrUnknownChannel`, `not-member` (403) to
  `fleetchat.ErrNotMember`, and
  `handle-taken` (409, two session ids that share their first 8 hex characters) to
  `sbfleet.ErrHandleTaken`, `seq-ahead` (422, a rewind past the cursor) to
  `fleetchat.ErrBadSeq`, and `text-too-long` (422, a text over core's 5 MiB, detail
  `text is longer than 5242880 bytes`) to `fleetchat.ErrTooLong`. `virtual-sender` (422,
  a DM to a virtual sender's name such as `rotator`) is `fleetchat.ErrVirtualSender`, as a
  `fleetchat.VirtualSenderError` whose text is core's detail, the sender's reject message
  alone, so `fleet_send` shows that text. Any other answer is an error that names the status. A 403
  with no `not-member` reason (the CRUD guard's refusal) is not `ErrNotMember`. Every
  request has a 30 s timeout.
- `NewBus(coreURL, token)`: a `fleetchat.Bus`. `Publish` does nothing: core publishes
  `fleet.message` itself when a send commits. `Subscribe` follows the change stream
  `GET /api/v1/internal/crud/fleet/changes` (served by the Python API,
  `backend/scadbuddy/api/crud_fleet.py`; core forwards it), a server-sent event
  stream whose frames are `backend/scadbuddy/agent_changes/hub.py`'s:
  - `change`, data `{"c", "p"}`, where `p` is the stored event as a JSON string. A
    `fleet.message` event's `recipients` (session ids) become
    `Event{SessionIDs: recipients}`; other kinds are skipped.
  - `ready`, data `{"resync", "reconnect"}`. It becomes `Event{Resync: true}` when
    `resync` is true (the server could not place `Last-Event-ID`: pruned, unknown, or
    too far behind) or `reconnect` is false (a stream sent no `Last-Event-ID`, the first
    one or any before a frame was seen, starts at the newest event, so what came before
    was never seen). With `reconnect` true and no `resync`, the replay before it lost
    nothing (every `fleet.*` event is logged), so it is no event.
  - `reconnected` (the server's own reader fell behind and replayed): `Event{Resync: true}`.
  - `: keepalive` comments, every 15 s.
  - A `ready` or `change` frame that cannot be read is logged and becomes
    `Event{Resync: true}`.

  Each stream logs a line once core answers 200, and each frame that becomes a resync
  logs one too.

  Every frame's `id` is kept and sent as `Last-Event-ID` on each reconnect. A stream
  that fails, is refused (a 401 or 403 too: the credential rotates), ends, or sends
  nothing for 45 s is followed again after a back-off of 500 ms doubling to 30 s,
  reset after a stream that delivered a frame. `Subscribe` returns only when its
  context ends.

The token function is called for every request. A read error fails that request (and,
for the stream, that attempt). Both take `OnUnauthorized(f)`: a request core refuses
with 401 calls `f` with the refused credential and is sent once more with the next one
(core's CRUD guard refuses before a route runs, so no route runs twice).

- `NewRegistry(coreURL, token)`: a `*Registry`, the session registry's reads over core's
  routes under `/api/v1/internal/crud/fleet/` (caller `fleet`;
  `tools/go/core/internal/fleet/registry.go`, spec
  `2026-11-26-fleet-session-registry-and-rotator-design` §6.3). The machine service writes
  the registry with its own caller, `fleet-rotator`; the `fleet` caller only reads it.

  | Method | Route |
  |---|---|
  | `Sessions(ctx, limit)` | `GET /sessions?limit=` (`{"sessions", "more"}`; the most recently seen first, by the newest host; a `limit` of 0 sends none, core's 50; core gives at most 200) |
  | `LiveSessions(ctx, limit)` | `GET /sessions?live=true&limit=` (as `Sessions`, with only the live hosts: `limit` counts the sessions with a live host, and the order and each `LastSeen` come from the live hosts, #8926) |
  | `Session(ctx, sessionID)` | `GET /sessions/{session_id}` (one `Session`, with all its hosts) |

  One session id can run on several machines at once. A `Session` is its id, handle,
  `LastSeen` (the newest host's) and `Hosts`, one `Host` per machine, the most recently
  seen first. A `Host` is where the session runs on that machine: its `Machine` (the id is
  a SHA-256 of the machine's `/etc/machine-id` and the user, never the raw id), pid and
  `ProcStart`, paths, git facts, Claude Code facts, the last rate limit and its reset, and
  `PreviousSessionID` (the session of the same process on the same machine before a
  `/clear`). `Live` is false for a session whose process has ended (#8612); such a row can
  have a nil pid, `ProcStart` and `Cwd`, and the session a nil `Handle`. A nil pointer is a fact the machine service did not send. `Credential` names the credential in use by its id, name, kind and
  last 4 characters, never its secret; it is nil when `CredentialID` is nil or names no
  credential that still exists. A 404 with reason `unknown-session` is
  `sbfleet.ErrUnknownSession`; other answers map as the `Store`'s do. It takes the same
  options as `NewStore`.

  A `Session` also carries its `Summary` and `SummaryUpdatedAt` (#8613), nil when it has none.
  `ChatSummaries(r)` is `r` as a `fleetchat.Summaries`, the write of `fleet_set_summary`: core's
  `PUT …/fleet/sessions/{session_id}/summary` with `{"text"}` alone (an empty text clears it).
  A 404 `unknown-session` is `ErrUnknownSession` and a 422 `fleetchat.ErrBadSummary`.

  `ChatRegistry(r)` is `r` as a `fleetchat.Registry`, the view of `fleet_sessions` and
  `GET /api/sessions`. It copies the session's summary and only the fields of `fleetchat.HostInfo`: not the account
  uuid, `proc_start` or `previous_session_id`. It reads `LiveSessions`, so `limit` counts
  the sessions with a live host. It leaves out each host that is not live, and a session
  with no live host. Its `LastSeen` is the newest live host's. A credential id that names no credential
  that still exists is a `CredentialInfo` with that id alone.

  `Rotations(ctx, limit, after, machine)` reads core's `GET …/fleet/rotations` (area
  `fleet-logins`, #8693): the rotations, the newest first, each with its machine (id and
  hostname), config dir, the credentials it moved from and to (`Credential`, nil when gone),
  reason, times and check (`sessions`, `verified_at`). A 404 `unknown-rotation` (an `after`
  that names no rotation) is `fleetchat.ErrUnknownRotation`. `ChatRotations(r)` is `r` as a
  `fleetchat.Rotations`, the view of `GET /api/rotations`: it copies only the fields of
  `fleetchat.RotationInfo`, and a credential id that names no credential is a
  `CredentialInfo` with that id alone.

  `ChatReader(r)` is `r` as a `fleetchat.ChatReader`, the reads of `GET /api/channels` and
  `GET /api/messages` (#9465): core's `GET …/fleet/channels` and
  `GET …/fleet/channels/{name}/messages` (`limit`, and `before` when set; the channel as
  `fleetchat.ChannelSegment`). A 404 `unknown-channel` is `fleetchat.ErrUnknownChannel`.

  `ChatContinue(r)` is `r` as a `fleetchat.Continuer`, the send of `POST /api/continue`
  (#8693): core's `POST …/fleet/continue` with the target (`{"all": true}`,
  `{"machine_id"}` or `{"session_id"}`) with its `seen_since` when it has one, which starts the target's workflow and answers at
  once (`{workflow_id, sessions}`, #9633). Core writes the text. A 404 `unknown-machine` or
  `unknown-session` is `fleetchat.ErrUnknownTarget`, a 422 `fleetchat.ErrBadContinueTarget`,
  and a 429 `continue-too-soon` a `*fleetchat.TooSoonError` with core's `retry_at`.

- `Registry.Installation(ctx, owner, repos, lost)`: core's `POST …/fleet/targets/installation`,
  what the App lost or gained (`ghwebhook`).
- `NewTargets(coreURL, token, worker)`: the secret worker's side of the GitHub rotation targets
  (`targets.go`; `tools/go/core/README.md`, "Rotation targets"), with the `fleet-rotator`
  credential: `Claim`, `Credential` (the one answer with a secret), `Record`, `Observed`,
  `Failed`, and for the runs of a target's workflows `Limited`, `Reruns` and `RanAgain`. A 409
  `not-claimed` is `ErrNotClaimed`, a 409 `not-wanted` is `ErrNotWanted` and a 409
  `not-the-rotators` is `ErrNotTheRotators`.
- `NewExchange(coreURL, proofFile, proof)`: the `fleet` service credential (another caller's with
  `As(caller)`) from the
  service-token exchange (root `README.md`, "The service-token exchange"). `Token`
  reads the proof file again and posts it to `POST /api/v1/auth/service-token`
  (`client_id` `fleet`, or the caller given to `As`) when it holds no credential, at half-life (7.5 of the 15
  minutes), and after `Invalidate`, which drops a credential core refused; it exchanges
  again at once, but never under 10 s after the last exchange. A failed exchange is
  tried again after 5 s, doubling to 60 s, and a 429 after its `Retry-After`; meanwhile
  the credential held serves until it expires. The proof is `ProofKubernetes` (a
  projected ServiceAccount token, ServiceAccount `scadbuddy-fleet`, audience
  `scadbuddy`) or `ProofBootstrap` (a secret whose hash the API holds as the file
  `fleet` in `SCADBUDDY_SERVICE_BOOTSTRAP_DIR`). It mirrors the agent's
  `ExchangeCredential` (`agent/src/api/serviceCredential.ts`), and also resends a request
  once after a 401 with a renewed credential. A refused connection (the API not up yet)
  sets no back-off. It never logs the proof
  or the credential.

## Package `ghsecrets`

`ghsecrets` writes GitHub Actions secrets as a GitHub App. It imports nothing else from
this repository, so fleetd can use it later. `ghrotate` calls it; no HTTP route does.

- `New(Config{AppID, InstallationID, PrivateKey, …})` and `ParsePrivateKey` (PEM,
  PKCS #1 as GitHub gives it, or PKCS #8).
- `Target{Owner, Repo, Name, Visibility, SelectedRepositoryIDs}`: a repository secret
  when `Repo` is set, else an organisation secret. `Visibility` (`all`, `private`, the
  default, or `selected` with `SelectedRepositoryIDs`) is for an organisation secret only.
  A name must match GitHub's rule (letters, digits and `_`, not a digit first, not
  `GITHUB_` first).
- `Set(ctx, target, value)`:
  1. It signs the App's JWT: RS256 over `iat` (now minus 60 s), `exp` (now plus 9
     minutes; GitHub refuses more than 10) and `iss` (the App id)
     ([GitHub's JWT page](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)).
  2. It mints an installation token for this one write:
     `POST /app/installations/{id}/access_tokens` with `permissions`
     `{"secrets":"write"}` and `repositories` `[repo]` for a repository target, or
     `{"organization_secrets":"write"}` for an organisation target
     ([create an installation access token](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)).
     An organisation permission gives no repository's contents, so that token names no
     repository. A token whose answer holds a permission that was not asked for (other
     than `metadata` at `read`, which GitHub can add), or the asked one at another level,
     is refused and not used; so is a repository target's token whose `repositories` is
     not that one repository, and an organisation target's token whose answer names any
     repository.
  3. `GET …/actions/secrets/public-key`, a sealed box with that key
     (`golang.org/x/crypto/nacl/box` `SealAnonymous`), then
     `PUT …/actions/secrets/{name}` with `encrypted_value` and `key_id`, and for an
     organisation secret `visibility` (and `selected_repository_ids`)
     ([repository secrets](https://docs.github.com/en/rest/actions/secrets#create-or-update-a-repository-secret),
     [organisation secrets](https://docs.github.com/en/rest/actions/secrets#create-or-update-an-organization-secret)).
- `UpdatedAt(ctx, target)`: the secret's `updated_at`, with a token minted the same way at
  `read`. GitHub sends no webhook when a secret changes, so a scheduler compares this with
  its last write to find an overwrite. A missing secret is `ErrNotFound`. A token that GitHub
  refuses because the App is not installed on the target, or is suspended, is `ErrNotInstalled`.

- For the runs of the workflows that read a secret (`runs.go`, #8013), each with a token of its own
  for that one repository: `FailedRuns` (a workflow's newest failed runs, with the last answer's
  ETag, and one token kept for `listTokenLife` since an ETag may hold for its token alone;
  `actions: read`), `ReadRun` (`actions: read`), `Failures` (the errors that an attempt's
  failed jobs reported, from their check runs' failure annotations; `actions: read` and `checks:
  read`) and `Rerun` (`rerun-failed-jobs`; `actions: write`). `Final(err)` is whether GitHub refused a
  call for good, so that the same call would be refused again. It never reads a job's log: GitHub
  answers that with a redirect to a storage host, and a log holds whatever the job printed.

The writer never caches, logs or returns a token or the JWT. It never logs the key, the
value or the sealed value either. It follows no redirect. Each request to GitHub is a CLIENT span (`Config.WrapTransport`,
telemetry's `Transport`), but the writer strips `traceparent`, `tracestate` and `baggage`
after that wrap, so no trace context reaches GitHub. An error names the method, the
path, the status and GitHub's `message` (cut to 200 bytes at a rune's start), never a header or a body that was sent. Each
write logs one line, "github secret set", with the owner, repository, name and key id.

## Package `ghrotate`

`ghrotate` is the GitHub secret worker (#8194): it keeps each GitHub Actions secret that a person
made a rotation target set to a usable credential of the pool. Core decides what a target needs
and which credential it gets (`tools/go/core/README.md`, "Rotation targets"); the worker carries
the value to GitHub and says what it wrote. `Worker.Step` runs at the start and then every `Every`:

1. It claims the enabled targets. Core gives a target to one worker at a time.
2. A target that is broken or overwritten is left alone.
3. A target that wants nothing has its secret's `updated_at` read every `checkEvery` and sent to
   core, which finds a write or a delete by someone else.
4. A target that wants a credential has that read first, so a value that someone else set is not
   replaced. Then the worker asks core for the credential with that same time, sets the secret,
   reads the secret's new `updated_at` and records the write. When core answers that the target
   wants none, the worker sends the time again, to learn and log whether someone else wrote the
   secret. The first set has nothing to compare: adding a target lets the rotator replace what the
   secret held.
5. With no usable credential the target keeps what it holds, and the worker asks again when one
   recovers, within `noneMin` and `noneMax`. A refusal by GitHub goes to core as the target's
   last error and waits `retryAfter`; a target that the App is not installed on, or whose
   repository is gone, is broken.

A worker that stops between the write and its record leaves the credential pending at core, and
the next claim writes it again. It never logs a value. The counter `fleet.github.secret.sets` has
the attribute `outcome` (`set`, `none-usable`, `failed`).

### Runs that failed on a usage limit

For a target that was set and names its `workflows`, each step also does this (`runs.go`, #8013):

1. Before it looks at the secret, it lists each workflow's newest failed runs and reads the errors
   of each attempt it has not read yet. An error that ends with Claude Code's limit text, alone on
   its line or after a colon ("You've hit your 5-hour limit · resets 8:20pm (UTC)"), is a limit; its
   reset is read by `claudecreds.ResetFromText`, else it is `defaultCooldown` after the job. The
   workflow has to report that text as an error (`::error::`), or the worker sees a plain failure.
   Attempts older than `lookBack` are left out, and so is a run of a fork's code, which gets no
   secret and could report any error it likes.
2. It tells core, which cools the credential that the job read. The target then wants another one,
   which the same step sets.
3. After that it asks core which runs to re-run. Core lets each go once, when the target holds a
   usable credential, and the worker re-runs its failed jobs, unless the run was re-run already. When
   GitHub does not answer or fails (`ghsecrets.Final` is false), it hands the attempt back to core
   (`unsent`), which lets it go again at a later step. When GitHub refuses the re-run, or the run is
   gone, that is the end of it (`refused`).
4. It looks at each re-run until it ended, and tells core what it came to: `passed`, `failed` (for
   another reason), `limited` (step 2 again), `superseded` or `refused`.

A list or a read of a run that fails is logged and tried again at the next step; none of this stops
the secret from being set. The counter `fleet.github.runs` has the attribute `event`: `limited`,
`rerun`, a re-run's outcome, or `unsent`.

## Package `ghwebhook`

`ghwebhook.New(secret, Options)` is the receiver of the App's webhook deliveries, served
at `/github/webhook`. Pomerium sends the public
`https://scadbuddy.sso.nullreference.io/fleet/github/webhook` to it and rewrites the path
(eh-homelab/clusters#4432). That route is public, so the handler is its only guard:

| Delivery | Answer |
|---|---|
| A method other than `POST` (Pomerium cannot limit the method on a public route) | 405, `Allow: POST` |
| No `X-Hub-Signature-256: sha256=<64 hex>` | 401; the body is not read |
| A body over 1 MiB | 413 |
| A signature that is not the HMAC-SHA256 of the raw body with the secret (compared in constant time, [GitHub's page](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)) | 401; the body is not parsed |
| `X-GitHub-Event` `installation` or `installation_repositories` | 204, after one log line, one count and `Options.Installation`; 503 when that fails |
| Any other event | 204; the body is not parsed |
| No `X-GitHub-Event` | 204; the body is not parsed; one debug log line with the delivery id |
| One of the two events with a body that is not JSON | 400 |

The log line, "github app installation event", holds the event, the action, the delivery
id, the installation id and, for `installation`, the account id and the count of
repositories; for `installation_repositories`, the repository selection and the counts
and ids of the repositories added and removed. It holds no name, login or secret. The
counter `fleet.github.webhook.installation_events` has the attributes `event` and
`action`.

`Options.Installation` is told of each account or repository that the App lost (an installation
`deleted` or `suspend`, a repository removed) or gained (`created`, `unsuspend`,
`new_permissions_accepted`, a repository added). The server passes it to core
(`Registry.Installation`), which marks the account's or the repositories' targets broken, or
clears that mark. The names go there only, never to the log. GitHub does not send a failed
delivery again by itself, but a lost target also breaks at the worker's next token. An
installation on selected repositories (`repository_selection`) gains only those the event lists.
GitHub's schema leaves that list (`repositories`) optional, and its example of an `unsuspend` has
none: the whole account is then gained, and the worker's next token breaks again each target that
the App does not cover.

## Binary

`main.go` serves `/mcp` (fleetchat's streamable HTTP handler, server name
`scadbuddy-fleet`, its version from the build info or `dev`), `GET /api/sessions`
(fleetchat's `NewSessionsHandler` over `sbfleet.ChatRegistry`: the session registry, with
each credential's id, name, kind and last 4 characters, never a secret, a token or an email;
#7991), `GET /api/rotations` (fleetchat's `NewRotationsHandler` over `sbfleet.ChatRotations`:
the login rotations and their checks, with the same credential names; #8693), `POST
/api/continue` (fleetchat's `NewContinueHandler` over `sbfleet.ChatContinue`: a person's
continue of every live session, one machine's or one session, from `rotator`; #8693),
`GET /api/channels` and `GET /api/messages` (fleetchat's
`NewChannelsHandler` and `NewChannelMessagesHandler` over `sbfleet.ChatReader`: a person's read
of every channel and a channel's messages, read as no agent; #9465) and
`GET /healthz`
(`ok`), and `/github/webhook` (`ghwebhook`) when a webhook secret file is set. On SIGTERM it takes no new request and lets the open ones finish for 5 s,
then ends those still open (MCP `subscriptions/listen` streams) and stops within 10 s. Apart from the
webhook's signature check, the server has no auth of its own. Anything on the LAN may call it, directly or through ScadBuddy's `/mcp`
(the owner's decision of 2026-11-26): its NetworkPolicy admits ScadBuddy's pods and the LAN's Gateway. The
internet reaches it directly only at `/github/webhook`, through the SSO host's one public Exact route
(eh-homelab/clusters#4432). With core's `SCADBUDDY_CORE_FLEET_URL` set, every person signed in
themselves to ScadBuddy, on any host, also reaches `/api/sessions`, `/api/rotations`,
`/api/channels` and `/api/messages` through core
("Deploying"): every machine's sessions and rotations, as anything on the LAN may (the owner's
decision of 2026-12-01). Core does not forward `/api/continue`, which records no person; such a
person continues through core's own `POST /api/v1/fleet/continue`, which records them as the
sender. Core does not
scope these to the person's own machines, as it scopes its rescan and forget routes. Unset, these
routes are reached on the LAN only. They have `/mcp`'s auth: no secret, token or email,
and a continue carries no text (a person's own text goes through core's `POST
/api/v1/fleet/continue`, signed in). A continue must be sent as `application/json` (415
otherwise), so no cross-site web page can send one. The reads take no body; `/api/sessions` takes no query parameter but `limit`, and
`/api/rotations` none but `limit`, `after` (a rotation id) and `machine_id`
(`tools/go/fleet/api_test.go` fails if a response holds a field named like a secret, token,
login, refresh token or email, or a token-shaped value). `POST /api/continue` (spec §6.8)
takes a JSON body with exactly one target, `{"all": true}`, `{"machine_id"}` or
`{"session_id"}`, an optional `seen_since` (RFC 3339), and no other field (422), and no query
parameter (400). It never takes
text: core sends its own fixed text from one Temporal workflow per target, which allows each
target once a minute across every replica (429 with `Retry-After` and `retry_at`); a continue
that told no session does not count. An unknown machine or session is a 404. It answers as
soon as core started the send, `{"workflow_id", "sessions"}`: the sessions it tells (#9633;
`tools/go/core/README.md`, area `fleet`). A machine's own continue after a rotation is
core's (#7990).

| Flag | Environment | Default |
|---|---|---|
| `-listen` | `FLEETCHAT_LISTEN` | `:8080` |
| `-core-url` | `FLEETCHAT_CORE_URL` | required: core's URL, such as `http://scadbuddy-core:8080` |
| `-service-token-file` | `FLEETCHAT_SERVICE_TOKEN_FILE` | a projected ServiceAccount token, exchanged for the `fleet` credential |
| `-service-bootstrap-file` | `FLEETCHAT_SERVICE_BOOTSTRAP_FILE` | a bootstrap secret, exchanged for the `fleet` credential |
| `-credential-file` | `FLEETCHAT_CREDENTIAL_FILE` | a fixed `fleet` credential, read again at every request and never renewed (tests, local runs) |
| `-max-text` | `FLEETCHAT_MAX_TEXT` | `5242880` (5 MiB) |
| `-page-size` | `FLEETCHAT_PAGE_SIZE` | `50` |
| `-max-page-size` | `FLEETCHAT_MAX_PAGE_SIZE` | `200` |
| `-github-webhook-secret-file` | `FLEETCHAT_GITHUB_WEBHOOK_SECRET_FILE` | none: the webhook secret. Unset, `/github/webhook` is not served |

Exactly one of the three credential settings is required. The chat server refuses the App's key,
id and installation id, which are the secret worker's. The webhook secret file is read once, at
start, with the space around it trimmed; an empty or unreadable file stops the start. The start
logs one "github app" line that says whether the webhook is served, never a file's content. An exchanged credential is
renewed in the process (`NewExchange`); a fixed one lasts 15 minutes unless something
rewrites the file. A flag wins over its variable, which wins over the default. A bad
value, from either, stops the start. `--help` and `-version` need no core URL.

`/mcp` is stateless (#8714; `tools/go/fleetchat/README.md`, "Service and server"): it
keeps no MCP session, so any replica serves any request and nothing is lost when a pod
goes. Claude Code never sends `DELETE /mcp` when it exits (measured 2026-11-25 with
Claude Code 2.1.332: four `claude -p` runs through a logging proxy against a local stack
sent none), which no longer leaves anything open. The `-session-timeout` setting went
with the sessions; `FLEETCHAT_SESSION_TIMEOUT` is ignored if it is still set.

Core measures a text decoded and refuses one over its own 5 MiB limit with a 422 that names
the limit, so a `-max-text` above 5 MiB does not let longer texts through. Core caps a send's
body at six times that limit plus 1 MiB, room for every byte of a text at the limit as a
6-byte JSON escape (`\u0001`), so a text within the limit is never a 413.

## The secret worker

With `-rotator-token-file` or `-rotator-credential-file` the binary is the GitHub secret worker
(`ghrotate`) and not the chat server. The two are never one process: anything on the LAN may call
the chat server, and the worker holds the App's key and gets pool credentials. The worker serves
`/healthz` alone, so nothing can ask it for a value. It refuses the chat server's credential
settings and the webhook secret.

| Flag | Environment | Default |
|---|---|---|
| `-listen` | `FLEETCHAT_LISTEN` | `:8080` (`/healthz`) |
| `-core-url` | `FLEETCHAT_CORE_URL` | required |
| `-rotator-token-file` | `FLEETCHAT_ROTATOR_TOKEN_FILE` | a projected ServiceAccount token, exchanged for the `fleet-rotator` credential |
| `-rotator-credential-file` | `FLEETCHAT_ROTATOR_CREDENTIAL_FILE` | a fixed `fleet-rotator` credential, read again at every request and never renewed (tests, local runs) |
| `-github-app-id` | `FLEETCHAT_GITHUB_APP_ID` | required: the App's id (5941183 for "ScadBuddy Fleet") |
| `-github-installation-id` | `FLEETCHAT_GITHUB_INSTALLATION_ID` | required: the installation's id (186236249 on eh-homelab) |
| `-github-app-key-file` | `FLEETCHAT_GITHUB_APP_KEY_FILE` | required: the App's private key (PEM), read once, at start |
| `-github-api-url` | `FLEETCHAT_GITHUB_API_URL` | `https://api.github.com` (another one is for tests) |

There is no bootstrap setting: the API mints a `fleet-rotator` credential for the worker's
ServiceAccount alone (`backend/scadbuddy/auth/exchange.py` `CLUSTER_ONLY_CALLERS`).

## Deploying

eh-homelab/clusters deploys it: `applications/scadbuddy/scadbuddy-fleet.yaml` and
`networkpolicy-fleet.yaml` (#7903), with `fleet` in core's `SCADBUDDY_CORE_AREAS` in
`scadbuddy.yaml` (measured 2026-12-20: three ready replicas in
`kubectl -n bambuddy get deploy scadbuddy-fleet`). ScadBuddy's deploy
(`deploy.reusable.yml`) moves the image pin with each build that published a fleet image,
and keeps it otherwise. The deploy needs:

- Core serves the fleet's routes only when `SCADBUDDY_CORE_AREAS` names `fleet`
  (`tools/go/core/README.md`). Without it the routes go to Python, which has none of them
  but `GET …/fleet/changes`.
- The pod runs as the ServiceAccount `scadbuddy-fleet`, which the API maps to caller
  `fleet` (`backend/scadbuddy/auth/exchange.py` `SERVICE_ACCOUNTS`).
- The proof is a projected ServiceAccount token, audience `scadbuddy`, from a projected
  volume (not `subPath`), named by `FLEETCHAT_SERVICE_TOKEN_FILE`. On compose or a laptop,
  use `FLEETCHAT_SERVICE_BOOTSTRAP_FILE` and the file `fleet` in the API's
  `SCADBUDDY_SERVICE_BOOTSTRAP_DIR` instead. Never deploy `FLEETCHAT_CREDENTIAL_FILE`: a
  fixed credential is not renewed.
- A route on ScadBuddy's LAN-only hostname, `https://scadbuddy.internal.nullreference.io/fleet/mcp`
  rewritten to the server's `/mcp`, so anything on the LAN can call it (the owner's decision of 2026-11-26).
  The hostname's DNS record is DNS-only, so `/mcp` is never on the internet.
  `/api/sessions`, `/api/rotations` and `/api/continue` have no route on that hostname yet (#8693).
  On any other host, core forwards the Fleet page's `/fleet/api/sessions`, `/fleet/api/rotations`,
  `/fleet/api/channels` and `/fleet/api/messages` here for a person signed in themselves when its
  `SCADBUDDY_CORE_FLEET_URL` names this server (core's README); the NetworkPolicy already admits
  ScadBuddy's pods.
- A NetworkPolicy that admits, on 8080, ScadBuddy's pods and that Gateway's proxy pods (apart
  from the webhook's signature check, the server has no auth of its own), and lets the pod reach only DNS and core.
  The SSO host's Pomerium proxy reaches it
  for `/github/webhook` only (eh-homelab/clusters#4432).
- For the GitHub App's webhook: its secret from 1Password `homelab - prod` /
  `scadbuddy-fleet-github-webhook` as `FLEETCHAT_GITHUB_WEBHOOK_SECRET_FILE`.
- Replicas: any number. The server keeps no MCP session (`/mcp` is stateless, #8714),
  so the Service needs no `sessionAffinity` and the route no hash. Each replica holds
  one change-stream connection to core and exchanges its own credential.

The secret worker is a Deployment of its own from the same image, `scadbuddy-fleet-rotator`
(eh-homelab/clusters `applications/scadbuddy/scadbuddy-fleet-rotator.yaml`, #8014). It is at zero
replicas and has no key yet (clusters `main`, 2026-12-24); its file lists the steps to turn it on. It
runs with:

- The ServiceAccount `scadbuddy-fleet-rotator`, which the API maps to caller `fleet-rotator`, and
  its projected token (audience `scadbuddy`) as `FLEETCHAT_ROTATOR_TOKEN_FILE`.
- The App's key from 1Password `homelab - prod` / `scadbuddy-fleet-github-app` as
  `FLEETCHAT_GITHUB_APP_KEY_FILE`, with its `app-id` and `installation-id`.
- A NetworkPolicy with no ingress but the kubelet's probe, and egress to DNS, core and
  api.github.com only.
- `fleet-logins` in core's `SCADBUDDY_CORE_AREAS`.

Any number of replicas is safe, and one is enough. Nothing is written until a person adds a target
and turns it on.

## Commands

```bash
cd tools/go/fleet && go vet ./... && go test -race ./...
docker build -f tools/go/fleet/Dockerfile -t scadbuddy-fleet:dev .   # repo root as context
```
