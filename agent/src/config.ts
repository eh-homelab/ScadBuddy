import { OriginConfigError, originPolicy } from './http/origins.js'
import { DEFAULT_MCP_MAX_SESSIONS_PER_CALLER, isSessionsPerCaller, MAX_MCP_SESSIONS } from './mcp/sessionLimit.js'
import type { SandboxConfig } from './sandbox/pods.js'

// The agent service's whole environment surface. Design spec §9
// (docs/superpowers/specs/2026-09-27-ai-integration-design.md): "There are no
// AI-*configuration* env vars ... infrastructure bootstrap variables still
// reach the agent container, because Settings itself needs them to exist."
// Every AI-specific setting (credentials, MCP auth mode, plugins) lives in the
// database and is edited in Settings, so do not add a variable here for one.
// The exception is SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER (the owner, 2026-12-22): the default
// for the `mcp_max_sessions_per_caller` setting, which wins when it is set (mcp/sessionLimit.ts).
//
// What is here is infrastructure: where the backend is, the proof of who this
// process is, and how the pod is reached (its public URL and the proxies in front
// of it). The last two cannot live in Settings: they decide which requests may
// change Settings. The Temporal address and namespace are where the
// `agent-tools` worker polls (#1055). There is no database URL and no
// key-encryption key: the agent's data is behind the API's CRUD routes, and the
// API seals and opens it (#5299 step 12). Those variables, still set, are ignored
// with a warning (`ignored`).

export type Config = {
  /** Where the Python backend listens; the sidecar reaches it over the pod's localhost (spec §4.3). */
  backendUrl: string
  /**
   * The variables an older agent read that are set but ignored (#5299 step 12): the agent holds
   * no database and no KEK, so `main.ts` warns once and reads neither.
   */
  ignored: (typeof IGNORED_VARS)[number][]
  /**
   * The UI's public URL, the same SCADBUDDY_PUBLIC_URL the backend reads
   * (backend/scadbuddy/core/settings.py `public_url`). Its origin is the one
   * accepted on writes (src/http/origins.ts). Unset → loopback only.
   */
  publicUrl: string | undefined
  /**
   * Comma-separated origins the UI is also served under (the LAN hostname beside
   * an SSO proxy, say), accepted on writes like the public URL's; the backend
   * reads the same variable for its realtime socket. Unset → the public URL only.
   */
  allowedOrigins: string | undefined
  /** CIDR list of proxies whose X-Forwarded-* headers are believed. Unset → none. */
  trustedProxies: string | undefined
  /**
   * The Temporal frontend's host:port, the same SCADBUDDY_TEMPORAL_ADDRESS the backend
   * reads. The `agent-tools` worker and the commands run on it (spec 2026-10-01 §6.3,
   * #1055). Unset → neither: /healthz says so, and plugin installs answer 503.
   */
  temporalAddress: string | undefined
  /** The backend's SCADBUDDY_TEMPORAL_NAMESPACE (default `scadbuddy`). */
  temporalNamespace: string
  /**
   * The backend's SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES: upsert §4.2's Search Attributes,
   * once the deployment has registered them.
   */
  temporalSearchAttributes: boolean
  /**
   * SCADBUDDY_PAYLOAD_DIR: where a durable session's large Temporal payloads are kept,
   * on the data share agent-durable mounts at the same path (#2243). Unset → none are
   * stored, and a stored one cannot be read.
   */
  payloadDir: string | undefined
  /**
   * SCADBUDDY_SESSION_DIR (plan 2026-10-13 Step 9.5): where each session's working directory,
   * `<dir>/<session id>/`, is kept: a capped volume of the worker's own. A working copy of the
   * session's workspace, refilled at each placement (workspace/directory.ts). Unset → under the
   * state directory.
   */
  sessionDir: string | undefined
  /**
   * The build the `agent-sessions` worker is versioned as (unified runtime spec 2026-10-13
   * §5.1, D4): SCADBUDDY_BUILD_ID, else the image's tag, SCADBUDDY_VERSION (the Dockerfile's
   * `dev` default is no tag). Neither → that worker runs unversioned.
   */
  buildId: string | undefined
  /**
   * SCADBUDDY_AGENT_ROLE (spec 2026-10-13 §14.3, plan Step 6.1): which half of the service this
   * process runs, from one image. `api`: the HTTP server and no turn worker; `worker`: the
   * Temporal workers that run turns, and only `/healthz` and `/readyz` over HTTP; `all` (the
   * default, as before): both. What each starts is `runtime/role.ts` `roleParts`.
   */
  agentRole: AgentRole
  /**
   * SCADBUDDY_AUTH_MODE, the backend's own variable (spec 2026-11-01 §9.1): whether a
   * request to `/api/v1/ai/*` without a signed-in session is refused (`enforce`), only
   * logged (`observe`) or not looked at (`off`, the default).
   */
  authMode: AuthMode
  /**
   * SCADBUDDY_SERVICE_TOKEN_FILE (#5494, spec 2026-11-05 §6.3): the agent's projected
   * ServiceAccount token (audience `scadbuddy`), exchanged at the backend for its service
   * credential. One of it and SCADBUDDY_SERVICE_BOOTSTRAP_FILE is required (#5299 step 12).
   */
  serviceTokenFile?: string | undefined
  /** SCADBUDDY_SERVICE_BOOTSTRAP_FILE (§7.2): its bootstrap secret outside Kubernetes. Never with the above. */
  serviceBootstrapFile?: string | undefined
  /**
   * The sandbox pods Bash and PowerShell run in (#5864, sandbox/pods.ts): SCADBUDDY_SANDBOX_NAMESPACE,
   * _IMAGE, _EGRESS_PROXY, _KUBE_TOKEN_FILE and _KUBE_CA_FILE, all set or none. None → no sandbox,
   * and Bash and PowerShell stay `off`.
   */
  sandbox?: SandboxConfig | undefined
  /**
   * SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER: the open /mcp sessions one caller may hold while the
   * `mcp_max_sessions_per_caller` setting is unset (mcp/sessionLimit.ts), an integer from 1 to
   * `MAX_MCP_SESSIONS`. Unset → `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER`.
   */
  mcpMaxSessionsPerCaller: number
}

