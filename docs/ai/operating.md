# Operating the agent sidecar

How to run and configure ScadBuddy's AI agent service (`agent/`) as it exists on
`main`. Every fact names the file and function it was read from. Spec references are
to [`docs/superpowers/specs/2026-09-27-ai-integration-design.md`](../superpowers/specs/2026-09-27-ai-integration-design.md).
The README's "The agent sidecar (AI, #261)" section in [`README.md`](../../README.md)
covers the same ground more briefly.

> **Status.** This repository has no cluster manifests; the ScadBuddy pod and its
> ingress live in eh-homelab/clusters. §1.1 is what that ingress must route for the
> assistant to appear. With the routes missing, the UI hides the assistant and says the
> agent is unreachable (`useAiAvailability()`,
> [`frontend/src/agent/chat/availability.ts`](../../frontend/src/agent/chat/availability.ts)).

## 1. Layout

- **A separate image.** The Dockerfile's `agent` stage (`--target agent`) builds
  `ghcr.io/eh-homelab/scadbuddy-agent`, published by the `agent` job in
  `.github/workflows/build-image.yml` (README, "The agent sidecar";
  [`Dockerfile`](../../Dockerfile)).
- **A second container in the ScadBuddy pod** (spec §4.1). The two containers share
  the pod network, so the agent reaches the backend on `http://127.0.0.1:8080`
  (spec §4.3; `DEFAULT_BACKEND_URL` in [`agent/src/config.ts`](../../agent/src/config.ts)).
