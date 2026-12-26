import type { ServerType } from '@hono/node-server'

/**
 * How long the listener keeps an idle connection. The gateway keeps its own for an hour (Envoy's
 * default idle timeout for upstream connections:
 * https://www.envoyproxy.io/docs/envoy/latest/faq/configuration/timeouts), so the gateway closes
 * first. Whichever side closes can close while the other sends a request, and the gateway answers a
 * request lost that way with a 503 (#11867). Node's own default is 5 s.
 */
export const IDLE_CONNECTION_MS = 65 * 60_000

/** The HTTP/1 listener that `serve` starts; its HTTP/2 servers have no keep-alive timeout. */
export function holdIdleConnections(server: ServerType): void {
  if ('keepAliveTimeout' in server) server.keepAliveTimeout = IDLE_CONNECTION_MS
}

/**
 * Stops the listener; resolves once every connection has ended. `http.Server#close` ends only the
 * connections idle at the call, so one that answers its last request later would stay open for
 * `IDLE_CONNECTION_MS`, past the deadline in shutdown.ts. The short timeout ends it soon after the answer.
 */
export function drainServer(server: ServerType): Promise<void> {
  if ('keepAliveTimeout' in server) server.keepAliveTimeout = 1
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
}
