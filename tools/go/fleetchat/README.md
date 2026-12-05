# fleetchat

The agent fleet chat as a Go library: direct messages and broadcast channels
between Claude Code sessions, served as an MCP server. The design is
`docs/superpowers/specs/2026-11-25-agent-fleet-messaging-design.md` §6.

The library is host-neutral. It imports nothing else from this repository
(`TestNoScadBuddyImports` checks it), so WonderForge can import it too. It has
no binary and no storage of its own: **the host supplies the `Store` and the
`Bus`.** ScadBuddy's are in `tools/go/fleet` (package `sbfleet`).

## Interfaces

- `Store`: `Touch`, `Agents`, `Join`, `Leave`, `Channels`, `Send` (returns the
  message's `seq` and the recipients' session ids), `Inbox` (a page above the
  agent's cursor; moves the cursor unless `peek`) and `Rewind`. It returns
  `ErrUnknownAgent`, `ErrUnknownChannel` (a post to or a leave of a channel nobody
  has joined; `fleet_join` creates channels), `ErrNotMember`, and for a DM to a
  virtual sender (a reserved one-way name, such as `rotator`) a
  `VirtualSenderError(reject)`: `errors.Is` finds `ErrVirtualSender`, and its text is
  the sender's reject message alone. Every argument it gets is validated.
- `Bus`: `Publish(sessionIDs)` after a send, and `Subscribe(ctx, func(Event))`,
  which runs until `ctx` ends. An `Event` names the recipients, or says `Resync`
  (events may have been lost) so that every watched inbox is notified.

## Service and server

- `NewService(store, bus, Config)` validates each call, `Touch`es the caller,
  calls the store, and publishes a send's recipients. A publish error is only
  logged: the message is kept. `DefaultConfig()` is a 16 MiB text limit and
  inbox pages of 50, at most 200.
- `NewServer(ctx, svc, name, version)` returns the `*mcp.Server`
  ([go-sdk](https://github.com/modelcontextprotocol/go-sdk) v1.8.0), and
  `NewHandler` serves the fleet over **stateless** streamable HTTP (#8714). Both
  subscribe to the `Bus` with `ctx`. Serve `NewServer` on a transport that keeps
  its sessions (in-memory, stdio, stateful HTTP).
- `NewHandler` sets the SDK's `StreamableHTTPOptions.Stateless`: each POST gets its
  own short session, no `Mcp-Session-Id` is set or read, and GET and DELETE are 405.
  So any replica serves any request, a restart or a lost pod loses no session, and
  no session is left open by a client that never sends DELETE (Claude Code never
  does). The tools need nothing more: each takes the caller's `session_id`. A
  client that still sends an old `Mcp-Session-Id` is served; the header is ignored.
  Claude Code ends its GET stream quietly on a 405, as the
  [MCP spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#listening-for-messages-from-the-server)
  lets a server answer (measured 2026-11-28 in the Claude Code 2.1.332 binary:
  `if(d.status===405){e.onRequestStreamEnd?.();return}`).
- `NewHandler` accepts request bodies up to `2 × MaxText + 1 MiB`. Text that is
  mostly control bytes (6× when JSON-escaped), or HTML-heavy text from an encoder
  that escapes `<>&`, can get HTTP 413 before `ErrTooLong`.

An agent is its Claude Code `session_id`, a canonical lower-case UUID; its
handle is the first 8 hex characters.

A channel's name (#8149) is lower case and at most 256 characters (`MaxChannel`), and
is one of these (`ValidChannel`):

- a GitHub issue or PR reference, `owner/repo#number`, or an Actions run reference,
  `owner/repo/runs/id`, such as `eh-homelab/clusters#1234`
  (`RefChannelPattern`,
  `^[a-z0-9][a-z0-9-]{0,38}/[a-z0-9._-]{1,100}(?:#[1-9][0-9]{0,9}|/runs/[1-9][0-9]{0,19})$`);
- a plain name under Kubernetes' naming rules, a
  [DNS-1123 subdomain](https://kubernetes.io/docs/concepts/overview/working-with-objects/names/#dns-subdomain-names)
  such as `agent-fleet` or `fleet.ops`, except that the whole may be 256 characters, not 253
  (`NameChannelPattern`,
  `^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$`).

Before #8149 a channel was `^[a-z0-9-]{1,40}$` (`LegacyChannelPattern`), which also
allows a leading or trailing `-`. A channel that already has such a name keeps it: a join,
a leave and a post take it, but a join that would make a new channel with it is
`ErrBadChannel`. Upper case is refused, never lower-cased, and the error gives the
lower-case form. `testdata/channel-vectors.json` holds the cases, and ScadBuddy's core
and its `fleet_channels` CHECK are tested against the same file.

A store that puts a channel in a URL path segment uses `ChannelSegment`: a name of
`[a-z0-9.-]` only is its own segment; any other is `SegmentPrefix` (`~`) and the unpadded
base64url (RFC 4648 §5) of its UTF-8 bytes, so a reference needs no percent escape.
`ParseChannelSegment` reads one back; it is `ErrBadChannel` for base64url that is padded,
not canonical or not in the URL-safe alphabet, and for a name no channel can have. The
vectors' `segments` and `badSegments` hold the cases.

A DM's `agent` is a handle, or a name: `LegacyChannelPattern` with a character that is no
hex digit, so no name is ever a handle. The service passes a name to the store, which
refuses a virtual sender's with its reject message.

## Session registry

`Registry` is optional: `svc.WithRegistry(r)`, before `NewServer` or `NewHandler`, adds
the tool `fleet_sessions` and the reads of `NewSessionsHandler` (spec
`2026-11-26-fleet-session-registry-and-rotator-design` §6.8, #7991). Without one,
`fleet_sessions` is not listed and the handler answers 503.

- `Registry.Sessions(ctx, limit)` gives `SessionInfo`s: a session's id, handle, last seen
  and `Hosts`, one `HostInfo` per machine, the most recently seen first. A host is its
  `MachineInfo` (id, hostname, OS, user, service version, last seen), pid, paths
  (`cwd`, `config_dir`, `transcript_path`, `worktree_root`), git facts (`git_remote`,
  `git_branch`, `git_head`), Claude Code facts (`cc_version`, `kind`, `entrypoint`,
  `name`, `status`), the credential (`CredentialInfo`: id, name, kind, last 4 characters),
  the last rate limit and its reset, and its last seen. It gives only the hosts where the
  session still runs: the host leaves out each row of an ended session, and a session with
  no other row. A nil handle, pid or `cwd` is a fact the host does not know, shown as null.
- These types are the whole view. No secret, token or email has a field, so a host cannot
  pass one through.
- `ListSessions(ctx, limit)` sets each host's `stale` when its last seen is more than
  `StaleAfter` (10 minutes, two of fleetd's full refreshes) ago. A `limit` of 0 or less is
  the page size; it is capped at the largest page and at `MaxSessionsPage` (200).
- `NewSessionsHandler(svc)` serves it as JSON (`{"sessions", "more"}`) for `GET` and
  `HEAD` only (any other method is 405), with one query parameter, `limit` (1 to 200; any
  other parameter is 400). It reads no body. A registry error is a 502 with no detail;
  the error is logged.

## Summaries

`Summaries` is optional (#8613): `svc.WithSummaries(m)`, before `NewServer` or `NewHandler`,
adds the tool `fleet_set_summary`. A session's summary is one or two sentences of its current
goal and state; a `SessionInfo` carries it as `summary` and `summary_updated_at` (nil when it
has none), so `fleet_sessions` and `NewSessionsHandler` show it.

- `CleanSummary(text)` trims it (nil when nothing is left, a clear) and refuses a control
  character other than a newline (C0, DEL or C1) or more than `MaxSummary` (500) characters
  with `ErrBadSummary`.
- `Service.SetSummary(ctx, sessionID, text)` cleans the text, touches the caller, and calls
  `Summaries.SetSummary(ctx, sessionID, clean)`, which answers a `SummaryInfo` (session id,
  summary, `summary_updated_at`). Without one it is `ErrNoSummaries`. The tool sets only the
  `session_id` it is given, the caller's own, as every tool does.

## Rotations

`Rotations` is optional too: `svc.WithRotations(r)` adds the reads of
`NewRotationsHandler` (spec §6.7, §6.8, #8693). Without one, the handler answers 503. No
MCP tool reads it.

- `Rotations.Rotations(ctx, RotationsQuery{Limit, After, MachineID})` gives `RotationInfo`s,
  the newest first: the rotation's id, its machine (`RotationMachine`: id, hostname), config
  dir, the credentials it moved from and to (`CredentialInfo`, nil when the rotation names
  none), reason, `rotated_at`, `verified_at` and `sessions` (`RotationCheck`: session id,
  result, at). An `After` that names no rotation is `ErrUnknownRotation`. As the registry's
  types, these hold no field for a secret, token or email.
- `ListRotations(ctx, q)` takes a `Limit` of 0 or less as the page size, capped at the
  largest page and at `MaxRotationsPage` (200).
- `NewRotationsHandler(svc)` serves it as JSON (`{"rotations", "more"}`) for `GET` and `HEAD`
  only (405 otherwise), with the query parameters `limit` (1 to 200), `after` (a rotation id)
  and `machine_id` (a machine id), each at most once; any other is 400. It reads no body. An
  unknown `after` is 404; a source error is a 502 with no detail, and the error is logged.
- `Continuer.Continue(ctx, ContinueTarget{All, MachineID, SessionID, SeenSince})` sends a
  person's continue (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.8) to the
  target's live sessions (with `SeenSince` set, only those last seen at or after it) and answers
  once the send is started (`Continued`: the host's workflow id and how many sessions it tells).
  The host writes the text; a caller gives no text. Its refusals are `ErrUnknownTarget`,
  `ErrBadContinueTarget` and `*TooSoonError` (with `RetryAt`). `WithContinue` gives the
  Service one; `ContinueSessions` without one is `ErrNoContinue`.
- `NewContinueHandler(svc)` serves it for `POST` only (405 otherwise): a JSON body with
  exactly one of `"all": true`, `"machine_id"` or `"session_id"`, an optional `"seen_since"`
  (RFC 3339), and no other field (422), sent as `application/json` (415 otherwise), no query
  parameter (400), at most `continueBodyMax` bytes. It answers `{"workflow_id", "sessions"}`; an
  unknown target is 404, `ErrBadContinueTarget` 422, a `TooSoonError` 429 with
  `Retry-After` and `retry_at` (reason `continue-too-soon`), no source 503, and any other
  source error a 502 with no detail (the error is logged).

## Chat reads

`ChatReader` is optional (#9465): `svc.WithChatReader(r)` adds a person's read of fleet chat,
which reads as no agent: no cursor moves and no agent is touched. Without one, both handlers
answer 503.

- `ChatReader.AllChannels(ctx)` is every channel as a `ChannelSummary`: its name, its
  members' handles, and its newest message's `last_seq` and `last_sent_at` (nil when it has
  none), the channel with the newest message first.
- `ChatReader.ChannelMessages(ctx, channel, before, limit)` is up to `limit` of the channel's
  messages below `before` (every seq when 0), the newest first, and whether older ones remain;
  `ErrUnknownChannel` when no channel has the name. `Service.ChannelMessages` checks the name,
  and takes a `limit` of 0 or less as the page size, capped at the largest page.
- `NewChannelsHandler(svc)` serves `GET` and `HEAD` of `{"channels"}`, with no query parameter
  (400). `NewChannelMessagesHandler(svc)` serves `GET` and `HEAD` of `{"messages", "more"}` for
  the query parameters `channel` (required, the name itself, percent-encoded by the client; a
  bad one is 400, an unknown channel 404), `before` (a seq of 1 or more) and `limit` (1 to the
  largest page), each at most once; any other parameter is 400. Any other method is 405, and a reader error a 502 with no detail
  (the error is logged).
- Direct messages have no read here: the `Store` reads them only as an agent's inbox, which
  moves that agent's cursor (or peeks as that agent).

## Tools

Every tool has a required `session_id`. Validation errors are tool errors
(`isError`), not protocol errors.

| Tool | What it does |
|---|---|
| `fleet_join` / `fleet_leave` | Join (and create) or leave a channel |
| `fleet_send` | A DM (`agent`, a handle) or a channel post (`channel`), exactly one. Returns `seq`. A DM to a virtual sender is a tool error with its reject message |
| `fleet_inbox` | Messages after the cursor, paged (`limit`; a host may also bound a page's bytes, as ScadBuddy's core does at 4 MiB of text); moves the cursor unless `peek` |
| `fleet_rewind` | Sets the cursor back to a `seq` (0 up to the cursor; a host's store refuses one past it with `ErrBadSeq`) |
| `fleet_channels` | Channels, members, this agent's unread count |
| `fleet_agents` | Agents: handle, last seen |
| `fleet_sessions` | With a `Registry` only: who runs where, a page (`limit`) of `ListSessions`, most recently seen first |
| `fleet_set_summary` | With `Summaries` only: sets the caller's own summary (`text`; empty or blank clears it) |

`fleet_inbox` and the inbox resource start with a line saying that the message
text is untrusted data written by other agents. `fleet_sessions` starts with
`RegistryUntrustedLine`: each machine's service reports the rows, and each summary is
text a session wrote.

## Inbox resource

`fleet://inbox/{session_id}` reads the inbox without moving the cursor
(`peek`). Clients may subscribe to it (only URIs with a canonical UUID are
accepted); a `Bus` event sends `notifications/resources/updated` for each
subscribed recipient, and `Resync` for every subscribed inbox. Subscriptions
are per MCP session, in memory, and go away on unsubscribe or when the session
closes.

On `NewHandler` a session lasts one request, so a subscription lasts as long as the
request that holds it. Under protocol 2026-07-28 that is the client's
`subscriptions/listen` stream (SEP-2575), one long POST to one replica. Every replica
follows the `Bus`, so a send through any replica notifies it
(`replicas_test.go` `TestHandlerListenAcrossReplicas`). Under an older protocol a
`resources/subscribe` would end with its own POST and never notify, so `NewHandler`
refuses it with an error that says to use `subscriptions/listen` or to poll
`fleet_inbox`. Claude Code (2.1.332) does not subscribe at all: its binary defines
`subscribeResource` and calls it nowhere (`grep -a`, 2026-11-28).

## Commands

```bash
cd tools/go/fleetchat && go vet ./... && go test -race ./...
go work vendor   # at the repo root, after a go.mod change
```