export const AUTH_MODES = ['off', 'observe', 'enforce'] as const
export type AuthMode = (typeof AUTH_MODES)[number]

export const AGENT_ROLES = ['all', 'api', 'worker'] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8080'
/** The backend's `DEFAULT_TEMPORAL_NAMESPACE` (backend/scadbuddy/core/config.py). */
export const DEFAULT_TEMPORAL_NAMESPACE = 'scadbuddy'

/** The only variable names this service reads. Tests assert nothing else is consulted. */
export const ENV_VARS = [
  'SCADBUDDY_DATABASE_URL',
  'SCADBUDDY_BACKEND_URL',
  'SCADBUDDY_SECRET_KEY_FILE',
  'SCADBUDDY_SECRET_KEY_PREVIOUS_FILE',
  'SCADBUDDY_PUBLIC_URL',
  'SCADBUDDY_ALLOWED_ORIGINS',
  'SCADBUDDY_AGENT_TRUSTED_PROXIES',
  'SCADBUDDY_TEMPORAL_ADDRESS',
  'SCADBUDDY_TEMPORAL_NAMESPACE',
  'SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES',
  'SCADBUDDY_PAYLOAD_DIR',
  'SCADBUDDY_SESSION_DIR',
  'SCADBUDDY_BUILD_ID',
  'SCADBUDDY_VERSION',
  'SCADBUDDY_AGENT_ROLE',
  'SCADBUDDY_AUTH_MODE',
  'SCADBUDDY_SERVICE_TOKEN_FILE',
  'SCADBUDDY_SERVICE_BOOTSTRAP_FILE',
  'SCADBUDDY_SANDBOX_NAMESPACE',
  'SCADBUDDY_SANDBOX_IMAGE',
  'SCADBUDDY_SANDBOX_EGRESS_PROXY',
  'SCADBUDDY_SANDBOX_KUBE_TOKEN_FILE',
  'SCADBUDDY_SANDBOX_KUBE_CA_FILE',
  'SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER',
] as const

/**
 * The variables of an older agent's database and KEK (#5299 step 12): read only to say they are
 * ignored, so a deployment that still sets them starts, and their values are never used.
 */
export const IGNORED_VARS = ['SCADBUDDY_DATABASE_URL', 'SCADBUDDY_SECRET_KEY_FILE', 'SCADBUDDY_SECRET_KEY_PREVIOUS_FILE'] as const

