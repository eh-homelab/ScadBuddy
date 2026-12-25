import type { Server } from 'node:http'

/**
 * How long the listener keeps an idle connection. The gateway keeps its own for an hour (Envoy's
 * default idle timeout for upstream connections:
 * https://www.envoyproxy.io/docs/envoy/latest/faq/configuration/timeouts), so the gateway closes
 * first. Whichever side closes can close while the other sends a request, and the gateway answers a
 * request lost that way with a 503 (#11867). Node's own default is 5 s.
 */
export const IDLE_CONNECTION_MS = 65 * 60_000

export function holdIdleConnections(server: Pick<Server, 'keepAliveTimeout'>): void {
  server.keepAliveTimeout = IDLE_CONNECTION_MS
}
