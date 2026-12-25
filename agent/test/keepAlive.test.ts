import { Agent, createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, it } from 'vitest'
import { holdIdleConnections, IDLE_CONNECTION_MS } from '../src/keepAlive.js'

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

it('keeps a connection the gateway holds idle, so its next request is answered on it', async () => {
  const server = createServer({ keepAliveTimeout: 20, keepAliveTimeoutBuffer: 0 }, (_req, res) => res.end('ok'))
  holdIdleConnections(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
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
  expect(await get()).toBe(false)
  await sleep(300)
  expect(await get()).toBe(true)
  // Envoy's idle timeout, an hour, ends before the agent's.
  expect(IDLE_CONNECTION_MS).toBeGreaterThan(3_600_000)
})