type Env = Readonly<Partial<Record<(typeof ENV_VARS)[number], string>>>

export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** Empty and whitespace-only values count as unset, the way a blank Helm value arrives. */
function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** A Temporal value has no whitespace inside, as the backend's settings require. */
function temporalValue(name: string, value: string | undefined): string | undefined {
  if (value !== undefined && /\s/.test(value)) throw new ConfigError(`${name} must not contain whitespace`)
  return value
}

/** A boolean as pydantic reads the backend's same variable. */
function flag(name: string, value: string | undefined): boolean {
  if (value === undefined) return false
  const lower = value.toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(lower)) return true
  if (['false', '0', 'no', 'off'].includes(lower)) return false
  throw new ConfigError(`${name} must be true or false, not ${value}`)
}

function agentRole(value: string | undefined): AgentRole {
  if (value === undefined) return 'all'
  const role = AGENT_ROLES.find((r) => r === value)
  if (!role) throw new ConfigError(`SCADBUDDY_AGENT_ROLE must be all, api or worker, not ${JSON.stringify(value)}`)
  return role
}

function authMode(value: string | undefined): AuthMode {
  if (value === undefined) return 'off'
  const mode = AUTH_MODES.find((m) => m === value)
  if (!mode) throw new ConfigError(`SCADBUDDY_AUTH_MODE must be off, observe or enforce, not ${JSON.stringify(value)}`)
  return mode
}

/** A directory the service writes under: absolute, so no working directory decides where. */
function absoluteDir(name: string, value: string | undefined): string | undefined {
  if (value !== undefined && !value.startsWith('/')) throw new ConfigError(`${name} must be an absolute path, not ${JSON.stringify(value)}`)
  return value?.replace(/(.)\/+$/, '$1')
}

function sessionsPerCaller(value: string | undefined): number {
  if (value === undefined) return DEFAULT_MCP_MAX_SESSIONS_PER_CALLER
  const n = /^\d+$/.test(value) ? Number(value) : NaN
  if (!isSessionsPerCaller(n)) {
    throw new ConfigError(
      `SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER must be an integer from 1 to ${MAX_MCP_SESSIONS}, not ${JSON.stringify(value)}`,
    )
  }
  return n
}

function imageTag(value: string | undefined): string | undefined {
  const tag = present(value)
  return tag === undefined || tag === 'dev' || /\s/.test(tag) ? undefined : tag
}