- **Roles (#2726, plan Step 6.1).** The same image runs as one of three roles,
  `SCADBUDDY_AGENT_ROLE` (§2; what each starts is `roleParts` in
  [`agent/src/runtime/role.ts`](../../agent/src/runtime/role.ts)):
  - `all` (the default): everything, as every pod ran before the roles.
  - `api`: the HTTP server (the routes, the chat and bridge sockets, `/mcp`, the
    loopback `/internal/*` routes), its sweeps and start-time passes, and its own
    `agent-tools.<hostname>` queue (browser calls for its tabs, and the `BridgeCall`
    workflows of its own calls to a tab on another replica, #5862). It polls neither
    `agent-sessions` nor the shared `agent-tools`, nor a session host queue, so it runs
    no `AgentSession` turn (§1.2).
  - `worker`: the Temporal workers that run turns (`agent-tools`, `agent-sessions`,
    `agent-sessions.<hostname>`, `agent-tools.<hostname>`), and over HTTP only
    `/healthz` and `/readyz` on port 8081 (§5). A worker pod is not beside the backend,
    so its `SCADBUDDY_BACKEND_URL` must name the backend's cluster address. A worker runs
    none of the HTTP side's sweeps (the running-session and pending-input orphan sweeps,
    approval expiry, audit retention), so keep at least one `api` (or `all`) replica
    running whenever workers run.
- **Port 8081**, fixed. The comment on `PORT` in [`agent/src/main.ts`](../../agent/src/main.ts)
  calls it "part of the pod contract with the ingress (spec §4.2)". The Dockerfile
  `EXPOSE`s 8081.
- **Ingress routing (spec §4.2).** `/mcp`, `/api/v1/ai/*` and, for MCP OIDC (§6a),
  `/.well-known/oauth-protected-resource` go to the agent, and everything else, including `/api/v1/ws`, goes to the backend. `/api/v1/ai/*` is
  under the backend's `/api/v1/*`, so the agent's rules must take precedence
  (longest-prefix match or explicit priority). Details and a check are in §1.1.
- **Runtime user and filesystem.** The image runs as uid 10001 with
  `HOME=/var/lib/scadbuddy-agent` and `CLAUDE_CONFIG_DIR=/var/lib/scadbuddy-agent/claude`
  ([`Dockerfile`](../../Dockerfile), `agent` stage). It writes only under
  `/var/lib/scadbuddy-agent` (`DEFAULT_STATE_DIR`,
  [`agent/src/harness/options.ts`](../../agent/src/harness/options.ts)). Mount an
  `emptyDir` there and run the root filesystem read-only (spec §4.4). At start,
  `ensureStateDirs()` in
  [`agent/src/harness/stateDirs.ts`](../../agent/src/harness/stateDirs.ts) recreates
  `claude/`, `work/` and `plugins/` (the plugin package cache) and checks all three are
  writable. If it cannot, the process exits 1
  with a message naming the directory (`main.ts`).
- **Pinned Claude Code.** `agent/package.json` pins the Agent SDK exactly and its lockfile
  pins the Claude Code binary the SDK bundles, for each platform. The build runs
  `node dist/check-cli-version.js`, which fails when that binary is missing or its
  `--version` differs from the version the SDK declares
  ([`Dockerfile`](../../Dockerfile); [`agent/src/check-cli-version.ts`](../../agent/src/check-cli-version.ts)).
  The measurement behind this is in spec §3.1 ("Measured in PR #319").
- **Container healthcheck.** `HEALTHCHECK` fetches `http://127.0.0.1:8081/healthz`
  every 30 s with node's `fetch` ([`Dockerfile`](../../Dockerfile)).
- **Shutdown.** On `SIGTERM`/`SIGINT` the listener drains for up to 10 s, then the
  process exits. The exit code is non-zero if the drain timed out (`main.ts`;
  [`agent/src/shutdown.ts`](../../agent/src/shutdown.ts)).
  A worker's running turns get 5 minutes to finish (`TURN_DRAIN_MS`, inside the agent worker
  pod's 330 s `terminationGracePeriodSeconds`; #7874), and any still running is
  then cut and goes on on another replica (§1.2, "Restarts"). A parked call is released, not
  lost: its entry stays open, and the turn goes on once it is decided, wherever a worker
  runs then.
- **Activity heartbeats across a rollout.** Since #4200 every activity on the agent's
  Temporal worker beats every 10 s (`heartbeatingActivities` in
  [`agent/src/temporal/worker.ts`](../../agent/src/temporal/worker.ts)), and a flow's
  calls to the agent take a 30 s heartbeat timeout
  ([`backend/scadbuddy/workflows/flow_tools.py`](../../backend/scadbuddy/workflows/flow_tools.py)
  `_agent_heartbeat`). An agent replica from before #4200 sends no beats, and
  `agent-tools` was unversioned before #2726 Phase 11, so while one still polled (during
  a rolling update, or after rolling the agent back past #4200) any attempt could land on
  it; since Phase 11 only the current build takes them (README, "Versioning"). A `turn_tool_tier` whose last attempt missed its beats (the failure the call ends
  with, whatever the earlier attempts did) is asked once more with no heartbeat timeout
  (#4262), so it cannot fail the run's tier check for that; it only takes longer. A
  tier whose attempts are all lost (recorded as started but never delivered, or taken
  by a replica that died) now reaches the script, at the default 30 s heartbeat, after
  450 s, about 7.5 min (3 × 30 s of missed beats, then up to 3 × 120 s, the
  `_TOOL_TIMEOUT`, plus the retries' backoff), not 90 s; one whose last attempt ends on
  its 120 s start-to-close instead takes no fallback and fails there. A flow's tool
  calls have no such fallback: one slower than 30 s that lands on an old replica times
  out, a read up to three times and a write at once, except a `keyed` write (one whose
  commands carry an Idempotency-Key), which is asked once more under the same key
  (#6345, backend `workflows/flow_tools.py` FLOW_KEYED_RETRY_PATCH); the script sees
  the error (`flow_session_check` retries without limit).
- **Browser calls across a rollout of #4780.** Since #4780 a browser_* call for a tab on
  another replica is a `BridgeCall` workflow, whose one activity runs
  on the queue of the replica that holds the tab (`ai_tab_owners`;
  [browser-bridge.md](browser-bridge.md#replicas)). Until #5862 the workflow ran on the
  shared `agent-tools`; it now runs on the caller's own `agent-tools.<hostname>` (see the
  next item). The Postgres relay of #1916 ran
  beside it for one release, and #4868 removed it: every replica with the payload codec since then
  claims its tabs in `ai_tab_owners` (one without it claims none, #4949; since #5299 step 12
  the codec's data keys come from the API, so that is a replica the API releases no keys to), so a call finds the owner there or answers "not connected".
  A new replica's tab has no row until its host worker polls, so for those first seconds
  of its start a call from another replica answers "not connected" (an old replica could
  reach it through the Postgres relay before).
  `ai_bridge_messages` stayed for one release, because a replica of the build before #4868
  still wrote it for a tab it found no live owner for; #5109 drops it, once every replica
  runs #4868's build. `agent-tools` was unversioned
  then, so while an old replica still polled it, it could take a `BridgeCall` workflow task. It
  has no such workflow, so it fails the task, and Temporal gives the task again to a
  replica that may be another old one. The workflow's execution timeout leaves 15 s
  past the call's own time for that (`WORKFLOW_SLACK_MS`,
  [`agent/src/bridge/relay.ts`](../../agent/src/bridge/relay.ts)), about one failed task
  and its retry. A call whose workflow still times out is logged and answers
  `no_answer`; it never fails the tool, and it is never sent again, since
  the owner may already have run it. With two or more old replicas polling, the retries'
  backoff can use up those 15 s before a new replica takes the task, so a call that never
  ran can still answer `no_answer` during the rollout. And a bridge call's deleted key is
  gone everywhere only once every replica runs this build: an old replica's
  `PgPayloadKeys` caches any key it opens for 30 s, a `bridge-<uuid>` one included, and
  this build caches none. Once no replica
  runs a build before #4780, nothing takes those tasks but replicas that have the
  workflow. Since #5862 no new call starts a workflow on `agent-tools`, so none of this
  applies to a call made by a replica of that build.
- **Browser calls across a rollout of #5862.** A replica of #5862's build starts each
  `BridgeCall` on its own host queue, `agent-tools.<hostname>`, which only its own host worker
  polls (with `dist/temporal/bridge-bundle.js`), unversioned. In prod the shared, versioned
  `agent-tools` once took 3.4 s to hand a `BridgeCall`'s first workflow task to a poller,
  and the status probe (then 6 s, now 10 s) ran out before the activity started (#5862). On
  the host queue the workflow tasks run at once on the caller, and the activity at once on the
  owner: a status check between two healthy replicas answers in well under a second on a dev
  server (`agent/test/bridgeRelay.temporal.test.ts`). In prod each hop is slower while
  Temporal's matching is CPU-throttled (eh-homelab/clusters#3418): status reads took 2.3–4.0 s
  on 2026-11-10. The workflow's 15 s of slack
  (`WORKFLOW_SLACK_MS`, [`agent/src/bridge/relay.ts`](../../agent/src/bridge/relay.ts)) now
  covers those tasks on a loaded caller and its host worker's reconnect, no longer a failed
  task on an old replica. While a replica of the build before #5862 still runs, its calls
  still start on `agent-tools`, so the shared bundle (`agent/src/temporal/workflows.ts`)
  keeps `BridgeCall` for them. The
  activity, `bridge.tab`, is unchanged, so a call reaches a tab on a replica of either
  build.

### 1.1 Routing the UI's origin to the agent

Spec §4.2 decides this: **the ingress** splits one origin between the two containers,
and neither container proxies for the other. That is what makes the assistant work
inside Bambuddy's iframe. The SPA, the backend API, the agent's routes and the
assistant's WebSocket (`/api/v1/ai/chat`) are then all on ScadBuddy's one public
origin:

- Bambuddy frames ScadBuddy with `allow-same-origin` in its sandbox (CLAUDE.md,
  "Bambuddy iframe facts"), so the page keeps that origin.
- The browser sends it as `Origin` on every write and on the WebSocket handshake.
- That value is the one the agent's allowlist accepts (`SCADBUDDY_PUBLIC_URL`, §6).

A second origin for the agent would need CORS and a second allowlisted origin. A
backend passthrough is the other alternative, and the spec rejects it because a
uvicorn hop risks buffering the SSE and WebSocket streams.

What the ingress must do:

| Path | Service | Notes |
|---|---|---|
| `/api/v1/ai` (prefix) | agent `:8081` | REST, SSE (`/api/v1/ai/sessions/{id}/events`) and the WebSockets `/api/v1/ai/chat` and `/api/v1/ai/bridge` (the tab's socket for the `browser_*` tools, #254, [browser-bridge.md](browser-bridge.md#the-tabs-socket)) |
| `/mcp` (prefix) | agent `:8081` | MCP Streamable HTTP (SSE) |
| `/.well-known/oauth-protected-resource` (prefix) | agent `:8081` | The protected-resource metadata MCP clients read when `/mcp` is in `oidc` mode (§6a; `RESOURCE_METADATA_PATH`, [`agent/src/auth/oidc.ts`](../../agent/src/auth/oidc.ts)). Unrouted, it falls through to the backend, whose SPA fallback answers `200` with `index.html` |
| `/` (prefix) | backend `:8080` | everything else, including the backend's WebSocket `/api/v1/ws` |

- **Precedence.** With a Kubernetes `Ingress`, the longest matching path wins,
  whatever order the rules are listed in, and on a tie `Exact` beats `Prefix`
  ([Ingress, "Multiple matches"](https://kubernetes.io/docs/concepts/services-networking/ingress/#multiple-matches)).
  Other routers (Traefik `IngressRoute`, Gateway API) have their own ordering; check
  it with the requests below instead of assuming.
- **WebSockets and SSE.** For ingress-nginx, "Support for websockets is provided by
  NGINX out of the box. No special configuration required." Its default
  `proxy-read-timeout` is 60 s
  ([ingress-nginx, WebSockets](https://kubernetes.github.io/ingress-nginx/user-guide/miscellaneous/#websockets)).
  The agent pings each chat and bridge socket every 25 s (`HEARTBEAT_MS`, `startHeartbeat`,
  [`agent/src/routes/chat.ts`](../../agent/src/routes/chat.ts)), and the session event
  stream sends a comment every 20 s with `X-Accel-Buffering: no` (`SSE_KEEPALIVE_MS`,
  [`agent/src/routes/sessions.ts`](../../agent/src/routes/sessions.ts)). Both
  therefore stay open under that default. The rule: both intervals must stay under
  the ingress's read and send timeouts. Lowering a timeout below 25 s, or raising
  either constant above it, closes idle assistant sockets and streams.
- **Request bodies.** An image upload (`POST /api/v1/ai/attachments`, #1941) is a
  multipart body of up to about 3.8 MiB (`ATTACHMENT_BODY_MAX`,
  [`agent/src/routes/attachments.ts`](../../agent/src/routes/attachments.ts)): one
  image's bytes and its preview's (#2479). ingress-nginx refuses bodies over its default
  `proxy-body-size` of 1m with 413, so the agent's paths need at least
  `nginx.ingress.kubernetes.io/proxy-body-size: 8m`
  ([ingress-nginx, custom max body size](https://kubernetes.github.io/ingress-nginx/user-guide/nginx-configuration/annotations/#custom-max-body-size)).
- **Forwarded headers.** The ingress must append `X-Forwarded-Proto` and
  `X-Forwarded-Host`, and its pod range goes in `SCADBUDDY_AGENT_TRUSTED_PROXIES`
  (§6). Otherwise every chat and session write is refused with 403.

An `Ingress` for ingress-nginx, as an example. It is not the clusters manifest, whose
names and TLS settings are its own:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: scadbuddy
  namespace: scadbuddy
spec:
  ingressClassName: nginx
  tls:
    - hosts: [scadbuddy.example]
      secretName: scadbuddy-tls
  rules:
    - host: scadbuddy.example
      http:
        paths:
          - path: /api/v1/ai
            pathType: Prefix
            backend: { service: { name: scadbuddy, port: { name: agent } } }     # 8081
          - path: /mcp
            pathType: Prefix
            backend: { service: { name: scadbuddy, port: { name: agent } } }     # 8081
          - path: /.well-known/oauth-protected-resource
            pathType: Prefix
            backend: { service: { name: scadbuddy, port: { name: agent } } }     # 8081
          - path: /
            pathType: Prefix
            backend: { service: { name: scadbuddy, port: { name: http } } }      # 8080
```

**Checking it.** Every agent response carries `X-ScadBuddy-Service: agent`
(`createApp()`, [`agent/src/app.ts`](../../agent/src/app.ts)); the backend's
responses do not. One request per agent path, through the public URL:

```bash
base=https://scadbuddy.example
curl -sSI "$base/api/v1/ai/status" | grep -i '^x-scadbuddy-service: agent'   # agent
curl -sS  "$base/api/v1/ai/status"                                           # {"available":…,"state":…,"ai":…}
curl -sSI -X POST "$base/mcp" | grep -i '^x-scadbuddy-service: agent'        # agent (401/403/503 is fine)
curl -sSI "$base/.well-known/oauth-protected-resource/mcp" | grep -i '^x-scadbuddy-service: agent'  # agent (404 while OIDC is off is fine)
curl -sSI "$base/api/v1/settings" | grep -ci '^x-scadbuddy-service'          # 0: the backend
```

The same checks as a Playwright spec are `frontend/e2e/real-agent.spec.ts`, added in
#533, run with `E2E_BASE_URL` pointing at the deployment and
`E2E_AGENT=1`. With the frontend's dev or
preview server, `frontend/vite.config.ts` routes the same way on one local origin
(`SCADBUDDY_BACKEND_URL` and `SCADBUDDY_AGENT_URL` override the two targets).

### 1.2 Where a session's turns run

There is one session runtime (epic #2726; spec
[2026-10-13](../superpowers/specs/2026-10-13-unified-agent-runtime-design.md) §5 and §14,
plan [2026-10-13](../superpowers/plans/2026-10-13-unified-agent-runtime.md)). As merged on
main on 2026-11-01:

- **Every session is an `AgentSession` workflow**, `session-<id>` on the `agent-sessions`
  queue ([`agent/src/temporal/session/workflow.ts`](../../agent/src/temporal/session/workflow.ts)).
  There is no session mode: plan Phase 10 dropped the `ai_sessions.mode` column and the
  `session_mode` setting (migrations `20261101T2300Z_drop_session_mode.sql` and
  `20261101T2000Z_drop_durable_settings.sql`), the panel has no mode picker, and
  nothing answers a mode. `POST /api/v1/ai/sessions` and the chat socket drop a `mode` key that an
  earlier client still sends, as they drop any key they do not name (#7323). The Python `DurableSession` retired in
  Phase 8, and its open sessions moved to `AgentSession` in Phase 7 (the prod backfill of plan Step 7.2 moved 62 of 62 and left
  none open, as #2726's checklist records). `agent-durable` runs no turn and stays at zero
  replicas.
- **Workers.** Turns run on the `scadbuddy-agent-worker` Deployment (role `worker`, §1),
  never in the API pod's `agent` container (role `api`). A send goes to the session's
  workflow through Temporal, so any `api` replica may take it.
- **Placement.** Each turn is the workflow's `session_turn` activity. `acquire_worker`, on
  the shared `agent-tools`, reserves a place in the answering replica's warm cache and
  returns that replica's own queue, `agent-sessions.<hostname>`, where the turn then runs
  ([`affinity.ts`](../../agent/src/temporal/session/affinity.ts), spec §5.2). A replica
  whose every warm process runs a turn refuses with `NoCapacity`, so another may answer.
- **Warm processes.** Each replica keeps up to `warm_max_per_replica` Claude Code processes
  alive between turns, each closed after `warm_idle_seconds` idle
  ([`agent/src/sessions/warm.ts`](../../agent/src/sessions/warm.ts) `WarmSessions`, spec
  §5.3). A turn reuses its session's process (`hit`), starts one (`miss`), or replaces one
  whose assembly, transcript tail or budget changed (`recycle`). Settings › Assistant ›
  Sessions & limits (Runtime) sets these four values (`GET`/`PUT /api/v1/ai/settings/session-runtime`,
  [`agent/src/routes/sessionRuntime.ts`](../../agent/src/routes/sessionRuntime.ts)): Park
  hold (`park_hold_seconds`, default 300, 30 to 3600), Warm processes per replica (default
  8, 0 to 32; 0 makes every turn cold), Warm process idle time (default 600 s) and Longest
  turn (`turn_max_seconds`, default 7200 s). A turn past its longest time ends there; it is
  not placed again, since that could triple its spend.
- **What a turn's Claude Code is given.** The same section and route set three more values,
  read as each turn is assembled
  ([`agent/src/sessions/turnSettings.ts`](../../agent/src/sessions/turnSettings.ts)). Each is
  part of the warm process's fingerprint, so a change recycles a session's process at its
  next turn, and a write tells every replica to evict:
  - `tool_search` (`off`, `auto`, `always`; default `auto`, #5221): `ENABLE_TOOL_SEARCH`
    (`false`, `auto`, `true`) and Claude Code's `ToolSearch` built-in, at `read`
    ([`agent/src/harness/toolSearch.ts`](../../agent/src/harness/toolSearch.ts)). With it on,
    a turn gets a few tools in full (`UPFRONT_TOOLS`, the question tools and Claude Code's
    core built-ins) and the rest by name, and loads one with ToolSearch. `auto` defers once
    the deferrable definitions reach 10% of the context, which ScadBuddy's own registry
    passes alone ([tool search](https://code.claude.com/docs/en/agent-sdk/tool-search.md)).
    Measured on Claude Code 2.1.310 against the fake endpoint, the first request of a turn
    with the whole registry went from 334,793 bytes (283 tool definitions) to 47,990. A remote
    plugin's tools are deferred too: the forwarder marks each `_meta['anthropic/alwaysLoad']:
    false`, while the server keeps `alwaysLoad: true` so the first turn waits for it.
  - Each ScadBuddy tool's loading (#838) is set in Settings › Tools & plugins beside its
    access, not in this section: **Sent every turn** (`base`, `alwaysLoad`) or **Found by
    search** (`searchable`). `UPFRONT_TOOLS` are `base` by default, every other tool
    `searchable`; a searchable tool is still callable by name. Off is the tool's access. The
    loadings are the `ai_settings` key `tool_loading` (only those that differ from the
    default), written through `PUT`/`DELETE /api/v1/ai/capabilities/:source/items/:item/loading`
    as audited settings writes; like the keys above, each turn reads them and a write evicts.
    Only the in-process server's tools (`builtin:scadbuddy`, `builtin:browser`) take one so
    far: plugin tools are #5239, tool belts #5240.
  - `system_prompt_base` (`claude_code` or `minimal`; default `claude_code`, #5222): Claude
    Code's preset (29,033 bytes of `system` on 2.1.310), or the SDK's one-line default with
    ScadBuddy's text after it (2,400 bytes).
  - `system_prompt_append` (up to 20,000 characters, default empty): the user's own text. It
    goes after ScadBuddy's fixed part, which always goes in: the untrusted-data notice
    ([`agent/src/safety/untrusted.ts`](../../agent/src/safety/untrusted.ts)) and the browser
    tools guide. `GET` returns that part as `system_prompt_fixed`, and the section shows it.
    Every session turn also gets a note on the session's own built-ins it serves (`WebFetch`,
    `WebSearch` and, where the session keeps background tasks, the background ones; #5870), after the fixed part; it is
    per turn, so not in `system_prompt_fixed`. The preset is sent with `excludeDynamicSections`, the minimal base
    before `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`, both with `snapshot: false`, so the prompt is
    static and its cache is shared across sessions
    ([modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts.md)).
    On the default base the text is what it was before, but the working directory now
    reaches the model in the first user message rather than in the system prompt.
- **Tool calls.** Each tool call of a turn is a `ToolCall` workflow of its own,
  `session-<id>-call-<tool_use_id>`, whose one activity runs the tool on whichever worker
  takes it ([`agent/src/temporal/toolCall.ts`](../../agent/src/temporal/toolCall.ts),
  [`agent/src/tools/activityProjection.ts`](../../agent/src/tools/activityProjection.ts),
  plan Steps 9.2 and 9.3): ScadBuddy's tools as `tool:<name>`, a turn's remote plugins,
  package http servers and `http_request` as `turn:<server>__<tool>`. A call whose server
  keeps state on the pod (`http_request`, the browser) runs on the replica's own
  `agent-tools.<hostname>`. A pod that dies while its turn waits loses the turn, not the
  call. The `tools_as_activities` setting that switched this on is gone (Step 9.9; it was on
  in prod from 2026-11-01): without Temporal, as in a dev run, the calls run in the turn's
  process.
- **Parks.** An outward call, a question or an attention request parks on the workflow's
  gate (§7, `ai_pending_input`). The turn holds its process for `park_hold_seconds`. Past
  that, or at a shutdown, it is released: the process is closed and the activity returns
  `released`, while the entries stay open. Once each is decided, the turn is placed again
  with a `parked` continuation: each approved call runs once, through the tool layer, keyed
  by its request id, and the model is told in one message how each went (spec §5.4,
  [`agent/src/sessions/turnHost.ts`](../../agent/src/sessions/turnHost.ts)).
- **Restarts.** A turn whose pod or process is lost (a deploy, a crash, a stalled
  heartbeat) is placed again with a `restarted` continuation, on another replica when one
  is live. Once its message is in the transcript it resumes with "The agent service
  restarted during this turn…" (`RESTARTED_PROMPT`), naming the calls that had finished
  as ToolCalls, so the model need not repeat them (spec §5.5). Before that, each call the
  lost placement left with no result gets one in the transcript (#7874,
  [`agent/src/sessions/restartedCalls.ts`](../../agent/src/sessions/restartedCalls.ts)): a
  ToolCall's own result (the restarted placement waits up to 10 minutes for one that still
  runs), else a result that says the service restarted while the call ran. A shutdown's cut
  drops what Claude Code writes after its interrupt, "The user doesn't want to proceed with
  this tool use…", so no call reads as refused by the user, and its ToolCalls are not cancelled.
- **Working directory.** A turn's Claude Code runs in the session's directory on its
  worker, `<SCADBUDDY_SESSION_DIR>/<id>/`, a copy of the workspace that each placement
  fills (§13).
- **Spend.** The credential never reaches Claude Code: each run leases a token on the
  loopback credential gateway, which adds the credential and meters what each request
  costs ([`agent/src/gateway/server.ts`](../../agent/src/gateway/server.ts), plan Step 9.4).
- **Dashboard.** The "Session runtime" row of `deploy/grafana/scadbuddy-agent.json` charts
  the warm hit ratio, spawn p50 and p95 by `warm.outcome`, releases per hour
  (`agent.turn.release`), continued turns by kind (`agent.turn`'s
  `scadbuddy.continuation`) and tool activities by queue (`scadbuddy.task_queue`), from
  TraceQL metrics.

Since #5173 (Phase 11) `agent-tools` is versioned with `agent-sessions` (deployment
`scadbuddy-agent`), and the host queues stay unversioned. #5174 (Phase 10, part 1) removed
the last readers of `ai_sessions.mode`, `turn_id`, `lease_until` and `durable_offset`; once
its drop PR merges, those columns are gone. Neither changes the behaviour above.

## 2. Environment variables

`ENV_VARS` in [`agent/src/config.ts`](../../agent/src/config.ts) lists the only
variables the service reads, and `agent/test/config.test.ts` asserts that nothing else
is read. Spec §9 explains the rule. There is one AI *configuration* variable,
`SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER` (the owner, 2026-12-22), the default of the
`mcp_max_sessions_per_caller` setting (§4.1). Every other credential and AI setting is the
API's, which the agent reaches through its CRUD routes (#5299). The rest below are
infrastructure, and Settings cannot hold them. `loadConfig()` treats an empty or whitespace-only value
as unset (`present()`).

| Variable | Default | Read by | Meaning |
|---|---|---|---|
| `SCADBUDDY_SERVICE_TOKEN_FILE` or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE` | unset → `ConfigError` at start | `loadConfig()`, `ExchangeCredential` in [`agent/src/api/serviceCredential.ts`](../../agent/src/api/serviceCredential.ts) | The proof the agent exchanges at the API's `POST /api/v1/auth/service-token` for its 15-minute `agent` credential (README, "Authentication on the deployment"): a projected ServiceAccount token on Kubernetes, or a bootstrap secret elsewhere. One is required (#5299 step 12), and both is a `ConfigError`. All the agent's data goes through the API's CRUD routes with that credential. |
| `SCADBUDDY_BACKEND_URL` | `http://127.0.0.1:8080` | `loadConfig()` | Where the backend listens. Must be `http(s)`. Trailing slashes are stripped. `/healthz` probes `GET {url}/healthz` with a 2 s timeout (`backendReachable()`, [`agent/src/api/backend.ts`](../../agent/src/api/backend.ts)). |
| `SCADBUDDY_PUBLIC_URL` | unset → loopback only | `originPolicy()` in [`agent/src/http/origins.ts`](../../agent/src/http/origins.ts) | The UI's public URL. This is the same variable the backend reads (`public_url` in `backend/scadbuddy/core/settings.py`). Its origin is the only non-loopback origin allowed to write. Must be `http(s)`. See §6. |
| `SCADBUDDY_AGENT_TRUSTED_PROXIES` | unset → no proxy trusted | `parseCidrList()` in `origins.ts` | A comma-separated list of CIDRs or bare addresses whose `X-Forwarded-Proto`/`X-Forwarded-Host` are believed. A malformed entry is a `ConfigError` at start. See §6. |
| `SCADBUDDY_AGENT_ROLE` | `all` | `loadConfig()` | `all`, `api` or `worker` (§1, "Roles"). Any other value stops the process with exit code 1, naming the value. |
| `SCADBUDDY_SESSION_DIR` | unset → `work/sessions` under the state directory | `loadConfig()`, `sessionsRoot()` in [`agent/src/harness/stateDirs.ts`](../../agent/src/harness/stateDirs.ts) | Where each session's working directory, `<dir>/<session id>/`, is: the `cwd` of its Claude Code process, a working copy of its workspace (§13). Set it on the workers to a capped emptyDir of the pod's own, never the NAS share (the copies are plaintext, and the share's backup cannot leave a subPath out); every placement refills it from the workspace, so a turn placed on another pod still finds the files the last one wrote back. Must be an absolute path. The process checks at start that it can write there. |
| `SCADBUDDY_SANDBOX_NAMESPACE`, `SCADBUDDY_SANDBOX_IMAGE`, `SCADBUDDY_SANDBOX_EGRESS_PROXY`, `SCADBUDDY_SANDBOX_KUBE_TOKEN_FILE`, `SCADBUDDY_SANDBOX_KUBE_CA_FILE` | unset → no sandbox: Bash and PowerShell stay `off` | `loadConfig()`; [`agent/src/sandbox/pods.ts`](../../agent/src/sandbox/pods.ts) | The sessions' sandbox pods (#5864, [security.md](security.md), "Bash and PowerShell in a sandbox pod"). All five or none, else a `ConfigError`. The namespace the worker creates one pod per session in; the `sandbox` image (pinned by digest) those pods run; the egress proxy as `http://<host>:<port>`, which the worker resolves and gives each pod as an address (the pods have no DNS); and an apiserver token and the cluster CA, absolute paths re-read on each call. Read only where turns run (`worker`, `all`). The Kubernetes API is `KUBERNETES_SERVICE_HOST`/`_PORT`, which the kubelet sets. |
| `SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER` | unset → `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER` | `loadConfig()`; [`agent/src/mcp/sessionLimit.ts`](../../agent/src/mcp/sessionLimit.ts) `mcpSessionsPerCaller` | How many open `/mcp` sessions one caller may hold while the `mcp_max_sessions_per_caller` setting is unset (§4.1). An integer from 1 to `MAX_MCP_SESSIONS`; any other value is a `ConfigError` at start. A stored setting wins over it. |

`main.ts` logs one line at start naming the backend URL and where credential writes are
accepted from.

`SCADBUDDY_DATABASE_URL`, `SCADBUDDY_SECRET_KEY_FILE` and
`SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` are no longer read (#5299 step 12): the agent has no SQL
client and no KEK. When any of them is set, the agent starts and logs one warning,
`agent: ignores <names>: the agent has no database and no key-encryption key (#5299 step 12)`
(`IGNORED_VARS` in `config.ts`). Remove them from the agent's containers.

Variables set in the image, not read by `config.ts`: `HOME`, `CLAUDE_CONFIG_DIR` and
`NODE_ENV` ([`Dockerfile`](../../Dockerfile)). The Claude Code
subprocess never inherits the service's environment. `buildQueryOptions()` in
[`agent/src/harness/options.ts`](../../agent/src/harness/options.ts) passes an explicit
`env` holding only `CLAUDE_CONFIG_DIR`, `HOME` and `PATH`. The pinned SDK's `sdk.d.ts`
says `env` "REPLACES the subprocess environment entirely" (quoted in that file).

Tracing (#988) is configured by the standard OpenTelemetry variables only, read by
[`agent/src/telemetry/setup.ts`](../../agent/src/telemetry/setup.ts) when the process
starts under `node --import ./dist/telemetry.js` (the image's `CMD`):
`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (the latter used
verbatim, the former with `/v1/traces` appended; `OTEL_EXPORTER_OTLP_HEADERS` and
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` add collector headers; neither endpoint set, or
`OTEL_TRACES_EXPORTER=none`: spans are created, so context propagates, and dropped;
`OTEL_TRACES_EXPORTER` unset, empty or a list containing `otlp`, any case, exports as
configured, and any other value, `console` say, is off with one warning naming it), `OTEL_SDK_DISABLED=true` (the kill switch: no spans at all),
`OTEL_TRACES_SAMPLER` (replaces the default, which drops parentless client spans) and
`OTEL_RESOURCE_ATTRIBUTES`. `SCADBUDDY_VERSION` and `SCADBUDDY_REVISION` are stamped
into the image by `build-image.yml` and become `service.version` and
`scadbuddy.revision`. None of these reach the Claude Code subprocess, whose `env` is
explicit (above). Only the backend client sends `traceparent`; plugins, `http_request`
and Anthropic never get one. Design:
`docs/superpowers/specs/2026-10-01-distributed-tracing-design.md` §5.4.

Metrics (#9464) read the Go services' variables (`tools/go/telemetry/setup.go`
`Endpoint`), in [`agent/src/telemetry/signals.ts`](../../agent/src/telemetry/signals.ts):
`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` (used as is) or `OTEL_EXPORTER_OTLP_ENDPOINT` with
`/v1/metrics` appended turns them on; `OTEL_METRICS_EXPORTER=none`, a value without `otlp`
(with one warning), an endpoint that is not a URL (with one warning) or
`OTEL_SDK_DISABLED=true` turns them off. They are OTLP/HTTP protobuf,
always cumulative (Prometheus's OTLP receiver refuses delta), every
`OTEL_METRIC_EXPORT_INTERVAL` milliseconds (default 60000). With
`SCADBUDDY_TEMPORAL_ADDRESS` set, `main.ts` installs the Temporal runtime with the same URL
and the same `OTEL_EXPORTER_OTLP_METRICS_HEADERS` or `OTEL_EXPORTER_OTLP_HEADERS`
(`temporalRuntimeOptions`, `metricsHeaders`: Temporal's Core reads neither), so the SDK's own `temporal_*` metrics are exported too, with
durations in seconds and `service.name` `scadbuddy-agent` and `service.instance.id` the host
name on their resource.

## 3. The key-encryption key

The Claude credential is stored with envelope encryption (spec §9; see
[security.md](security.md#envelope-encryption-and-aad-binding)). The KEK is a file on the
**API container only**: the agent reads no KEK (#5299 step 12). The API seals and opens
every agent secret (the Claude credentials, the payload keys, the Web Push and channel keys,
the plugins' header secrets and sign-ins, the workspace file keys and the transcripts) and
answers each plaintext, or a key derived from the KEK (the approvals' input-hash key, the
one-off fetch grants), to the `agent` credential from a route for that purpose
([`backend/scadbuddy/api/crud_agent_secrets.py`](../../backend/scadbuddy/api/crud_agent_secrets.py),
#5299 step 4, #5342; area `keys`, [`agent/src/api/agentKeys.ts`](../../agent/src/api/agentKeys.ts)).

### 3.1 Generating it

The format is the API's (README, "Encrypted API keys") and the same as the header comment of
[`agent/src/secrets.ts`](../../agent/src/secrets.ts): exactly 32 random bytes,
base64-encoded with standard padding (44 characters). Surrounding whitespace, including a
trailing newline, is ignored. Hex, passphrases and other lengths are refused.

```bash
openssl rand -base64 32 > scadbuddy-secret.key
kubectl -n scadbuddy create secret generic scadbuddy-kek \
  --from-file=secret.key=scadbuddy-secret.key
# API container: volumeMount at /etc/scadbuddy/kek, readOnly;
# env SCADBUDDY_SECRET_KEY_FILE=/etc/scadbuddy/kek/secret.key
```

### 3.2 What happens without it

- With no KEK on the API, saving a credential fails with `503`, "no key-encryption key on
  the API" (`credentials.ts` in [`agent/src/credentials.ts`](../../agent/src/credentials.ts)
  asks `GET …/crud/agent/credentials/key`), and `/healthz` reports
  `"ai": "disabled (no key-encryption key: …)"` (`aiStatus()` in
  [`agent/src/aiStatus.ts`](../../agent/src/aiStatus.ts)).
- The API then never releases the approvals' input-hash key (`GET …/agent/keys/input-hash`
  answers `503 kek-missing`), so the agent is never ready: `/mcp` answers `503`, calls that
  hash nothing included, and no agent Temporal worker polls, so no turn runs. That is
  deliberate: every tool call's audit row carries a hash of its input made with that key, and
  a call that cannot be audited does not run (#5299 step 12). The data routes still answer,
  so Settings › Assistant › Status & model lists the credentials and says why saving is not possible
  (`cannot_save_reason`). Give the API its KEK.
- **Keep a copy.** Each stored row records the KEK's id (the first 16 hex characters of
  SHA-256 over the key). A credential sealed under a lost key cannot be opened. `/healthz`
  then reports "stored credential was sealed with a different key-encryption key", and the
  credential must be entered again.

### 3.3 Rotating it

Spec §9: "Rotating it re-wraps the data keys only." The API does all of it
([`backend/scadbuddy/agent_data/rotation.py`](../../backend/scadbuddy/agent_data/rotation.py),
called by `main._rotate_agent_secrets`); the agent re-wraps nothing. It does keep the
approvals' input-hash key, which the API derives from its current KEK, for its process's life
(`agent/src/api/agentKeys.ts` `InputHashKey`), so restart every agent process after step 2.

1. Generate a new key file (§3.1).
2. Mount the **new** key as `SCADBUDDY_SECRET_KEY_FILE` and the **old** one as
   `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` on the **API container**, then restart it. Then
   restart the agent workers (`kubectl -n bambuddy rollout restart
   deploy/scadbuddy-agent-worker`); the sidecar restarts with the API's pod. Until every
   agent process has restarted, replicas hash with different keys, and an `/mcp` action
   prepared on one is refused at `confirm_action` on another. An action prepared before the
   rotation is refused the same way and must be asked for again.
3. After its migrations the API re-wraps, for each row whose `kek_id` is the old key's,
   only the data key: `ai_credentials`, `ai_payload_keys`, `ai_push_vapid`,
   `ai_push_subscriptions`, `ai_notify_channels`, `ai_plugins`, `ai_plugin_oauth` (the
   sign-ins under way in `ai_plugin_oauth_flows` that the old key sealed are deleted) and
   `ai_session_files`. The log line reads `secret key rotation: re-wrapped the agent's
   credentials` (or `payload_keys`, `notify`, `plugins` or `session_files`), with the counts.
   The sealed secret and `updated_at` are not touched. Each `UPDATE` is conditional on
   `kek_id`, so two pods rotating at once do not overwrite each other.
4. A row the old key cannot open (altered, or in the v1 format) is left as it is and
   counted as `failed` in the same log line.
5. Remove the previous-key mount and restart again.

If the previous file cannot be loaded, the API's log says so and nothing is re-wrapped.

## 4. Setting up the Claude credential

There can be several credentials, one row each in `ai_credentials`, in priority order
(#1093). Each credential the assistant runs is of one of three kinds
(`AGENT_CREDENTIAL_KINDS`, [`agent/src/credentials.ts`](../../agent/src/credentials.ts); spec D2):

- `anthropic_api_key`: a Console key (`sk-ant-api03-…`), passed to Claude Code as
  `ANTHROPIC_API_KEY`.
- `claude_oauth_token`: the token `claude setup-token` prints (`sk-ant-oat01-…`),
  passed as `CLAUDE_CODE_OAUTH_TOKEN`. Saved as an API key instead, it goes in
  `x-api-key` and Anthropic answers 401. Spec D2 records this kind as a reversal;
  read Anthropic's terms for subscription credentials before using it.
- `gateway`: a `base_url` plus a token, passed as `ANTHROPIC_BASE_URL` and
  `ANTHROPIC_AUTH_TOKEN`.

The pool also holds the fleet's rows (#7983): kind `claude_login` (a whole Claude Code
`claudeAiOauth` login, which only the fleet's login rotator uses) and any row whose `scope`
is `fleet`. The assistant never uses or tests those rows; Settings lists them with their
scope. A row's `scope` is `agent` by default; a `claude_login` is always `fleet`. The API's
reveal answers the assistant only the rows whose scope is `agent` or `both`. The API also
refuses the assistant's caller (409) every change to a `claude_login` or a `fleet` row: a
save that creates or changes one or makes a row `fleet`, and a delete, rename, reset or
health event on one. A reorder names the assistant's rows only, and the fleet's rows keep
their priorities. The fleet's login rotator also reads a row whose scope is `both` (#8587), so
the API refuses the assistant's caller (409) a create or save that names a scope other than
`agent`, any save over a `both` row (a new secret, kind, base URL or scope), and a delete or a
`disabled` event on a `both` row. The assistant still uses a `both` row: it opens, renames,
resets and reorders it, and records its use, a rate limit (`cooling_down`, which on a `both`
row ends within an hour) and a transient error on it. So the assistant cannot plant a credential that a fleet machine installs (a
`claude_login`, a `fleet` row or a `both` row), nor replace, delete or disable one; only a
caller other than the assistant's makes a row `both` or changes one. Settings shows the fleet's rows read-only ("Managed
by the fleet"); the fleet manages them (#7984).

The mapping is in `credentialEnv()` in [`agent/src/harness/run.ts`](../../agent/src/harness/run.ts).
Its sources are the [LLM gateway docs](https://code.claude.com/docs/en/llm-gateway-connect)
("`ANTHROPIC_AUTH_TOKEN` in `Authorization: Bearer`, `ANTHROPIC_API_KEY` in
`x-api-key`"), quoted in that file. `CLAUDE_CODE_OAUTH_TOKEN` is the variable Claude
Code reads a `claude setup-token` token from. Anthropic does not allow claude.ai login
in third-party products ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview),
quoted in spec §3.1). `claude_oauth_token` is for a deployment owner using their own
token on their own deployment (spec D2).

Each query uses the first credential that is usable now, and falls back to the next
when a call fails for a reason that is the credential's (`runWithFallback()` in
[`agent/src/harness/fallback.ts`](../../agent/src/harness/fallback.ts); the classifier
is `classifyFailure()` in
[`agent/src/harness/credentialErrors.ts`](../../agent/src/harness/credentialErrors.ts)):

| Failure | Examples | What happens |
|---|---|---|
| Permanent | 401, 403, 402, a billing or credit message | First confirmed: the agent asks the endpoint once more with that credential (`probeCredential()`, a one-token request on `claude-haiku-4-5`, not the turn's model, so a refusal of that model or of a feature the turn used does not confirm itself). Refused again with a 401, a 402, or a 400/403 that names the key, the organisation or billing (`refusesTheKey()`), the credential becomes `disabled`, with the reason in `last_error`, and is not tried again until someone resets it or saves a new secret for it. Answered, the refusal was about the request (a gateway or WAF refusing one body, say), so the turn ends there with no fallback and nothing recorded. With no clear answer it falls back for this call without being marked. |
| Rate limited | 429 | The credential is `cooling_down` until the time the endpoint names, then usable again on its own. It is recorded at once with the default 60 s and the turn moves on; Claude Code does not pass the response headers on, so the agent asks the endpoint once more with that credential in the background (`probeCredential()`, a one-token request; a refused one is not billed) and replaces that time with what its 429 names (`retry-after`, then the `anthropic-ratelimit-*-reset` headers). A probe that is answered makes it usable again in 1 s; one refused the same way as above (`refusesTheKey()`) disables it instead. Every probe stops with the turn: when the user stops it, the agent does not wait for a probe still running, and records nothing from it. |
| Transient | 5xx, 529, network errors | Claude Code retries on the same credential, at most twice when there is another to fall back to (`CLAUDE_CODE_MAX_RETRIES`), then the turn moves on for this call only. The credential is not marked. |
| Not the credential's | 400 (other than billing), a turn or budget limit | No fallback: the next credential would fail the same way. Through a gateway, Claude Code 2.1.352 first sends a refused 400 or 422 twice more on the same credential: once as it was, then with its optional API features off (the `thinking-token-count`, `thinking-display-updates` and `context-management` betas, and the `thinking.display` and `context_management` fields) for the rest of the process, so a gateway that refuses only those still answers the turn, at the cost of two refused requests ([changelog, 2.1.347](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md); `credentialErrors.ts`). |

No further attempt starts once the turn's `maxTurns` or budget is used up. A turn that
fails mid-way (after tool calls ran) resumes the session on the next credential with a
short "continue" prompt, so no tool runs twice and the prompt is not sent twice. Each
credential is tried at most once per turn. Every disable, cooldown,
recovery and fallback is an audit row of kind `credential` (`CredentialPool`), named
like `credential 2 (API key …abcd)`, never with the secret or the credential's name.
What the person sees names a credential by its name too (#3710,
`credentialDisplayLabel()`), as `credential 2 "Work" (API key …abcd)`. The panel shows
each fallback as a `credential.fallback` event: which credential failed, how, and which
one the turn continues on. A turn's `error` event that names a credential also carries
`shown`, the same text with the name, which the panel shows in place of `message`.
`message`, which logs, a flow's failure and the turn's outcome read, keeps the label.
Logs, audit rows, `WebFetch` and `WebSearch` results and the "continue" prompt to the
model keep the label without the name. The `sessions_*` tools return a session's events,
so an MCP client sees these messages there, with the name as quoted data. When no credential is
usable, a turn fails with a message naming each one's state and the soonest time one
is usable again, and `GET /api/v1/ai/status` answers `state: "unavailable"` with `ai`
set to one of:

- `unavailable (every Claude credential is rate limited)`, with `recovers_at`: every
  credential is cooling down and will be usable again on its own;
- `unavailable (no Claude credential is usable now)`: some are disabled or cannot be
  opened with the mounted key-encryption key (sealed under another one, or in the old
  format, which a Reset does not fix: save the secret again); `recovers_at` is set when
  any of the others is cooling down;
- `unavailable (every Claude credential is disabled)`: every one is disabled and opens
  with the mounted key, so a Reset of any of them makes it usable.

A reset, or a new secret, clears `last_error` and `last_error_at` as well as the status.

Several pods share this state. A cooldown that has passed reads as `active` on the
database's clock without a write; a rate limit never downgrades a disabled credential;
of two cooldowns the later wins; and a failure is recorded only against the `epoch`
the query read, so a query that started with an old secret cannot disable a new one.

The routes are in `registerCredentialRoutes()` in
[`agent/src/routes/credentials.ts`](../../agent/src/routes/credentials.ts). Error
bodies are `{ "detail": "…" }`, plus `code` on the no-database `503`. The normal way
to use them is Settings › Assistant › Status & model › **Claude credentials** (`AiCredentialSection`,
[`frontend/src/components/assistant/AiCredentialSection.tsx`](../../frontend/src/components/assistant/AiCredentialSection.tsx),
#1000, #1093), a list over the `/entries` and `/order` routes in the order queries try
the credentials.
Each row shows the kind, base URL, last four and status (active, rate limited until a
time, or disabled with the last error). A row with a name (#3710) shows the name as its
title and the kind beside it. A row can be moved up or down, tested (showing
`Retry-After` on a `429`), reset when not active, renamed, given a new key, or deleted
after a confirmation; a form adds one last, with an optional name. The list is read again just after the earliest
cooldown ends, since the status is worked out at read time. The `curl` below is the
fallback when there is no UI.

The routes without `/entries` are the single-credential routes from #1000. They act on
the first credential the assistant uses (never a fleet row, #7983), for scripts written
against them. They are
**deprecated** (#2768): the UI no longer uses them, and every answer carries
`Deprecation: @1791936000` (RFC 9745: deprecated at 2026-10-14T00:00:00Z) and a `Link`
header naming `/api/v1/ai/credentials/entries` as the
successor. The `/entries` and `/order` routes manage every credential (#1093); use them
in anything new.

| Route | Guarded | What it does |
|---|---|---|
| `GET /api/v1/ai/credentials` | Read guard (#989) | Returns `configured`, `kind`, `base_url`, `last4`, `updated_at`, `usable`, `can_save` and `cannot_save_reason` (`view()`). It never returns the secret. `last4` is empty for a secret shorter than 12 characters (`last4()`, `secrets.ts`). |
| `PUT /api/v1/ai/credentials` | Yes | Body `{ kind, base_url?, secret? }`, strict (`PutBody`). A `gateway` needs `base_url`, and `anthropic_api_key` and `claude_oauth_token` must not have one. `base_url` must be http(s), with no userinfo, query or fragment. It is normalised without a trailing slash (`normaliseBaseUrl()`). A gateway host is checked against the egress rules first (§5 of [security.md](security.md#egress-check-on-gateway-urls)). The secret must not contain whitespace. **Omitting `secret` keeps the stored one only if `kind` and `base_url` are unchanged**; otherwise the route answers `409` (`planPut()`). |
| `DELETE /api/v1/ai/credentials` | Yes | Deletes the first credential the assistant uses and answers with the one that moved up into its place (`configured: false` when none is left). |
| `GET /api/v1/ai/credentials/entries` | Read guard (#989) | Every credential in priority order, as `{ credentials, usable_now, recovers_at, can_save, cannot_save_reason }`. Each entry has `id`, `priority`, `kind`, `name`, `base_url`, `last4`, `updated_at`, `usable`, `status` (`active`, `cooling_down` or `disabled`), `cooldown_until`, `last_error`, `last_error_at`, `last_used_at`, `scope` (`agent`, `fleet` or `both`), `agent_uses` (whether the assistant uses it, `agentUses()`), and `email` and `subscription_type` (a `claude_login`'s account, else `null`) (`entryView()`). |
| `POST /api/v1/ai/credentials/entries` | Yes | Body `{ kind, base_url?, secret, name? }`; adds a credential last in priority and answers `201` with its entry. `name` is optional, as for the rename route below. At most 100 are stored (`MAX_CREDENTIALS`); past that it answers `409`. |
| `PUT /api/v1/ai/credentials/order` | Yes | Body `{ ids }`, the id of every credential the assistant uses exactly once, first to last, and no fleet row; otherwise `409`. Fleet rows keep their priorities. Answers with the list. |
| `PUT /api/v1/ai/credentials/entries/{id}` | Yes | Same body and rules as `PUT /api/v1/ai/credentials`, for one credential. A new secret makes it `active` again. |
| `DELETE /api/v1/ai/credentials/entries/{id}` | Yes | Deletes one credential and answers with the list. |
| `PUT /api/v1/ai/credentials/entries/{id}/name` | Yes | Body `{ name }`, strict (#3710). Sets the credential's name, or clears it with `null` or a blank string, and answers with its entry. The secret, status and `epoch` do not change. The name is trimmed. It is refused with `400` past 60 characters (`CREDENTIAL_NAME_MAX`) or with a control, format or line separator character (`normaliseCredentialName()`). It is a display label only: it need not be unique, it is not in the AAD, and it is not written to logs, audit rows or prompts (the audit row names the route, not the body). |
| `POST /api/v1/ai/credentials/entries/{id}/reset` | Yes | Makes a `disabled` or `cooling_down` credential `active` again. |
| `POST /api/v1/ai/credentials/entries/{id}/test` | Yes | Tests one credential, as below. A test does not change its status. |
| `POST /api/v1/ai/credentials/test` | Yes | Runs a one-turn query (`maxTurns: 1`, `maxBudgetUsd: 0.05`, 60 s timeout, prompt `Reply with the single word: ok`) and returns `{ ok, detail, duration_ms, model }` (`testConnection()`, [`agent/src/harness/testConnection.ts`](../../agent/src/harness/testConnection.ts)). Only one test runs at a time, with at most one per 10 s (`DEFAULT_TEST_COOLDOWN_MS`); otherwise it answers `429` with `Retry-After`. The first `api_retry` is treated as the verdict, so a bad key fails fast. The model comes from `ai_settings.model` when set (`main.ts`). A gateway host is re-checked at test time. |

"Guarded" means the request must pass `uiRequestProblem()` in
[`agent/src/routes/guard.ts`](../../agent/src/routes/guard.ts) or it gets `403` (§6).
Every route, the `/entries` and `/order` ones included, answers `503` while there is no
database, or while migrations have not applied (`store()` in `routes/credentials.ts`).
The no-database `503` also carries
`"code": "no_database"` (`NO_DATABASE_CODE`), which is what the Settings section hides on;
the not-yet-migrated one has no `code`, and the section shows it with a Retry.

Example, from a loopback shell on the pod (for instance through `kubectl port-forward`).
It reads the new entry's `id` with `jq`; where the shell has no `jq`, read `id` from
the `POST`'s JSON answer by hand. The `POST` adds a credential every time it runs, so
running it again leaves a duplicate: to replace an existing key, `PUT` it to
`/api/v1/ai/credentials/entries/{id}` instead, taking its `id` from
`GET /api/v1/ai/credentials/entries`. `jq -e` fails when the `POST` was refused (a
`403`, `400` or `503` has no `id`), so the test runs only for a credential that was
added; rerun the `POST` without `| jq` to read why it was refused.

```bash
id=$(curl -sS -X POST http://localhost:8081/api/v1/ai/credentials/entries \
  -H 'Origin: http://localhost:8081' -H 'Content-Type: application/json' \
  -d '{"kind":"anthropic_api_key","secret":"sk-ant-…"}' | jq -er .id) &&
  curl -sS -X POST "http://localhost:8081/api/v1/ai/credentials/entries/$id/test" -H 'Origin: http://localhost:8081'
# Replacing that key later, rather than adding another:
curl -sS -X PUT "http://localhost:8081/api/v1/ai/credentials/entries/$id" \
  -H 'Origin: http://localhost:8081' -H 'Content-Type: application/json' \
  -d '{"kind":"anthropic_api_key","secret":"sk-ant-…"}'
```

This works because the loopback pair is always accepted from a loopback peer
(`checkOrigin()`, `origins.ts`). Through the ingress, the browser's own `Origin` must
match `SCADBUDDY_PUBLIC_URL`.

### 4.1 MCP access tokens

An outside MCP client authenticates to `/mcp` with a bearer token (`bearer` auth mode,
spec §8.3). Tokens are managed in Settings › Access & security › MCP access › **Tokens**, which calls the
routes in `registerMcpTokenRoutes()` in
[`agent/src/routes/mcpTokens.ts`](../../agent/src/routes/mcpTokens.ts). Tokens are
stored in `ai_mcp_tokens` (§7). The Settings section renders only where
`useAiAvailability()` ([`frontend/src/agent/chat/availability.ts`](../../frontend/src/agent/chat/availability.ts))
reports AI available: the ingress routes `/api/v1/ai/*` to the sidecar **and** a Claude
credential is saved (`GET /api/v1/ai/status` answers `configured`). The credential
section itself always shows, so it can be saved first.

| Route | Guarded | What it does |
|---|---|---|
| `GET /api/v1/ai/mcp-tokens` | Read guard | Returns `{ auth_mode, tokens }`. Tokens are newest first by `created_at` (two minted in the same microsecond come in no fixed order), each with `id`, `name`, `tier`, `created_at`, `expires_at`, `last_used_at`, `revoked_at`, `status` (`active`, `expired` or `revoked`) and `approval_grant`. It never returns the token or its hash. `auth_mode` is `null` when the auth settings cannot be read. |
| `POST /api/v1/ai/mcp-tokens` | Yes | Body `{ name, tier, expires_in?, approval_grant? }`, strict. `approval_grant: true` lets the token decide other agents' outward approvals (#300, [agent-sessions.md §3](agent-sessions.md#3-approvals-by-another-agent-the-per-token-grant)); only with `tier: "outward"`, else `400`. `name` is 1–100 characters after trimming, with no control characters. `tier` is `read`, `write` or `outward`. `expires_in` is whole seconds from now, 60 to ten years; leave it out for a token that never expires. Answers `201` with `{ token, record }` and `Cache-Control: no-store`. **`token` appears here only.** Answers `415` for a body that is not `application/json`. |
| `DELETE /api/v1/ai/mcp-tokens/:id` | Yes | Revokes the token: `204`. Answers `404` for an unknown id or one already revoked. The row stays, so the list shows when it was revoked. |

"Read guard" is `uiReadProblem()` in
[`agent/src/routes/guard.ts`](../../agent/src/routes/guard.ts). It requires HTTPS
transport as in §6. When an `Origin` is sent, it must be allowed. Otherwise the
request's own origin must be the public URL, or the loopback pair from a loopback peer,
and a `Sec-Fetch-Site` other than `same-origin` or `none` is refused. Every route
answers `503` until the API lists the agent's CRUD areas (§5, "Readiness").

The same section's **Connections per caller** card sets how many `/mcp` sessions one
caller may hold open at once: a token, or the client address in `disabled` mode. Each
MCP client window (one Claude Code session) holds one, and a session with no request for
an hour closes by itself. A caller past the limit gets `429` "This caller already has N
open MCP sessions". The card calls
[`agent/src/routes/mcpSessionLimit.ts`](../../agent/src/routes/mcpSessionLimit.ts), which
stores `ai_settings.mcp_max_sessions_per_caller` (1 to `MAX_MCP_SESSIONS`, the limit for
all callers together; `null` is unset). `/mcp` reads it each time a session opens. Unset, the agent
uses `SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER`, else `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER`
([`agent/src/mcp/sessionLimit.ts`](../../agent/src/mcp/sessionLimit.ts)).

| Route | Guarded | What it does |
|---|---|---|
| `GET /api/v1/ai/settings/mcp-sessions` | Read guard | Returns `{ max_sessions_per_caller, default, max, stored }`: the limit `/mcp` applies, the one it applies while unset, the most it may be, and whether the setting is set. |
| `PUT /api/v1/ai/settings/mcp-sessions` | Yes | Body `{ max_sessions_per_caller }`, strict: an integer from 1 to `max`, or `null` for the default. Audited as a `settings` row. Answers what `GET` would. |

Tokens can be managed in every auth mode. In `disabled` mode `/mcp` ignores them, and
Settings warns about that; they take effect again when the mode returns to `bearer`.
The same tokens also read the plugin feed (§9, [The marketplace feed](#the-marketplace-feed-6933)):
revoking one stops its feed reads too.
The mode is stored in `ai_settings` and changed in Settings (§10, `GET`/`PUT /api/v1/ai/mcp/auth`, `agent/src/routes/mcpAuthMode.ts`); `bearer` is the default until it is set.

To give a client a token, create one with a name that says where it will live, copy it
from the panel, and paste it into the client's MCP configuration as
`Authorization: Bearer sbmcp_…`. Choose **Done** once it is saved. The token cannot be
shown again; if it is lost, revoke it and create another. Inside Bambuddy's iframe, the
browser may refuse the Clipboard API (the frame has no `allow="clipboard-write"`).
**Copy token** then falls back to `document.execCommand('copy')`. If that fails too,
the token is left selected for Ctrl+C
([`frontend/src/lib/clipboard.ts`](../../frontend/src/lib/clipboard.ts)).

From a loopback shell on the pod:

```bash
curl -sS -X POST http://localhost:8081/api/v1/ai/mcp-tokens \
  -H 'Origin: http://localhost:8081' -H 'Content-Type: application/json' \
  -d '{"name":"ops laptop","tier":"read","expires_in":2592000}'
curl -sS http://localhost:8081/api/v1/ai/mcp-tokens
curl -sS -X DELETE http://localhost:8081/api/v1/ai/mcp-tokens/<id> -H 'Origin: http://localhost:8081'
```

## 5. Health

`GET /healthz` is in `createApp()`, [`agent/src/app.ts`](../../agent/src/app.ts).
A `worker` process (§1, "Roles") serves its own instead
([`agent/src/runtime/health.ts`](../../agent/src/runtime/health.ts)): `GET /healthz`,
always `200`, with `{ status, role: "worker", database, temporal, queues }`
(each worker's state by the queue it polls, and `temporal` the worst of them), and
`GET /readyz`, `200` only once Temporal lists this process as a fresh poller of each of
its four queues (`queuesPolled`), else `503` with the reason. Every other path is `404`.
In an `api` process, `temporal` reports its own `agent-tools.<hostname>` worker.

- **It is liveness, and always `200`** while the process serves HTTP. An unreachable API
  is *reported*, not failed on, so an API restart does not restart the container
  (comment in `createApp()`).
- **`GET /readyz` is for the startup probe** (`createApp()`): `200` once the API lists every CRUD area
  the agent wants, else `503`. Until then the data routes answer `503`, so a pod that takes traffic
  earlier gives errors on each deploy (#11797). It does not wait for the input-hash key, and it stays
  `200` when the API stops answering later, so it says nothing about the API's health.
- `/healthz`'s body is `{ status: "ok", ai, database, backend, credential, temporal }` (type
  `Health`). There is no `secret_key` field: the agent has no KEK (#5299 step 12).
- `database` is the agent's data, which is the API's: `ok` once the API lists every CRUD
  area the agent wants and answers them, else `unreachable`
  ([`agent/src/api/dataHealth.ts`](../../agent/src/api/dataHealth.ts) `dataHealthOf`; the
  agent logs each change). The agent has no SQL client and no migration wait: the API
  applies the agent's migrations at its start (#5299 D6;
  `backend/scadbuddy/render/agent_migrations.py`), and an edited, already-applied file
  stops the API's start.
- **Readiness.** `CrudAreas` ([`agent/src/api/crudAreas.ts`](../../agent/src/api/crudAreas.ts))
  reads `GET …/crud/agent/areas` from the start, 1 s apart doubling to 30 s, until every
  wanted area is listed, and asks for the input-hash key until the API releases it
  (`agent/src/api/agentKeys.ts`). Until every area is listed, the data routes answer `503`
  (`routes/module.ts` `ready`). Until both, the agent is not ready: `/mcp` answers `503`,
  `/healthz` and the worker's `/readyz` say not ready (the `api` process's `/readyz` waits for
  the areas only), an answer to a question (`POST
  /api/v1/ai/pending-input/{request_id}`, audited with its hash) answers `503` with `retry` (on
  the chat socket, an `unavailable` error that says to send it again), and
  no agent Temporal worker polls (§3.2).
- `ai` is `"enabled"` only when every prerequisite holds. Otherwise it names the
  **first** one missing, in the order an operator has to fix them (`aiStatus()`, type
  `AiStatus` in [`agent/src/aiStatus.ts`](../../agent/src/aiStatus.ts)):

  | `ai` value | Meaning |
  |---|---|
  | `unavailable (the API does not answer the agent's CRUD areas)` | The API does not list every area the agent wants yet, or did not answer them, or the credential list failed |
  | `unavailable (the API timed out)` | The credential list took longer than 2 s (`DEFAULT_HEALTH_TIMEOUT_MS`) |
  | `unavailable (the API did not answer for its key-encryption key)` | `GET …/crud/agent/credentials/key` failed |
  | `unavailable (the API timed out answering for its key-encryption key)` | That read took longer than 2 s |
  | `disabled (no key-encryption key: <reason>)` | The API has no KEK; see §3.2 |
  | `unavailable (waiting for the API's input-hash key)` | The API holds its KEK and lists every area, but has not released the input-hash key yet |
  | `disabled (no Claude credential)` | No row saved |
  | `unavailable (stored credential was sealed with a different key-encryption key)` | The row's `kek_id` does not match the API's key |
  | `unavailable (stored credential is in an outdated format; save it again)` | A #354-era v1 row (see [security.md](security.md#envelope-encryption-and-aad-binding)) |
  | `unavailable (every Claude credential is rate limited)`, `unavailable (every Claude credential is disabled)`, `unavailable (no Claude credential is usable now)` | No saved credential can be used now (§4) |

- Keep these strings stable. The CI smoke test starts the image with a bootstrap proof,
  no database URL and no KEK, and asserts
  `.ai == "unavailable (the API does not answer the agent's CRUD areas)"` and no
  `secret_key` field; it then starts it again with `SCADBUDDY_DATABASE_URL` and
  `SCADBUDDY_SECRET_KEY_FILE` set and checks the `ignores` warning
  ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)). The UI reads `ai` through
  `GET /api/v1/ai/status` (`frontend/src/agent/chat/availability.ts`).

## 6. Origin allowlist and trusted proxies

The guarded routes (§4) accept a request only when all of the following hold
(`uiRequestProblem()`, [`agent/src/routes/guard.ts`](../../agent/src/routes/guard.ts);
`checkOrigin()` and `isSecureTransport()`,
[`agent/src/http/origins.ts`](../../agent/src/http/origins.ts); spec §8.4):

1. **HTTPS transport.** Either the peer is in `SCADBUDDY_AGENT_TRUSTED_PROXIES` and its
   last `X-Forwarded-Proto` value is `https`, or the peer is loopback and no proxy is
   involved. From any other peer, forwarded headers are ignored and the request counts
   as plain HTTP.
2. **Origin allowlist.** `Origin` and the request's own origin must be **equal**, and
   both must be allowed. The request's own origin is built from the scheme plus the
   trusted proxy's last `X-Forwarded-Host`, or else `Host`. The allowed origins are:
   - the origin of `SCADBUDDY_PUBLIC_URL`; or
   - the loopback pair: host `localhost`, `127.0.0.1` or `[::1]` from a loopback peer,
     not through a proxy.

   Default ports are normalised through WHATWG `URL.origin`, so `https://x:443` equals
   `https://x`.
3. **`Content-Type: application/json`** on `PUT`.

A request without `Origin` is refused. The guard's comment gives the reason: browsers
send `Origin` on every POST, PUT and DELETE, so a write without one did not come from a
page.

**What to set in a deployment** (from the PR #379 body, "Configuration surface"):

- `SCADBUDDY_PUBLIC_URL`: the `https://` URL users open.
- `SCADBUDDY_AGENT_TRUSTED_PROXIES`: the ingress controller's pod CIDR, for example
  `10.42.0.0/16`.

Without them, credential writes are accepted from loopback only. When several
forwarded values are present, the **last** one is used: the one the nearest proxy
appended (`lastValue()`, `origins.ts`). The proxy must therefore append to these
headers rather than pass the client's through unchanged. This is **unverified** for any
particular ingress controller.

Why an allowlist rather than "Origin equals Host" is explained in
[security.md](security.md#dns-rebinding-defence). The backend's `/api/v1/ws` applies
the same rule to the stored public URL (`origin_allowed()` in
[`backend/scadbuddy/api/realtime.py`](../../backend/scadbuddy/api/realtime.py)).

## 6a. MCP sign-in with OIDC

Issue #262. With OIDC on, MCP clients such as Claude Code or Claude Desktop sign in
through the homelab IdP instead of being given a pasted `sbmcp_` token. Bearer tokens
keep working. The design and the specifications followed are in spec §8.3 (`oidc`) and
[security.md](security.md#mcp-oidc-access-tokens).

OIDC access tokens also read the plugin feed (§9,
[The marketplace feed](#the-marketplace-feed-6933)), with the same audience as `/mcp`.

**Prerequisites.**

- `SCADBUDDY_PUBLIC_URL` is set (§2). The resource URI is its origin plus `/mcp`, e.g.
  `https://scadbuddy.example/mcp`; tokens must name it as their audience.
- The ingress sends `/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-protected-resource/mcp` to the agent, besides `/mcp` (spec §4.2).
  Clients find the IdP through that document; a 401 names its URL.
- The IdP is reachable from the agent over https at an address that is not link-local
  or a cloud metadata service (the same rule as gateway URLs, §4; enforced on the
  connection, see security.md).

**In the IdP.**

1. Create three scopes (or reuse existing ones and rename them in Settings):
   `scadbuddy:read`, `scadbuddy:write`, `scadbuddy:outward`. Grant each user the
   ones they should have. A group claim works too: set "Also read tiers from claim" to
   `groups` and use group names as the three values.
2. Make access tokens JWTs whose `aud` is the resource URI. The MCP client sends it as
   the RFC 8707 `resource` parameter; IdPs that ignore that parameter need an audience
   mapper (Keycloak: an "Audience" protocol mapper; other IdPs have their own
   setting, not verified here). If the IdP cannot put a URL in `aud`, set **Audience** in Settings to
   what it does write, understanding that any client of that audience is then accepted.
   Tokens must then be RFC 9068 access tokens (header `typ` `at+jwt`, or a `client_id`
   claim), so the IdP's ID tokens for that client are not accepted.
3. Keep access-token lifetimes short (minutes): a JWT stays valid until `exp`.

**Client registration.** MCP clients register in one of two ways
([MCP authorization spec, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization),
"Client Registration Approaches"):

- **Dynamic client registration** (RFC 7591), when the IdP's metadata has a
  `registration_endpoint`. The Settings "Test discovery" result says whether it does.
  Clients then need nothing but the `/mcp` URL. Restrict what registered clients may
  request in the IdP, since anyone can register.
- **Pre-registered clients** otherwise: create a public client (PKCE, no secret) per
  MCP client with its redirect URI (Claude Code uses a loopback redirect), and give the
  client ID to the MCP client's configuration.

**In ScadBuddy.** Settings › Access & security › MCP access › **OIDC sign-in** (the section appears where the agent
service is available), or the API it uses:

```bash
# see the defaults, the resource URI and the metadata URL
curl https://scadbuddy.example/api/v1/ai/mcp/oidc
# check an issuer without saving anything
curl -X POST -H 'content-type: application/json' -H 'origin: https://scadbuddy.example' \
  -d '{"issuer":"https://auth.example/application/o/scadbuddy/"}' \
  https://scadbuddy.example/api/v1/ai/mcp/oidc/test
```

Writes pass the same UI gate as credential writes (§6), so a `curl` needs the public
`Origin` and must come through the ingress. `PUT` takes the whole configuration:
`enabled`, `issuer` (exactly as the IdP writes `iss`, trailing slash included),
`audience` (null for the resource URI), `client_id` (kept for a future in-app login;
not used to check `/mcp` tokens), `scopes` `{read, write, outward}`, `tier_claim`
(null or a claim name) and `algorithms` (from `RS256 RS384 RS512 PS256 PS384 PS512
ES256 ES384 ES512 EdDSA`; default `RS256`, `ES256`). With `enabled: true` the discovery
check runs first, and on failure nothing is saved (`400`, naming the reason).

**Checking it.** `curl -i -X POST https://scadbuddy.example/mcp` should answer `401`
with `WWW-Authenticate: Bearer realm="scadbuddy", resource_metadata="…"`, and that URL
should return a document whose `authorization_servers` is the issuer. Common failures:

| Symptom | Cause |
|---|---|
| `401 … error_description="the token was issued for another audience (resource)"` | the IdP did not put the resource URI in `aud` (step 2) |
| `401 … "the token was issued by another issuer"` | the issuer in Settings differs from `iss` (often the trailing slash) |
| `401 … "signed with PS256, which is not allowed"` | add the IdP's algorithm in Settings |
| `403 … error="insufficient_scope"` | the user or client was granted none of the three scopes |
| `503` with `Retry-After: 30` | the agent cannot reach the IdP's metadata or JWKS |
| metadata URL answers 404 (with `X-ScadBuddy-Service: agent`) | OIDC is off, or `SCADBUDDY_PUBLIC_URL` is unset |
| metadata URL answers `200` with `text/html` and no `X-ScadBuddy-Service: agent` | the ingress does not route `/.well-known/oauth-protected-resource` to the agent, so the backend's SPA fallback answers with `index.html`, which an MCP client cannot parse (§1.1) |

A stored configuration that no longer parses (a hand-edited row) reads as "off" and is
logged as `mcp auth: ai_settings.mcp_oidc is not a valid OIDC configuration`.

## 7. Database tables

The `ai_*` tables are the agent's data, but the API owns them: it applies their migrations
([`backend/scadbuddy/migrations_agent/`](../../backend/scadbuddy/migrations_agent/), by
[`backend/scadbuddy/render/agent_migrations.py`](../../backend/scadbuddy/render/agent_migrations.py),
#5299 D6), and the agent reads and writes them only through the API's CRUD routes
(`/api/v1/internal/crud/agent/*`; the agent has no SQL client, #5299 step 12). The store
classes named below are the agent's `Crud…` clients:

- `ai_migrations`: the ledger, one row per applied file (its id is the file name
  without `.sql`), with a checksum each. `version` and `story` are set only for the
  two files that predate #491, so an older image can still read the ledger.
- `ai_credentials`: the sealed credentials, with their priority and health (#1093).
- `ai_settings`: non-secret key/value settings. `SettingsStore` in `credentials.ts`
  (area `settings`).
  The keys read today are `model`, the Claude model every turn and the connection test
  use (`SETTING_MODEL`; unset or `null` is Claude Code's default), which Settings ›
  Assistant › Status & model writes through `PUT /api/v1/ai/settings/model`
  ([`agent/src/routes/model.ts`](../../agent/src/routes/model.ts), #1917); `session_max_turns` and
  `session_max_budget_usd` (`SETTING_SESSION_MAX_TURNS` and
  `SETTING_SESSION_BUDGET_USD` in [`agent/src/sessions/manager.ts`](../../agent/src/sessions/manager.ts)),
  which Settings writes through `PUT /api/v1/ai/settings/session-limits`
  ([§8](#8-per-query-limits));
  `approval_expiry_seconds` (`SETTING_APPROVAL_EXPIRY_SECONDS` in
  [`agent/src/approvals/service.ts`](../../agent/src/approvals/service.ts));
  `mcp_auth_mode` and `mcp_anonymous_cap` ([§10](#10-mcp-auth-mode)); `browser_origins`, the headless browser's allow and deny
  lists (`{ allow, deny }`, the defaults when unset), which Settings › Tools & plugins → AI headless browser writes
  through `PUT /api/v1/ai/settings/browser-origins`
  ([headless-browser.md](headless-browser.md#where-it-may-go-the-allow-and-deny-lists-982), #982);
  `image_long_edge`, the long edge in pixels the
  assistant panel scales an attached image to (default 1568, the Messages API's
  standard-tier edge; 200 to 2576, the high-resolution tier's edge for Claude 4.7 and
  later), which Settings › Assistant › Sessions & limits (Images) writes through
  `PUT /api/v1/ai/settings/images` ([`agent/src/routes/imageSettings.ts`](../../agent/src/routes/imageSettings.ts));
  `tool_image_inline_max_bytes`, the largest image a tool shows the model at once (default
  512 KiB, 16 KiB to the largest image block, 3.75 MiB; larger ones go to the session's
  workspace, #7745), which the same route writes
  ([`agent/src/tools/imageLimits.ts`](../../agent/src/tools/imageLimits.ts));
  `memory_recall_enabled`, whether automatic Hindsight recall adds memories to a message
  (default on, #11559), and `memory_recall_max_query_chars`, its longest query in
  characters (default 800, 0 for no cut, at most 100000), which Settings › Assistant ›
  Memory & notifications (Memory) writes through `PUT /api/v1/ai/settings/memory`
  ([§11](#11-automatic-hindsight-memory));
  and `mcp_oidc`, the
  OIDC configuration for `/mcp` (#262; see [§6a](#6a-mcp-sign-in-with-oidc)), which
  `PUT /api/v1/ai/mcp/oidc` writes. `approval_expiry_seconds` has no route yet.
- `ai_sessions`, `ai_session_entries` and `ai_session_events`: sessions (#377,
  `20260928T0107Z_sessions.sql`). `main.ts` builds the `SessionManager` and serves it
  through the chat socket, the session routes and the `sessions_*` tools
  ([agent-sessions.md](agent-sessions.md)). Every event-log append is also announced
  as `session.*` on `scadbuddy_events` (NOTIFY only, no table).
- `ai_approvals`: approvals of `/mcp` prepares (#471, `20260928T0734Z_approvals.sql`; see
  [security.md](security.md#mcp-prepareconfirm-on-the-approval-store)). A session turn's
  calls park on its workflow's gate instead.
- `ai_pending_input` and `ai_input_responses`: the gate's open entries and their
  responses (spec 2026-10-01 §6.6). An entry's `gate` column is its record (plan Step 9.7,
  `20261101T1303Z_pending_input_record.sql`): the respond route decides it in one
  transaction (`decideInput` in [`agent/src/gate/store.ts`](../../agent/src/gate/store.ts))
  and wakes the workflow with the Signal `input_decided`; the workflow also reads it back
  on a timer, so a lost wake costs a delay, not the decision.
  `traceparent` is the parked call's tool span and `decision_traceparent` the decision's
  `agent.approval` span (#988); both are internal and never in an approval view.
- `ai_mcp_tokens`: MCP bearer tokens (#251, `20260928T0734Z_mcp_tokens.sql`), one row per token with its
  name, tier, `created_at`, `expires_at`, `revoked_at`, `last_used_at` and
  `approval_grant` (#300, `20260929T0249Z_mcp_token_approval_grant.sql`: off by default,
  and a `CHECK` allows it only on an `outward` token). Only the
  SHA-256 of the token is stored (`token_hash`, 64 hex characters, enforced by a
  `CHECK`); the plaintext is shown once when minted. `CrudTokenStore` (area `mcp-tokens`) in
  [`agent/src/auth/tokens.ts`](../../agent/src/auth/tokens.ts). There is no file or
  in-memory store: until the API lists the agent's areas, `/mcp` answers 503. Settings
  writes this table through §4.1's routes.

- `ai_browser_pairings`: MCP clients the user paired with a tab by typing a code
  (#254, spec §8.5, `20260929T1330Z_browser_pairings.sql`): who asked, the SHA-256 of
  the code (never the code), the status (`pending`, `paired`, `denied`, `ended`), the
  tab, wrong tries and the expiry. `CrudPairingStore` (area `pairings`) in
  [`agent/src/bridge/pairings.ts`](../../agent/src/bridge/pairings.ts); see
  [browser-bridge.md](browser-bridge.md#pairing-spec-85).

- `ai_session_files`: the assistant's workspace (#2329,
  `20261011T1502Z_session_files.sql`; [§13](#13-the-workspace-2329)): files keyed by
  `workspace` (`session:<id>`, deleted with the session, or `principal:<kind>:<id>` for
  an `/mcp` caller outside a session, swept 24 h after its last write) and `path`, with
  the media type, sha256, size and `source`, and the bytes: a sealed blob of the
  backend's store (`blob_key`, `key_sealed`, #4789, `20261027T0114Z_session_files_blobs.sql`)
  or, where the backend keeps no blobs, a row of `ai_session_file_bytes` it names
  (`bytes_sha256`), or `data` for a row an older agent wrote. `CrudSessionFiles` in
  [`agent/src/workspace/crudStore.ts`](../../agent/src/workspace/crudStore.ts) (area
  `workspace`).

- `ai_session_file_bytes`: a workspace file's bytes where the backend keeps no blobs
  (`store_backend` local; #4212, `20261114T1609Z_session_file_bytes.sql`), one row per
  sha256 (a CHECK makes the key the hash of the bytes), named by every `ai_session_files`
  row with those bytes, a fork's included, through a foreign key. A row no file names is
  deleted after a write or delete, on the sweep, and when its session is forgotten.

- `ai_plugin_packages`: installed Claude plugin packages (#297,
  `20260928T0750Z_plugin_packages.sql`): the source, the pinned commit, the content
  hash, the review, the approval and the enabled flag. See §9.

The agent's migration advisory lock key is "SCADAGNT", distinct from the backend's
"SCADBDDY" (`AGENT_MIGRATION_LOCK` in `backend/scadbuddy/render/agent_migrations.py`).

The agent also reads the backend's flow tables, which the backend migrates. It asks the
backend over its CRUD routes (`/api/v1/internal/crud/agent/`, area `flows`,
`agent/src/flows/backendReads.ts`, #5299 D7); every flow tool call's run read takes its
`FOR SHARE` lock in the route's own transaction. The gate's grant check reads
`flow_grants` and `flow_grant_uses` on the API, under the grant row's share lock, in the
grant route's transaction (`backend/scadbuddy/api/crud_agent_gate.py`, area `gate`, #5299
step 10). The API takes back everything the role `scadbuddy_agent` held (among it
`events`, `workflow_runs`, `workflow_run_decisions`, `flow_grants` and `flow_grant_uses`)
at every start (`RETIRED_ROLES`, PR #6906)
(`backend/scadbuddy/auth/revoke.py`), and logs, for each retired role that still exists,
its granted relations, owned relations and sessions (`retired_state`).
`agent/test/retiredTables.test.ts` fails on a Postgres driver in `agent/src`.

The agent grants nothing since #6501 (it granted `API_AI_GRANTS` at each start before).
The files the API applies (#5299 D6) are its role's already; on a database where an older
agent made the `ai_*` tables under another role, transfer them with `ALTER TABLE … OWNER TO`.
Production made them as one role, so it needs nothing.

## 8. Per-query limits

Every harness query gets `maxTurns` (default 25) and `maxBudgetUsd` (default 1 USD)
(`DEFAULT_MAX_TURNS` and `DEFAULT_MAX_BUDGET_USD` in
[`agent/src/harness/run.ts`](../../agent/src/harness/run.ts)). Sessions read their caps
from `ai_settings` when they start, and spend the budget across the whole session (PR
#377 body, "Budget and turns"): each turn gets what is left as `maxBudgetUsd`.

Settings › Assistant › Sessions & limits › **Session limits** sets both (#790): "Session budget
(USD)", 0.01 to 100, stored in cents, and "Max turns per reply", 1 to 200
(`GET`/`PUT /api/v1/ai/settings/session-limits`,
[`agent/src/routes/sessionLimits.ts`](../../agent/src/routes/sessionLimits.ts), behind
`uiReadProblem`/`uiRequestProblem`). Each key written is a `settings` audit row as the
browser user. A change applies to sessions created after it; existing sessions keep
their budget and turn cap.

When a session's budget runs out, the assistant panel says so once ("This chat used
its $1.00 budget.") and offers:

- **Continue in a new chat**: `POST /api/v1/ai/sessions/:id/fork` makes a new session
  with the transcript so far and the current Settings budget, owned by the browser user,
  and the panel switches to it. It counts against the new-session limit (`429`). With
  `up_to` (a reply's panel message id, #793) the child has the conversation only through
  that reply. The transcript is copy-on-write (plan 2026-10-13 Step 6.5, #4212): the
  child records where it cut its parent's (`ai_sessions.fork_parent_id`, `fork_cut`),
  reads the parent's entries through that cut under the parent's key, and stores only
  what it adds. Forgetting the parent (`forgetSubject`) first copies the range each fork
  reads into that fork, sealed under the fork's own key, so the API needs its KEK while
  the parent has forks. Forks made before this hold a copy. A parent whose turn is
  running forks at its last finished reply.
  Each fork, from this route or the `sessions_fork` tool, is a `resource`
  audit row (action `session_fork`), written once the fork is complete; a rename or
  mark-done (`PATCH /api/v1/ai/sessions/:id`) is one with action `session_update`.
- **Raise this chat's budget**: `POST /api/v1/ai/sessions/:id/budget` `{add_usd}`
  (`SessionManager.raiseBudget`). Only the browser user, only on a session it owns
  (take one over first), and never past $100. No tool calls it, and
  the panel's button carries `data-agent-user-only`, so the browser bridge cannot press
  it. A raise is a `settings` audit row with action `session_budget_usd` and the
  session id; refused and failed attempts are recorded from the route's status.
- **Start a new chat.**

The panel's session header shows "$0.74 of $1.00" and warns from 80%. The numbers come
from the session's events: `session.started` and `session.result` carry `budgetUsd`,
and `session.budget` is sent after a raise and before a send is refused because the
budget is spent. Money is shown in cents, in the panel and in the agent's error text.

## 9. Plugin packages (#297)

A plugin package is a Claude plugin (skills, subagents, hooks, `.mcp.json`) fetched from
a git repository, or from an entry of a marketplace repository, at a pinned commit. Since
#6935 it may also come from any source Claude Code takes
([marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md),
"Plugin sources"): an entry of a bare `marketplace.json` URL (which Claude Code downloads
alone, so its entries cannot be relative paths,
[host-marketplace](https://code.claude.com/docs/en/plugins/host-marketplace.md)), an
`archive` zip URL, or an `npm` package. These are pinned to the SHA-256 of the file
fetched at install, a *bytes pin*. The
Agent SDK loads plugins by local path only: "To use a plugin distributed through a
marketplace or remote repository, download it first and provide the local directory
path" ([Agent SDK plugins](https://code.claude.com/docs/en/agent-sdk/plugins)).

- **Postgres is the record.** `ai_plugin_packages` holds the pin (`pin_kind` `commit`
  with the commit SHA, `bytes` with `bytes_sha256`, or `version` with a hosted plugin's
  `version`; and the content hash) and
  everything the admin reviewed
  ([`agent/src/plugins/packages/store.ts`](../../agent/src/plugins/packages/store.ts)).
- **Disk is a cache.** Packages are materialised under `<state dir>/plugins/<name>/<commit>-<hash prefix>`
  (`pluginCacheDir()` in [`agent/src/harness/options.ts`](../../agent/src/harness/options.ts)).
  Before each load, every file is hashed and compared with the pin. A missing, partial
  or altered copy is deleted and read again from the pin's mirror (below); a load never
  fetches git. If the new files do not hash to the pin, the package is not loaded (`materialise()` in
  [`agent/src/plugins/packages/install.ts`](../../agent/src/plugins/packages/install.ts)).
  The cache can be the same `emptyDir` as the rest of the state directory.
- **A bytes pin loads from its mirror.** The file of an archive or npm package is kept in
  the blob store through the API's CRUD area `package-mirrors` (blob
  `plugin-mirror-<sha256>`, held in `blob_refs` for the package it was sent for, holder
  `<name>/<sha256>`, while that package's pin or pending re-pin names it; a hold no pin
  names goes after a day). Its cache directory is
  `<name>/b<first 40 of the sha256>-<hash prefix>`, and a cache miss unpacks the mirrored
  copy, never the upstream URL. The area is one of `STORE_AREAS`, so the agent is not ready
  (its data routes answer 503) until the API lists it.
- **A commit pin loads from its mirror, never from git** (#7907; the owner's
  [decision of 2026-11-26](https://github.com/eh-homelab/ScadBuddy/issues/7907): no git
  fetch on the turn path). A depth-1 fetch of a large repository took 132 s on a 2-CPU
  worker pod (measured on prod for #7907), and the cache is empty after every restart. So
  the agent keeps a deterministic zip of a commit pin's files in `package-mirrors` and
  records its SHA-256 on the row (`POST …/plugin-packages/{name}/mirror`; `mirror_sha256`,
  or `pending_mirror_sha256` for a re-pin, which its approval moves to `mirror_sha256`).
  The API records it only for the commit and content hash the row names, and only while
  the package holds the zip. A load (a turn, the warm-up, a file read, the header secrets)
  unpacks the recorded zip on a cache miss and uses it only when its files hash to the pin.
  With no mirror recorded, or one that is missing, unreadable or hashes to other files, the
  package is not loaded: the problem reads `plugin package <name> was not loaded: its
  mirror is not ready yet` (or `its mirror failed its check (…)` for a mirror that does not
  unpack or hash to the pin, or `its mirror could not be read (…)` for a transport error),
  and the load starts the
  mirror job.
- **The mirror job** (`agent/src/plugins/packages/mirrorJob.ts`) is the only place a commit
  is fetched after install. On Temporal it is the `PackageMirror` workflow on `agent-tools`
  (`agent/src/temporal/packageMirror.ts`), one per pin across the cluster: workflow id
  `package-mirror-<name>-<commit>-<first 16 hex digits of the content hash>`, started with
  the conflict policy `USE_EXISTING` (a start while a run is open joins it) and the reuse
  policy `ALLOW_DUPLICATE` (a start after a finished run begins a new one, so a mirror lost
  or spoiled after a good run is made again). Its activity reads the pin from the row
  (`not-pinned` when the row no longer names that commit and hash), ends at once when the
  recorded mirror reads back and hashes to the pin, and else fetches the commit with git
  (a 10-minute limit, `MIRROR_FETCH_TIMEOUT_MS`, against install's 120 s), checks the
  content hash, and writes and records the zip again over a bad record. It is tried again
  with back-off (30 s doubling to 10 min, 6 tries); files that do not hash to the pin, or
  whose zip is past the API's 24 MiB cap (`MAX_MIRROR_BYTES`), fail it for good
  (`PackageMirrorRefused`). The zip is unpacked with the content hash's caps (2,000 files,
  5 MiB each, 20 MiB in all), not an archive download's (500 files, 2 MiB each), so every
  package that can be pinned can load. A stored zip adds 76 bytes and twice the path to
  each file, so the largest package (2,000 files, 20 MiB) fits the cap while its paths
  average up to 1,010 bytes. Install and
  re-pin still put and record the zip they fetched, inline, and start the job only when
  that failed; approving a commit pin with no recorded mirror starts it too. A pin made
  before #7907 has no mirror: its first load after this deploy leaves it out and starts the
  job, and the next load after the job reads it. Without Temporal (no
  `SCADBUDDY_TEMPORAL_ADDRESS`) the same job runs in the agent's own process, one per pin
  at a time, never awaited by the load; a load still never fetches git.
- **A hosted plugin loads from its version** (#6934, spec 2026-11-21 §6.5). A `hosted`
  source is a plugin published under Settings › Tools & plugins → Hosted plugins. It is
  always installed at its latest published version, read with its zip through the API's
  CRUD area `hosted-plugins` (`agent/src/plugins/packages/hosted.ts`), never over the
  network. The zip must hash to the version's `zip_sha256`, its files to the version's
  `content_hash`, and it is vetted as every package is. The API stores the pin only when
  that version has that content hash (409 `hosted-version-mismatch`). Its cache directory is
  `<name>/v<version>-<hash prefix>`, and a cache miss reads that version's zip again. A
  package of another kind cannot take a hosted plugin's name (409 `hosted-name-taken`).
- **git in the image.** The `agent` stage installs `git` and `ca-certificates`
  ([`Dockerfile`](../../Dockerfile)). git runs with an environment built by
  [`agent/src/plugins/packages/git.ts`](../../agent/src/plugins/packages/git.ts), so it
  never sees the service's own environment. It passes through only the proxy and CA
  variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, their lower-case forms,
  `GIT_SSL_CAINFO`, `SSL_CERT_FILE` and `SSL_CERT_DIR`).
- **Egress.** The pod needs outbound HTTPS to each git host, archive host and npm
  registry it installs from. Fetches (each redirect hop of a download too), and every URL
  a package declares, go through the same egress check as the gateway (see
  [security.md](security.md#plugin-packages)).
- **Built-in plugins.** The plugin in the image is listed first by
  `GET /api/v1/ai/plugin-packages`, with `built_in: true`
  ([`agent/src/plugins/packages/builtins.ts`](../../agent/src/plugins/packages/builtins.ts)):
  `scadbuddy`, ScadBuddy's own plugin (on unless its source switch, `ai_access` row
  (`builtin:own-plugin`, `*`), is `off`; [`agent/src/access/model.ts`](../../agent/src/access/model.ts)). A browser (Playwright MCP) is not built in
  any more; it is added as a remote plugin ([headless-browser.md](headless-browser.md)).
  Settings sets that switch on the source "ScadBuddy skills and subagents" (#4757).
  The old `PATCH /plugin-packages/scadbuddy` with `{ enabled }` is gone (#4828); use
  `PUT /api/v1/ai/capabilities/builtin:own-plugin`. Approve, re-pin and `DELETE` answer 409. An
  install whose package names one answers 409 with `built_in: true` instead of
  refusing it, and Settings shows that as a notice.

### The routes

These routes sit under `/api/v1/ai/plugin-packages` and use the same UI guard as the
other Settings writes
([`agent/src/routes/pluginPackages.ts`](../../agent/src/routes/pluginPackages.ts)):

| Route | What it does |
|---|---|
| `POST /` with `{ "source": { "kind": "git", "url", "ref"?, "path"? } }`, `{ "kind": "marketplace", "url", "ref"?, "entry" }`, `{ "kind": "marketplace-url", "url", "entry" }`, `{ "kind": "archive", "url", "sha256"? }` `{ "kind": "npm", "package", "version"?, "registry"? }` or `{ "kind": "hosted", "name" }` | Fetches, pins the commit (or the file's SHA-256, which it mirrors first, or a hosted plugin's latest version), vets, and stores the package **unapproved and disabled** (201), with what the rules refuse in `review.refused`. A `hosted` source *offers* the latest version: when the hosted package is installed, it is re-pinned into a pending pin instead (still answered 201). A hosted package's view has `not_offered`, the latest version when neither its pin nor its pending pin is that version. A marketplace entry may be a `github`, `url`, `git-subdir`, `archive` or `npm` source (a `command` source is refused; a relative path only from a marketplace repository). An npm `package` is a registry name (with `@version` or `version`: an exact version or a dist-tag; `latest` by default) or an https tarball link. A package no approval can allow (its name, a path outside it, a symlink, an endpoint the egress check refuses) gets 422 with every problem. |
| `GET /`, `GET /:name` | The pin, the review (skills as `<name>:<skill>`, commands, agents, hooks, MCP servers, files), and any pending re-pin with its file diff. |
| `GET /:name/files`, `GET /:name/file?path=` (each with `pending=true` for the re-pin's) | Every file of the pin with its size, and one file's content for Settings to show before approval (#1029). Only a path in the pin's own file list is read, from the cached copy that hashes to the pin (read again from its mirror when it does not; never vetted for loading, so a refused package can be read). Text is cut at 64 KiB unless `full=true`; a file that is not UTF-8 is `binary` with no `content`. A built-in's files are read from the image. |
| `POST /:name/approve` with `{ "commit_sha", "bytes_sha256" or "version", "content_hash", "allow_refused"? }` | Approves exactly the pin the review showed. A mismatch is a 409. So is a pin whose `review.refused` is not empty, unless `allow_refused` is `true`: that loads the package as it is, its code running with the Claude credential in its environment ([security.md](security.md#plugin-packages)). |
| `PATCH /:name` | Gone (#4828). A package's switch is `PUT /api/v1/ai/capabilities/package:<name>` (#4757), which Settings uses; it enables an approved pin only, and the table enforces this with a `CHECK` too. |
| `POST /:name/repin` with `{ "ref"? }` | Fetches the new commit into a *pending* pin (for an npm package, `ref` is a version or dist-tag; an archive, a tarball link or a bare marketplace URL takes none and is fetched again; a hosted plugin takes none and is re-pinned to its latest version; an archive installed with its `sha256` is refused 409 `repin-fixed-sha256`, since it could only find the same file). The current pin keeps loading until the pending one is approved. |
| `DELETE /:name/pending`, `DELETE /:name` | Drop the pending re-pin; uninstall and evict the cache. |

Plugins are never updated automatically (issue #297). At most two fetches run at a
time, and one per package; another request gets 429.

### The assistant's hosted plugin tools (#6938)

The assistant writes and publishes hosted plugins with seven tools
([`agent/src/tools/hostedPlugins.ts`](../../agent/src/tools/hostedPlugins.ts), spec
`2026-11-21-hosted-plugin-feeds-design.md` §6.2). They call the API's
`/api/v1/hosted-plugins` routes with the agent's service credential, as every tool calls
the API; those routes are `api` routes, which take it.

| Tool | Tier | What it does |
|---|---|---|
| `hosted_plugin_list` | `read` | Lists the hosted plugins, or reads one with its draft's files, the caps and the draft against its latest version. |
| `hosted_plugin_file_read` | `read` | Reads one draft file as text. A file that is not UTF-8 gives its size and sha256 only. |
| `hosted_plugin_create`, `hosted_plugin_update` | `write` | Creates a plugin, or changes its description, category or tags. |
| `hosted_plugin_file_write`, `hosted_plugin_file_delete` | `write` | Writes one draft file as UTF-8 text (the route gets the raw bytes), or deletes one. Nothing loads from a draft. |
| `hosted_plugin_publish` | `outward` | Publishes the draft as the next version, then offers that version to the package model (§6.3 step 5): an install when no package has the name, else a re-pin into the pending pin. |

The file tools check each path with the API's own rules (`hosted_plugins/rules.py`
`check_path`) before they build the URL, and send no request for a path they refuse. A path
of `.` or `..` is not percent-encoded, so without this check `files/..` would resolve to
`DELETE /{name}/`, which the API redirects (307) to `DELETE /{name}`, the whole plugin. Every
backend call of the agent refuses a path parameter of `.` or `..` before it builds the URL
(`api/pathSegments.ts`: the typed client's `pathSerializer`, `crudFetch`, the order-cost post),
since mid-path such a segment reaches another route with no redirect at all
(`/orders/o1/items/../quote` is `/orders/o1/quote`, #7221). The backend client also follows
no redirect (`api/backend.ts`), a backstop (#7104).

`hosted_plugin_publish` parks for a person's approval, which names the next version and
the draft's changes (or, for a draft equal to the latest version, the version it offers).
The approved input also holds `draft`, the draft-diff's `draft_digest` (the draft's files,
its description and its latest version, `GET /api/v1/hosted-plugins/{name}/draft-diff`), and
the publish sends it as `?expect_draft=`. A draft written after the approval is refused 409
`draft-changed`, and nothing is published (#6931 review M3); the model then asks again.
In a session on Temporal, a call that sent no `draft` reads the draft's digest again at its
run, so a draft written after the approval hashes otherwise. The gate refuses that call
`NotApproved` as matching no approval, with the tool's `movedSinceApproval` advice, and runs
nothing (#7199, #7211). A call that sent its own `draft` is not read again: the publish's
`expect_draft` refuses it 409 `draft-changed`. A flow's call that sends no
`draft` binds the draft as the run page read it (`flowBinding`, backend
`flows/print_binding.py`); the run sends that digest as `expect_draft` (#7199).
Once approved, the call publishes, then offers the version in the
agent's own process (`offerHosted` over `PackageInstaller`, `ToolServices.hostedPackages`),
never through the UI-guarded package routes. A person still approves the version in
Settings before it loads. When the draft equals the latest version, the call publishes
nothing and offers that version only when no pin or pending pin names it, so a call again
after a failed offer offers it. The error says to call again only for a failure that may
pass; for a refusal (the package vetting, or a package of another kind under the name) it
says to fix the draft first. Deleting a plugin and moving a draft file have no tool:
they stay the Hosted plugins editor's.

### The marketplace feed (#6933)

The agent serves a marketplace feed of plugin packages to Claude Code sessions outside
ScadBuddy (spec `2026-11-21-hosted-plugin-feeds-design.md` §6.4, §6.7;
[`agent/src/routes/pluginFeeds.ts`](../../agent/src/routes/pluginFeeds.ts)). It reads its
data over the API's CRUD areas `plugin-feeds`, `hosted-plugins` and `package-mirrors`.

| Route | Who | What it does |
|---|---|---|
| `GET /api/v1/ai/plugin-feeds/{feed}/marketplace.json` | `/mcp`'s auth | The feed's `marketplace.json`: each package at its current approved pin. `Cache-Control: private, max-age=60`. |
| `GET …/{feed}/plugins/{name}/versions/{N}/{zip_sha256}.zip` | `/mcp`'s auth | A hosted package's listed version, only when the URL's number and sha256 are the listed ones and the bytes hash to it (else 404, or 502 for bytes that differ). `immutable`. |
| `GET …/{feed}/plugins/{name}/archives/{sha256}.zip` | `/mcp`'s auth | An archive or npm pin's zip, made from ScadBuddy's mirror and named by the served zip's sha256. `immutable`. |
| `GET /api/v1/ai/plugin-feeds/{feed}` | Read guard | Settings › Access & security › MCP access › **Plugin feed**: the feed's `marketplace_url`, the auth mode, and each package with whether it is listed and why not. |
| `PUT`, `DELETE /api/v1/ai/plugin-feeds/{feed}/packages/{name}` | UI only | Adds a package to the feed (201, or 200 when it was in it) or takes it out (204). |

**The feed follows `/mcp`'s auth.** Each request passes the same transport gates and
`authenticate()` as `/mcp`: the `sbmcp_` tokens of §4.1 (any tier), OIDC access tokens
while OIDC is on (§6a), and in `disabled` mode anyone, whatever the anonymous cap (§10;
every cap includes `read`). So an operator who revokes a token, changes the auth mode or
the anonymous cap, or turns OIDC on or off, changes who reads the feed too. Settings that
cannot be read fail closed.

**Both hosts.** The feed is reached on the LAN host and on the public URL, as `/mcp` is.
On the public URL, the ingress does no sign-in for `/api/v1/ai/plugin-feeds/`, `/mcp` and
`/mcp/workspace/`, so the agent's bearer check is the only gate (owner decision on
eh-homelab/clusters#4017, merged 2026-11-25). The zip URLs and `marketplace_url` are made from the origin the request came
on, not `SCADBUDDY_PUBLIC_URL`, because Claude Code sends a marketplace's `headers` only to
that origin.

**What is listed.** Only a package's current approved pin; a pending re-pin, a draft, an
unapproved package or a package not in the feed is 404 on these paths. A package approved
with `allow_refused` can be listed, and every client of the feed then runs its hooks and
MCP servers ([security.md](security.md#the-marketplace-feed-6933)).
A hosted zip read waits at most 120 s for the API (`HOSTED_ZIP_TIMEOUT_MS`, the
installer's deadline for the same route).

### Status

The session manager reads the enabled packages at the start of each turn
(`packagePlugins` in `SessionManagerDeps`,
[`agent/src/sessions/manager.ts`](../../agent/src/sessions/manager.ts)). A package that
cannot be loaded is reported in the session as a `plugin_unavailable` error, and the
turn goes ahead without it. `main.ts` passes `loadPackagesForRun(…)` to the
`SessionManager`, so every turn gets them, whether it was started from the panel's chat
socket, `POST /api/v1/ai/sessions` or the `sessions_*` tools (the comment on `sessions`
in `main.ts`).

A vetted package's http MCP servers are reached the way a remote plugin is, through the
loopback forwarder
([`agent/src/plugins/packages/mcp.ts`](../../agent/src/plugins/packages/mcp.ts)
`forwardPackageServers`, #2320). Each is registered as a plugin named
`plugin_<package>_<server>`, the name Claude Code gives a plugin's server. The forwarder
connects to the address the egress check passed, follows no redirect, starts no OAuth
discovery, adds the declared header itself (one at most) and marks results untrusted.
Before #2320, Claude Code started none of them, because `strictMcpConfig` was on. Their
URL and their one header (at most one) are checked as a remote plugin's registration is
(`normalisePluginUrl`, `validateHeaderName`, `validateSecret`), and `X-Forwarded-*` and
`Proxy-*` are refused. Claude Code loads every package without its own http entries: a
copy under `<state dir>/plugins-local/<hex>/<name>/` whose `.mcp.json` and manifest keep only
local servers, and that leaves out what the user switched off (`derivedPackage`, see
"Items and switches" below). A query that reads plugins' MCP configs (with
`strictMcpConfig` off, for an allowed package) refuses any
loaded plugin that still declares an http server (`harness/run.ts`). An allowed
package's local servers still start as declared.

**Turn tools (#2320).** A flow run's `tool('<server>__<tool>', …)`, and a session turn's
calls on Temporal (unified runtime plan Step 9.3, §1.2), reach a package's MCP
servers as turn tools, as a remote plugin's
([`agent/src/temporal/packageServers.ts`](../../agent/src/temporal/packageServers.ts)). The
copies the retired Python turn shared on the payload volume (`<SCADBUDDY_PAYLOAD_DIR>/plugins/`)
are swept until none is left. They are
named `plugin_<package>_<server>` and are outward. http ones go through the same
forwarder (above), and their forwarder URLs and headers are redacted like a plugin's. A
local one runs only for a package approved with `allow_refused`, started in the
package's folder with `PATH`, `HOME` and its declared `env`.

**Claude Code's own built-ins** (plan 2026-10-13 Step 9.6, decisions Q2 to Q4). Every
session's Claude Code process offers its own built-ins, each an item of the access source
`builtin:claude-code` in Settings › Tools & plugins
([`agent/src/access/nativeBuiltins.ts`](../../agent/src/access/nativeBuiltins.ts)):

| Tool | Default access |
|---|---|
| `Read`, `Glob`, `Grep`, `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate` | `read` |
| `Write`, `Edit`, `NotebookEdit` | `write` |
| `Bash`, `PowerShell` | `off` |
| `WebFetch`, `WebSearch` (the session's, below) | `outward` |
| `CronCreate`, `CronDelete`, `ScheduleWakeup`, `Monitor`, `Workflow`, `TaskStop` (the session's, below) | `write` |
| `CronList` (the session's, below) | `read` |

The last three rows are the session's own built-ins (`SESSION_BUILTINS`), served in place of
Claude Code's (below) and listed in the same source, so an admin sees and sets them there.
Every turn offers each one that is not `off`, whether or not a plugin package names it (#2726
R2; before, only a turn with an allowed package that named one got it). A session a flow run
started or forked (`sessions_start`, `sessions_fork` in the run's call) and a Workflow agent's
chat (`SessionManager.startChild`) keep no background tasks, nor does a session one of them
starts or forks through the `sessions_*` tools, nor a fork of any of them
(`ai_sessions.background_tools`), so their turns are offered `WebFetch` and `WebSearch` only,
whatever a package names. A turn a flow run sends (`ask_session`), or such a session sends,
to any other session gets only those two as well (`ai_sessions.turn_flow`); that session's
next turn from anyone else gets its own again. So does every turn on an agent without
Temporal or a database. The tiers:
`WebFetch` and `WebSearch` reach the internet, so each call asks first. `CronCreate`,
`ScheduleWakeup` and `Workflow` start turns or agents that spend after this one, and
`CronDelete` and `TaskStop` end them: each changes what the session keeps, so `write`.
`CronList` only reads it. A `Monitor` takes the stricter of its item and its source: a `ws`
source connects to a web host as `WebFetch` does, so `outward`; a `command` source runs a
shell where `Bash` runs, unsandboxed in the worker pod, so a turn gives it a command queue
only while `Bash` is on (a package switched it on, or an admin), and a call takes `Bash`'s
tier if it is stricter. With `Bash` off, its default, a `command` call is refused and a
Monitor watches a WebSocket only (`nativeBuiltins.ts` `monitorAccess`, `live.ts`).

- They run in the session's working directory (§13), the process's cwd. The permission
  seam refuses a file tool's path outside it: an absolute path elsewhere, `..`, a link
  whose target is outside, or a path, Glob pattern or Grep glob that starts with `~`. A Glob
  pattern or Grep glob that could reach `..` in any glob syntax is refused too, failing closed:
  one with `..` left once `\ { } , [ ] ( ) | ! @ + ? *` are taken out (`.{.,x}/*`,
  `[.][.]/*`); one whose brace and extglob alternatives, spelled out (at most 256), have a
  segment that could be `..`, reading each class that can match `.` as a `.` and `*` and `?`
  as wildcards (`.{x,.}/*`, `.[!x]/*`, `.@(x|.)/*`, and `.?`, `.*`, `*.*`); and one with group
  syntax left over or an unclosed `[` (`?.|x`). Checked against minimatch and picomatch on
  300,000 random patterns: none they read as `..` got through
  ([`agent/src/harness/confine.ts`](../../agent/src/harness/confine.ts), an input guard in
  both canUseTool and the PreToolUse hook). Claude Code expands a leading `~` to HOME, the
  state directory with its config and transcripts; Glob's and Grep's `path` reach the seam
  unexpanded and the tool expands them after (measured on Claude Code 2.1.310,
  `agent/test/nativeBuiltins.sdk.test.ts`; `$HOME` and `~user` were not expanded). A turn
  with no working directory is offered none of the file tools, and the seam refuses them.
  One directory outside it is open, to `Read` and `Grep` only (#5542): the session's own
  `<CLAUDE_CONFIG_DIR>/projects/<encoded cwd>/<session id>/tool-results/`. Claude Code saves a
  tool result too large to return inline there and tells the model to read it. The encoded
  cwd is the real cwd with each character outside `[a-zA-Z0-9]` made `-`. A name over 200
  characters is cut to 200, then gets `-` and the base-36 form of the absolute value of a
  signed 32-bit hash of the whole cwd (read from the bundled Claude Code 2.1.314; `confine.ts` `projectDirName`). The
  long-name value is measured on that binary and pinned in `agent/test/nativeBuiltins.test.ts`
  (#5588). The target's real path must be
  in that directory under the config dir's real path, so a link out, `..` and other sessions'
  results are refused, and so are the config, the transcripts and the credentials.
  A link swapped in between the check and the
  tool's own open is still followed; only a process the session runs (a Monitor command, an
  allowed package's `Bash`) can make one.
- A fork's working directory is its own, so its first turn resumes a transcript that names
  the parent's directory. When the transcript's newest entry ran in another directory than
  this turn's (a fork's first turn, or a moved `SCADBUDDY_SESSION_DIR`), the turn's prompt
  starts with a note that names the new directory, says the old one is not this session's and
  calls to it are refused, and asks for the same relative paths there (#5867,
  `agent/src/sessions/directoryNote.ts`). Hindsight's retain strips the note, so it is never
  kept as the user's words.
  Claude Code itself says only "Primary working directory: <new> (was <old>)", and with that
  alone the model read the parent's path first and the seam refused it. One path for every
  session, such as `/workspace`, cannot be made: the pod's sessions share one filesystem, a
  per-process mount is refused (below), and Claude Code takes the real cwd, so a link would
  not hide it.
- `Bash` and `PowerShell` are `off` because Claude Code's sandbox cannot run in the worker
  pod. Measured on 2026-11-01 in `scadbuddy-agent-worker` (read-only): `unshare --user
  --map-root-user --pid --fork id` works, but with `--mount` it fails with "cannot change
  root filesystem propagation: Permission denied" (AppArmor `cri-containerd.apparmor.d`,
  enforce), and the image has no `bwrap`. Unsandboxed, `Bash` could read the pod's
  environment and mounts (the `agent` credential's proof; no database URL or KEK since
  eh-homelab/clusters#3965) and every session's directory. A sandbox pod (#779) comes first.
- An `allow_refused` package's `builtinTools` only switch on a built-in that is `off` by
  default, at the package's own tier for it (`outward` by default, so each call parks).
  The source switched off, or the item's own row set to `off`, keeps it off whatever a
  package names. They no longer decide which built-ins exist.
- The task list. Measured on the bundled Claude Code (SDK 0.3.310): `TaskCreate` keeps it
  in `$CLAUDE_CONFIG_DIR/tasks/<session id>/<n>.json`, in neither the transcript nor the
  cwd. The config directory is the pod's own, so that path is a link to the session
  directory's `_claude/tasks/` (`stateDirs.ts` `linkTaskList`). The task files are then
  workspace files, written back with the directory and refilled at any pod's placement
  (`test/nativeBuiltins.sdk.test.ts`). Two things follow from that:
  - As workspace files, they show in the panel's Files and count toward the file and byte
    caps (§13). A write-back refused at a cap (`quota`) leaves out that task file, as it
    would any new file.
  - A placement removes every dot-file (`workspace/directory.ts`). That includes Claude
    Code's `.highwatermark` and `.lock` in the list, so after a move to another pod the id
    of a task already deleted can be given again. The tasks that remain keep their ids.
- **Breaking for package authors.** The retired durable turn's `builtin__<Name>` file and
  task tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `NotebookEdit`, the `Task*` tools,
  `ReportFindings`, `EnterWorktree`, `ExitWorktree`, `SendMessage`) and their `/workspace`
  paths are gone, and so is the old task list file `_claude/tasks.json`. A skill names
  Claude Code's own tools, with paths in the session directory.

The agent still provides these in place of Claude Code's, from the in-process `builtin`
server (`agent/src/builtins/server.ts`, `mcp__builtin__<Name>`), each `outward` by default:

- `WebFetch` fetches through `http_request`'s exchange (every hop egress-checked and
  pinned; a cross-host redirect is returned, as Claude Code returns it; http is not
  upgraded), converts the page with turndown and asks a small model (`haiku`) about it in
  a one-shot Claude Code query with no tools, on the session's credential (#2684). Claude
  Code's own WebFetch skips the egress check (decision Q2);
- `WebSearch` runs Claude Code's own WebSearch in a one-shot query that may make only the
  search asked for, and returns its result as it is.

The one-shot queries' cost is added to the session's `cost_usd`, which its budget reads,
as a turn counts Claude Code's own calls.

`CronCreate`, `CronDelete`, `CronList`, `ScheduleWakeup`, `Monitor`, `Workflow` and `TaskStop` are kept by the
session (`agent/src/background/`). Claude Code keeps its own jobs in its
process ("Session-only (not written to disk, dies when Claude exits)"), which a turn
ends, so every turn gets these in place of its own (`mcp__builtin__<Name>`, the
`builtin` in-process server, `sessions/turnRunner.ts`), at the access in the table above. Each task is a row of
`ai_background_tasks` and what fires it on `agent-tools`, which carries only the id: a
recurring cron job is a Temporal Schedule `bgtask-<session>-<id>` (its cron in the task's
timezone, ending at its expiry) whose every fire is a short `BackgroundFire` workflow
(`background/temporal.ts`, unified runtime plan Step 9.8; jobs made before it are converted
at start, and an hourly pass ends any job whose last occurrence before its expiry was
missed). A job with no occurrence before its expiry (a monthly one, say) is not kept.
A cron takes numbers, `*`, ranges, steps, lists and month or day names. `L`, `W`, `#` and
`?` are refused, because Temporal refuses them or reads them differently. A job stored with
them before keeps its timer workflow until it expires. A job whose day
fields are both restricted is two Schedule expressions, so it fires when either day field
matches, as standard cron does (`background/schedule.ts` `scheduleCrons`). A fire's
payloads are its task id and outcome only, so they are not sealed. Any other task is a `BackgroundTask` workflow `bgtask-<session>-<id>`
(`temporal/backgroundTask.ts`). When the task is due it sends
the prompt as the session's next message, as the one who made it and only while they
still own the session, once the session is idle (asked again every 30 s; a cron
occurrence is given up after an hour busy). Bounds: 10 active tasks per session;
recurring cron jobs expire after 7 days, as Claude Code's; one wakeup at a time, clamped
to [60, 3600] s. Cron times are in the agent's timezone (`TZ`, UTC unless the
deployment sets one), which every answer names. The panel lists a session's running tasks
above the conversation and its owner cancels them (`routes/backgroundTasks.ts`). A
task's workflow is `bgtask-<session id>-<task id>`, which both payload codecs seal under
the session's data key; archiving the chat or marking it done ends its tasks, and
`forgetSubject` ends them and terminates their workflows before it deletes the key.

A `Monitor` is a task of the same kind whose source runs as one heartbeating activity: a
command (only while `Bash` is on, above) in the session's directory on the
replica that ran the turn (`agent-tools.<hostname>`, `background/monitor.ts`), or, where a
sandbox is set up, in the session's sandbox pod (#5916): there the command runs in a
background slot of the pod's exec server, and the activity on the replica that ran the turn
only follows its output and brings its files back at its end
(`background/sandboxSource.ts`; [security.md](security.md), "Bash and PowerShell in a
sandbox pod"), with the same caps as below; a
WebSocket on any agent (egress-checked, loopback refused, and connected only to the addresses the
check passed, with no redirect). A line is cut at 8000 characters and the rest of it
dropped, and so is a batch, so a command that never writes a newline holds no more. The
command gets a shell's environment only (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ`, `TERM`),
never the service's. As Claude Code's: stdout lines within 200 ms are one event, exit ends
the watch with its code, it expires after `timeout_ms` (default 5 minutes, at most 30),
and more than 200 events stop it. Each event is a row of `ai_background_events`; the
source signals the workflow, which sends the undelivered ones, as Claude Code's
`<task-notification>` blocks, redacted of every saved credential and inside the
untrusted-data envelope every tool result gets
(what a command prints or a socket sends is data, never the user's words), as the
session's next message once it is idle (Claude Code
shows them mid-turn; here they wait for the turn to end), and the watch's end last.
One message carries at most 64k characters of events (`DELIVER_MAX_CHARS`, `store.ts`)
and says how many follow; the rest go in the next once the session is idle again.
A command runs on one replica's queue, so a rollout that replaces that
pod ends it as `failed` (its heartbeat stops and it is not retried): re-arm it after a
deploy. A WebSocket is not tied to one pod this way.
A `Workflow` is a task of the same kind too (Claude Code's tool, its texts measured on
2.1.296). Its script runs as one heartbeating activity on any agent (`wf_run`), in
QuickJS compiled to WebAssembly (`background/workflowRunner.ts`), never in the service's
own JavaScript: a script is model-written code, and Node's `vm`, Temporal's workflow
sandbox included, is not a boundary. Inside it there is no `process`, `require`, `fetch`,
file or clock (`new Date()`, `Date.now()` and `Math.random()` throw, as Claude Code's
do), memory is capped at 64 MiB, and a stretch that runs 5 s without awaiting is
stopped. Each `agent()` is a chat of its own under the session (`SessionManager.startChild`,
`background/workflowAgents.ts`): its budget is the lineage's, as a fork's, owned by whoever started the workflow, so its tool calls park in the gate as
theirs do. Its task is framed as Claude Code's harness frames it, its instructions are
Claude Code's for a workflow subagent, and its result is its final reply; with
`schema`, the JSON object it replies with, checked (`z.fromJSONSchema`) and asked for
again twice at most. At most 4 run at once and 50 in all, and a run expires after 6 hours.
An agent's `model` and `effort` are its chat's own (`ai_sessions.agent_model`,
`agent_effort`, read by its turns in place of Settings');
`agentType` names the plugin's subagent definition (`agents/<name>.md`) the chat's turns run
as: the definition passed in `agents` and named by `agent` (`harness/agentDefinitions.ts`;
Claude Code 2.1.296 does not take a plugin's own agent for the main thread, measured); `general-purpose` is none, and an
unknown name fails the call with the list there is; `isolation: 'worktree'` fails
the call as `EnterWorktree` does, the workspace being no git repository. Each result is
journalled (`ai_workflow_calls`, by the call's key and occurrence), so a retry of the
activity after its worker died, and `resumeFromRunId`, answer the calls already made.
Every child chat a run starts is recorded (`ai_workflow_children`); an attempt first ends
(interrupts and marks done) the ones an earlier attempt left open and no journal row names,
since a worker that died never ran its agents' cleanup (#3395).
The script is kept at `_claude/workflows/<name>-wf_<id>.js` in the session's working
directory, the path the model is told (Claude Code's own Read and Edit reach it there),
which the turn's write-back records in the workspace; without a working directory, in the
workspace itself (#5162). `scriptPath` reads the directory's copy first, then the
workspace's; `workflow({scriptPath})` inside a script runs on any worker and reads the
workspace's, so it sees a native edit, and a script launched in the same turn, only once
that turn wrote it back (at a park or its end): until then it fails "no workflow script".
A copy the write-back refuses (the workspace caps) never reaches the workspace, so a later
turn on another pod finds no script there, and the model is told to pass it inline. The
copy is written only to the directory because a workspace copy written mid-turn would win
over a later edit in that turn (`workspace/directory.ts` `writeBack`). A path relative to
the directory, one in it (`sessionWorkDir`, the same on every replica), and an earlier
build's `/workspace/…` are read; no other absolute path. Its end is Claude Code's
`<task-notification>`, sent as a monitor's events are.
`PushNotification` is not provided yet, and the session says so. Skill shell injection
is off (`disableSkillShellExecution`, `harness/options.ts`) except for an allowed
package (`vet.ts` refuses it everywhere else), and then runs only with `Bash` offered
(run.ts `builtinTools`). Each query touches the `plugins-local/` copy it loads; every replica removes, once an hour, the copies
on the volume and its own `plugins-local/` copies that nothing has touched for 7 days,
and copies left half-made for an hour (`sweepPackageCopies`, #2395; a copy is moved aside and checked again before it goes, so a turn sharing it at that moment keeps it). An enabled package
is shared again at its next turn.

### Items and switches (#4757)

Each part of a package is an item of its capabilities source `package:<name>`, with its
own `ai_access` row (spec
[§4.2](../superpowers/specs/2026-10-18-settings-and-tool-access-design.md), §4.4). The
user sets them in Settings › Tools & plugins → Packages
([`frontend/src/components/settings/PluginPackages.tsx`](../../frontend/src/components/settings/PluginPackages.tsx)).

- **Item ids come from the source**, as the runtime keys them
  ([`agent/src/access/items.ts`](../../agent/src/access/items.ts),
  `packageItems` in [`agent/src/plugins/packages/vet.ts`](../../agent/src/plugins/packages/vet.ts)):
  `skill:<name>`, `subagent:<name>` (a nested agent is `dir:name`),
  `hook:<event>:<id>` and `builtin:<Tool>`. A hook's id is the first 16 hex digits of the
  sha256 of the canonical JSON of its event, matcher and handler (`hookId`). Two
  byte-identical hooks under one event and matcher share one id and one access. A package
  that is one skill (no `skills` path) is the skill `rootSkillName(<package name>)`.
- **Commands are skill items.** Claude Code runs a plugin's slash command through the Skill
  tool, so a skill and a command of one name are one item. Measured on Claude Code 2.1.310
  (the `claude` binary that SDK 0.3.310 bundles, read with `strings -n 20`; the comment on
  `skills` in `vet.ts`).
- **Names over 1024 UTF-16 units are refused.** A skill or subagent name, or a frontmatter
  `name`, longer than `ALIAS_KEY_CAP` (1024) is a fatal vet problem (`listingProblems` in `vet.ts`):
  no approval allows it. A pin approved before this check, with such a name, stops loading
  until it is re-pinned. So the call rule below never compares a cut name.
- **Listing budgets.** One package's items and aliases may take at most 256 KiB of UTF-8
  (`LISTING_ITEMS_BUDGET`), else vet refuses it. All of a turn's packages may take at most
  1 MiB (`LISTING_PACKAGES_BUDGET`, half Temporal's payload limit). Packages are taken in
  name order: one that would take the total past 1 MiB is not loaded, and the turn says
  so; the others still are. `loadPackagesForRun`
  ([`install.ts`](../../agent/src/plugins/packages/install.ts)) decides this once per turn.
- **The derived copy.** A turn loads a copy of each package that leaves out its http
  servers and every hook, skill, subagent and local server that is off
  (`derivedPackage` in [`agent/src/plugins/packages/derived.ts`](../../agent/src/plugins/packages/derived.ts)).
  The copy is first checked against the pin's hash, then made, then named by its own hash:
  `<root>/<hex>/<package name>`. So two turns with different access to one pin each get
  their own copy. The folder carries the package name because Claude Code 2.1.310 names a
  root skill with no frontmatter `name`, and a plugin with no manifest name, by its folder
  (the same `strings` read, comment at the top of `derived.ts`). A copy already there is
  kept only while it hashes to the fresh copy.
- **Re-pins.** A row is kept while the new pin has its item. A hook keeps its id, and so its
  access, while its event, matcher and handler do not change. A changed or new hook gets a
  new id, so it is back at its default (`on`), and the re-pin's review marks it "New since
  you last reviewed". `pruneStaleRows`
  ([`agent/src/plugins/packages/store.ts`](../../agent/src/plugins/packages/store.ts)) runs
  in every package write's transaction. It deletes the rows of items and servers the pin
  lost, and the listings of servers it lost. A review stored by an older vet cannot name
  its items, so for it no item row is deleted. Rows an older replica's approval leaves go
  with the next write to that package by this code; there is no sweep.
- **Skill, Agent and Task calls are judged per call.** A call that names
  a skill or subagent that is off, or one of a package that is switched off, is refused
  from its next call, at the permission seam
  ([`agent/src/access/live.ts`](../../agent/src/access/live.ts); the rule `offCallItem` is
  pinned by the `calls` set of `agent/test/fixtures/access-vectors.json`). The call's name is read as Claude Code
  2.1.310 reads it (the comments on `calledName` and `agentTypeForm` in `items.ts`):
  - Skill: trimmed by JavaScript's `trim()` set, one leading `/` dropped, then matched
    exactly, by name or alias.
  - Agent and Task: matched exactly; else every subagent whose name is equal after NFKC,
    lower case and without white space, dashes or underscores. The call is refused when
    any match it reaches is off.
- **Hooks change per turn.** No SDK option drops one plugin hook from a
  running query (spec §2), so a hook switched off is left out of the next turn's copy.
- **Built-ins.** Claude Code's own built-ins, and the session's own, are items of `builtin:claude-code` (§9). For a
  pin approved with `allow_refused`, each Claude Code built-in it names is also an item
  `builtin:<Tool>`, with a tool's access; for one of `builtin:claude-code`'s it counts only
  while that item is `off`, as the switch that turns it on. Where several packages of the
  turn name one built-in, the strictest wins (`off` > `outward` > `write` > `read`), and a
  package that names it with no row counts as `outward` (`strictest` in `items.ts`). Each
  call takes its access as it is then, at the permission seam; an outward one parks for
  approval on the session's gate (§1.2).
- **Package servers.** Each server is a child source `package:<name>/mcp:<server>`,
  on by default while the package is approved. A server switched off is hidden at turn
  start and refused per call, fail closed: by the forwarder
  ([`agent/src/plugins/forwarder.ts`](../../agent/src/plugins/forwarder.ts)), by
  `turn_tool_tier` and by the turn activity
  ([`agent/src/temporal/turnTools.ts`](../../agent/src/temporal/turnTools.ts)). A read
  that fails refuses the call. Every path refuses it in one sentence
  (`toolOffReason` in [`agent/src/access/items.ts`](../../agent/src/access/items.ts)). A
  tool set off, a served built-in switched off, or a tool its server no longer lists is
  refused at `turn_tool_tier`, never parked. An allowed package's local (stdio) servers
  take the same switch and stored tool access (`localPackageServers` in
  `packageServers.ts`; a turn's copy leaves an off one out). Their tools are not listed on
  the page, since that would start the package's process outside a turn; until set, they
  are `outward`. "List tools" lists an http server's tools
  (`POST /api/v1/ai/capabilities/{source}/refresh`).
- **Server names.** Claude Code names a package server's tools after
  `plugin_<package>_<server>`. Two servers that give one name are both refused, and so is
  one whose name holds `__`, which splits a tool name: "…has a name that cannot be
  offered" ([`agent/src/plugins/packages/mcp.ts`](../../agent/src/plugins/packages/mcp.ts)
  `collisionProblem`, `unofferableNameProblem`).
- **Capabilities.** A source's switch folds onto its items: while it is off, each item
  reads `off`, saying why, and keeps its own choice in `own_access`
  ([`agent/src/access/capabilities.ts`](../../agent/src/access/capabilities.ts) `switched`).
  A package that a turn would not load reads off, with `problem` saying why (refused at
  load, past the listing budget, named as a built-in). One whose load check has not
  answered yet reads `checking`, with every item off
  ([`agent/src/access/packageProvider.ts`](../../agent/src/access/packageProvider.ts)
  `stateOf`). The page reads the tree again while anything is `checking`, after 1, 2, 4
  and 8 s, then every 10 s, 125 s in all; then it says "Still checking…" with a Retry
  button (`POLL_DELAYS` in
  [`frontend/src/components/capabilities/useCapabilities.ts`](../../frontend/src/components/capabilities/useCapabilities.ts)).

**Rolling deploy.** Every write lands in `ai_access` or `ai_plugin_packages`, which old
and new replicas read, so none is lost. An older replica ignores the new switches and
items until it is replaced.

Settings has an "Assistant plugins" area with two sections: "Plugin packages"
([`frontend/src/components/settings/PluginPackages.tsx`](../../frontend/src/components/settings/PluginPackages.tsx))
and "Plugins", the list of `/api/v1/ai/plugins`
([`RemotePlugins.tsx`](../../frontend/src/components/settings/RemotePlugins.tsx)): ScadBuddy's
own tool set first (#1953, `built_in: true`; `scadbuddy` is every registry tool, from
[`agent/src/plugins/builtInTools.ts`](../../agent/src/plugins/builtInTools.ts)), then the
remote MCP plugins. A built-in tool's access is changed in Settings › Tools & plugins
(`/api/v1/ai/capabilities`, below); `PATCH /plugins/{name}` takes none of it (#4828). The overrides are
`ai_access` rows (`builtin:scadbuddy`, or `builtin:browser` for the browser tools; see
"Tool access" below), applied at the
harness seam, on `/mcp` and in the ToolCall activities, which read the tool's access again
as they run (`toolCallActivities` in
[`agent/src/temporal/toolActivities.ts`](../../agent/src/temporal/toolActivities.ts)). So a
tool raised to `outward` parks, and one lowered stops parking, from its next call.
Adding, removing,
testing or re-pointing a built-in answers 409 with `built_in: true`.
You install, review, approve and re-pin packages there. The approval dialog shows the
full commit SHA and content hash, and you must tick a confirmation before it sends
exactly those values. Install, approve, re-pin and remove are user-only (`USER_ONLY`), so
the in-page agent's `click` and `fill` refuse them: they decide which code is trusted. A
package's switch and its items' selects are not, as every access control on the page is
not (#4208). The area follows the assistant's
availability (`useAiAvailability()`), so it is hidden in production builds until the
agent service is deployed.

## 10. MCP auth mode

The `/mcp` auth mode and the anonymous cap are `ai_settings` keys, never environment
variables (spec §8.3, §9). They are read on every `/mcp` request by
`mcpAuthSettings()` in [`agent/src/auth/authenticate.ts`](../../agent/src/auth/authenticate.ts),
so a change applies to the next request on every replica, with no restart:

| Key | Values | Unset |
|---|---|---|
| `mcp_auth_mode` | `"bearer"`, `"disabled"` | `"bearer"` |
| `mcp_anonymous_cap` | `"read"`, `"write"`, `"outward"` (used in `disabled` mode only) | `"outward"` |

`oidc` is not chosen with this key: it is on while the OIDC configuration (`mcp_oidc`,
[§6a](#6a-mcp-sign-in-with-oidc)) is enabled, and then it wins over `mcp_auth_mode`, even
over `"disabled"`. A stored `"oidc"` without an enabled configuration reads as `bearer`.

A value outside those lists fails closed: `bearer`, or a `read` cap. While the mode is
`disabled`, the agent logs `mcp auth: MCP auth is DISABLED ...` with the cap. It logs
this once, and again after any change to either key.

Change them in Settings › Access & security › MCP access › **Auth mode** (shown where AI is available, beside
the access tokens), which calls `GET`/`PUT /api/v1/ai/mcp/auth`
([`agent/src/routes/mcpAuthMode.ts`](../../agent/src/routes/mcpAuthMode.ts)). The
choice is "Require an access token" (`bearer`) or "Allow calls without a token"
(`disabled`), plus the access an anonymous caller gets. Allowing calls without a token,
or raising the anonymous access while they are allowed, asks for a confirmation first.
While OIDC is enabled the section says so: OIDC applies whatever is stored here, and the
stored choice (still confirmed) applies once OIDC is turned off.
That confirmation is in the UI only; the route does not require it (a server-side
approval for settings writes is #258). `PUT` writes both keys in one transaction, only if
they still hold what the page showed (otherwise `409`, and the page reloads them), logs
`mcp auth: mcp_auth_mode set to … (was …; from <client> via <ingress>)` as soon as it
commits, and is guarded like the other Settings
writes (the UI's origin through the HTTPS ingress). It does not set `oidc`, which is
switched on with its own configuration once the discovery check passes (#262). The
database still works when the UI does not, e.g. to recover. Each value is a JSON
string:

```sql
INSERT INTO ai_settings (key, value) VALUES ('mcp_auth_mode', '"disabled"')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
-- back to the default:
DELETE FROM ai_settings WHERE key = 'mcp_auth_mode';
```

Outward tools still need a human approval in the UI in every mode (spec §8.2; see
[security.md](security.md#mcp-prepareconfirm-on-the-approval-store)).

The mode and the cap also govern the plugin feed, `/api/v1/ai/plugin-feeds/*` (§9,
[The marketplace feed](#the-marketplace-feed-6933)): in `disabled` mode anyone on the LAN
reads it.

## 11. Automatic Hindsight memory

When a session's turn loads an enabled remote MCP plugin named `hindsight` (#297,
`ai_plugins`), the agent recalls and retains memory itself instead of leaving it to the
model. In production the model called `recall` once and `retain` never across four
sessions. The code is [`agent/src/memory/hindsight.ts`](../../agent/src/memory/hindsight.ts),
a port of `create_memory_hooks` in Hindsight's Claude Agent SDK integration
([`hooks.py` @ eb021da3](https://github.com/vectorize-io/hindsight/blob/eb021da3b2501911e4b57c82b3de1123572a200e/hindsight-integrations/claude-agent-sdk/hindsight_claude_agent_sdk/hooks.py)),
registered as in-process SDK hooks by `harness/run.ts`. The API
base and bank come from the plugin's URL (`…/mcp/<bank>/` gives
`/v1/default/banks/<bank>/…`), and requests carry the plugin's stored header to the
address the plugin check pinned, with no redirects (`agent/src/http/pinned.ts`, shared
with the forwarder).

- **Recall** (`UserPromptSubmit`): the prompt is the query, and the top five memories
  are added as `additionalContext`, wrapped as untrusted data (#258). It gives up after
  10 s (`RECALL_TIMEOUT_MS`; prod's bank answered in 4.2 to 8.8 s on 2026-11-09, #5866);
  on a timeout or error nothing is added and the failure is logged.
- **Turning recall off** (#11559). Settings › Assistant › Memory & notifications (Memory),
  **Add memories to my messages**, writes `ai_settings` `memory_recall_enabled` through
  `PUT /api/v1/ai/settings/memory`. It is on when unset, and every turn reads it into
  `autoRecall`, so a change applies from the next message. Off, the turn has no recall hook:
  no request goes to the bank and nothing is added to the message. The retain below and the
  `hindsight` plugin's own tools are not affected; turning the plugin off in Settings › Tools
  & plugins stops all three. Memories added to earlier messages stay in those conversations.
- **The recall query's length** (#2655). Only the start of the redacted query is sent:
  `recallMaxQueryChars` characters (code points, so a non-BMP character is never split),
  800 by default and `0` for all of it. This is the Claude Code Hindsight plugin's
  setting of the same name (env `HINDSIGHT_RECALL_MAX_QUERY_CHARS`, `query[:max]`).
  Settings › Assistant › Memory & notifications (Memory) writes it to `ai_settings`
  `memory_recall_max_query_chars` through `PUT /api/v1/ai/settings/memory`
  ([`agent/src/routes/memorySettings.ts`](../../agent/src/routes/memorySettings.ts)), and
  every turn reads it. The bank's own limit is in tokens,
  `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS` on the Hindsight server (default 500, counted
  with tiktoken), which refuses a longer query with HTTP 400 `Query too long: N tokens
  exceeds maximum of M`. Since the two are set apart (and punctuation-dense text such as
  pasted OpenSCAD runs about one token per two characters), such a refusal is retried
  once with the query cut to its length × M/N, less a fifth, or to half when the reply
  does not give both numbers, and logged. A second refusal is an ordinary recall failure.
- **Retain** (`Stop`): the session's user and assistant text (tool results left out,
  secrets redacted) is upserted as one document, `conversation:<session_id>`, so every
  turn replaces the same document. It runs in the background and never fails or delays
  the turn; a failure is logged. On a session's first turn the transcript file does not
  exist yet when Stop fires, so that turn retains the prompt and the final reply, and
  the next turn's upsert carries the whole session.
- **Tool results** (`PostToolUse`): off unless `retainOnTools` names tools.

Upstream's knobs are kept as `MemoryHookConfig` (`DEFAULT_MEMORY_HOOK_CONFIG`). One is
ScadBuddy's own: `retainMode` is `'transcript'` (the default, above) or `'result'`,
upstream's behaviour of retaining only the last result with no document id.

Every session is an AgentSession (plan 2026-10-13 Step 6.3), whose turn runs in the
agent with these hooks, as above. The retired Python turn's `memory_recall` and
`memory_retain` activities (#2320) were removed in plan Step 8.2.

## Tool access (`ai_access`, #2171)

One table holds what the user set for every tool, hook, skill and subagent the assistant
can use ([spec §4](../superpowers/specs/2026-10-18-settings-and-tool-access-design.md), §4.1 to §4.3). The user sets it in Settings › Tools & plugins.

- One row per (`source`, `item`). The sources are `builtin:scadbuddy`, `builtin:browser`,
  `builtin:http`, `builtin:own-plugin`, `remote:<name>`, `package:<name>` and
  `package:<name>/mcp:<server>` (`agent/src/access/model.ts`).
- Item `*` is the source switch: `on` or `off`. Built-in sources and package servers
  (`package:<name>/mcp:<server>`) are on until turned off; a server is offered only while
  its package is approved and enabled. Remote plugins are off until turned on
  (`enabledByDefault` in `agent/src/access/resolve.ts`). A package's own switch is not a
  `*` row: it is `ai_plugin_packages.enabled`, served as the package source's `enabled`
  (#4757, [`agent/src/access/packageProvider.ts`](../../agent/src/access/packageProvider.ts)).
- `builtin:browser`'s switch holds at every gate (#4757): while it is off, every browser
  tool is `off` at the seam, on `/mcp`, in the ToolCall activities and in flow runs
  (`registryOverrides` in `agent/src/access/resolve.ts`).
- In `package:<name>` and `builtin:own-plugin`, an item's kind is its prefix
  (`agent/src/access/items.ts`): `skill:<name>`, `subagent:<name>` and
  `hook:<event>:<id>` take `on` or `off`; `builtin:<Tool>` takes a tool's access. A
  plugin's commands are `skill:` items, since Claude Code runs them through the Skill
  tool (measured on Claude Code 2.1.310; see §9, "Items and switches"). A built-in named
  by several packages of a turn takes the strictest of their accesses, and a package that
  names it with no row counts as `outward`. So this rule is stricter than a tool's: an
  unset built-in asks first.
- Any other item is a tool, with `off`, `read`, `write` or `outward`. A tool with no row has
  its declared tier. The user may set it above or below that tier, with one exception.
  On the registry sources (`builtin:scadbuddy`, `builtin:browser`), a row that the copy
  migration wrote (`updated_by` is `migration:2171`) counts only when it is `off` or above
  the declared tier. A copied lower tier is ignored, because the old registry overrides
  could only raise (`toolAccess` in `agent/src/access/resolve.ts`). A row the
  user writes later counts in either direction.
- `on` is also allowed on a single item, but only in `package:*` sources and in
  `builtin:own-plugin` (its skills, subagents and hooks). The table's CHECK enforces this
  (`backend/scadbuddy/migrations_agent/20261026T2200Z_access.sql`).
- A source's switch folds onto its items when they are read: while it is off, each reads
  `access: off` with a reason, and `own_access` keeps the item's own choice, which its
  select shows and edits and Reset resets (`switched` in `agent/src/access/capabilities.ts`).
  A write sets the item's own row; it may be written while its source is off.
- Only overrides are stored. The resolver reads the rows at each call, so a change applies
  from the next call, in either direction, also in a turn or flow run under way
  (spec §4.4; `agent/src/access/resolver.ts`).
- The same access holds from every caller: main agent, subagent, a turn, a flow run and
  `/mcp` (spec §4.1, §4.5).
- The old keys no longer decide. These are `ai_settings` `builtin_tools.scadbuddy`,
  `scadbuddy_plugin_enabled`, `http_request_enabled` and `printer_camera_enabled`, and
  `ai_plugins` `enabled`, `tool_tiers` and `disabled_tools`. Migration
  `backend/scadbuddy/migrations_agent/20261026T2200Z_access.sql` made the table.
  `20261026T2201Z_access_copy.sql` copied the old values into it (`updated_by` is
  `migration:2171`). `20261030T1020Z_access_drop_mirrors.sql` (#4828) dropped the two mirror
  triggers and deleted the four `ai_settings` keys (and the stray `builtin_tools.claude`). The agent writes `ai_access` only.
  `20261101T1527Z_access_drop_columns.sql` (#5014) dropped the three `ai_plugins` columns and
  deleted the four keys again, for those that older replicas wrote after the first delete.
  Rolling the agent back past #4838 is not supported: that build
  reads the deleted keys as absent, which means on. Rolling back to a build that names the
  dropped columns (any build before #4828) is not supported either: its plugin reads and writes
  fail. Build `sha-7626da9` and later are safe. The copied `migration:2171` rows stay.
  See [`20261026T2201Z_access_copy.sql`](../../backend/scadbuddy/migrations_agent/20261026T2201Z_access_copy.sql),
  [`20261030T1020Z_access_drop_mirrors.sql`](../../backend/scadbuddy/migrations_agent/20261030T1020Z_access_drop_mirrors.sql)
  and [`20261101T1527Z_access_drop_columns.sql`](../../backend/scadbuddy/migrations_agent/20261101T1527Z_access_drop_columns.sql).
- The printer camera is the access of `get_printer_camera` (`builtin:scadbuddy`): `off`
  replaces the old switch (spec §4.2, #1911). The old route `/api/v1/ai/settings/printer-camera`
  is gone (#4828): change it in Settings › Tools & plugins, or with
  `PUT /api/v1/ai/capabilities/builtin:scadbuddy/items/get_printer_camera`.

### The capabilities API

Settings › Tools & plugins reads and writes `ai_access` through seven agent routes
([`agent/src/routes/capabilities.ts`](../../agent/src/routes/capabilities.ts), over
`agent/src/access/capabilities.ts` and `agent/src/access/providers.ts`; spec §4.6):

| Route | |
|---|---|
| `GET /api/v1/ai/capabilities` | `{ sources }`: every source with its items (`id`, `kind`, `name`, `harness_name`, `label`, `description`, `default`, `access`, `own_access`, `overridden`, `allowed`, `fixed`, `reason`, …), its `enabled` and `switchable`, its `problem` and `checking` (a package's load check), its `children` (a package's servers), its `options_route` and, for a remote plugin or a package server, `listed_at`. The sources are the five built-ins (`builtin:claude-code` among them, Step 9.6), each remote plugin, and each installed package `package:<name>` with a child `package:<name>/mcp:<server>` per server; a package is `switchable` only once its pin is approved |
| `GET /api/v1/ai/capabilities/{source}` | one source |
| `PUT /api/v1/ai/capabilities/{source}` | `{ "enabled": true\|false }`: the source switch (item `*`); 409 on a source that is not `switchable` |
| `GET /api/v1/ai/capabilities/{source}/items/{item}` | the item with its input and output schemas, annotations, the raw listed entry and what the caps `omitted` |
| `PUT /api/v1/ai/capabilities/{source}/items/{item}` | `{ "access": … }`: `off`, `read`, `write` or `outward` for a tool or a built-in; `on` or `off` for a hook, skill or subagent. Choosing the default deletes the row. 400 on an access the kind does not take, 409 on a `fixed` item or one outside `allowed` |
| `DELETE /api/v1/ai/capabilities/{source}/items/{item}` | back to the default |
| `POST /api/v1/ai/capabilities/{source}/refresh` | `{ test, source }`: a remote plugin's connection test (without its `tools`: they are the source's items) and its source after it. A good test stores the listing (`testAndList` in `agent/src/routes/plugins.ts`, shared with `POST /plugins/{name}/test`, one at a time per plugin across replicas; a second is 429 with `Retry-After`, as is a fifth test at once on one replica; 503 when the database is unreachable). For a package's http server (#4757), the same test through the forwarder, stored in `ai_tool_listings` (`listPackageServer` in `agent/src/plugins/packages/listing.ts`); refused, with no connection, for a server a turn would not offer (its package off, unapproved, not loadable or still `checking`, the server switched off, or its name refused; `listingRefusal` in `agent/src/access/packageProvider.ts`), and 409 for a local server, which only a turn starts. 409 on a source that lists no tools |

- A source or item id is one percent-encoded path segment (`remote%3Ahindsight`). An
  unknown one is 404. Every other write answers the source as it is after the write.
- The refusals: 400 (a bad body or access), 403 (a guard), 404, 409, 413 (a body over
  4 KiB), 429 (a test already running), 502 (a refresh whose test failed with any other status,
  `refresh` in `agent/src/access/providers.ts`) and 503 (the API does not list the agent's CRUD areas yet), each as `{ detail }`.
- The guards are the plugin routes' guards (`agent/src/routes/guard.ts`): reads behind
  `uiReadProblem`, writes and the refresh behind `uiRequestProblem`, JSON bodies of at
  most 4 KiB (`jsonBodyLimit`). These are the user's settings writes. No agent tool
  calls them (`AGENT_ROUTES` in `agent/src/tools/coverage.ts`): the in-page assistant
  changes an access only by working the page a person has open, through the browser
  bridge (#4208).
- Built-in writes go through `AccessStore` (`agent/src/access/store.ts`), which audits
  them and sends the warm eviction. Remote writes go through `PluginRepo`
  (`agent/src/plugins/registry.ts` `setToolAccess`) under the plugin's row lock. They record the writer in
  `ai_access.updated_by` (`browser:browser` from the page, `updatedBy` in
  `agent/src/access/store.ts`) and are not audited, as remote plugin writes are not.
- A remote tool's label is its MCP `title`, else `annotations.title`, else its name
  ([MCP tools, "Tool"](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#tool)).
  Claude Code renames a tool name's characters outside `[A-Za-z0-9_-]` to `_`
  (`harnessToolName`), so a renamed tool is `allowed: ["off", "outward"]`, and tools
  that collide on one harness name are both `fixed` `off`.
- A listing is kept in `ai_tool_listings`: each `tools/list` entry once, as the server
  sent it, with its parts derived when read (`agent/src/access/listings.ts`). The caps
  (`LISTING_CAPS`): 512 tools, a name of at most 128 characters (a longer one is
  dropped), a title of 1,024, a description of 8,192, 64 KiB of JSON per schema, 16 KiB
  for the annotations and for the other fields together, and 2 MiB per listing. Over the
  listing cap the other fields go first, then the output schemas, the input schemas,
  the annotations and the descriptions. If the listing is still over the cap with only
  names and titles left, then from the first tool whose title no longer fits, every tool
  keeps only its name. Each removal is named in the tool's `omitted`.
- The page asks one confirmation line when a choice ranks below the item's default
  (`off` < `read` < `write` < `outward`; a by-call default such as `http_request`'s ranks
  as `outward`), and nothing more. The routes ask nothing: a write takes effect from the
  next call.

## 12. The HTTP request tool (#827)

Session turns get an `http_request` tool ("curl"; `agent/src/harness/httpRequest.ts`)
unless Settings › Tools & plugins turns it off. It is on by default; the
switch is the `ai_access` row (`builtin:http`, `*`) (`off` turns it off),
written by `PUT /api/v1/ai/capabilities/builtin:http`
([`agent/src/routes/capabilities.ts`](../../agent/src/routes/capabilities.ts)); the old
`/api/v1/ai/settings/http-request` route is gone (#4828). The turn's tool
list is fixed when the turn starts (`agent/src/sessions/turnRunner.ts`), so turning the
tool on or off changes what the next turn offers. The access of each call is read per
call (`agent/src/access/live.ts`), so `off` refuses a call in a turn under way.

- **Reach** (#827, #8178): the internet and plain `http:` to any host. A `GET` or `HEAD`
  to a private or loopback address (RFC 1918, `fc00::/7`, CGNAT `100.64/10`, `127/8`,
  `::1`, `0/8`, `localhost`) is refused unless the call names that host as
  `allow_private_host`; that call then waits for a person to approve it in the UI.
  Link-local and cloud metadata addresses are always refused. If the pod must not reach
  something, an egress NetworkPolicy is the way to say so; see
  [security.md](security.md#http-request-tool-827).
- `GET` and `HEAD` run at once only to a URL the headless browser's allow list matches
  (Settings › Tools & plugins › Built-in, "Opens without asking", `browser_origins`; #1682,
  [`agent/src/harness/httpOrigins.ts`](../../agent/src/harness/httpOrigins.ts)). A `GET` or
  `HEAD` to any other URL, and every `POST`, `PUT`, `PATCH` and `DELETE`, waits for an
  approval in the UI. A redirect to another origin off the list is not followed: the model
  gets the redirect and calls again with its URL. This holds while http_request's access is
  its default; an access set to a tier is that tier for every call.
- Limits: 30 s per request by default (the model may ask for up to 120 s), 5
  redirects, 1 MiB inline and 20 MiB read. A binary body is a workspace file (§13,
  #2511), never base64 in the result. A longer text body is saved in
  Postgres (`ai_session_http_bodies`, #2374), the 10 newest per session, so any replica pages it with `http_response_read`. That is up to
  10 × 20 MiB of plaintext `bytea` a session: size the database for it beside the other
  per-session storage. The rows go with the session; they are written and read by range
  through the API's CRUD routes (area `http-bodies`, #5299 step 7)
  ([`backend/scadbuddy/api/crud_agent_blobs.py`](../../backend/scadbuddy/api/crud_agent_blobs.py)). A flow run's bodies stay on the
  replica that ran the call, under `durable-turns/flow-<id>/http/`, removed by every
  pod's hourly sweep after 7 days (#2496); that sweep also clears a `durable-turns/<id>/`
  directory a pod left before #2374.
- Every request is listed on the Audit log page (`/activity/audit`) › **AI activity** under **HTTP requests**, with
  its method, host, status and size. A request whose body was saved has a **View /
  download body** link (#1292): plain text and JSON open as text, anything else
  downloads. It works while the body is among the session's 10 newest, on the replica
  that saved it.

## 13. The workspace (#2329)

The assistant keeps files of its own in `ai_session_files`, in Postgres rather than on
the pod's disk, so every replica, every session and `/mcp` see the same
files ([`agent/src/workspace/store.ts`](../../agent/src/workspace/store.ts), tools in
[`agent/src/tools/workspace.ts`](../../agent/src/tools/workspace.ts)).

- Who keeps them (#5299 step 7): the API, area `workspace`. Its routes `/api/v1/internal/crud/agent/workspace/*`
  ([`backend/scadbuddy/api/crud_agent_workspace.py`](../../backend/scadbuddy/api/crud_agent_workspace.py),
  the `crud.agent` credential; the agent's
  [`agent/src/workspace/crudStore.ts`](../../agent/src/workspace/crudStore.ts)) take and give
  plaintext and seal, store and open each file on the API, with its KEK and the session's
  payload key, in the format below, so either side opens what the other sealed. A write's
  row, its blob's hold and its `workspace.file` events are one transaction there, so no hold
  waits for a release, and the API re-wraps principals' file keys at a rotation
  (`agent_data/rotation.py`). The reconcile is one transaction on the API too, under
  `RECONCILE_LOCK` as a transaction lock. A workspace and a path go in the query or the body, never in a
  route's path. A file is at most `workspace_file_max_bytes` and, whatever that setting says,
  100 MiB (the Settings form's ceiling, `FILE_BYTES_CEILING`). Everything below runs on the
  API; the agent sends and gets plaintext only.
- Where the bytes are (#4789): a blob of the backend's content store (`store_backend` s3
  or bambuddy), `workspace-<sha256 of the sealed bytes>`. The bytes are sealed under a key
  of the file's own, in 1 MiB segments (backend `agent_data/workspace.py`); that key is
  wrapped under the session's data key (`ai_payload_keys`), or under the KEK for a
  principal's file (re-wrapped at a rotation). A fork's row names the parent's blob with
  the key wrapped again for the child: no bytes are copied. At start the agent asks the API
  to move rows still in Postgres to blobs (`moveToBlobs`, `…/workspace/blob-moves`); a later
  migration drops `data`.
- Only on `store_backend` local (no content store; the routes answer 404) do the bytes
  stay in Postgres, in plaintext: one row of `ai_session_file_bytes` per sha256, which
  every file with those bytes names (`bytes_sha256`). A fork's row names the parent's, so
  here too no bytes are copied (#4212), save a row an older agent kept inline whose bytes do not match its sha256, which is copied inline; a row no file names any more is deleted after a
  write or delete, on the sweep, and when its session is forgotten. On any other backend a write is refused
  (`unavailable`, HTTP 503 on the panel's Files routes) and nothing is kept in plaintext
  when the API cannot seal or store them (no `SCADBUDDY_API_INTERNAL_URL` or KEK: its routes
  answer 503 saying which), when the
  backend is older than the routes (404), or when it cannot be reached. `moveToBlobs`
  refuses the same way and moves nothing. The agent logs the cause once at start, and
  `GET /api/v1/ai/status` shows it as `workspace_files` (`{store: "blobs" | "postgres" |
  "refused", ...}`, checked at most once a minute). In the API pod the agent can start
  before the backend container answers (#5868): a refused connection reads "the backend is
  not up yet", and the start-up check waits for the backend's `/healthz`, logged once as
  "waiting for the backend", trying again after 1 s doubling to 30 s
  ([`agent/src/api/backendUp.ts`](../../agent/src/api/backendUp.ts)). Any other transport
  error (a host that does not resolve, a timeout: a backend URL that may never answer) is
  tried again the same way but logged as an error, once per kind (`ENOTFOUND`, ...), so a
  bad `SCADBUDDY_BACKEND_URL` shows (#5889). Once the backend answers, it logs where
  the files go and moves them. A write or read asks the backend each time, so it works
  as soon as the backend answers, with no restart.
- Rows of both kinds read back only between blob backends (s3 and bambuddy, through
  `/store/migrate`). After a switch back to `store_backend` local the backend's URL route
  answers 404, so every file already in the blob store cannot be read (`unavailable`)
  until the backend is on a blob store again; new writes go to `ai_session_file_bytes`. `workspace_files`
  then carries `unreadable_files`, the count of such rows (also when writes are refused).
  Do not switch a deployment that holds workspace blobs back to local.
- The holder: each row's blob is held `(ai_session_file, <workspace>/<path>)` in the
  backend's `blob_refs`, so the blob sweep keeps a blob while a row names it. The API holds
  it in the write's own transaction, before the row that names it, and releases it after
  the row is gone (a replacement's old blob, a delete, the principals' sweep). The hourly
  reconcile, on one replica at a time (`RECONCILE_LOCK`), releases every hold older than an
  hour whose row is gone or names another blob (a session's cascade, `forgetSubject`, a
  crash), and holds every row no hold names. On `store_backend` local nothing is held. The
  trigger that once did this (migration `20261027T0114Z_session_files_blobs.sql`) is
  dropped by `20261110T0112Z_drop_session_files_hold_blob.sql`; its rows keep the same
  holder, so they stay valid.
  `agent/test/workspaceBlobs.backend.e2e.test.ts` runs the holds against the real API on
  moto's S3 (`backend/tests/support/workspace_backend.py`), both services migrated into one
  database, and checks the `blob_refs` rows the routes write.
- The working directory (plan 2026-10-13 Step 9.5, decision Q5,
  [`agent/src/workspace/directory.ts`](../../agent/src/workspace/directory.ts)): a
  session's Claude Code runs in `<SCADBUDDY_SESSION_DIR>/<session id>/` (§2), a working copy
  of its workspace; `ai_session_files` stays the record. Before each turn the worker makes
  the directory what the workspace holds: it writes each file whose bytes differ and removes
  everything else (a file the workspace no longer holds, what a turn that died never wrote
  back, and every entry that is not a regular file at a workspace path, such as a symlink or a
  dot-file). At each park, every minute of a running turn, and at the turn's end (a released
  or shut-down turn's too), it writes each changed file back and deletes each removed one, by
  sha256 against what it last synced, with the source `{kind: "session_dir"}`. A placement on
  the worker that synced last writes back first what changed since, such as a Monitor
  command's output between turns or a file whose write-back failed, before it removes
  anything. A file the record cannot take now (`unavailable`) is never removed or
  overwritten: placements, the eviction and the sweep keep it until a write-back succeeds.
  While a Monitor command runs, nothing in the directory is removed. During the turn, before
  each of Claude Code's file tools (Read, Glob, Grep, Write, Edit, NotebookEdit) and each
  sandboxed command or background slot start, the worker pulls what changed in the workspace
  since the placement or the last pull (`SessionDirectory.pull`, #8360): a panel upload, a
  `workspace_*` write or a delete reaches a file the turn has not changed (a delete waits for the
  first pull after the Monitor command ends). Where the turn changed the file too, the directory
  keeps the turn's copy and the next call names it once, until either copy changes again
  (`workspace_conflicts` in a command's result, the hook's context for a file tool); the
  workspace's write still wins at the write-back, and the first pull after it brings it in. A turn
  cut off because another placement took it writes nothing back. A worker that dies
  mid-turn loses only that turn's changes since its last sync.
  - As built, against Q5: Q5 put the directory on the NAS share. It is a capped emptyDir of
    each worker instead, refilled at every placement, because the copies are plaintext and the
    share's one backup (`nas-share-backup.yaml`, Velero 1.18's kopia fs-backup) carries the
    whole share and cannot leave a subPath out. A separate NAS share outside that backup stays
    possible if the refill costs too much.
  - Caps: the workspace's. A file past `workspace_file_max_bytes`, or one the
    `workspace_max_bytes` or 5,000-file quota refuses, is removed from the directory at the
    write-back, as is every entry that cannot be synced. Once the workspace holds 5,000 files, a
    write-back offers no new file at all. Each file brings at most three parent directories, so a
    placement makes at most 20,000 entries and never makes a directory the entry check stops. A turn whose directory grows past `workspace_max_bytes`
    is stopped, as is one that holds more than 20,000 entries (`MAX_ENTRIES`; empty files and
    directories cost inodes and walk time but no bytes). The check runs every 15 s
    (`DIR_CHECK_MS`) and is never skipped. A tick is skipped only while the previous walk still
    runs. A walk that takes longer than 10 s (`DIR_WALK_TIMEOUT_MS`) counts as past the cap and
    stops the turn (fail closed), as does a walk that fails. A check whose read of
    `workspace_max_bytes` the API refuses, or does not answer within 2 s (`CAP_READ_TIMEOUT_MS`),
    uses the process's last cap read, else the default (`directory.ts` `usage`), and does not stop
    the turn. A Monitor command's directory is
    checked the same way (`watchCaps`), between turns too: past a cap, the command is killed and
    the monitor ends failed. A directory or file that a process made unreadable to its owner
    (`chmod 000`) gets its owner's permissions back before it is walked, read or removed. The
    minute's write-back runs beside the walks and never holds
    them up. A walk uses lstat only, and it stops counting once past either cap. So a turn can overrun its cap by at most its
    write rate times 15 s, and the emptyDir's `sizeLimit` must leave room for that. Each refusal logs a line starting
    `session directory cap:`. A session's directory is removed once its warm process on that
    worker closes, unless a Monitor command still runs in it, and only after what changed since
    the last sync is written back. So a worker's disk holds at most `warm_max_per_replica`
    directories, plus those of running monitors. The
    worker's emptyDir `sizeLimit` must be at least `workspace_max_bytes` times
    `warm_max_per_replica`.
  - Isolation: each directory is 0700 and its files 0600. Nothing is read or written through a
    symlink, and no path leaves the directory. All sessions on a worker share one uid, so
    that uid is not a boundary between them: the boundary is these checks, and the
    file-tool seam that Step 9.6 adds.
  - The directory holds the files in plaintext (the record's bytes are sealed):
    `forgetSubject` removes the copy on its own pod, and each worker removes, every hour, the
    directories of sessions whose row is gone. That sweep is what finally removes a copy: the
    `forget-subject` CLI runs outside the worker's own serialisation, so a turn placed there at
    that moment can write the directory again.
  - A write-back at a park or on the minute's timer only offers files. Pruning (strays, capped
    files) happens at the turn's end, at an eviction and at a placement, so a turn keeps its
    `.git` or a large intermediate file while it runs. Claude Code's own file tools (§9) and
    a Monitor's command use the directory.
  - The minute's write-back syncs only the files the workspace already holds (#5140). A new file
    is offered at the next park or at the turn's end, so a scratch tree that the turn builds and
    removes again never reaches the workspace. No write-back offers a new file under a
    `node_modules` or `__pycache__` directory (`SCRATCH`); a pruning write-back removes those
    files. A file that the workspace already holds there still syncs. `dist`, `build` and
    `target` are not on the list, because a turn's deliverable can be there.
- A session's files go with the session (deleting it, or `forgetSubject`, deletes them,
  and forgetting deletes the key that opens its blobs); a fork copies them. A call outside any session (an `/mcp` client, a flow run) uses its
  principal's own workspace, whose files are swept 24 h after their last write (every
  10 minutes, `WORKSPACE_SWEEP_MS`).
- Caps: 25 MiB a file, 200 MiB and 5,000 files a workspace by default (the file count is
  fixed, `WORKSPACE_MAX_FILES`), the byte caps the `ai_settings` keys
  `workspace_file_max_bytes` and `workspace_max_bytes` (bytes), which Settings ›
  Assistant › Sessions & limits (Workspace) writes through `PUT /api/v1/ai/settings/workspace`
  `{file_max_bytes, workspace_max_bytes}` (1 MiB to 100 MiB a file, 1 MiB to 2 GiB a
  workspace, the file cap no larger; both in one transaction, each a `settings` audit row;
  [`agent/src/routes/workspaceSettings.ts`](../../agent/src/routes/workspaceSettings.ts)).
  Each is read at every write. Size the database for them. The images attached to a
  session's messages are workspace files at `attachments/<sha256>.<ext>` (#8360), so they
  count against these caps too.
- A file and a directory never share a name. A write of `notes` while `notes/a.txt` exists, or
  of `notes/a.txt` while the file `notes` exists, is refused `conflict`, because a session's
  working directory cannot hold both. In an older workspace that holds both, a placement leaves
  the file `notes` out of the directory and out of its write-back, so it is never read as deleted.
- Tools, with their tiers: `workspace_list` and `workspace_read` (read),
  `workspace_write`, `workspace_edit` and `workspace_delete` (write), and
  `workspace_save` (read: it saves an output's 3MF, a model's file, thumbnail or media,
  a print's image, timelapse or file, or a Bambuddy library file into the workspace
  through the backend's own routes, so the bytes never pass through the model).
  `workspace_read` pages text as `read_file` does, returns an image as an image (#2402), and only the
  metadata of other binary files. `workspace_edit` is made against the sha256 the model read.
- `http_request` takes `save_to_workspace: "<path>"` (a session's workspace, #2496;
  a flow run's starter's own workspace, #2511): the whole body
  becomes a workspace file instead of a saved body (§12). A binary body (anything not
  text, an image included) is stored the same way without it (#2511), at
  `http/<first 12 hex of its sha256>-<the URL's file name>`, so the same body from the
  same URL is one file; the result answers `workspace: {name, mediaType, size, sha256}`
  and never the bytes, and `workspace_read` shows an image as an image. A body cut
  at the 20 MiB read cap, or one over the workspace caps (`workspace_file_max_bytes`,
  `workspace_max_bytes`), is not stored, and the result says why (`workspace.error`);
  a binary one is then kept as a saved body only for the **View / download body**
  link, which `http_response_read` refuses to page.
- Uploads send workspace files (#2329 part 2,
  [`agent/src/tools/workspaceUploads.ts`](../../agent/src/tools/workspaceUploads.ts)):
  `upload_asset`, `add_model_media`, `add_readme_image`, `set_model_thumbnail`, `set_output_thumbnail`,
  `create_model`, `import_model`, `write_source_file`, `write_file` and `set_readme` take
  `workspace_path` with its `workspace_sha256`. The text tools (`create_model`,
  `import_model`, `write_source_file`, `write_file`, `set_readme`) take it instead of
  their inline text (exactly one of the two); the binary ones (`upload_asset`,
  `add_model_media`, `add_readme_image`, `set_model_thumbnail`, `set_output_thumbnail`, and
  `create_model_from_mesh`'s upload) take it only (#2510): no tool takes bytes as a
  base64 argument, and `workspace_write` writes text only. Binary reaches the workspace
  by the user's upload in the panel (`routes/sessionFiles.ts`), an `/mcp` client's
  `PUT /mcp/workspace/<path>` (#4550, below), `http_request` `save_to_workspace` or
  `workspace_save`. The sha256 is the one the model read the file at; a file no longer at
  it is refused, so an approval card and an audit row (the call's input) name the path
  and the exact content, and never carry the bytes. Each tool keeps its tier
  (`import_model` from a file is still `outward`). A binary file is streamed from
  its blob, a sealed segment at a time, or from Postgres, to the backend's multipart route a 1 MiB slice at a time
  (`SessionFiles.chunks`; the column is stored uncompressed, `20261011T1521Z_session_files_streaming.sql`);
  a text file is decoded as UTF-8 and refused when it is not text. Every upload, from
  the workspace or inline, text or binary (a byte search), is refused when it contains
  one of the agent's credentials (`ToolServices.secrets`, below): `workspace_read`
  redacts them, and an upload would otherwise carry them into a README, a source file,
  an asset or Bambuddy. The refusal names the upload, never the credential.
- `workspace_read` redacts every saved Claude credential's secret and every plugin
  secret (each enabled plugin's header, each package server's header, each OAuth
  sign-in's tokens and client secret) from text before the model sees it, in every
  mode: an in-process turn, a ToolCall, `/mcp` and a background task read one list
  (`ToolServices.secrets`, `main.ts`; `plugins/secrets.ts` `toolSecrets` over
  `readPluginSecrets`, #5480, #5483). An in-process turn adds its loaded plugins' current
  headers to it. One read of the plugin secrets serves every call for 30 s.
- The list fails closed, in every mode. When the read of the plugin stores fails
  (`ai_plugins`, `ai_plugin_packages`, `ai_plugin_oauth`), `workspace_read` and every
  upload fail too, and the next call reads again. Before #5480 this happened only to a
  ToolCall. An operator who sees these tools fail checks the agent's log and Postgres.
  A package server's header values are literals in the package's pinned files (vetting
  refuses a `$` in them), so they are read from the copy that hashes to the pin, not from
  what a turn loaded (`install.ts` `headerSecrets`, #5485). A package that a turn cannot
  load (vetting, the egress check of its endpoints, or the listing budget refuses it)
  stays in the list, and the package's load check in Settings shows why it is not loaded
  (`routes/pluginPackages.ts`, `packageLoadCheck`). When no verified copy is cached, the
  read reads the pin's mirror again without vetting it, never git. When that fails too (no
  mirror is recorded yet, the API does not answer, or the files do not hash to the pin), the
  read fails, and so do `workspace_read` and every upload until a read succeeds. For 30 s after
  a failure (`PACKAGE_SECRETS_FAILURE_MS`) that pin is refused again at once, with no new
  read, so the calls do not each wait for a read to time out. It is still a refusal,
  never an empty list (#5488), and it covers the UI's pick too. A copy that hashes to the
  pin ends it at once: a turn's load that fetches the package, or a copy already in the
  cache, is read first (#5490). The operator fixes the fetch, or disables or
  removes the package in Settings. On a fresh replica the first read can wait on that
  fetch when the start-up warm-up has not finished (`plugin package warm-up` in the log).
- Paths are at most four `/`-separated segments of `[A-Za-z0-9_][A-Za-z0-9_.-]*`, checked
  by the store and by the table. Claude Code's own file tools (§9) reach the workspace only
  through the session's directory, the copy below, which is written back by sha256.
- The panel's **Files** (part 3,
  [`agent/src/routes/sessionFiles.ts`](../../agent/src/routes/sessionFiles.ts)) is a
  session's workspace over HTTP, for the browser user, guarded as the session routes
  are: reads need a session it may see (`uiReadProblem`), writes the UI's origin
  (`uiRequestProblem`) and a session it owns that is not archived (403, 409).
  - `GET /api/v1/ai/sessions/:id/files`: `{files, usage: {files, bytes}, limits:
    {file_max_bytes, workspace_max_bytes}}`, each file with its `path`, `media_type`,
    `size`, `sha256`, `source` and times.
  - `GET /api/v1/ai/sessions/:id/files/<path>`: the bytes, always
    `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, a sandboxing
    CSP and `Cache-Control: private, no-store`. The stored media type is sent, except
    HTML, SVG, XML and scripts, which go as `application/octet-stream`. The panel fetches
    it and saves it through `downloadBlob`, or previews an image through a blob URL.
    With `?expected_sha256=` it is a pick (#4703): the file is about to go into
    ScadBuddy, so a file that no longer has that sha256 is `409`. A file that holds a
    saved Claude credential or a plugin secret is `422`. The plugin secrets are each
    enabled remote plugin's and package http server's header value, and every OAuth
    sign-in's access and refresh tokens and client secret
    ([`agent/src/plugins/secrets.ts`](../../agent/src/plugins/secrets.ts)
    `readPluginSecrets`). The same reader gives every tool, in every mode (an in-process
    turn, a ToolCall, `/mcp` and a background task), the plugin secrets it redacts and
    refuses to upload (`toolSecrets`, #5480).
  - `POST /api/v1/ai/sessions/:id/files`: multipart `file`, `path` and, to replace a
    file, `expected_sha256` (the sha256 it has now) → `201 {file}` (`200` when it
    replaced one). A path that exists without it, or with a stale one, is `409`; past
    either cap, `413` (the body is capped at the file cap plus 64 KiB before it is read).
    The file's `source` is `{kind: "upload", by: "browser", filename}`.
  - `DELETE /api/v1/ai/sessions/:id/files/<path>[?expected_sha256=]`: `204`, `404` when
    there is none, `409` on a stale sha256.

  An upload or a delete is a `resource` audit row (`workspace_upload` or
  `workspace_delete`, refusals included: a bad path, a cap, a stale sha256, and a
  session the browser user does not own or that is archived) and appends a
  `workspace.file` event (`path`, `change`, `by`, and an upload's `size`, `mediaType`
  and `sha256`) to the session's log in the same transaction as the file, so the two
  commit together: the panel's Files list reads again on it, and the feed shows it as a
  line where it happened (#2399). An upload whose numbered
  `uploads/<name>` was taken meanwhile reads the list again and takes the next number,
  once. A running turn is not interrupted;
  the panel adds `[workspace file <path>]` to the next message, and the model finds the
  file with `workspace_list` / `workspace_read`.
- **The workspace file picker** (#4703,
  [`agent/src/routes/workspacePicker.ts`](../../agent/src/routes/workspacePicker.ts),
  frontend `components/workspace/WorkspaceFilePicker.tsx`): wherever the UI takes a file
  (a `// file` parameter, Media, the model and output thumbnails, a mesh import, a
  library upload), the user can pick one from a session's workspace instead of the disk.
  `GET /api/v1/ai/workspace-files[?resource_type=&resource_id=&q=&accept=&limit=]` lists
  the sessions that touched the resource (archived ones left out), or with no resource
  every session the browser user may see, archived ones too, with the files the target's
  `accept` takes, searched by title and file name. `accept` and the search are matched in
  the session list's own query, before its limit, so an older session that holds the
  only file the target takes is found. It reads as the session routes do
  (`uiReadProblem`, `SessionManager.list` as the browser user). A file whose bytes are a
  sealed blob this agent cannot open is listed with `unavailable` and the reason. The
  pick is the download above with `expected_sha256`; the browser then sends the bytes
  through the target's own upload route.
- **Uploads for `/mcp` clients** (#4550,
  [`agent/src/mcp/uploads.ts`](../../agent/src/mcp/uploads.ts)): an external client (the
  plugin in a user's own Claude Code) has no panel. It puts a local file into its own
  principal workspace with `PUT /mcp/workspace/<path>[?expected_sha256=<hex>]`. The body is
  the file's raw bytes (not multipart, never base64), for example
  `curl -T thumb.png -H "Authorization: Bearer $TOKEN" "$URL/mcp/workspace/thumb.png"`.
  `curl -T` (`--upload-file`) sends a PUT with no `Content-Type`; curl's `-d` and
  `--data-binary` send `application/x-www-form-urlencoded`
  ([curl manpage, `-d`](https://curl.se/docs/manpage.html#-d)), which is refused `415`.
  The answer is `201 {name, mediaType, size, sha256}` (`200` when it replaced a file); a
  later tool call passes `workspace_path: name` and `workspace_sha256: sha256`.
  - The request passes the gates `/mcp` passes, in the same order (HTTPS, Origin, auth
    mode, principal), with the same token or OIDC access token. It needs the `write`
    tier. `disabled` auth mode is refused with `403`: there every caller is `anonymous`,
    so no credential names one workspace across requests.
  - The path is checked as every workspace path is (`400` otherwise), segment by segment
    after percent-decoding, so `..`, an absolute path and a NUL never pass.
  - The body is read as a stream and stopped at `workspace_file_max_bytes` (`413`); a
    `Content-Length` over it is refused unread. The quota and the file count apply as to
    any write (`413`). An empty body is `400`; a `Content-Length: 0` is refused before the
    caps or the body are read. A `Content-Length` that is not a byte count is `400`:
    Node's HTTP parser answers it with a bare `400` before the route runs, so the
    route's own audited `400` is a second guard (measured on Node 24.21.0: a raw
    `Content-Length: 12abc` request got `HTTP/1.1 400 Bad Request` and never reached the
    handler; #5467). A form body (`multipart/form-data` or
    `application/x-www-form-urlencoded`) or a `Content-Encoding` is `415`.
  - The stored type is ScadBuddy's own guess (the image signature, then the extension,
    then text or not), never the client's `Content-Type`. When the name's extension, the
    `Content-Type` or the first bytes disagree about a raster image type (a `.png` that
    is no PNG, a PNG named `.stl`), the upload is refused `415`. A declared `image/jpg`
    counts as `image/jpeg`.
  - A path that exists needs `expected_sha256`, the sha256 it has now (`409` otherwise).
    The file's `source` is `{kind: "upload", by: "mcp"}`, and it is swept 24 h after its
    last write, as every principal's file is. Each upload, and each refusal after auth
    (every `400`, `403`, `409`, `413`, `415` and `503` above), is a `resource` audit row
    `workspace_upload` on the `mcp` surface.
  - The ingress routes `/mcp` as a prefix (§1.1), so the route needs no new rule. Its
    `proxy-body-size` (8m, §1.1) caps an upload below the agent's own cap; raise it on
    the `/mcp` path to upload larger files.

## 14. The slicer setting (#3822)

`get_settings` shows `slicer_backend` (`bambuddy` or `native`) with the other stored
settings, so an agent can say which slicer the print dialog and print runs use. No
ScadBuddy tool changes it: `PUT /api/v1/settings`, where `slicer_backend` is written, is
Settings-only (`agent/src/tools/coverage.ts`), and switching slicer is an operator's
decision (`README.md` "Rolling out the native slicer"). Two other paths do write the
settings store, and neither is a way to this setting by design: `set_print_options`
writes the print options (`PUT /api/v1/settings/print-options`,
`agent/src/tools/settings.ts`), an outward call; and `http_request` (§12), once enabled
and each call approved, can reach any LAN URL, ScadBuddy's own `PUT /api/v1/settings`
included, so approving such a call is approving a settings write. A print an agent starts slices
on whichever slicer is set when its run is planned.

## 15. Signing a remote plugin in with OAuth (#780)

A remote MCP plugin can use a short-lived OAuth token in place of a static header, as
the [MCP authorization spec, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/index.md)
describes. In Settings › Tools & plugins → Plugins, a plugin with no header shows
**Sign in**. It opens a new window, where you sign in at the plugin's authorization
server. When you come back, the card reads "Signed in with …".

How the agent does it
([`agent/src/plugins/oauth.ts`](../../agent/src/plugins/oauth.ts),
[`oauthStore.ts`](../../agent/src/plugins/oauthStore.ts)):

1. **Discovery.** The agent sends an unauthenticated MCP request. It follows the 401's
   `resource_metadata` ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)), or the
   well-known URLs when the 401 has none. The metadata's `resource` must name the
   plugin's URL. Then it reads the first authorization server's
   [RFC 8414](https://www.rfc-editor.org/rfc/rfc8414) or OIDC metadata. That metadata
   must give the same `issuer` and offer PKCE with `S256`.
2. **Client.** If you give a client id (and secret) under **Use my own OAuth app**,
   the agent uses that app. Otherwise it registers one with
   [RFC 7591](https://www.rfc-editor.org/rfc/rfc7591), if the server offers
   registration. If the server offers neither, the start says so.
3. **Sign-in.** The start returns a one-use link on ScadBuddy's own origin
   (`/api/v1/ai/plugin-oauth/authorize?ticket=…`, valid 10 minutes). The link sets a
   cookie in your browser and redirects to the authorization server. The request
   carries `state`, the PKCE challenge and `resource`
   ([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)).
4. **Callback.** The server redirects back to
   `<origin>/api/v1/ai/plugin-oauth/callback`. That is the origin the start came
   through, so it must be on the allowlist (§6). The callback is accepted only once,
   only before its flow expires, and only in the browser that opened the link (the
   cookie). The agent checks `iss`
   ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)) before it sends the code to
   the token endpoint.
5. **Tokens.** The access token, the refresh token and any client secret are sealed
   under the KEK (§3) in `ai_plugin_oauth`. The AAD binds them to the plugin, its URL,
   the resource, the issuer, the token endpoint and the client id. The forwarder asks
   for a token on every request and refreshes it shortly before it expires. The
   refresh runs under the lease `plugin-oauth:<plugin>` on the API (#5299 D3), so
   replicas never spend one refresh token twice. The API seals and opens them (area
   `plugins`, #5299 step 5).
   Claude Code, the browser and every route see only the sign-in's state.
6. **Failure.** A refused refresh, or a server that refuses a renewed token, marks the
   sign-in `error` and the card shows **Sign in again**. Until then, turns run without
   the plugin, and the reason is listed among the turn's plugin problems.

A plugin uses either a header or a sign-in, never both. Saving a header signs the
plugin out, a URL change drops its sign-in, and **Sign out** forgets it.

**GitHub** (`https://api.githubcopilot.com/mcp/`). Its authorization server
(`https://github.com/login/oauth`, metadata at
`https://github.com/.well-known/oauth-authorization-server/login/oauth`, read on
2026-11-01) offers no dynamic registration, so register an app yourself. Prefer a
**GitHub App** to an OAuth App: its user tokens expire after 8 hours, they come with a
refresh token, and they can act only on the repositories the App is installed on
([GitHub docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
Set the App's callback URL to the one the card shows, then give its client id and a
client secret under **Use my own OAuth app**.

## 16. Attention notifications (#815)

When the assistant needs the person, these channels announce it. That covers a
`request_user_attention` call, a `browser_*` call waiting for its tab, a plain question
(`AskUserQuestion`, a durable `ask_user`), and a parked call's approval. A `done` summary
waits for nothing, so it is not announced. The notice names the kind ("The assistant needs
your approval", "The assistant has a question"), never the question or the call it would
approve. In the page's toast and OS notification, a flow run's call names the flow in place of
the assistant ("Flow station-demo has a question", `attentionNotifications.ts` `flowNoticeTitle`):

- **The badge.** The shell reads `GET /api/v1/ai/pending-input`. It reads again as soon as
  `GET /api/v1/ai/pending-input/changes` says something changed, and every 15 s
  while the tab is shown, or hidden with OS notifications granted (any other hidden tab reads
  again when it is shown). The change stream is fed by `NOTIFY scadbuddy_pending`, which a trigger sends
  on every write to `ai_pending_input`, `ai_approvals` and `ai_questions`
  ([`agent/src/gate/changes.ts`](../../agent/src/gate/changes.ts)).
- **The page's own notification**, while a ScadBuddy tab is open but hidden
  (`frontend/src/agent/attentionNotifications.ts`).
- **Web Push**, with every tab closed ([`agent/src/notify/`](../../agent/src/notify/),
  `frontend/public/push-sw.js`). The page subscribes once the person turns notifications
  on. The agent pushes each request once to every subscribed browser of someone who may see
  it. A push carries the request's id, its session's id and its reason, never the message.
  A flow's task and a spool offered for a dry box add the label of their button, and the spools
  that wait for an answer are pushed too
  ([Spools on a phone](../features/spools-and-filament.md#spools-on-a-phone-or-a-closed-browser-11632)).
  The VAPID key is made on first use and sealed under the KEK (`ai_push_vapid`).
  Subscriptions (`ai_push_subscriptions`) are sealed under the KEK too, and rotation
  re-wraps both. The API seals and opens them with its KEK (area `notify`, #5299 step 5),
  so the agent needs none for Web Push or the notification channels. A subscription's endpoint comes
  from the browser, so it is checked strictly
  ([`agent/src/notify/pushEgress.ts`](../../agent/src/notify/pushEgress.ts)), when it is
  stored and again at every push. It must use https, and its host must be on the push-service
  allowlist (`push_service_hosts` in `ai_settings`, edited in Settings › Assistant ›
  Memory & notifications). The default list is `fcm.googleapis.com`, `updates.push.services.mozilla.com`,
  `*.notify.windows.com`, `*.push.apple.com` and `web.push.apple.com`. Every address the host
  resolves to must be public: never loopback, RFC 1918 or ULA, CGNAT, link-local or multicast.
  The push connects to the checked address and follows no redirect. An endpoint another person
  holds is refused, and each person keeps at most five subscriptions (the oldest go). A pass has
  at most four pushes in flight and stops starting them after 30 s. The pod must be able to
  reach the allowed push services. The VAPID `sub` is `SCADBUDDY_PUBLIC_URL`.
- **Notification channels** for when nobody is at a browser
  ([`agent/src/notify/channels.ts`](../../agent/src/notify/channels.ts), Settings ›
  Assistant › Memory & notifications, `ai_notify_channels`). The two kinds are an
  [ntfy](https://docs.ntfy.sh/publish/) topic URL (`https://ntfy.sh/<topic>` or a self-hosted
  server, with an optional access token) and a Home Assistant
  [notify service](https://www.home-assistant.io/integrations/notify/) (its URL, the service
  name such as `mobile_app_<device>`, and a long-lived access token, called through
  `POST /api/services/notify/<service>` of the
  [REST API](https://developers.home-assistant.io/docs/api/rest/)). Each enabled channel is
  told of every such request once, with its kind as the title, a fixed line and a link
  to `SCADBUDDY_PUBLIC_URL/?assistant-session=<id>`. Each token is sealed under the KEK, with
  the channel's kind and URL in the AAD, so changing the URL drops the token. Only the person
  sets channels: the routes take the UI's requests only, no tool reaches them, and every write
  is audited. A channel URL follows the plugin endpoint rule: https anywhere, plain http only to
  loopback or private addresses, never link-local or a metadata host. It is checked when saved
  and at every send. Neither kind has been run against a real ntfy server or Home Assistant;
  the tests use fakes. There is no email or Bambuddy channel.
