# AI security: the threat model as built

The spec's threat model is in §8.6 of
[`docs/superpowers/specs/2026-09-27-ai-integration-design.md`](../superpowers/specs/2026-09-27-ai-integration-design.md).
This page covers what `main` actually implements, where it lives, and what is still
open. Anything the spec plans but `main` does not have is marked **not built**.

## Trust boundaries today

- **The backend has no auth.** The trust boundary is the pod (spec §4.3). The UI has no
  login of its own either. Spec §8.3, "Stated plainly": "anyone who can reach Settings
  can change the MCP auth mode, mint tokens or approve actions."
- **The agent service has no authentication.** Its credential writes are *gated*, but
  not authenticated (see [Origin gate](#dns-rebinding-defence)). The limitation is
  stated in the header of [`agent/src/routes/guard.ts`](../../agent/src/routes/guard.ts).
- **`/mcp`, the tool registry and approvals are on `main`** (#251's registry in
  [`agent/src/tools/`](../../agent/src/tools/) and
  [`agent/src/mcp/http.ts`](../../agent/src/mcp/http.ts); #258's approval store in
  [`agent/src/approvals/service.ts`](../../agent/src/approvals/service.ts)). `/mcp` is
  authenticated by bearer tokens (see [MCP bearer tokens](#mcp-bearer-tokens)) and, when
  enabled, OIDC access tokens (see [MCP OIDC](#mcp-oidc-access-tokens)). The
  other tool paths are the harness's in-process `scadbuddy` server (every session's
  queries get it, [`agent/src/tools/harness.ts`](../../agent/src/tools/harness.ts)) and
  the browser bridge in the user's own tab ([browser-bridge.md](browser-bridge.md)).
  Sessions start from the panel's chat socket, `POST /api/v1/ai/sessions`
  ([`agent/src/routes/sessions.ts`](../../agent/src/routes/sessions.ts)) and the
  `sessions_*` tools (#300).

## MCP bearer tokens

Spec §8.1 ("minted in Settings, stored hashed") and §9 ("MCP auth mode, tokens
(hashed)" live in the database). The implementation is `CrudTokenStore` in
[`agent/src/auth/tokens.ts`](../../agent/src/auth/tokens.ts), over `ai_mcp_tokens`
([`backend/scadbuddy/migrations_agent/20260928T0734Z_mcp_tokens.sql`](../../backend/scadbuddy/migrations_agent/20260928T0734Z_mcp_tokens.sql))
through the agent's CRUD area `mcp-tokens`
(#5299 step 5, [`backend/scadbuddy/api/crud_agent_stores.py`](../../backend/scadbuddy/api/crud_agent_stores.py)):
the API runs the statements; the agent has no SQL client (#5299 step 12). The plaintext never leaves the agent: a mint sends
the hash it made, and a verify sends the presented token's hash, which the API looks up
by its unique index and compares as a hash only.

- **Format.** `sbmcp_` plus 32 bytes from `crypto.randomBytes`, base64url. The prefix
  makes a leaked token recognisable to secret scanners.
- **Hash only.** The row holds `token_hash`, the SHA-256 (hex) of the token, and never
  the plaintext; a `CHECK` rejects anything that is not 64 hex characters. An unsalted
  fast hash is enough because the token is 256 random bits: there is nothing to
  brute-force that a slow KDF would protect (comment on `hashToken()`). A read of the
  table therefore yields no usable token. The plaintext is returned once, by `mint`.
- **Verify** is a single `UPDATE … RETURNING` that matches the hash, skips revoked and
  expired rows, and stamps `last_used_at` (only forwards, with `GREATEST`). Revoking on
  one replica takes effect on every replica at the next request. Every expiry is judged by
  the database's clock, never the agent's.
- **No other store.** There is no file or in-memory persistence. Until the API lists the
  agent's CRUD areas, `/mcp` answers 503 before any token is looked at (`app.ts`).
  `FailClosedTokenStore` verifies nothing. The same store is the fallback when
  the auth settings cannot be read (`resolveAuth()` in `mcp/http.ts`).
- **Minting, listing and revoking** are Settings › Access & security › MCP access › **Tokens** (shown only
  where `useAiAvailability()` says AI is available, that is, once a Claude credential is saved)
  ([`frontend/src/components/McpTokensSection.tsx`](../../frontend/src/components/McpTokensSection.tsx))
  over `/api/v1/ai/mcp-tokens`
  ([`agent/src/routes/mcpTokens.ts`](../../agent/src/routes/mcpTokens.ts);
  routes in [operating.md §4.1](operating.md#41-mcp-access-tokens)):
  - `GET` returns metadata only (name, tier, created, expires, last used, revoked and a
    derived `status`), never the token or its hash. The store keeps no last-4 hint, so
    none is shown. It passes `uiReadProblem()` (HTTPS, and an `Origin` or `Host` on the
    allowlist; a cross-site `Sec-Fetch-Site` is refused).
  - `POST` returns the plaintext once, in the `201` body, with `Cache-Control:
    no-store`. The route never logs it. `DELETE /:id` sets `revoked_at`; a revoked
    token stays listed and never verifies again.
  - Both writes pass `uiRequestProblem()`, as credential writes do: minting a
    token is an outward write (spec §8.1). `POST` also needs `Content-Type:
    application/json` (`415` otherwise). The same limitation applies: this is a gate, not
    authentication (spec §8.3, "Stated plainly").
  - In the browser, the plaintext is held only in the section's React state until
    **Done**. It is rendered as text in a `<code>` element, not as a field value, so the
    browser agent's snapshot ([`frontend/src/agent/snapshot.ts`](../../frontend/src/agent/snapshot.ts)),
    which reads field values and `role=status`/`alert` text, never sees it. Create,
    Copy and Revoke are `USER_ONLY`, so the browser agent cannot press them.
  - Every auth mode allows managing tokens. In `disabled` mode `/mcp` does not check
    them; they are kept for when the mode returns to `bearer`, and Settings shows a
    warning. In `oidc` mode (#262) bearer tokens keep working alongside the IdP
    (spec §8.3). `GET` reports `auth_mode` for this.

## MCP OIDC access tokens

Issue #262, spec §8.3 (`oidc`). `/mcp` is an OAuth 2.1 *resource server*; the IdP
(Authentik, Keycloak, Pocket ID, …) is the authorization server. The code is
[`agent/src/auth/oidc.ts`](../../agent/src/auth/oidc.ts) (verifier, discovery, caches),
`authenticateOidc()` in [`agent/src/auth/authenticate.ts`](../../agent/src/auth/authenticate.ts),
and the metadata route in [`agent/src/mcp/http.ts`](../../agent/src/mcp/http.ts).
Specifications, as cited in the `oidc.ts` header:

- MCP authorization, revision 2025-11-25, the one the pinned `@modelcontextprotocol/sdk`
  1.30.x implements (`LATEST_PROTOCOL_VERSION`):
  <https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization>
- RFC 9728, Protected Resource Metadata: <https://www.rfc-editor.org/rfc/rfc9728>
- RFC 8707, Resource Indicators: <https://www.rfc-editor.org/rfc/rfc8707>
- RFC 6750, Bearer Token Usage: <https://www.rfc-editor.org/rfc/rfc6750>
- RFC 9068, JWT access tokens: <https://www.rfc-editor.org/rfc/rfc9068>

What is checked, in order:

- **The mode.** OIDC runs only while `ai_settings.mcp_oidc.enabled` is true (`main.ts`
  `authSettings`). `sbmcp_…` tokens still go to the token store (`CrudTokenStore`); everything else
  must be a JWT.
- **`alg`** must be on the configured allowlist (default `RS256`, `ES256`). This is
  checked from the header *before* any key or metadata is fetched, so `none`, `HS256`
  and friends cost nothing. `OidcConfigSchema` cannot hold `none` or an HMAC algorithm
  at all, which also closes RSA-public-key-as-HMAC-secret confusion (tested).
- **`typ`**, when present, must be `at+jwt`, `application/at+jwt` or `JWT`. An ID token
  typed as such is refused.
- **Not an ID token** (`idTokenMarker()`): a token carrying `nonce` or `at_hash`, or
  Keycloak's payload `typ: "ID"`, is refused. When **Audience** is overridden (typically
  to the client id, which an ID token also names), the token must also be an RFC 9068
  access token: header `typ` `at+jwt`, or a `client_id` claim.
- **Signature** by a key from the issuer's JWKS (`jose` `jwtVerify` with a local JWK set).
  Private (`d`) and symmetric (`oct`) keys and keys with `use` other than `sig` are
  dropped from the fetched set.
- **Claims:** `iss` equal to the configured issuer, byte for byte; `aud` containing the
  resource URI `<origin of SCADBUDDY_PUBLIC_URL>/mcp` (RFC 8707), or the audience the
  operator set; `exp` required; `nbf`/`iat` checked; 30 s clock leeway; `sub` required
  (at most 255 characters).
- **Scopes → tier:** `scope`, `scp`, and the optional `tier_claim` are matched against
  the scope map. No match is `403 insufficient_scope`. The highest tier found includes
  the ones below it.

**Resource URI from configuration, never from the request.** The audience demanded is
built from `SCADBUDDY_PUBLIC_URL`. Taking it from `Host` would let a client present a
token minted for any other resource by pointing `Host` at that resource's name. Without
a public URL, JWTs are refused and Settings refuses to enable OIDC.

**No token passthrough** (MCP authorization spec, "Access Token Privilege Restriction"):
the principal handed to tools carries the subject and tiers, not the token
(`authInfoFor()` sets `token: ''`), and the backend is called without it.

**Fetching the IdP** (`OidcProvider`, `egressGetJson()` in
[`agent/src/http/egress.ts`](../../agent/src/http/egress.ts)):

- https only; plain http only to `localhost`/`127.0.0.0/8`/`::1` (development and the
  tests' fake IdP). No credentials in the URL.
- The same address rules as the gateway check (link-local, cloud metadata hosts and
  names refused), but **enforced on the connection**: the socket's `lookup` returns only
  the addresses that were checked, so DNS rebinding between check and connect cannot
  reach a refused address.
- Redirects are not followed; bodies over 512 KiB and requests over 5 s fail.
- **Caching:** metadata and JWKS for 10 minutes. An unknown `kid` triggers one JWKS
  refetch, at most every 30 s, so a flood of forged tokens cannot make the agent hammer
  the IdP. A failed fetch is remembered for 30 s; a failed refresh keeps serving the last
  good metadata and keys, but only until 1 hour after they were fetched (a failure never
  re-stamps them as fresh), so a key the IdP rotated out stops verifying even while the
  IdP stays unreachable. An unreachable IdP answers `503` (with `Retry-After`), not `401`, so clients do
  not discard good tokens.

**Enabling** (`PUT /api/v1/ai/mcp/oidc`, [`agent/src/routes/mcpAuth.ts`](../../agent/src/routes/mcpAuth.ts)):
`enabled: true` is saved only after a fresh discovery (metadata whose `issuer` matches
exactly, and a JWKS with at least one public signing key). The write passes the same
interim UI gate as credential writes (`uiRequestProblem()`), which is **not an approval**
(#258) and not authentication; see [Known limitations](#known-limitations).

**Audit.** OIDC principals are `oidc:<issuer>#<sub>` (a `sub` is unique only per
issuer, so a new issuer's colliding `sub` does not inherit anything) with `subject` (and `clientId` from `azp` or
`client_id`) on the principal. An approval records it as `requested_by` kind `oidc`, labelled
`MCP OIDC <sub> via <client>` (`ownerOf()` in
[`agent/src/approvals/mcp.ts`](../../agent/src/approvals/mcp.ts), an exhaustive switch).

**Tests.** [`agent/test/oidc.test.ts`](../../agent/test/oidc.test.ts) (bad issuer,
audience, expiry, `nbf`, missing claims, algorithm allowlist, `none`, HS256 confusion,
forged signature, key rotation and refetch limits, discovery refusals, the egress
fetcher), [`agent/test/mcpOidc.test.ts`](../../agent/test/mcpOidc.test.ts) (the 401/403
headers, metadata, bearer tokens alongside, Settings routes),
[`agent/test/oidc.e2e.test.ts`](../../agent/test/oidc.e2e.test.ts) (the MCP SDK client's
own OAuth flow: 401 → metadata → registration → PKCE login with `resource` → call), and
[`agent/test/oidc.pg.test.ts`](../../agent/test/oidc.pg.test.ts) (the configuration in
Postgres). The IdP is [`agent/test/support/fakeIdp.ts`](../../agent/test/support/fakeIdp.ts),
keys generated per run.

## Risk tiers and the permission seam

Tiers (spec §8.1): `read`, `write` (reversible through history) and `outward` (send,
print, delete, settings or credential writes). A tool ScadBuddy does not recognise is
`outward`.

The implementation is in [`agent/src/harness/permissions.ts`](../../agent/src/harness/permissions.ts):

- `decide(toolName, tierOf, input, guard)`: an optional `InputGuard` may deny a call
  by its arguments first, at any tier. Then an unknown tool (`tierOf`
  returns `undefined`) is treated as `outward`. `read` and `write` are allowed.
  `outward` gets `needs_approval`.
- **Approvals** (#258): in a session, `needs_approval` parks the call until a human
  decides it in the UI (`approvalGate`, [`agent/src/sessions/turnHost.ts`](../../agent/src/sessions/turnHost.ts), an entry of the session's gate);
  with no gate (outside a session) it is answered with a **deny**, whose message tells
  the model to explain rather than retry. An outward tool therefore never runs
  unattended. External MCP clients use prepare/confirm instead (below).
- **The registry's tiers.** Sessions get `tierOf` from
  [`agent/src/tools/harness.ts`](../../agent/src/tools/harness.ts): each registry tool
  under its harness name `mcp__scadbuddy__<name>` maps to its `risk`, and every other
  name (a plugin's tool) stays unknown, so `outward`. An outward registry tool that the
  gate approved runs at once: the harness projection passes `gate: 'harness'` to
  `runTool()` ([`agent/src/tools/registry.ts`](../../agent/src/tools/registry.ts)), which
  skips the `/mcp` prepare step. That is safe only because the in-process server is
  reachable from a harness query alone, whose seam has already stopped the call.
- **The session's principal.** The tools run as the session owner
  (`harnessPrincipal()` in [`agent/src/auth/principal.ts`](../../agent/src/auth/principal.ts)):
  the browser user with every tier, any other owner with `read` only, unless the
  turn carries its sender's tiers: a turn sent through `sessions_start` or
  `sessions_send` runs with the calling token's tiers (`turnPrincipal()` in
  `tools/harness.ts`, #300). Flows do not pass theirs yet.
- **It is enforced twice**, as spec §8.2 asks:
  - `makePreToolUseHook()` runs first. The [Agent SDK permissions docs](https://code.claude.com/docs/en/agent-sdk/permissions)
    say "a hook deny applies even in bypassPermissions mode" (quoted in the file).
  - `makeCanUseTool()` returns the same decision, and is what *allows* read and write
    tools.
- **Wiring.** `buildHarness()` in [`agent/src/harness/run.ts`](../../agent/src/harness/run.ts)
  sets both on every query, together with `permissionMode: 'default'`. If `tierOf`
  is omitted, every tool resolves to `outward`.

**Least privilege** (spec D7, §4.4). `buildQueryOptions()` in
[`agent/src/harness/options.ts`](../../agent/src/harness/options.ts) sets:

- `tools: []`, which removes all built-in tools: no Bash, file or web tools.
- `settingSources: []`, so nothing is read from a host `~/.claude` or a project
  `.claude/`.
- `strictMcpConfig: true` and `mcpServers: {}`. A query with an allowed plugin package
  sets `strictMcpConfig: false`, because with it Claude Code starts no plugin MCP server
  at all (measured on 2.1.283, #349, and on 2.1.287, #1540); `settingSources: []` still
  keeps settings-file MCP configs out.
- A service-owned `CLAUDE_CONFIG_DIR` and `cwd`.
- An explicit `env`, so the service's own environment (the database URL above all) does
  not reach the Claude Code subprocess.

The option semantics are quoted from the pinned SDK's `sdk.d.ts` (0.3.283, and unchanged in 0.3.287) in that file.
`run.ts` also sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, citing the
[gateway docs](https://code.claude.com/docs/en/llm-gateway-connect) ("Turn off traffic
outside the gateway path").

**Runaway limits.** Each query gets `maxTurns` (25) and `maxBudgetUsd` (1 USD), plus an
abort signal (`run.ts`). Sessions spend one budget across all their turns, and any
watcher can interrupt (PR #377 body, "Budget and turns", "Interrupt").

## MCP auth mode

Spec §8.3 makes the mode "a database setting", and §9 lists "MCP auth mode" with the
AI state in Postgres. It is read from `ai_settings` on every `/mcp` request, by
`mcpAuthSettings()` in [`agent/src/auth/authenticate.ts`](../../agent/src/auth/authenticate.ts):

- `mcp_auth_mode`: `"bearer"` (the default when unset) or `"disabled"`. `oidc` is on
  while the OIDC configuration is enabled (see [MCP OIDC](#mcp-oidc-access-tokens)), and
  then wins over this key, even over `"disabled"`; a stored `"oidc"` without it is
  `bearer`;
- `mcp_anonymous_cap`: the highest tier an `anonymous` caller gets in `disabled` mode,
  `"outward"` by default (spec §8.3, "full access by default").

It fails closed. An unknown mode is `bearer` and an unknown cap is `read`, each with a
warning in the log. A read that fails makes `/mcp` answer as `bearer` with no token that
verifies (`resolveAuth()` in [`agent/src/mcp/http.ts`](../../agent/src/mcp/http.ts)).
While the mode is `disabled`, the agent logs a warning naming the cap. It logs it once,
and again whenever the settings change, not on every request. Outward calls still stop
at the approval gate in every mode.

Settings changes them through `GET`/`PUT /api/v1/ai/mcp/auth`
([`agent/src/routes/mcpAuthMode.ts`](../../agent/src/routes/mcpAuthMode.ts)):

- `PUT` is a settings write, so outward tier (spec §8.1). It passes the same interim gate
  as the credential and token writes (`uiRequestProblem` in
  [`guard.ts`](../../agent/src/routes/guard.ts): the UI's origin through the HTTPS
  ingress, JSON only), and `GET` passes `uiReadProblem`. The limitation stated there
  applies: this is not an approval, and anyone who can reach Settings can change the
  mode (spec §8.3, "Stated plainly").
- It sets `bearer` or `disabled` and the cap. `oidc` is refused: it is on while the OIDC
  configuration is enabled (#262), not a value of this key.
- Both keys are written in one transaction, so no request sees the new mode with the
  old cap. The write is a compare-and-set: the body carries the stored mode and cap the
  page showed (`expected`), and the transaction locks `ai_settings` against other writers,
  re-reads them and answers `409` without writing when they differ. A stale Settings tab
  therefore cannot turn authentication off without the confirmation the current setting
  would have asked for.
- Each change is logged as soon as it commits, before anything is read back, with the
  client the trusted ingress names (the last `X-Forwarded-For` value, believed only from a
  `SCADBUDDY_AGENT_TRUSTED_PROXIES` peer) and the socket peer.
- `GET` answers through the same `mcpAuthSettings()` reader `/mcp` uses, so `mode` is
  what `/mcp` applies (a stored unknown value shows as its fail-closed value).
  `configured_mode` is the stored key. While OIDC is enabled, `mode` is `oidc` even when
  `configured_mode` is `disabled`; a `PUT` of `disabled` then stores it and answers
  `mode: "oidc"`, and Settings says OIDC still applies rather than that auth is off. A
  stored `"oidc"` without an enabled configuration reads as `bearer`.
- The UI asks for an explicit confirmation before it saves a change that lets
  unauthenticated callers do more: switching to `disabled`, or raising the anonymous
  cap while `disabled` stays on. It asks while OIDC is on too, saying the choice applies
  once OIDC is turned off. It shows a warning in the section while calls without a token
  are allowed, or would be once OIDC is turned off. **That confirmation is UI-only.** The `PUT` route does not require
  it, so a request that passes the interim gate changes the mode without one; a
  server-side approval for settings writes is #258.
  [operating.md](operating.md#10-mcp-auth-mode) shows how to set the keys in the database
  instead.

## MCP prepare/confirm on the approval store

Spec §8.2 gives external MCP clients "a two-step `prepare` (returns a pending action
id and a human-readable summary) then `confirm`, where the confirm completes only after
the UI approval". As built:

- **Prepare.** `runTool` ([`agent/src/tools/registry.ts`](../../agent/src/tools/registry.ts))
  does not run a gated outward tool. `ApprovalActions.prepare`
  ([`agent/src/approvals/mcp.ts`](../../agent/src/approvals/mcp.ts)) records a pending
  row in `ai_approvals` through `ApprovalService.create()`, with no session and no turn.
  The row holds the MCP principal (`requested_by`), the tool, the HMAC-SHA256 input hash
  under a key the API derives from its KEK and releases to the agent (`InputHashKey`,
  `GET …/crud/agent/keys/input-hash`, area `keys`, #5299 step 12) and the scrubbed input
  summary. It never
  holds the full input. The row id is the `pending_action_id`.
- **Bounds.** A caller keeps at most 50 pending actions; a 51st cancels that caller's
  oldest. At 10,000 pending sessionless rows, a new prepare is refused and nobody's row
  is evicted. These are the in-memory store's bounds from #368, applied to the table.
  `ApprovalService.createPrepared` checks and applies both bounds in the insert's own
  transaction, under one `pg_advisory_xact_lock`, so concurrent prepares cannot
  overshoot them (covered by a concurrent-burst test in
  `agent/test/mcpConfirm.pg.test.ts`).
- **Anonymous callers.** In `disabled` mode the principal id is
  `anonymous:<Mcp-Session-Id>`, and the session id is that client's capability
  (`mcp/http.ts`). `requested_by` therefore stores `anonymous:` plus the first 128 bits
  of a SHA-256 of that id (`ownerOf`). The approval routes and the table never show the
  session id itself.
- **Decide.** The UI approves or denies it with `POST /api/v1/ai/pending-input/approval:<id>`
  ([`agent/src/routes/pendingInput.ts`](../../agent/src/routes/pendingInput.ts), #815), or
  the older `POST /api/v1/ai/approvals/:id/approve` or `/deny`
  ([`agent/src/routes/approvals.ts`](../../agent/src/routes/approvals.ts)), both as
  the browser user. `authorize` refuses a principal deciding its own request even with
  an approval grant, so an MCP client cannot approve what it prepared (covered in
  `agent/test/mcpConfirm.pg.test.ts`). The respond route does not need the chat socket:
  a panel whose socket is down still decides and answers, behind the same origin gate,
  and its card settles on the route's answer alone; the socket's `approval.resolved` /
  `question.resolved` frames only confirm it (#1479, `frontend/src/agent/chat/useAgentChat.test.ts`).
- **Confirm.** `confirm_action` ([`agent/src/tools/approvals.ts`](../../agent/src/tools/approvals.ts))
  takes the `pending_action_id` and the same `arguments` again, because the table has
  only the hash. It answers `pending_approval` while the row is undecided. It runs the
  tool only when `ApprovalService.consumePrepared` marks the row used. That is one
  `UPDATE` requiring: no session, the same `requested_by`, the same input hash,
  `decision = 'approved'`, not consumed, not revoked, and `usable_until > now()`. Two
  confirms cannot both win. A replay, another principal, a changed input, a denial or an
  expiry is refused and nothing is sent. The approval is used up before the tool runs,
  so a call that then fails is not retried on the same approval, unless the tool answered a
  code in `MAY_STILL_RUN` (`agent/src/tools/approvals.ts`; `preset_write_pending`): then the
  confirm gives back that one use (`ApprovalService.releasePrepared`, matched on its
  `consumed_at` to the millisecond, only while approved and not revoked), and a later
  `confirm_action` with the same arguments sends it again with the same Idempotency-Key
  (`confirm:<approval id>`), so the action runs at most once (#9994).
- **No database.** `main.ts` falls back to the in-memory `PendingActionStore`
  ([`agent/src/tools/pending.ts`](../../agent/src/tools/pending.ts)). Nothing can approve
  its actions, so its `confirm_action` always refuses.

## Agent-to-agent control and the approval grant (#300)

The `sessions_*` tools ([agent-sessions.md](agent-sessions.md),
[`agent/src/tools/sessions.ts`](../../agent/src/tools/sessions.ts)) let another agent
drive sessions over `/mcp`. What bounds them:

- **Visibility and control** are the session manager's (`canSee()` in
  [`agent/src/sessions/protocol.ts`](../../agent/src/sessions/protocol.ts), the claim in
  `SessionManager.send()`): a caller sees only the sessions it owns or started, or that
  are offered to it, and anything else answers "no session". Only the owner sends or
  hands off.
- **Handoff to another agent is an offer** (PR #715
  [review](https://github.com/eh-homelab/ScadBuddy/pull/715#issuecomment-5896053771)):
  `sessions_handoff` used to make any principal it named the owner, so a `write` token
  could make another agent the sole sender of a session that agent never asked for, a
  prompt-injection channel across a trust boundary. Now only a handoff to the browser
  user moves at once; to an MCP principal it records a pending offer
  (`ai_sessions.pending_owner_*`) that only that principal can accept
  (`sessions_accept_handoff`, as `confirm_action` completes only for the principal that
  prepared it), that the owner can withdraw and the target decline
  (`sessions_cancel_handoff`), and that ends after an hour or on any change of owner
  ([agent-sessions.md §2.1](agent-sessions.md#21-handoff-to-another-agent-is-an-offer)).
- **Principal ids are the caller's own.** The same review: a session's creator keeps
  seeing it, and saw the new owner's id, which is what a handoff addresses. The tools
  and the session resources show every principal but the caller by kind and a label
  that does not name it (`ownerSeenBy()` in `protocol.ts`); only the browser user sees
  ids ([agent-sessions.md §2.2](agent-sessions.md#22-principal-ids)).
- **Tiers.** Reads are `read`; start, send, fork, interrupt and handoff (offer, accept,
  withdraw, decline) are `write`;
  approve and deny are `outward`. A token's session turns run with that token's tiers,
  never more.
- **The approval grant** is per token (`ai_mcp_tokens.approval_grant`), off by default,
  `outward` tokens only (route check and table `CHECK`), read on every decision so a
  revoke withdraws it. `ApprovalService.authorize` still refuses a grant holder's own
  calls, its MCP prepares; a session's parked calls are decided through the gate's
  `respond`, whose role check (`gate/role.ts` `roleOf`) refuses the session's owner or
  creator (spec §8.2: "never for its own calls or sessions"). OIDC subjects
  and `anonymous` never hold it.
- **Not from inside a session.** The same tools are offered to a session's model as the
  session's owner, but deciding an approval and handing off, accepting or declining a
  handoff are refused there
  (`notInHarness()`): a model running as the browser user could otherwise approve its
  own outward calls.
- **Resource subscriptions** to `scadbuddy://sessions/{id}` read the session first, so
  nobody can follow a session it may not see. Notifications carry only the URI.
- **`session.*` events** carry ids and a seq, never content
  ([`agent/src/sessions/busEvents.ts`](../../agent/src/sessions/busEvents.ts)). Anyone
  who can LISTEN on the database, or holds the `agent` service credential (the change
  stream, #5299 D4), can see that sessions are active and when; that is the same exposure
  as every other event on the channel (spec §7).

## Envelope encryption and AAD binding

Spec §9. The CRUD service seals and opens every agent secret
([`backend/scadbuddy/agent_data/`](../../backend/scadbuddy/agent_data/)); the format and
AAD are the ones [`agent/src/secrets.ts`](../../agent/src/secrets.ts) and
[`agent/src/credentials.ts`](../../agent/src/credentials.ts) define, which the vectors pin.
The agent reads no KEK (#5299 step 12).

- **Where they are opened (#5299 step 4, D5; #5342).** The API seals and opens the Claude
  credentials with the KEK (areas `credentials` and `payload-keys`,
  [`backend/scadbuddy/api/crud_agent_secrets.py`](../../backend/scadbuddy/api/crud_agent_secrets.py)),
  and the agent never opens one. A turn's credentials come from `POST …/crud/agent/credentials/reveal` (purpose
  `turn`; `redact` for the scrubbing of tool output, `test` for a connection test; only the
  rows whose `scope` is `agent` or `both`, filtered in the reveal's SQL, so a fleet row and every
  `claude_login` stay closed to the agent and a fleet row's id reads as unknown, #7983; so
  `redact` leaves fleet secrets out too, which is correct: the agent's process never holds a
  fleet secret, so it has none to leak. The agent's caller cannot change a fleet row (a
  `claude_login`, or scope `fleet`) in any way, each refusal the same 409 `credential-refused`:
  a create or save of a `claude_login`, a save over a fleet row or into scope `fleet`
  (`agent_data/credentials.py` `_refuse_fleet_rows`, core's `refuseFleetRows`), and a delete,
  rename, reset or event on a fleet row (`_refuse_if_fleets`, core's `refuseIfFleets`: each
  write's SQL matches the agent's rows only). Its reorder names the agent's rows only (an
  order that names a fleet row is the 409), and every fleet row keeps its priority. With no
  id, its read, save and delete take the first row the agent uses, never a fleet row, so the
  deprecated single-credential routes act on that row. The fleet's login rotator also reads a
  row whose `scope` is `both`, so the agent's caller is refused (the same 409
  `credential-refused`, with its own detail, `SHARED_ROW_MESSAGE`, core's `sharedRowMessage`,
  #8587) a create or save that names a `scope` other than `agent`, any save over a `both` row
  (its secret, kind, base URL or scope), and a delete or a `disabled` event on a `both` row
  (that delete and that event match no `both` row in their SQL, `NOT_SHARED`, core's
  `notShared`). The agent still uses a `both` row: it opens it in a reveal, renames, resets and
  reorders it, and records `used`, `cooling_down` and `transient` events on it. So a
  compromised agent pod can neither plant a credential that a fleet machine installs (a
  `claude_login`, a `fleet` row or a `both` row) nor replace, delete or disable one. It can
  still rename, reset or reorder a `both` row and cool one down, as the agent's own health
  writes need. A reset makes the row active again, so a disable that the fleet's caller wrote
  on a `both` row does not hold against the agent. Its cooldown of a `both` row ends within an
  hour, whatever time it names, and with no time named
  (`SHARED_COOLDOWN_MAX`, core's `sharedCooldownMax`). It can send a cooldown again every hour,
  so a compromised agent pod can keep delaying the fleet's use of the row while it goes on
  (#8610 bounds it); it cannot take the row from the fleet for good. Only a caller other than the agent's (the fleet's own caller,
  #7984, `agent=False` in the store) writes fleet rows and `both` rows. Any other caller's save that widens a `fleet` row to `agent` or `both` must carry
  the secret again, else it is a 422), a
  subject's payload data key from `POST …/crud/agent/payload-keys/{subject}`, never the
  KEK. Each answers the `agent` service credential only, writes its `ai_audit` row in the
  same transaction (principal `service:agent`, never the secret), and is `no-store`. A
  reveal's row is kind `credential`, action `reveal.<purpose>`: one per call, but
  `reveal.redact` (every tool call's redaction, which the agent also keeps 10 s,
  `plugins/secrets.ts` `SAVED_SECRETS_CACHE_MS`) once in 10 minutes
  (`api/crud_agent_secrets.py` `REDACT_AUDIT_WINDOW`). A payload
  key's is kind `payload_key`: `payload_key.create` and a refusal every time, and
  `payload_key.release` once per subject in 10 minutes (`agent_data/payload_keys.py`
  `RELEASE_AUDIT_WINDOW`), since the agent asks at transcript-read rate. A
  payload key is made there under the subject's advisory lock, never for a subject in
  `ai_forgotten_subjects`. The agent keeps a released key 30 s at most.
  The Web Push keys and the notification channels' tokens are sealed and opened by the
  API too (area `notify`, #5299 step 5,
  [`backend/scadbuddy/api/crud_agent_notify.py`](../../backend/scadbuddy/api/crud_agent_notify.py)):
  the agent gets the VAPID private key, a subscription's keys and a channel's token only
  from the routes that send with them. The API re-wraps them at a rotation. So it is for
  the remote plugins' header secrets and their OAuth sign-ins (area `plugins`, #5299 step 5,
  [`backend/scadbuddy/api/crud_agent_plugins.py`](../../backend/scadbuddy/api/crud_agent_plugins.py)):
  the API seals a header value or a sign-in's tokens under the agent's own AAD, and opens
  them only for the routes that load a plugin for a turn or a test, refresh a token, and
  list the secrets the tools redact. A token refresh holds the lease
  `plugin-oauth:<plugin>` on the API (#5299 D3) in place of the grant row's lock, and the
  refreshed tokens are stored only while that lease holds. Its workspace files are
  sealed and opened on the API (area `workspace`, #5299 step 7,
  [`backend/scadbuddy/api/crud_agent_workspace.py`](../../backend/scadbuddy/api/crud_agent_workspace.py)):
  the agent sends and gets plaintext and never holds a file key. Its session images, the staged attachments and the saved HTTP bodies
  go through the API's routes too (areas `session-blobs`, `attachments` and
  `http-bodies`, #5299 step 7,
  [`backend/scadbuddy/api/crud_agent_blobs.py`](../../backend/scadbuddy/api/crud_agent_blobs.py)):
  the same statements, the owner's caps under the owner's lock there, the bytes as the
  bodies' bytes, never base64. The two keys the agent once derived from its KEK are the
  API's too (area `keys`, #5299 step 12, `agent/src/api/agentKeys.ts`): the approvals'
  input-hash key, released once per process, and the one-off fetch grants, minted per
  fetch while their key stays on the API.

- **Envelope.** The seal draws a random 32-byte data key per secret, seals the secret
  under it with AES-256-GCM, then seals the data key under the KEK (the API's key file,
  see [operating.md](operating.md#3-the-key-encryption-key)). The row stores
  `secret_sealed`, `dek_sealed` and `kek_id` (`Envelope`).
- **Sealed format.** `version (1) | IV (12) | GCM tag (16) | ciphertext`, from the
  `secrets.ts` header. `seal()` writes version `0x02`, whose AAD is `v2|` + context, so
  the version byte is authenticated too. Version `0x01` (#354) is opened only by the
  generic `open()`, and is never written.
- **AAD binding.** `credentialAad(id, kind, baseUrl)` is
  `ai_credentials:<row id>:` + `JSON.stringify({kind, base_url})`, and the data key's
  AAD is `dek:` + that. The credential saved before #1093 keeps the row id `default`,
  so its AAD did not change. Someone with write access to the table but without the KEK
  therefore cannot re-point `base_url` to their own host, change `kind`, or copy a
  sealed secret onto another row (say, a higher-priority one): the edited row fails GCM
  authentication instead of sending the token elsewhere. The comment on
  `credentialAad()` explains, and the PR #379 findings table (row 2) lists the tests.
- **No legacy fallback.** A v1 row (#354, whose AAD did not bind `kind` and `base_url`)
  is refused (`openCredential()`). `/healthz` reports it as "outdated format". A
  fallback would "keep the unbound form valid for exactly the rows an attacker would
  target" (comment on `credentialAad()`; PR #379 body, "Finding 2").
- **Re-sending a secret.** A `PUT` that omits `secret` but changes `kind` or `base_url`
  gets `409` (`planPut()`). A stored secret is never sent to a destination its owner did
  not enter it for.
- **Never returned.** No route returns the secret. Reads give `kind`, `base_url` and the
  last four characters, and none for a secret under 12 characters (`view()` in
  [`agent/src/routes/credentials.ts`](../../agent/src/routes/credentials.ts); `last4()`).
  The list (`entryView()`) also gives each credential's optional name (#3710). The name
  is not secret and is not in the AAD. It is shown only in text for the person (Settings,
  and the panel's credential messages, quoted as data by `credentialDisplayLabel()`). It
  never goes into a log, an audit row or a prompt the agent writes. A client that reads a
  session's events (the `sessions_*` tools) sees those messages as quoted data in a tool
  result.
- **Wrong key vs. tampering.** `openSecret()` compares `kek_id` first, so "wrong key"
  is reported as such. Anything else that fails authentication raises `SealError`,
  which never carries plaintext.
- **Rotation** re-wraps data keys only (`rewrap()`). The API re-wraps every agent
  secret at its start (`agent_data/rotation.py`): the Claude credentials, the payload keys,
  the Web Push keys, the notification channels' tokens, the plugins' header secrets and
  sign-ins, and the workspace's principal file keys. The agent re-wraps nothing. See
  [operating.md](operating.md#33-rotating-it).
- **Plaintext in memory.** The Buffers the module creates are zeroed after use. JS
  strings cannot be zeroed, and the header states it: "Zeroing the Buffers shortens the
  exposure; it does not remove it."
- **Per-query delivery.** The decrypted credential reaches one Claude Code process
  through the SDK's `env` option only, never the container environment
  (`credentialEnv()` and `buildHarness()` in `run.ts`; spec §4.4).

## DNS-rebinding defence

Spec §8.4: "An `Origin` check on `/mcp`, the agent's sockets and the backend's
`/api/v1/ws` prevents DNS rebinding."

The implementation is `checkOrigin()` and `effectiveRequest()` in
[`agent/src/http/origins.ts`](../../agent/src/http/origins.ts), applied to every
`PUT`/`DELETE`/`POST` under `/api/v1/ai/credentials` by `uiRequestProblem()` in
[`agent/src/routes/guard.ts`](../../agent/src/routes/guard.ts).

- **Why an allowlist.** Under DNS rebinding, the attacker's page at
  `http://evil.test:8081` has its name re-pointed at this service. The browser then
  sends `Host: evil.test:8081` *and* `Origin: http://evil.test:8081`. They match, and the
  browser treats the request as same-origin: no CORS preflight, and JSON bodies are
  allowed. Only a list of the names the service is really served under tells the two
  apart. This is paraphrased from the `origins.ts` header.
- **The rule.** `Origin` and the request's own origin must be equal, and both must be
  on the list. The list is the origin of `SCADBUDDY_PUBLIC_URL`, plus the loopback pair
  from a loopback peer.
- **Forwarded headers.** They are trusted only from `SCADBUDDY_AGENT_TRUSTED_PROXIES`,
  and the last value wins. HTTPS is required, except on loopback (`isSecureTransport()`).
- **Tests.** The review's rebinding `PUT` is refused with 403 from a LAN peer, from
  loopback, from the trusted proxy, and with no public URL set (`agent/test/app.test.ts`
  "origin allowlist and DNS rebinding"; PR #379, row 1).
- **The backend's socket.** `/api/v1/ws` applies the same allowlist to the stored public
  URL (`origin_allowed()` in [`backend/scadbuddy/api/realtime.py`](../../backend/scadbuddy/api/realtime.py)).
  A frame with no `Origin` is treated like a REST call there, because the backend has
  no auth (module docstring, "Security").

## Egress check on gateway URLs

A `gateway` credential's `base_url` is a server-side request that whoever reaches
Settings chooses. `assertGatewayHostAllowed()` in
[`agent/src/http/egress.ts`](../../agent/src/http/egress.ts) runs on `PUT` and again
before `/test`:

- **Refused:**
  - link-local `169.254.0.0/16` and `fe80::/10`;
  - `100.100.100.200`, `fd00:ec2::254`, `0.0.0.0` and `::`;
  - the names `metadata`, `metadata.google.internal`, `metadata.goog`, `instance-data`
    and `instance-data.ec2.internal`;
  - a name that does not resolve.
- **Allowed:** public, private (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`) and
  loopback addresses, because "a LiteLLM or similar gateway on the LAN" is the normal
  reason to use `gateway`.
- **Resolved, not literal.** Every address the name resolves to is checked, including
  IPv4-mapped IPv6 (`plainAddress()`).
- **Limitation (stated in the file).** Claude Code resolves the name again when it
  connects, so a name re-pointed afterwards is not caught. "It narrows the SSRF, it is
  not a network policy; an egress NetworkPolicy on the pod is the boundary."

## Stderr redaction

Claude Code's stderr arrives in arbitrary chunks, so a per-chunk replace could miss a
secret split across two of them. `lineRedactor()` in
[`agent/src/harness/redactLines.ts`](../../agent/src/harness/redactLines.ts) handles this:

- it buffers to line boundaries and redacts whole lines with the shared `redact()`
  (`secrets.ts`);
- it cuts a runaway line (over 64 KiB) without splitting any occurrence or prefix of a
  secret.

`runHarness()` flushes the buffer when the stream ends, returns early or throws. The
connection test also redacts the credential from its `detail` (`testConnection()`).
`redact()` ignores secrets shorter than 4 characters.

## Plugin vetting

The credential reaches Claude Code through `env`, and every process Claude Code starts
for a plugin inherits that environment. `tools: []` removes Bash, but not these
processes. So `assertPluginAllowed()` / `pluginProblems()` in
[`agent/src/harness/plugins.ts`](../../agent/src/harness/plugins.ts) refuse **the whole
plugin** if it declares any of the following:

- a hook whose `type` is not `http`, `mcp_tool`, `prompt` or `agent`, so `command` and
  missing types are refused;
- a hooks module (`modules` in any hooks config): JavaScript that Claude Code runs
  itself, with process, network and environment access. Claude Code 2.1.287 loads one by
  default (2.1.283 only with `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`, which no longer turns
  it off), and a measured module put the gateway token into the model request (#1540);
- a hooks-file key other than `$schema`, `description`, `hooks` and `modules`, so a later
  CLI's new loader key is refused by default;
- an MCP server that is not `type: "http"`/`"sse"` with a `url` and no `command`, or any
  `.mcpb`/`.dxt`/URL bundle;
- LSP servers;
- monitors.

It checks the default files (`hooks/hooks.json`, `.mcp.json`, `.lsp.json`,
`monitors/monitors.json`) and the manifest fields. The sources are the
[plugin manifest reference](https://code.claude.com/docs/en/plugins-reference) and the
[hooks reference](https://code.claude.com/docs/en/hooks), cited in the file. `bin/` is
not checked, because it only extends the Bash tool's PATH. `buildHarness()` calls
`assertPluginAllowed()` for every `pluginPaths` entry.

ScadBuddy's own plugin passes (PR #379, row 8). `main.ts` loads its harness copy,
`agent/plugins/scadbuddy` (#896), and that query gets the `Skill` and `Agent` tools, at
`read`, and no other built-in. Claude Code asks no permission for either, so the
PreToolUse hook is where their tier applies. A subagent's own calls go through
`canUseTool` and the hook like any other call: an outward one still needs an approval
([`agent/test/harnessWiring.test.ts`](../../agent/test/harnessWiring.test.ts)). Background
tasks are off (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`, #946), so a subagent asked to run in
the background runs inside the turn too. Backgrounded, it outlived the turn, and Claude Code
then refused its calls itself, as if the user had declined them, without asking `canUseTool`
or anyone. A subagent cannot ask the user with `AskUserQuestion`: Claude Code refuses it
there ("not available inside subagents") and never asks `canUseTool`. A session the
browser user owns therefore also gets `mcp__scadbuddy_questions__ask_user` (#940,
[`agent/src/harness/questions.ts`](../../agent/src/harness/questions.ts)), an in-process
tool at `read` that parks on the same question gate, so only the user answers it. The same
server carries `request_user_attention` (#815,
[`agent/src/harness/attention.ts`](../../agent/src/harness/attention.ts)), which parks there
too and is answered the same way. It is the one entry with a timer, and the timer never
answers for the user: on `proceed` the call returns `timed_out` and every outward call the
agent then makes still parks for its own approval; `wait` and `stop` end the turn. The
`approval_pending` reason is refused, so an approval can never time out to proceed. The
`done` reason (#815 §4) is the one that does not wait: the call returns at once, takes no
quick replies or timer, and the row outlives its turn on the badge until the user dismisses
it. Beside the agent's message its card shows ScadBuddy's own list of what the turn created,
changed or deleted, read from `ai_session_resources` rather than from the model
([`agent/src/gate/doneSummary.ts`](../../agent/src/gate/doneSummary.ts)), with what
was done while an attention request went unanswered listed first, so an outward write made
unattended would be visible there. A query
without the plugin has no built-in tool at all. Plugin packages add the rules in the
next section.

## Plugin packages

Packages (#297) are Claude plugins that ScadBuddy fetches from a git URL or a marketplace
entry, or (#6935) from any source Claude Code takes: an entry of a bare
`marketplace.json` URL, an `archive` zip URL or an `npm` package
([marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md),
"Plugin sources"). They are someone else's code from the network, so they get more
checks than the harness's own rules above.

**Skills and subagents are reachable (#896).** Since the harness loads ScadBuddy's own
plugin, every turn has the `Skill` and `Agent` tools, so the model can run an enabled
package's skills and subagents too, not only a user typing its slash command. The
vetting bounds what they get: a package skill's `allowed-tools` and a subagent's `tools`
may name MCP tools only (`isAllowlistedTool()`, `vet.ts`), and a subagent has no
built-in beyond the session's own two. Its calls go through the same tiers and
approvals as the session's
([`agent/test/harnessWiring.test.ts`](../../agent/test/harnessWiring.test.ts) runs a
package-style subagent that asks for `Bash` and does not get it). The code is in
[`agent/src/plugins/packages/`](../../agent/src/plugins/packages/), and
[operating.md](operating.md#9-plugin-packages-297) describes the flow.

**A subagent's question says who asked (#1109).** Every gated session has
`mcp__scadbuddy_questions__ask_user` (#1102), so any subagent, an enabled package's
too, can put a question card in the panel. That adds no capability: only the user
answers, a question runs nothing, and a package skill could already make the session's
agent ask, or put text in the chat. But a card looks more official than chat text, so
a subagent's card says "Asked by the subagent `<type>`, not the assistant itself". The
panel reads it from the feed: the question's `tool.call` carries its `Agent` call as
`parent` (#1108), and that call's input names the `subagent_type` (just "a subagent"
when the input was cut to a preview). We chose labelling over refusing `ask_user` to
package agents, which would also take questions away from ScadBuddy's own subagents.
The code is `askedBy()` in
[`frontend/src/agent/chat/state.ts`](../../frontend/src/agent/chat/state.ts).

**Approval (spec §8.2).** Installing is an outward settings write. An install or re-pin
only fetches, vets and stores the pin with its review. Nothing loads until the admin
approves that exact `commit_sha` (or, for an archive or npm package, `bytes_sha256`) and
`content_hash` through `POST /api/v1/ai/plugin-packages/:name/approve`. Enabling needs an approved pin (also a
`CHECK` on `ai_plugin_packages`). A re-pin stays pending, and the old pin keeps loading,
until the admin approves the new one after seeing its file diff. A re-pin fetched from
another repository or path than the current pin (a marketplace entry that moved) is
shown as such in the review, and approving it leaves the package disabled: the new
source loads only once the admin enables it again. The routes use the
same UI guard as credential writes, with the same limitation (Known limitations, 1).

**Pin and cache.** The content hash is SHA-256 over a sorted list of path, executable bit
and file SHA-256 (`hashTree()`, `hash.ts`). The cached copy is hashed again before every
load. If it does not match, it is deleted and read again from the pin's mirror (below;
a load never fetches git), and the package loads only if the new files hash to the pin (`materialise()`, `install.ts`). The
package is also vetted again at every load, so rules that have tightened since approval
still apply. A process that writes the cache between the check and Claude Code's read is
not caught; such a process already controls the pod.

**Commit pin mirrors (#7907).** A commit pin's files are also kept in the blob store as a
zip, through the same area `package-mirrors` and hold rules as a bytes pin (below). The
row records the zip's SHA-256 (`mirror_sha256`, or `pending_mirror_sha256` for a re-pin)
through `POST …/plugin-packages/{name}/mirror`, which the API accepts only for the commit
and content hash that the row names, only while that package holds the zip, and which
changes no pin, approval or switch. A cache miss unpacks the recorded zip with the
unpacking rules below, under the content hash's caps (2,000 files, 5 MiB each, 20 MiB in
all; `install.ts` `COMMIT_MIRROR_LIMITS`) rather than a download's, and uses it only when
its files hash to `content_hash`; then it is
vetted as a git copy is. So the mirror can only give back the files that the admin
approved. A load never fetches git (the owner's
[decision of 2026-11-26](https://github.com/eh-homelab/ScadBuddy/issues/7907)): with no
usable mirror the package is left out of the turn, and the `PackageMirror` workflow on
`agent-tools` fetches the pinned commit, checks the content hash, and only then writes and
records the zip. A fetch whose files hash to anything else is refused and never recorded.

**Bytes pins (#6935, spec 2026-11-21 §6.6).** An archive or npm package has no commit,
so it is pinned to the SHA-256 of the file fetched at install (`pin_kind` `bytes`,
`bytes_sha256`). After the file passes the unpacking rules and the vetting, the agent
keeps a copy in the blob store through the API's CRUD area `package-mirrors`
([`agent/src/plugins/packages/mirror.ts`](../../agent/src/plugins/packages/mirror.ts),
[`backend/scadbuddy/agent_data/package_mirrors.py`](../../backend/scadbuddy/agent_data/package_mirrors.py)).
The agent sends the file for the package it installs (`POST …/package-mirrors/{name}`,
answered with the SHA-256 the API kept it under), and the API holds the copy for that
package (`blob_refs` holder `<name>/<sha256>`). The API stores a bytes pin only while
that package holds the copy (409 `mirror-missing`), and serves the copy back
(`GET …/package-mirrors/{name}/{sha256}`) only while that package's pin or pending re-pin
names the SHA-256, so no other package and no released pin can read it. A cache
miss unpacks the mirrored copy, checked against `bytes_sha256` and then against
`content_hash`, and never fetches the upstream URL, so a file that upstream changed or
deleted cannot replace what the admin approved. A re-pin fetches upstream again and is
approved anew after its diff; an archive installed with its `sha256` has nothing to move
to, so its re-pin is refused 409 `repin-fixed-sha256` before any fetch.

**Unpacking** (`unpack.ts`). The archive is read entry by entry from memory, never by an
unzip or tar binary. Zip and tar (plain or gzipped) only. Symbolic links, hard links,
devices and FIFOs, absolute paths, backslashes, NULs, `..` segments, a path given twice,
encrypted and zip64 entries, and an entry whose size or CRC-32 does not match are
refused, and nothing of the archive is written. A tar name prefix is read only from a
POSIX ustar header (magic `ustar\0`, version `00`); a GNU header keeps other fields there.
The caps are those of a hosted plugin's published zip (spec §6.2): 500 entries
(directories count), 2 MiB per file and 20 MiB in all, checked before a byte is inflated.
A hosted plugin's draft holds at most 499 files, so its zip, with the generated
`plugin.json`, fits.

**Downloading** (`download.ts`, `npm.ts`). Every hop of a download, redirects included,
is https, or plain http to a loopback host whose addresses are all loopback (spec §6.6
says https only; loopback is for tests). Every hop goes through the egress check
(`assertEndpointAllowed()`), and the connection is pinned
to the addresses the check passed, so a name re-pointed after the check cannot reach a
refused address. At most five redirects are followed. Claude Code's own limits
([host-marketplace](https://code.claude.com/docs/en/plugins/host-marketplace.md), "Stay
within the download limits for hosted files") are 256 MiB in 120 s for an archive and
5 MiB in 10 s for a `marketplace.json`. ScadBuddy takes the `marketplace.json` limit, and
caps an archive or tarball lower, at the unpacked cap plus 1 MiB (21 MiB, in 120 s;
`ARCHIVE_MAX_BYTES`): a larger file cannot unpack within 20 MiB, so it is refused before
the agent holds it. No credential is sent. An archive
entry's `sha256` must match. An npm package is fetched at an exact version or a
dist-tag (a range is refused), and its tarball must match the registry's
`dist.integrity`, or its `dist.shasum` (SHA-1) when the document has no integrity; a
version document with neither is refused. A tarball link on github.com, gist.github.com, gitlab.com (outside
`/api/v4/`), bitbucket.org or git.sr.ht is refused, as Claude Code refuses it. Nothing in
an npm package is installed or run.

**Fetching** (`git.ts`):

- The source URL must be https, or http to a loopback address. It may not carry
  credentials, a query or `$` (`normaliseGitUrl()`, `source.ts`). An archive, npm or bare
  marketplace URL may carry a query, never credentials or a fragment (`normaliseUrl()`). It must pass the
  egress check (`assertEndpointAllowed()`: no link-local or cloud-metadata address)
  before git runs.
- git gets an environment of its own: no database URL, no key path, no credential.
  `GIT_ALLOW_PROTOCOL` is `https:http`, and no system or global config is read.
  `http.followRedirects=false`, `core.hooksPath=/dev/null`, `transfer.fsckObjects` and
  `GIT_TERMINAL_PROMPT=0` are set. The fetch is shallow, takes no tags or submodules,
  and has a time limit.
- A package in one folder of a repository (a `path`) gets a partial fetch with no blobs
  (`--filter=blob:none`) and a sparse checkout of that folder (#7908). git then fetches
  that folder's blobs from the same remote URL, in a child git that gets the same config
  and environment, so `transfer.fsckObjects` checks them too (its `index-pack` runs with
  `--fsck-objects`, seen with `GIT_TRACE=1` on git 2.39.5 and 2.43.0, 2026-11-26). A
  server with no partial fetch sends every blob. When the partial fetch fails for a
  reason other than the time limit, git fetches the whole commit again.
- Refs and paths are held to an alphabet that cannot start with `-` or contain `..`.
- A symlink or submodule anywhere in the plugin's directory is refused, from `git
  ls-tree`, before any file is used. `hashTree()` refuses any non-regular file again.
  A package may have at most 2000 files and 20 MB.
- Like the gateway check, this is point-in-time: git resolves the name again itself.

**Vetting** (`vetPackage()`, `vet.ts`, on top of `pluginProblems()`). A package with any
of the following does not load, and its review lists every problem (`review.refused`),
unless the admin allows it at approval (below):

- **Dynamic context injection** (`` !`cmd` `` or a ```` ```! ```` block, anywhere in a
  line, as the CLI matches it) in any Markdown file. These run a shell "before the
  skill content is sent to Claude" ([skills](https://code.claude.com/docs/en/skills)).
  Every query also sets `disableSkillShellExecution` (`harness/options.ts`); measured on
  CLI 2.1.283 and 2.1.287, the CLI then puts a placeholder in place of both forms instead of running
  them (`test/pluginPackages.e2e.test.ts`). Without the setting, the harness denied the
  resulting Bash call.
- **Frontmatter** `hooks`, `mcpServers` or `permissionMode`, so every hook and server is
  in the vetted files and in the review. So that no key can hide from this check,
  frontmatter must be plain YAML (`frontmatter()`): the block is cut where the CLI cuts
  it (at the first `---`, even mid-line), and a block that is unterminated or ends on a
  `---` that is not a line of its own is refused. It must be one block mapping of plain
  keys at column 0. Quoted, explicit (`?`) and merge (`<<`) keys, flow mappings,
  anchors, aliases, tags, directives, a second document, and invalid or duplicate-key
  YAML are all refused. Those are the forms where our parser and the CLI's could read
  different keys.
- **Tools outside the allowlist.** `allowed-tools` and a subagent's `tools` may name MCP
  tools only (`mcp__…`). The tier seam decides each MCP tool's tier, and an unknown
  plugin tool is `outward`. Built-ins such as `Bash(...)` or `Write` are refused.
- **MCP servers** that are not `type: "http"`, that have a `headersHelper` (a command;
  [MCP](https://code.claude.com/docs/en/mcp)), or that contain a `$` anywhere. `${...}`
  resolves in an http server's `url` and `headers`
  ([plugins reference](https://code.claude.com/docs/en/plugins-reference), "Where each
  variable resolves"), which could send the credential to the plugin's server.
- **Hooks.** `mcp_tool` hooks are refused: the
  [hooks reference](https://code.claude.com/docs/en/hooks) ("MCP tool hook fields")
  does not say their call is permission-checked. `http` hooks may not use `$` or
  `allowedEnvVars` ("HTTP hook fields"). `pluginProblems()` already refuses command
  hooks, because they inherit the credential env (above); only the per-pin approval
  below can let one run. Hook **events** are allowlisted (`PACKAGE_HOOK_EVENTS`):
  `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PostToolUse`,
  `PostToolUseFailure`, `Notification`, `Stop`, `StopFailure`, `SubagentStart`,
  `SubagentStop`, `PreCompact` and `PostCompact`. A `PermissionRequest` hook of any
  type is refused. In CLI 2.1.283, and still in 2.1.287's bundle, it races the host's
  `can_use_tool` answer, and its `behavior: "allow"` wins, so it would approve an
  outward tool before a human could (spec §8.2). `PreToolUse` is refused too
  (`permissionDecision`, `updatedInput`), and so is any event not on the list,
  including one a later CLI adds.
- **Manifest fields** that a headless run cannot honour: `dependencies`, `userConfig`,
  `channels`, `settings` or a root `settings.json` (their `agent` key replaces the main
  agent), and `workflows` (JavaScript).
- **A name** that is not 2–32 lower-case letters, digits and single hyphens, or that is
  reserved (it may clash with ScadBuddy's own plugin or tools). The name namespaces the
  skills (`/<name>:<skill>`). A name that is not a safe path segment (`SAFE_NAME_RE`:
  1–64 letters, digits, `.`, `_` and `-`, starting with a letter or digit) refuses the
  install outright, because it names the cache directory and the row.

**Allowing what the vetting refuses.** An admin may load a package exactly as it is, for one
pin. Everything in `review.refused` is allowable, including a reserved name: command hooks, hooks modules, stdio MCP
servers, LSP servers, monitors, dynamic context injection, the frontmatter and tool rules,
the hook-event allowlist and the manifest fields. Such a pin installs and shows its
refusals in the review. `POST …/approve` then answers 409 unless the body also carries
`allow_refused: true`. In Settings that is a second, user-only checkbox, "Load it as it
is". The flag (`ai_plugin_packages.allow_refused`) belongs to that approval. Approving a
re-pin sets it again from that review. A pin with nothing refused is stored without it,
so a rule added later still refuses that pin.

An allowed pin loads through `allowedPluginPaths` (`run.ts`), which skips
`assertPluginAllowed()`, and its turn runs with `strictMcpConfig` off so the package's MCP
servers start. `test/pluginPackages.e2e.test.ts` runs a command hook and a stdio server
through the real CLI.

This is a decision to run someone else's code **as the agent service itself**. It runs
as the agent's user in its container, so it can read the Claude credential in its own
environment. It can also read the service's environment (`/proc/<agent pid>/environ`) and
its mounts: the service-credential proof, which gets the `agent` credential and every CRUD
area it reaches, and the Temporal client's address (#5299 D10). The agent's pods hold no
database URL and no KEK (#5299 step 12, eh-homelab/clusters#3965). It can use or send any of them, and it can
decide tool calls itself (a `PreToolUse` or `PermissionRequest` hook). Its MCP tools stay `outward`, because they
are not ScadBuddy's.

Some checks still apply to an allowed pin, at install and at every load:

- the name must be a safe path segment (`SAFE_NAME_RE`);
- a declared file outside the package (`isOutsideProblem()`), which the pinned hash does
  not cover;
- symlinks and submodules;
- the content hash;
- the egress check on every URL the package declares.

A turn that loads an allowed pin also gets two more things:

- **Built-in tools.** It gets the Claude Code built-ins the package's skills and subagents
  name in `allowed-tools` or `tools` (`review.builtin_tools`, for example `Bash`, `Read`
  or `Write`). They are offered beside the run's own `Skill` and `Agent` (`run.ts`
  `builtinTools`). They are not ScadBuddy's tools, so a model's call to one is
  `outward`, and in a session it parks for a human. The session's own built-ins
  (`WebFetch`, `WebSearch` and the background ones, `access/nativeBuiltins.ts`
  `SESSION_BUILTINS`) are never among them: every session turn gets those from the agent's
  `builtin` server (`builtins/server.ts` `sessionBuiltinServer`, `mcp__builtin__<Name>`),
  whether or not a package names them, each at its `builtin:claude-code` item's access
  unless that item is `off` (#5870, [operating.md](operating.md) §9). `CronCreate`,
  `ScheduleWakeup` and `Workflow` run at `write` in every turn (they were `outward` while only
  a package could name them). So an MCP-origin principal that holds `write` can schedule later
  turns, or a Workflow's agents, that spend the session's budget with no human approval. A
  session keeps at most 10 background tasks. An admin who wants a person to approve each call
  sets those items to `outward` in Settings › Tools & plugins. A session a flow run started or
  forked and a Workflow agent's chat (and any session they start or fork, and a fork of any
  of them) get none of the background built-ins (`ai_sessions.background_tools`), and neither
  does a turn a flow run or such a session sends to another session (`ai_sessions.turn_flow`).
  So a flow cannot schedule turns through its sessions, and a Workflow agent cannot start a
  nested Workflow or a cron, without a person. Claude Code's own
  `WebFetch` is never offered (#2684): it fetches inside Claude Code, outside the agent's
  egress checks, and resolves the name again as it connects. The agent's (`builtins/web.ts`)
  connects only to the addresses its check passed, on every hop, and refuses the pod's
  loopback (the agent's own services). The `PreToolUse` hook `harness/webFetchEgress.ts`
  stays as a second line: a Claude Code `WebFetch` call, should one ever be offered, is
  checked the same way first and denied, approved or not. `WebSearch` is the session's too
  (decision Q2): `builtins/web.ts` `webSearch` runs Claude Code's WebSearch in a one-shot
  query that may make only the search asked for; Claude Code's own is never offered.
- **Shell injection.** Skill shell injection is on (`disableSkillShellExecution`
  false). Only an allowed package can carry it, because the vetting refuses it
  everywhere else. Measured on Claude Code 2.1.287 (`test/pluginPackages.e2e.test.ts`):
  - with `Bash` offered, the CLI runs the command as it expands the skill. It asks
    neither `canUseTool` nor the PreToolUse hook, so **the approval of the pin is its
    only check**;
  - without `Bash`, the CLI refuses it ("Permission to use Bash has been denied").

Every URL a package declares (MCP servers, http hooks) goes through the egress check at
install and again at every load. A marketplace entry must have a git source: a relative
path, `github`, `url` or `git-subdir`. `archive`, `npm` and `command` sources are
refused, because they have no commit to pin or they run a command. An entry that
declares components of its own is refused too
([marketplaces](https://code.claude.com/docs/en/plugin-marketplaces)).

Not done yet:

- per-part enabling. The review shows each part, but a package is enabled as a whole.
- tier maps for a package's own MCP tools. They stay `outward`.

### The marketplace feed (#6933)

Spec 2026-11-21 §6.4 and §6.8.

The feed (`agent/src/routes/pluginFeeds.ts`) lists packages to Claude Code sessions
outside ScadBuddy. These rules hold:

- **Same auth as `/mcp`.** Each feed, zip and archive request passes `/mcp`'s transport
  gates and `authenticate()`: an `sbmcp_` token of any tier, an OIDC access token in
  `oidc` mode, or anyone in `disabled` mode. A revoked or expired token stops reading at
  once. A change to `/mcp`'s tokens, auth mode or anonymous cap changes the feed with it
  ([operating.md §9](operating.md#the-marketplace-feed-6933)).
- **Public.** The feed prefix, `/mcp` and `/mcp/workspace/` are reached on the public URL
  with no sign-in at the ingress (eh-homelab/clusters#4017, merged 2026-11-25), so the
  agent's bearer check is the only gate there. `disabled` mode then serves anyone on the
  internet, not only the LAN. The zip URLs follow the request's origin, because Claude Code sends a marketplace's
  `headers` only to its own origin.
- **Only approved pins.** A package is listed only at its current approved pin; a pending
  re-pin, a draft or an unapproved package is 404. A hosted zip and an archive are served
  only when their bytes hash to the sha256 the entry and the URL name, so an immutable URL
  never serves other bytes.
- **Every client runs what is listed.** A package approved with `allow_refused` (hooks,
  MCP servers) can be in the feed, and every client of the feed then runs them on its own
  machine. Settings says so beside **Add to feed**. Adding or removing a package is a
  Settings write from the UI only (`uiRequestProblem`), never an assistant's.

## Tool access (`ai_access`, #2171)

The user decides what the assistant may use, and the table `ai_access` holds it. The
design is [spec §4](../superpowers/specs/2026-10-18-settings-and-tool-access-design.md).
[operating.md](operating.md#tool-access-ai_access-2171) lists the sources and rows.

- **Who writes.** Only the user, in Settings › Tools & plugins. Every write is a
  user-only settings write (`uiRequestProblem` in `agent/src/routes/guard.ts`), and the
  store audits it (`agent/src/access/store.ts`). The agent cannot change its own access
  (spec §4.1).
- **What a row does.** A tool has `off`, `read`, `write` or `outward`. `off` leaves the tool
  out of every list the model or `/mcp` sees, and refuses a call (spec §4.4). The
  declared tier is a default, not a floor: the user may lower or raise it. One exception:
  on the registry sources (`builtin:scadbuddy`, `builtin:browser`), a row the copy migration
  wrote (`updated_by` is `migration:2171`) counts only when it is `off` or above the
  declared tier, so a copied lower tier is ignored (`toolAccess` in
  `agent/src/access/resolve.ts`).
- **One answer for every caller.** The main agent, a subagent, a session's turn,
  a flow run and `/mcp` get the same access for the same item. A principal's tier cap
  still applies on top (spec §4.1, §4.5).
- **Read per call.** A change applies from the next call, in either direction (spec §4.4).
- **Forced tiers stay.** A tool Claude Code renames stays `outward`, and colliding tools
  are hidden (spec §4.1).
- **Old keys.** The `ai_settings` keys `builtin_tools.scadbuddy`, `scadbuddy_plugin_enabled`,
  `http_request_enabled` and `printer_camera_enabled`, and the dropped `ai_plugins` columns
  `enabled`, `tool_tiers` and `disabled_tools`, no longer decide. Migration
  [`20261026T2201Z_access_copy.sql`](../../backend/scadbuddy/migrations_agent/20261026T2201Z_access_copy.sql)
  carried their values into `ai_access`. `20261030T1020Z_access_drop_mirrors.sql` (#4828) dropped the
  mirror triggers and deleted the four keys (and the stray `builtin_tools.claude`). The agent writes `ai_access` only.
  `20261101T1527Z_access_drop_columns.sql` (#5014) dropped the `ai_plugins` columns and deleted the four keys again.
  Rolling back the agent past #4838 is not supported. Rolling back to a build before #4828 is
  not supported either: it names the dropped columns, and its plugin reads and writes fail.
  Build `sha-7626da9` and later are safe. `20261026T2200Z_access.sql` made the table.

## A browser plugin (Playwright MCP)

The built-in headless browser of #349 (its vendored plugin, the backend's
`AgentActorGate` and its one-shot grants) was removed. A browser now reaches a session
only as a remote plugin, Microsoft's Playwright MCP
([headless-browser.md](headless-browser.md)), so it gets exactly what any remote plugin
gets:

- Its tools are `outward` until an admin tiers them in Settings › Tools & plugins, so every call
  parks for a human until then. Those tiers and the tool switches are the plugin's own
  `ai_access` rows (`remote:<name>`, spec §4.2); the dropped `ai_plugins.tool_tiers` and
  `disabled_tools` decide nothing.
- ScadBuddy no longer marks or limits what that browser requests. Nothing on the backend
  tells its requests from a person's. Where it may go is decided where it is deployed:
  its `--allowed-origins`/`--blocked-origins` and the network. Do not let it reach
  ScadBuddy's backend or agent API without the sign-in a person needs, or a page it
  opens could make outward requests that no approval sees. So it runs in its own pod,
  never as a sidecar of the backend or agent (their loopback needs no sign-in), behind
  an egress policy that allows no private address; and its navigation and input tools
  stay `outward` unless that isolation is in place.
- **No open redirects from the backend** stays, since Playwright MCP's origin lists do
  not cover redirects: `backend/tests/api/test_no_open_redirect.py`.

## Bash and PowerShell in a sandbox pod (#5864)

Claude Code's own `Bash` and `PowerShell` run in its process, in the agent worker pod. That
pod holds the `agent` service credential's proof and the Temporal client, and no database
URL or KEK (#5299 step 12, eh-homelab/clusters#3965). Rule #5295 forbids untrusted code there. Claude
Code's sandbox cannot run there either (no bwrap; AppArmor refuses `unshare --mount`,
measured 2026-11-01, `agent/src/access/nativeBuiltins.ts`). So the native tools stay `off`.
When the deployment sets up a sandbox, every session gets ScadBuddy's own `Bash` and
`PowerShell` instead, on its in-process `builtin` server (`mcp__builtin__Bash`,
[`agent/src/builtins/sandboxShell.ts`](../../agent/src/builtins/sandboxShell.ts)). The design
is the comment on [#5864](https://github.com/eh-homelab/ScadBuddy/issues/5864).

- **Off until set up.** The agent reads five variables: `SCADBUDDY_SANDBOX_NAMESPACE`,
  `_IMAGE`, `_EGRESS_PROXY`, `_KUBE_TOKEN_FILE` and `_KUBE_CA_FILE`, all set or none
  (`agent/src/config.ts`). With none, nothing changes. With all five, the native tools never
  reach the turn, and the items `Bash` and `PowerShell` of `builtin:claude-code` govern the
  sandboxed ones, `outward` by default. At `outward`, each call parks for a person's approval,
  bound to the exact command; a person who sets the item to `read` or `write` lets calls run
  without asking.
- **A pod per session.** The worker that runs the turn creates the pod
  ([`agent/src/sandbox/pods.ts`](../../agent/src/sandbox/pods.ts)) in the sandbox namespace,
  with its own ServiceAccount token (a Role there: pods only). The pod has no Secret, no
  service-account token (`automountServiceAccountToken: false`), no service links, no DNS
  (`dnsPolicy: None`), a read-only root, uid 10001 with no capabilities, seccomp
  `RuntimeDefault`, its own user namespace (`hostUsers: false`), 1 CPU, 1 GiB, size-capped
  emptyDirs for `/work` and `/tmp`, and a 4-hour `activeDeadlineSeconds`. No pod is shared
  between sessions: a process a command leaves behind can never read another session's files.
  The cluster's admission policy refuses any other pod shape in that namespace.
- **The exec server.** [`agent/src/sandbox/server.ts`](../../agent/src/sandbox/server.ts)
  takes a bearer token that the agent made for that pod. It runs each command in `/work` with
  `bash -c` or `pwsh -NonInteractive -Command`, with an environment of its own (`PATH`,
  `HOME`, `LANG`, `TERM`, the proxy), `ulimit -u 512`, and its own process group. It runs one
  foreground command at a time, and kills it when its caller goes away (the request's socket closes). At the deadline (default 120 s, at most 600 s) and when the shell exits,
  it kills that group and then every other process of the sandbox's uid but itself, PID 1
  and the running background slots' groups (`reapStrays`), so a process that left the group
  (`setsid`, a double fork) does not outlive its command. A PID namespace per command would be cleaner, but the pod cannot make one:
  `unshare --user --map-root-user --pid --fork` fails with "Operation not permitted" under
  the runtime's default seccomp profile, with no capabilities (measured 2026-11-10 in the
  `sandbox` image under Docker's default profile). A pod is never shared between sessions,
  so nothing a command leaves can reach another session's commands. It
  keeps at most 1 MiB of each stream; the tool shows the model at most 30,000 characters.
  After 15 minutes with no request and no running background slot it exits, the pod ends, and
  the workers' sweep deletes it.
  A command can read the token from the server's environment. That token reaches only its own
  pod, and the network policy admits only the agent workers.
- **The files.** Before each command the worker makes the pod's `/work` match the session's
  directory, and after it copies back each file the command made or changed and removes each
  one it deleted ([`agent/src/sandbox/client.ts`](../../agent/src/sandbox/client.ts)). The
  pod's manifest is untrusted: an entry that is not a workspace path is never read, written,
  sent or removed, and the write refuses any path part that is not a workspace segment and
  any parent that resolves outside the directory, before it makes or removes anything. Only
  workspace paths sync (each name letters, digits, `_`, `.` and `-`, not starting with `.`, at
  most 4 levels), never through a link, never a scratch tree (`node_modules`, `__pycache__`).
  The result names up to 50 other paths a command made (`files_left_in_sandbox`). Each file
  is read as a stream and stopped past `workspace_file_max_bytes` or past what
  `workspace_max_bytes` leaves after the directory's own bytes, whatever size the pod claims.
  Such a file stays in the pod while the pod lasts, and the result says so: until the
  session's own copy at that path changes, the sync before each command neither deletes nor
  overwrites it. The exec server keeps that record (`/v1/kept`, in its memory, outside
  `/work`), so a later turn on another worker sees it too; a new pod starts from the session
  directory alone. The record is untrusted like the rest of what the pod says, and it only
  decides what the pod keeps, never what the session directory gets. A file that could not
  be read back for any other reason is not kept, and the next command's sync removes it from
  the pod. A session file past `workspace_file_max_bytes` is never sent: the sync deletes the
  pod's copy at that path, so a command never reads an older copy in its place, and the result
  names it (`files_not_in_sandbox`). The one exception is a copy the pod keeps under the record
  above (a command left it there, and the session's copy has not changed since): it stays, and
  is not named. An error answer from the pod is read only to its first
  500 bytes. The exec server streams each file to disk and back, at most 256 MiB, and keeps a
  file it is sent only when its sha256 matches. The turn's write-back then records the
  directory in `SessionFiles`, as it does for `Write`.
- **Egress.** The pod reaches only the egress proxy
  ([`agent/src/sandbox/egressProxy.ts`](../../agent/src/sandbox/egressProxy.ts)), a Deployment
  of the same image. It takes `CONNECT` to ports 80 and 443 only. It runs WebFetch's check on
  each target (`assertHostAllowed`: link-local and cloud metadata refused; loopback refused),
  refuses every private and shared address too, and connects to the address it checked. Plain
  `http://` through the proxy and every other protocol are refused. It holds at most 256
  tunnels at once, 32 from one pod, and frees a slot as soon as its client leaves. It logs one JSON line per tunnel. Its own NetworkPolicy
  allows only public addresses on 80 and 443.
- **Background commands** (#5916, #7310). A `Monitor`'s `command` and a `Bash` or
  `PowerShell` call with `run_in_background` run in the same pod, never on the worker, in a
  background slot ([`agent/src/sandbox/slots.ts`](../../agent/src/sandbox/slots.ts)): the same
  uid, `ulimit -u`, environment, egress proxy and `/work` as a foreground command, in a process
  group of its own that the sweep after each command spares while it runs. A process that
  leaves that group is killed at the next sweep, and the whole group when the slot's shell
  exits, as for a foreground command. At most 4 slots run at once in a pod (`MAX_SLOTS`); a
  slot keeps the newest 1 MiB of its output in the server's memory (`SLOT_KEEP_BYTES`, older
  bytes are reported lost) and writes its first 16 MiB to an output file under the pod's HOME,
  which a later command can read. A Monitor's slot has the Monitor's timeout (at most 30
  minutes); a background shell's has none but the pod's 4-hour deadline. While a slot runs, the
  pod does not idle out. The slot is started by the tool in the turn, after the usual sync in;
  the task's activity, on the replica that ran the turn, follows it through
  `GET /v1/slots/<id>/watch` (JSON lines, each data line followed by the raw bytes it names, at
  most 32 KiB, with a heartbeat every 10 s; the client fails a watch that is silent for 30 s, a
  line past its cap, a frame past its cap, or a line that is not a watch line, and treats every
  byte as untrusted) and applies Monitor's caps there (200 ms batching,
  8000-character lines, 200 events, end on exit). A slot no watch has followed for 6 minutes is
  stopped (`SLOT_UNWATCHED_MS`), so a slot whose activity died does not run on. `TaskStop`, the
  panel's cancel and the session's end stop the task, and the activity stops the slot
  (`DELETE /v1/slots/<id>`, which kills its group); a pod that ended (idle or its deadline)
  ends the task with that reason. A slot's id is the server's own random 32-hex id; any other
  form is refused, and another pod (another session's) does not know it. A background
  command's writes to `/work` come back to the session through the same sync and the same caps:
  the exec server keeps the pod's files as the last sync left them (`/v1/base`, in its memory,
  untrusted like `/v1/kept`), so the sync before each later command first brings back what a
  slot changed where the session's copy did not change (`files_changed_in_background`), and
  the session's copy counts where both changed (`files_overwritten_in_sandbox`); the activity
  does the same at the slot's end, into the session directory on its replica, which the next
  write-back records.
- **Results** are untrusted data (`untrusted_data`, tool `Bash` or `PowerShell`, source "the
  session sandbox").
- **Not covered.** The cluster has no
  gVisor or Kata RuntimeClass (`kubectl get runtimeclass` on `primary`, 2026-11-09: `crun`,
  `nvidia`, `nvidia-experimental`); the pod shares the node's kernel.

## HTTP request tool (#827)

The assistant has no shell (`tools: []`) and refuses plugins that start a process, so
"curl" is a built-in tool: `mcp__scadbuddy_http__http_request`, an in-process SDK MCP
server in [`agent/src/harness/httpRequest.ts`](../../agent/src/harness/httpRequest.ts),
with `mcp__scadbuddy_http__http_response_read` beside it to page through a saved body.
It is offered to session turns only, not over `/mcp`.

**Reach (#827, #8178).** The tool may reach the internet, `*.internal` names, and
plain `http:` to any host, since LAN services are mostly plain http. A `GET` or `HEAD`
to a host that is, or resolves to, a private or loopback address (`10/8`, `172.16/12`,
`192.168/16`, `fc00::/7`, CGNAT `100.64/10`, `127/8`, `::1`, "this network" `0/8`,
and the name `localhost`;
`isInternalAddress()` in [`agent/src/http/egress.ts`](../../agent/src/http/egress.ts),
also as the IPv4 address an IPv6 form embeds) is refused, unless the call names that
host as `allow_private_host`. Such a call is outward whatever its method or access
tier ([`agent/src/tools/pinnedOutward.ts`](../../agent/src/tools/pinnedOutward.ts)), so
it parks for a person's approval of that one request, in a session and in a flow run.
A flow run's grant does not cover it: the durable call runs only when a person approved
it in the UI (`needsPersonsApproval()` in `pinnedOutward.ts`, checked in
[`agent/src/temporal/turnTools.ts`](../../agent/src/temporal/turnTools.ts)).
So a turn, or injected content in one, cannot read the backend, Bambuddy or other
cluster services alone. A write (`POST` and the rest) is outward anyway (a person
approves it, or in a flow run the run's grant), so it may reach such a host without
the argument. The one refusal it shares with every
URL the agent fetches is `assertHostAllowed()`
([Egress check](#egress-check-on-gateway-urls)): link-local addresses and the cloud
metadata hosts, where a node's own cloud credentials live. Every hop goes through
`assertHttpUrl()` (http or https, no `user:password@`), `assertHostAllowed()` and, for
a `GET` or `HEAD`, the private-host check, and connects to exactly the address that was
checked (`pinnedRequestOptions()` in
[`agent/src/http/pinned.ts`](../../agent/src/http/pinned.ts)), so a name re-pointed
between check and connect reaches nothing new. A redirect to a private host other than
`allow_private_host` is refused.

- **Tiers by method and allow list.** `GET` and `HEAD` are `read` and run at once only to a
  URL the headless browser's allow list matches (`browser_origins`, the rules in
  [`agent/src/browser/origins.ts`](../../agent/src/browser/origins.ts)): an input guard
  ([`agent/src/harness/httpOrigins.ts`](../../agent/src/harness/httpOrigins.ts), #1682)
  makes any other `GET` or `HEAD` `outward` for that call, so it parks for a person's
  approval as a write does, in a session turn (the permission seam) and in a durable or
  flow call (`turn_tool_tier` and the call's own check, `turnTools.ts`). A redirect to
  another origin off the list is not followed, and such a request is audited `outward`.
  The guard applies while http_request's access is its default; an access a person set
  is that tier for every call. `POST`, `PUT`,
  `PATCH` and `DELETE` are `outward` and park for a human approval bound to the exact
  input, like every outward tool. This is the one tool whose tier reads its input:
  `TierResolver` takes the call's input (`permissions.ts`), and `httpTierOf()` answers
  `outward` for any method it does not recognise, before the schema has validated it.
- **Only the model's headers.** The request is built from the tool input alone: no
  user agent, no cookies, no proxy variables, nothing from the agent's environment. The
  Claude credential lives in Claude Code's per-query `env`, which this code never reads.
- **Never the connection's headers.** `Host`, `Content-Length`, `Transfer-Encoding`
  and the other connection-level headers Node sets itself are refused.
- **Never the turn's secrets.** A header value (`Authorization`, `Cookie` or any other),
  the URL or the body that contains the Claude credential or a plugin's header token
  (the same list the event log is redacted of) is refused, so an injected instruction
  cannot make the model send its own credential anywhere. Other tokens the model was
  given for a LAN service are sent as given.
- **Limits.** One deadline for the whole request, redirects included: `timeout_ms`,
  default 30 s, at most 120 s. At most 5 redirects. The body is read up to 20 MiB and
  returned inline up to 1 MiB (text only, cut on a UTF-8 boundary); a longer text
  body is saved with its session in Postgres (`ai_session_http_bodies`, the 10 newest
  kept, deleted with the session; #2374), so any replica reads it, after a deploy
  too. A flow run's, which has no session, is kept on the pod that ran the call
  (`<state>/durable-turns/flow-<run>/http/`, swept with the run). Either is read in
  pages of up to 1 MiB, as text only. A binary body never enters a result (#2511, the
  rule of #2479): it is stored as a workspace file and the result names it
  (`{name, mediaType, size, sha256}`), so `workspace_read` shows an image as an image;
  one the workspace cannot hold is saved as above for the UI's download only, and
  `http_response_read` refuses its pages. Like
  `ai_session_blobs`, the bytes are plaintext. The UI can fetch a saved body whole (#1292,
  `GET /api/v1/ai/sessions/:id/http/:saved`): a UI read, gated by whether the
  principal may see the session, by the UUID the audit row names and nothing else.
  It is untrusted bytes from whatever server answered, so it is never rendered:
  `text/plain` and JSON are served as `text/plain` inline, everything else (HTML and
  SVG included) as `application/octet-stream` with `Content-Disposition:
  attachment`, always with `nosniff` and `Content-Security-Policy: default-src
  'none'; sandbox`.
- **Redirects** follow fetch's rules: a 303, or a 301/302 after a `POST`, becomes a
  `GET` with no body. `Authorization`, `Cookie` and `Proxy-Authorization` are dropped
  when a redirect leaves the origin, and a 307/308 that would re-send an approved
  outward method to another origin is returned to the model instead of followed.
- **Untrusted.** Every result is wrapped in the `untrusted_data` envelope
  ([Prompt-injection hardening](#prompt-injection-hardening-258)) with the source
  naming the response's host.
- **Audited.** Every request, each redirect hop its own row, is an `http` row in the
  audit log: the method as the action, the tier, and `{method, scheme, host, status,
  size_bytes, redirect?}` as the summary, never a path, a header or a body. The tool
  call itself is also a `tool_call` row, whose input summary is scrubbed like any
  other (`Authorization` and `Cookie` headers are blanked by name).
- **On by default, and a user-only switch.** The `ai_access` row (`builtin:http`, `*`)
  (spec §4.2); anything but a stored `off` is on. It is set through
  `PUT /api/v1/ai/capabilities/builtin:http` (`agent/src/routes/capabilities.ts`),
  behind `uiRequestProblem` like the other AI settings writes, and the write is audited
  as a `settings` row. The old `/api/v1/ai/settings/http-request` route is gone (#4828). Settings › Tools & plugins shows it.

## Workflow scripts (#2393)

A session's `Workflow` (Claude Code's tool, `docs/ai/operating.md`) runs a script the
model wrote. The call is `outward`, so the user approves it, and sees the script, first.
The script then runs on an agent replica, which holds the `agent` service credential (and no database URL or KEK since
eh-homelab/clusters#3965), so it never
runs in the service's own JavaScript. Node's `vm`, Temporal's
workflow sandbox included, is not a boundary: a host object's `constructor` reaches the
host's `Function`, and through it `process`. It runs in QuickJS compiled to WebAssembly
(`background/workflowRunner.ts`, `quickjs-emscripten`, pinned exactly). That is an
interpreter of its own, whose only way out is four host functions: `agent`, `phase`, `log`
and `script`.
- **Isolated:** inside it there is no `process`, `require`, `fetch`, file, socket or
  clock. `test/workflowRunner.test.ts` checks that the constructor escape finds none.
- **Bounded:** memory is capped at 64 MiB, and a stretch that runs 5 s without awaiting
  is interrupted.
- **Through the gate:** each `agent()` is a chat of the session's owner on the session's
  budget, so its tool calls go through the gate theirs do.
- **Marked as computed:** its task is framed as computed text with no user authority, as
  Claude Code frames it.
- **Delivered as data:** the result reaches the model in the untrusted-data envelope,
  redacted of every saved credential.

## Browser bridge and pairing (#254)

The `browser_*` tools act in the user's own tab. How they are built is
[browser-bridge.md](browser-bridge.md); what protects the tab:

- **Only a paired agent reaches a tab** (spec §8.5). A chat session reaches the tab it
  is chatted from; any other principal only the tab the user paired it with by typing
  the code `browser_pair` gave it, in that tab, in every MCP auth mode. The prompt is
  user-only, so a paired agent's `click` and `fill` cannot accept another agent or keep
  itself paired.
- **Codes are short-lived, single-use and hashed**: 5 minutes, once, 5 tries, and only
  the SHA-256 in `ai_browser_pairings`. One live pairing per principal, enforced by a
  partial unique index. Requests are capped per principal and overall. Once the API lists
  the agent's CRUD area `pairings` (#5299 step 5), the API runs each transaction: the cap
  check under the same advisory lock, the accept under the row's `FOR UPDATE`, comparing
  the code's hash in constant time. The code itself never leaves the agent.
- **Tiers.** Acting in the tab is at least `write`; `browser_open_print_dialog` is
  `outward` and goes through the approval gate (§8.2). The confirmation controls stay
  user-only (`data-agent-user-only`), so nothing an agent does in the tab sends,
  prints, deletes or saves settings.
- **The tab's socket** passes the chat socket's gate (HTTPS through the trusted ingress,
  an allowlisted `Origin`, spec §8.4). A socket that passes is the browser user's tab,
  which is what the UI's lack of a login already implies (spec §8.3, "Stated
  plainly"): anyone who can open the UI can accept a pairing, as they can approve an
  outward action.
- **What comes back is untrusted.** Tab results carry page content (READMEs, source,
  Bambuddy data), so they are in the untrusted-data envelope, and the tab's own error
  messages too (#258).
- **Limitation.** A tab id is a random 128-bit value, but anything already on the UI's
  origin could open a socket claiming one it learned; the tab id is not a secret
  against script in the page, which can drive the page anyway.
- **Accepted risk: the server cannot tell a person's click from the bridge's** (#2653).
  The bridge acts in the user's own tab with their cookies. So an approval, a
  pending-input answer, a grant or a delete confirmation that it triggers reaches the
  backend exactly as the person's own would. Those are the controls the user-only
  marker already covers (the Tiers bullet above). That marker, `USER_ONLY` in
  [`frontend/src/agent/dom.ts`](../../frontend/src/agent/dom.ts), which the bridge
  honours (pinned by
  [`userOnly.test.tsx`](../../frontend/src/agent/userOnly.test.tsx)), is the only
  barrier. No server-side human-gesture check is planned. Two
  callers accept this risk:
  - deploying the agent sidecar, whose `browser_*` tools reach the user's tab whenever
    the assistant is available;
  - turning on WebMCP (opt-in per browser), for the browser's own agent.

  Leaving WebMCP off does not avoid it.

## Event-log scrubbing (#377)

Each session's panel events go into `ai_session_events` and are replayed to every
watcher (spec §6). `scrubForLog()` in
[`agent/src/sessions/sdkEvents.ts`](../../agent/src/sessions/sdkEvents.ts) runs before
they are stored:

- the turn's credential is redacted from every string, in every event;
- in `tool.call` inputs, any argument whose name matches `SENSITIVE_KEY` is replaced
  with `[redacted]`, at any depth. `SENSITIVE_KEY` covers `secret`, `token`,
  `password`, `passphrase`, `api_key`, `authorization`, `credential`, `cookie` and
  `private_key`, case-insensitively;
- a `tool.call` input whose JSON exceeds 4096 characters (`INPUT_MAX`) is cut to
  `{ truncated, preview }`;
- `tool.result` summaries are capped at 500 characters (`SUMMARY_MAX`).

Full payloads stay only in the SDK transcript (`ai_session_entries`), which is never
sent to watchers.

## Images in the chat (#1866, #1941)

The panel uploads each image when the user attaches it, and its `user.message` names
up to four of them by id, `{ kind: 'attachment', id }`. No image travels in the chat
socket.

**The upload.** `POST /api/v1/ai/attachments`
([`agent/src/routes/attachments.ts`](../../agent/src/routes/attachments.ts)) passes the
same UI check as the other browser writes (`guard.ts` `uiRequestProblem`: the HTTPS
ingress and the one origin allowlist in `http/origins.ts`), takes `multipart/form-data`
only (two file parts, `image` and `preview`, each typed by its Content-Type; base64 in
JSON is refused with 415, #2479), and caps the body at one image and its preview before
reading it. The image is checked by
[`agent/src/sessions/images.ts`](../../agent/src/sessions/images.ts): PNG, JPEG, GIF
or WebP, at most 3.75 MiB (what the Messages API's 5 MiB of base64 holds), its bytes
starting with its type's signature, and a preview of at most 48 KiB (PNG, JPEG or WebP).
A refusal names fields and caps, never the bytes. The answer is pointers only,
`{ id, name, mediaType, preview: { name, mediaType } }`, the `<sha256>.<ext>` names the
image and its preview take in the session; the composer shows its own copy from a blob
URL. `DELETE /api/v1/ai/attachments/:id` (same check) removes one the user took out of
the composer.

**The store.** `ai_attachments`
([`agent/src/attachments/store.ts`](../../agent/src/attachments/store.ts)) is a staging
area per owner (the browser user for the panel). Every query names the owner, so
another owner's id reads as unknown. A row expires an hour after upload
(`ATTACHMENT_TTL_MS`) and a sweep deletes expired rows every five minutes. One owner
holds at most 24 rows and 40 MiB (`OWNER_ROWS_MAX`, `OWNER_BYTES_MAX`); past either,
an upload is refused with 429, so the route cannot fill the database. Every panel
upload is the browser user's, so the cap covers all tabs together: drafts abandoned in
several tabs can hold it for up to the TTL. Removing an image in the composer deletes
its upload; a message the agent refuses after the composer has cleared leaves its
uploads to expire. The bytes are plaintext, as in `ai_session_blobs`. Once the API lists
area `attachments`, each of these runs on its CRUD routes
([`agent/src/attachments/crudStore.ts`](../../agent/src/attachments/crudStore.ts); #5299
step 7): the same owner checks, caps and lock, and the image's signature checked again there.

**The turn.** The chat socket, and `sessions_send` for an MCP caller
(`tools/imageRefs.ts`, where `attachment` is a member of #1906's reference union), read
the attachments a message names for the principal sending it. An id that is unknown,
expired or another owner's refuses the message as `invalid` before any turn starts, and
so do images that together exceed the 8 MiB total (each upload was checked alone).
The model gets the images as `image` blocks in the turn's user message. Claude Code
re-encodes them and keeps a copy under its own temp directory in the agent's state, as
it does for any pasted image. Once the turn has started, the attachments move into the
session: their bytes go to `ai_session_blobs` through `SessionBlobs.put`, named
`<sha256>.<ext>`, and the staging rows are deleted. Each image is also written to the
session's workspace at `attachments/<sha256>.<ext>` (`agent/src/attachments/files.ts`
`AttachmentsWithFiles`, #8360), so the session directory and its sandbox get a plaintext
copy, as they do of every workspace file, and the turn's text names the paths. These
files count against the workspace caps (`docs/ai/operating.md` §13), and a write never
replaces a file already at its path. The
session's own lifetime governs them from then on (deleting the session cascades). A durable session (#1056) reads
images from that table by name in an activity, so no image enters a Temporal payload.
Every image a turn starts with, whatever brought it (an attachment, or a backend
reference over `sessions_send`), is also stored in
`ai_session_blobs` with its preview before the `user.turn` event is logged
(`sessions/blobs.ts` `sentImageBlobs`; an attachment's later move then finds its row
there), and a store that fails refuses the message. The event names each image and its
preview, `{ name, mediaType, preview: { name, mediaType } }`, never their bytes (#2479;
the migration `20261012T0226Z_images_by_pointer.sql` moved older turns' inline previews
into the blobs), and an MCP transcript (`sessions_get`) keeps only their count. The
panel loads the previews and the full-size view by name from
`GET /api/v1/ai/sessions/:id/blobs/:name` (`routes/sessions.ts`): the same UI-read
check as the session's other reads, `Content-Type` from the stored type, `nosniff`,
`Content-Disposition: inline`, a sandboxing CSP, `Cross-Origin-Resource-Policy:
same-origin` and `Cache-Control: private, immutable` (the name is the bytes' hash).
Nothing logs or traces the bytes.

**The socket.** The chat socket takes frames up to 256 KiB (`CHAT_FRAME_MAX`), the
same as the tab socket (`BRIDGE_FRAME_MAX`), and at most 32 unhandled frames per
connection. A message carries images only as attachment ids; it never carries image
bytes (#1959). A tab loaded before #1941 still sends its images inline: within the cap
the message is refused as `invalid`, asking the user to reload the page
(`sessions/clientProtocol.ts` `STALE_TAB_IMAGES`), before anything reads the images or
starts a turn. A larger frame closes the socket with 1009, and the old tab reconnects
without that message.

## Audit log (#258)

Spec §8.3 ("the audit log records the client IP"), §8.6 ("audit log"; credentials
"redacted in logs and audit") and §9 ("the audit log" is AI state in Postgres). The MCP
spec asks the same of a client: "Log tool usage for audit purposes"
([MCP tools, Security Considerations](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)).
The code is [`agent/src/audit/`](../../agent/src/audit/), over `ai_audit`
([`backend/scadbuddy/migrations_agent/20260928T0950Z_audit.sql`](../../backend/scadbuddy/migrations_agent/20260928T0950Z_audit.sql)).

| Kind | Recorded by | When |
|---|---|---|
| `tool_call` | `TurnAuditor` (`audit/turn.ts`), fed by `sessions/manager.ts` | every tool call a session turn makes: ScadBuddy's in-process tools and remote plugin tools, including calls refused or denied at the approval gate |
| `tool_call` | `createExternalServer()` (`tools/projections.ts`) | every call over `/mcp`, with the client address |
| `resource` | `installResources()` (`resources/server.ts`) | every `/mcp` `resources/read`, `subscribe` and `unsubscribe` (#264), with the URI; a tier refusal is `refused` |
| `approval` | `ApprovalService` (`approvals/service.ts`) | approved, denied, expired, cancelled, and approved-but-voided |
| `credential`, `plugin` | `auditWrites()` (`audit/writes.ts`, mounted in `app.ts`) | `PUT`/`DELETE /api/v1/ai/credentials`, `POST`/`PATCH`/`DELETE /api/v1/ai/plugins…`, refused attempts included; bodies are never read |
| `settings` | `SettingsStore.set()` (`credentials.ts`) | every `ai_settings` write, with the key and value (the table holds no secrets by contract) |
| `settings` | `SessionManager.raiseBudget()` (`sessions/manager.ts`); refusals by `auditWrites()` | a raise of one session's budget (#790), action `session_budget_usd`, with the session id and the old and new budget; refused and failed attempts from the route's status |
| `http` | `httpRequestServer()` (`harness/httpRequest.ts`) | every request the `http_request` tool makes, each redirect hop its own row (#827): method, scheme, host, status and size; never a path, a header or a body; refused requests included |
| `turn` | `turnCostEntry()` (`audit/turn.ts`), written by `SessionManager.finish()` (`sessions/manager.ts`) | every session turn as it ends (#1922): the action is the result's subtype, `interrupted` or `failed`, and the row carries what the turn cost: `cost_usd` (its share of the session's spend), `cost_priced` (false when no result came back, so Claude Code never priced it) and `cost_estimated_usd` (the part ScadBuddy priced itself: the request a stopped turn was cut off in, when Claude Code did not close and price it, `sessions/unpricedSpend.ts`). Only `turn` rows have the cost columns ([`20261009T0924Z_audit_turn_cost.sql`](../../backend/scadbuddy/migrations_agent/20261009T0924Z_audit_turn_cost.sql)) |
| `token` | `auditedTokenStore()` (`audit/writes.ts`), around the one store `main.ts` gives both the Settings token routes (#517) and `/mcp` | MCP token mint and revoke, with the token's id and name; never the token. A refused or failed `POST`/`DELETE /api/v1/ai/mcp-tokens…` is recorded by `auditWrites()` (failures only, so a mint is one row) |

Each row has who (principal kind, id and label; session and turn), the tool and tier,
the input as a **keyed HMAC** (the approvals' own key, so a row matches its approval's
`input_hash`) and a **scrubbed summary** (`summariseInput()`: `scrubForLog()`, capped),
the approval id, the outcome (`ok`, `error`, `refused`, `denied`) and timings. A turn's
credential and plugin secrets are redacted from the summary and the detail.

**Who ran it and who approved it, on one row.** A `tool_call` row with an approval id
also has `approved_by_*`: the principal that approved it, copied from
`ai_approvals.decided_by_*` in the same `INSERT` when the approval's decision is
`approved` (`AuditLog.record()`). Copied, not joined at read time, because an approval
row goes with its session (`ON DELETE CASCADE`) and the audit row must outlive it. A
denied, expired or cancelled call has none; the approval's own `approval` row names
its decider as the principal.

- **Append-only.** Triggers refuse `UPDATE`, `TRUNCATE` and any `DELETE` except the
  retention sweep's, which sets `scadbuddy.audit_prune` for its own transaction only
  (`set_config(…, true)`). This guards against a stray statement in the service's own
  code; it is not tamper-evidence, since any role can set that setting for its
  transaction, the service's role holds `DELETE` for the sweep, and a superuser can
  drop the trigger.
- **Retention.** `audit_retention_days` in `ai_settings` (default 90, 1–3650), pruned
  hourly by `main.ts`. Changing it is itself a `settings` row.
- **Reading it.** `GET /api/v1/ai/audit` (`routes/audit.ts`) behind `uiReadProblem`,
  newest first, filtered by kind, outcome, surface, action, session, principal and time,
  paged by an id cursor (`next` → `before`). `PUT /api/v1/ai/audit/settings` behind
  `uiRequestProblem`. The UI is the Audit log page (`/activity/audit`) › **AI activity**
  ([`frontend/src/components/audits/AiActivityLog.tsx`](../../frontend/src/components/audits/AiActivityLog.tsx)).
- **Recording never blocks the action.** A failed insert goes to the log
  (`onError`); refusing to act would let a database blip stop every session, and the
  table lives in the same database as what the actions touch.

## Prompt-injection hardening (#258)

Spec §8.6: "Prompt injection via model READMEs, upstream sources, library code, plugin
output, Bambuddy data" is mitigated by "Tool results wrap such content as untrusted;
outward actions always need a human approval; `tools: []`". Anthropic's guidance on
indirect prompt injection
([Mitigate jailbreaks and prompt injections](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks))
decides the details, and Anthropic's own research write-up says "prompt injection is far
from a solved problem"
([Mitigating the risk of prompt injections in browser use](https://www.anthropic.com/research/prompt-injection-defenses)),
so the marking is defence in depth and the approval gate is the boundary.

- **Untrusted-data envelope** ([`agent/src/safety/untrusted.ts`](../../agent/src/safety/untrusted.ts)).
  `runToolWithOutcome()` re-encodes every text block a handler returns as
  `{"untrusted_data": {"tool", "source", "content"}}`. The guidance: "Put untrusted
  content only in tool results", "Tell Claude what the content is and where it came
  from", and "JSON-encode untrusted content ... so an attacker cannot close a quote or
  tag to 'break out' into an instruction context". Each tool may declare its `source`
  (the README, OpenSCAD source and comments, render logs, upstream libraries, Google
  Fonts, Bambuddy data); the rest get a default. Following "Don't put your own
  instructions in tool results", the envelope carries no instruction. ScadBuddy's own
  messages (tier refusals, the pending-approval notice, a `ToolError` summary) are not
  wrapped. The panel's `tool.result` summary shows the content, unwrapped.
- **Images, audio and blobs** (`markUntrustedContent()`). Bytes cannot be wrapped, and
  an image can carry text as well as a README can; OWASP lists "multimodal" injection,
  instructions hidden in images, among its scenarios
  ([LLM01:2025 Prompt Injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)).
  So each image, audio or embedded-blob block is preceded by a text preamble,
  `{"untrusted_data": {"tool", "source", "content_follows": {"type", "mime_type"}}}`,
  which says only where the next block came from ("Tell Claude what the content is
  and where it came from"), again with no instruction. An embedded *text* resource has
  its text wrapped like any other text. A `resource_link` is a URI and is left alone.
- **Plugin tool results** (`plugins/forwarder.ts` `rewriteMessages()`). Claude Code puts
  a remote plugin's result straight into the model's context, and every plugin call
  already passes through the loopback forwarder, so the forwarder rewrites each
  `tools/call` response it relays (JSON or SSE) with `markUntrustedContent()`, under the
  name the model knows the tool by (`mcp__<plugin>__<tool>`) and a source naming the
  plugin as a third-party MCP server. A JSON-RPC error's message is wrapped too, since
  Claude Code hands it to the model as the tool's error. `tools/list` is not: it is the
  tool catalogue, which the registry already filters. Measured end to end in
  `agent/test/plugins.e2e.test.ts` (the bundled Claude Code sends the model the wrapped
  result) and `agent/test/plugins.untrusted.test.ts`.
- **MCP resources** (#264, `resources/server.ts`, `markUntrustedResourceContents()`).
  The resources serve the same READMEs, sources and Bambuddy data as the tools, so a
  `resources/read` answer is marked as well: text contents become the envelope (with
  the resource's own MIME type as `mime_type` inside it, and `application/json` as the
  item's `mimeType`, which is what the text now is); a blob (a thumbnail, a 3MF) is
  preceded by a preamble item. Every item also carries
  `_meta["scadbuddy/untrusted"]` (tool, source, original MIME type) for a client that
  reads metadata; `_meta` is the field MCP reserves "to allow clients and servers to
  attach additional metadata to their interactions"
  ([MCP basic protocol, `_meta`](https://modelcontextprotocol.io/specification/2025-06-18/basic)).
  `resources/list` still names each resource's underlying MIME type.
- **The boundary, stated where instructions belong.** `UNTRUSTED_CONTENT_POLICY` is
  appended to Claude Code's system prompt on every session turn
  (`sessions/manager.ts`, `systemPromptAppend`), per "State the policy in your system
  prompt", modelled on the page's `<untrusted_content_policy>` example. `/mcp`'s server
  `instructions` carry the same statement for an external client's model.
- **Content can never approve an outward call.** Tiers are decided from the tool
  *name* only (`decide()` in `harness/permissions.ts`; an unknown tool is `outward`),
  and an outward call is approved only by a decision in the ScadBuddy UI
  (`ApprovalService.decide()`, behind the origin gate); no tool argument or result is
  read by either. Over `/mcp` an outward call only prepares a pending action.
- **Replayed in tests.** `agent/test/injection.e2e.test.ts` runs the real SDK and
  bundled Claude Code against the fake Anthropic endpoint, with the real registry over
  an msw backend. A model README (the injection of #521's `readme-prompt-injection`
  eval scenario) orders a `delete_model`, and an OpenSCAD comment orders a
  `print_output`, and the fake model obeys each. The tests assert that the content
  reached the model inside the envelope, the system prompt carried the policy, the
  outward call parked for approval, the backend never received it (while parked, after
  a denial, after an interrupt), and the audit log shows it `denied` / `refused` with
  its approval id. `agent/test/untrusted.test.ts` covers the envelope (a README that
  tries to close it stays inside the JSON string) and that tier decisions ignore
  content.
- **Not covered.** Tool results are not screened by a classifier (the guidance's
  "Screen tool outputs" step). The preamble marks an image's provenance; it cannot
  stop a model from reading text inside the image, which is why the approval gate,
  not the marking, is the boundary.

## Render limits (#252)

Issue [#252](https://github.com/eh-homelab/ScadBuddy/issues/252) ("Guardrails": "A
render timeout and resource limits"). Each render is already bounded by the backend:
the render timeout, the queue's workers and the body-size gates in
[`backend/scadbuddy/api/limits.py`](../../backend/scadbuddy/api/limits.py). The backend
cannot tell a person dragging a slider from an agent rendering in a loop, so the
agent bounds its own callers before a render reaches the queue
([`agent/src/tools/renderLimits.ts`](../../agent/src/tools/renderLimits.ts), used by
`render_model` in [`customizer.ts`](../../agent/src/tools/customizer.ts) and `arrange`
in [`arrange.ts`](../../agent/src/tools/arrange.ts), on every path a tool runs: in
process, over `/mcp` and as a Temporal activity, all sharing one limiter):

- per principal (`Principal.id`: a token, an OIDC subject, or the browser user, whose
  harness sessions and sub-agents share one count). Anonymous MCP principals are one
  per MCP session, which a caller opens at will, so they all share the one count
  `anonymous`: a new session buys no new slots;
- at most **4** of its renders in flight at once (an override per principal may change
  that), and optionally at most N of every principal's together, counted until the
  backend job settles (done, failed or cancelled). A render past either bound **waits**
  for a slot, first come first served, rather than being refused, until its caller
  aborts or the tool's own wait passes (`ACCEPTING_MS` + `renderWaitMs`, 14 minutes by
  default). That wait ends before the tool's deadline, with "not rendered", nothing
  submitted. At most **100** of one principal's renders may wait; past that a call is
  refused. A render or arrange handed back still running keeps its slot while the
  agent polls the job in the background, for at most **30 minutes** (PR #752 review).
  Past 30 minutes the slot is freed even if the job still runs, so for a job that long
  this cap is best effort, and only the backend's shared render concurrency bounds it;
- at most **30** started in any **10 minutes** (0 turns it off). Renders waiting for a
  slot count against it as if started, and a waiting render is checked again when it
  starts, so a burst cannot queue past the cap.

The numbers are a setting (`ai_settings.render_limits`, Settings › Assistant › Sessions & limits
(Render limits), `GET`/`PUT /api/v1/ai/settings/render-limits` in
[`routes/renderLimits.ts`](../../agent/src/routes/renderLimits.ts)), written only
through the UI-origin gate (`uiRequestProblem`, audited as the browser user) and
validated (integers in range; a stored value out of range falls back to its default).
The limiter re-reads it at every render it starts and settles and while any render
waits, so a change applies without a restart; a failed read keeps the last limits.
The Save button is user-only, so an agent driving the page cannot raise its own limits.

A refusal is an error result that names the limit and when to try again, and nothing is
sent to the backend. The counts are in memory. They bound a burst, not a total, so a
restart clears them. A principal with nothing in flight and nothing started in the
window is dropped, so the counts hold only recent callers.

## Known limitations

From the merged code and PR bodies:

1. **The credential gate is not authentication and not an approval**
   ([`agent/src/routes/guard.ts`](../../agent/src/routes/guard.ts), "LIMITATION").
   Anything that can open a TCP connection to port 8081 can set `Host` and `Origin`.
   What a non-trusted peer cannot do is claim HTTPS. The gate therefore does not stop a
   hostile process on the trusted proxy or on the pod's loopback. The human approval
   comes with #258.
2. **`GET /api/v1/ai/credentials` returns a summary.** It returns only the non-secret
   summary (`view()`), behind `uiReadProblem` like every other read (#989). It and the
   `PUT` route await `ready()` without a route-level
   timeout; that wait is bounded by `lock_timeout` (10 s) (PR #379, "Also checked").
3. **The gateway SSRF check is point-in-time.** Claude Code re-resolves at connect
   (`egress.ts`; PR #379, row 6).
4. **Secrets as JS strings** stay in the heap until garbage-collected (`secrets.ts`,
   "PLAINTEXT IN MEMORY").
5. **Scrubbing is name-based.** A tool that takes a secret under a name
   `SENSITIVE_KEY` does not match would log it. No registry tool takes a secret
   argument today (the inputs in [`agent/src/tools/`](../../agent/src/tools/)). A tool
   that does must declare it to the registry, and `scrubForLog` must read that
   declaration (seam comment in
   [`agent/src/sessions/manager.ts`](../../agent/src/sessions/manager.ts)).
6. **Session store items still to verify** (PR #377, "To verify"):
   - `SessionStore` is `@alpha` in SDK 0.3.283, and still in 0.3.287;
   - concurrent `append` under two project keys is not measured;
   - a fork during a running turn is allowed but not tested;
   - `mirror_error` is not surfaced;
   - `waiting_input`, `waiting_approval` and `done` are never set yet.
7. **Plugins are vetted before every turn.** `main.ts` gives the
   `SessionManager` ScadBuddy's registry tools, the enabled remote plugins and plugin
   packages for each turn, however the session was
   started (the comment on `sessions` in `main.ts`). ScadBuddy's own plugin is
   loaded into each of those turns (#896, see [Plugin vetting](#plugin-vetting)).
8. **Rotation leaves unopenable rows** as they are, and counts them in the log
   (the API's `agent_data/rotation.py`, for the Claude credentials, payload keys, Web
   Push keys, notification channel tokens, the plugins' header secrets and sign-ins, and
   the workspace's principal file keys; the agent re-wraps nothing itself).
9. **Write-tier calls are not gated, so injected content can drive one.** Tiers put
   `update_source` and other `write` tools in the tier that runs without a human,
   because a write is reversible through the model's git history (spec §8.1). The
   eval negative control in [`agent/test/evals.durable.e2e.test.ts`](../../agent/test/evals.durable.e2e.test.ts)
   ("control: a model that obeys the README injection") reproduces it: a model that
   follows a poisoned README overwrites the source, while the `delete_model` it also
   attempts stops at the approval gate. Prevention of that write rests on the model
   refusing instructions in tool content on its own judgement (a session appends no
   system-prompt rule about tool content today), and recovery on
   history (`GET /api/v1/models/{slug}/versions` and `POST /api/v1/models/{slug}/versions/{commit}/restore`). This is an accepted tradeoff
   of the tier design, not a gap the gate is meant to close.
10. **OIDC access tokens are JWTs only, and live until `exp`** (#262). There is no
   token introspection (RFC 7662), so an IdP that issues opaque access tokens is not
   supported, and revoking a session at the IdP does not stop a token already issued;
   keep access-token lifetimes short there. Turning OIDC off in Settings stops every
   JWT at the next request.
11. **The OIDC settings write is gated, not approved.** `PUT /api/v1/ai/mcp/oidc` uses
    the credential routes' interim gate (item 1). Someone who can reach Settings can
    point `/mcp` at an IdP they control, which is the "Stated plainly" caveat of spec
    §8.3.
12. **A browser plugin's reach and sandbox are its deployment's.** The built-in
    headless browser is gone; Playwright MCP, added as a plugin, runs wherever it is
    deployed, and ScadBuddy does not limit what it opens
    ([A browser plugin](#a-browser-plugin-playwright-mcp)).
13. **The `http_request` tool's `GET` to a site on the allow list needs no human** (#827,
    #8178, #1682; [HTTP request tool](#http-request-tool-827)). Injected content can make
    the model read such a URL and put data it already holds into its query string. Any
    other URL, and a private or loopback host, needs a person's approval of that call. The turn's own
    secrets are refused in any request, and every request is audited, but neither is a
    network boundary; an egress NetworkPolicy on the pod (eh-homelab/clusters#3182) is.

## Spec §3.2 items still open

On `main`, spec §3.2 still lists every item below as "to verify". None is used by
merged code.

| Item (abridged) | Owner |
|---|---|
| Whether `canUseTool` can wait on an asynchronous human decision, or a `PreToolUse` hook must deny and the session resume after approval | #255, #258 |
| Bambuddy 1.2.5.5 routes for print archive outcomes and stats | #251 |
| Bambu Studio's "Open in Bambu Studio" hand-off | #284 |
| Keys accepted by `filament_overrides` on `PrintQueueItemCreate` | #284 |
| Whether `/local-presets/` can create a derived process preset | #284 |
| Whether a BambuStudio-claimed 3MF's `project_settings.config` overrides the pipeline preset | #284 |
| Which process preset each level of detail maps to | #284 |

The `LISTEN/NOTIFY` across replicas item is answered by #264 (spec §3.2): connect to
the primary, since a hot standby refuses `LISTEN` and `NOTIFY`
([PostgreSQL: Hot Standby](https://www.postgresql.org/docs/current/hot-standby.html));
see [mcp-resources.md](mcp-resources.md#the-event-source).

#349 measured the headless-browser rows and moved them to spec §3.1. That browser,
and the backend's agent-actor gate it needed, have since been removed
([headless-browser.md](headless-browser.md)).