export function loadConfig(env: Env = process.env): Config {
  const backendUrl = present(env.SCADBUDDY_BACKEND_URL) ?? DEFAULT_BACKEND_URL
  let parsed: URL
  try {
    parsed = new URL(backendUrl)
  } catch {
    throw new ConfigError(`SCADBUDDY_BACKEND_URL is not a valid URL: ${backendUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`SCADBUDDY_BACKEND_URL must be http(s), not ${parsed.protocol}//`)
  }

  const publicUrl = present(env.SCADBUDDY_PUBLIC_URL)
  const allowedOrigins = present(env.SCADBUDDY_ALLOWED_ORIGINS)
  const trustedProxies = present(env.SCADBUDDY_AGENT_TRUSTED_PROXIES)
  try {
    originPolicy(publicUrl, trustedProxies, allowedOrigins)
  } catch (err) {
    if (err instanceof OriginConfigError) throw new ConfigError(err.message)
    throw err
  }

  return {
    ignored: IGNORED_VARS.filter((name) => present(env[name]) !== undefined),
    // No trailing slash, so `${backendUrl}/api/v1/...` never doubles it.
    backendUrl: backendUrl.replace(/\/+$/, ''),
    publicUrl,
    allowedOrigins,
    trustedProxies,
    temporalAddress: temporalValue('SCADBUDDY_TEMPORAL_ADDRESS', present(env.SCADBUDDY_TEMPORAL_ADDRESS)),
    temporalNamespace:
      temporalValue('SCADBUDDY_TEMPORAL_NAMESPACE', present(env.SCADBUDDY_TEMPORAL_NAMESPACE)) ??
      DEFAULT_TEMPORAL_NAMESPACE,
    temporalSearchAttributes: flag(
      'SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES',
      present(env.SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES),
    ),
    payloadDir: present(env.SCADBUDDY_PAYLOAD_DIR),
    sessionDir: absoluteDir('SCADBUDDY_SESSION_DIR', present(env.SCADBUDDY_SESSION_DIR)),
    buildId: temporalValue('SCADBUDDY_BUILD_ID', present(env.SCADBUDDY_BUILD_ID)) ?? imageTag(env.SCADBUDDY_VERSION),
    agentRole: agentRole(present(env.SCADBUDDY_AGENT_ROLE)),
    authMode: authMode(present(env.SCADBUDDY_AUTH_MODE)),
    mcpMaxSessionsPerCaller: sessionsPerCaller(present(env.SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER)),
    ...serviceProof(present(env.SCADBUDDY_SERVICE_TOKEN_FILE), present(env.SCADBUDDY_SERVICE_BOOTSTRAP_FILE)),
    ...sandboxConfig(env),
  }
}

/** The sandbox's five variables: all set, or none (#5864). */
function sandboxConfig(env: Env): Pick<Config, 'sandbox'> {
  const values = {
    namespace: present(env.SCADBUDDY_SANDBOX_NAMESPACE),
    image: present(env.SCADBUDDY_SANDBOX_IMAGE),
    egressProxy: present(env.SCADBUDDY_SANDBOX_EGRESS_PROXY),
    tokenFile: absoluteDir('SCADBUDDY_SANDBOX_KUBE_TOKEN_FILE', present(env.SCADBUDDY_SANDBOX_KUBE_TOKEN_FILE)),
    caFile: absoluteDir('SCADBUDDY_SANDBOX_KUBE_CA_FILE', present(env.SCADBUDDY_SANDBOX_KUBE_CA_FILE)),
  }
  const set = Object.values(values).filter((v) => v !== undefined).length
  if (set === 0) return {}
  if (set < 5) {
    throw new ConfigError(
      'Set all of SCADBUDDY_SANDBOX_NAMESPACE, _IMAGE, _EGRESS_PROXY, _KUBE_TOKEN_FILE and _KUBE_CA_FILE, or none of them',
    )
  }
  for (const [name, value] of Object.entries(values)) {
    if (/\s/.test(value!)) throw new ConfigError(`the sandbox's ${name} must not contain whitespace`)
  }
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(values.namespace!)) {
    throw new ConfigError(`SCADBUDDY_SANDBOX_NAMESPACE is not a namespace name: ${JSON.stringify(values.namespace)}`)
  }
  let proxy: URL
  try {
    proxy = new URL(values.egressProxy!)
  } catch {
    throw new ConfigError(`SCADBUDDY_SANDBOX_EGRESS_PROXY is not a valid URL: ${values.egressProxy}`)
  }
  if (proxy.protocol !== 'http:' || !proxy.port || proxy.pathname !== '/' || proxy.username || proxy.search) {
    throw new ConfigError(`SCADBUDDY_SANDBOX_EGRESS_PROXY must be http://<host>:<port>, not ${values.egressProxy}`)
  }
  return { sandbox: values as SandboxConfig }
}

/**
 * One proof of who the agent is, never both (spec 2026-11-05 §7.2): both set is a start error.
 * None set is one too (#5299 step 12): every store is a CRUD route that needs the agent's
 * service credential, and with no database there is no view to read it from.
 */
function serviceProof(
  tokenFile: string | undefined,
  bootstrapFile: string | undefined,
): Pick<Config, 'serviceTokenFile' | 'serviceBootstrapFile'> {
  if (tokenFile !== undefined && bootstrapFile !== undefined) {
    throw new ConfigError('Set SCADBUDDY_SERVICE_TOKEN_FILE or SCADBUDDY_SERVICE_BOOTSTRAP_FILE, not both')
  }
  if (tokenFile === undefined && bootstrapFile === undefined) {
    throw new ConfigError(
      "Set SCADBUDDY_SERVICE_TOKEN_FILE (a projected ServiceAccount token) or SCADBUDDY_SERVICE_BOOTSTRAP_FILE: the agent reaches all its data through the API's CRUD routes with that proof's credential",
    )
  }
  return {
    ...(tokenFile !== undefined ? { serviceTokenFile: tokenFile } : {}),
    ...(bootstrapFile !== undefined ? { serviceBootstrapFile: bootstrapFile } : {}),
  }
}
