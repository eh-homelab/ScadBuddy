import { Agent, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { serve, type ServerType } from '@hono/node-server'
import { afterEach, expect, it } from 'vitest'
import { drainServer, holdIdleConnections, IDLE_CONNECTION_MS } from '../src/keepAlive.js'

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

/** The listener as main.ts starts it, and a gateway that holds one connection to it. */
async function listen(fetch: () => Response | Promise<Response>, serverOptions = {}): Promise<{ server: ServerType; get: () => Promise<boolean> }> {
  const server = await new Promise<ServerType>((resolve) => {
    const started = serve({ fetch, hostname: '127.0.0.1', port: 0, serverOptions }, () => resolve(started))
  })
  holdIdleConnections(server)
  const gateway = new Agent({ keepAlive: true, maxSockets: 1 })
  stops.push(() => {
    gateway.destroy()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const get = (): Promise<boolean> =>
    new Promise((resolve, reject) => {
      const req = request({ port, host: '127.0.0.1', agent: gateway }, (res) => res.resume().on('end', () => resolve(req.reusedSocket)))
      req.on('error', reject).end()
    })
  return { server, get }
}

it('keeps a connection the gateway holds idle, so its next request is answered on it', async () => {
  const { get } = await listen(() => new Response('ok'), { keepAliveTimeout: 20, keepAliveTimeoutBuffer: 0 })
  expect(await get()).toBe(false)
  await sleep(300)
  expect(await get()).toBe(true)
  // Envoy's default idle timeout for upstream connections, an hour, ends before the agent's.
  expect(IDLE_CONNECTION_MS).toBeGreaterThan(3_600_000)
})

it('ends a connection that was busy when the drain started, once its request is answered', async () => {
  let arrived = (): void => {}
  const busy = new Promise<void>((resolve) => (arrived = resolve))
  let answer = (_: Response): void => {}
  const { server, get } = await listen(() => {
    arrived()
    return new Promise<Response>((resolve) => (answer = resolve))
  })
  const answered = get()
  await busy
  const drained = drainServer(server)
  answer(new Response('ok'))
  await answered
  await drained
})
