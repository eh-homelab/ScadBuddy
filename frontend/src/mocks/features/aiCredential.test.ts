import { beforeEach, describe, expect, it } from 'vitest'
import { resetMockState } from '../handlers'
import { credentialEntry, setCredentials, SHARED_ROW_MESSAGE } from './aiCredential'

// #5772 — the rename route's body is strict in the agent (`routes/credentials.ts` `RenameBody`,
// a zod strictObject): a key other than `name` is a 400. The mock refuses it the same way.

const RENAME = '/api/v1/ai/credentials/entries/default/name'
const ENTRIES = '/api/v1/ai/credentials/entries'

const rename = (body: unknown) =>
  fetch(RENAME, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('credential rename mock (#5772)', () => {
  beforeEach(() => resetMockState())

  it('takes a body of `name` only', async () => {
    const ok = await rename({ name: 'Work' })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { name: string | null }).name).toBe('Work')
  })

  it('refuses a body with another key, or with no `name`, as the agent does', async () => {
    for (const body of [{ name: 'Work', extra: 1 }, {}, { name: 1 }, []]) {
      const res = await rename(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
  })
})

// #8610: the API refuses the assistant's caller a new key, a kind or base URL change and a
// delete on a credential whose scope is both (#8587). The mock gives the same 409 and keeps the row.
describe('credential mock and a row shared with the fleet (#8610)', () => {
  beforeEach(() => {
    resetMockState()
    setCredentials([credentialEntry({ id: 'b1', last4: 'BBBB', scope: 'both' })])
  })

  const json = { 'content-type': 'application/json' }
  const save = (body: unknown) => fetch(`${ENTRIES}/b1`, { method: 'PUT', headers: json, body: JSON.stringify(body) })

  async function expectRefused(res: Response) {
    expect(res.status).toBe(409)
    expect(((await res.json()) as { detail: string }).detail).toBe(SHARED_ROW_MESSAGE)
  }

  it('refuses a new key, a save with no key, a kind or base URL change, and a delete', async () => {
    await expectRefused(await save({ kind: 'anthropic_api_key', secret: 'sk-ant-api03-new-key-nnnn' }))
    await expectRefused(await save({ kind: 'anthropic_api_key' }))
    await expectRefused(await save({ kind: 'gateway', base_url: 'https://gw.example', secret: 'sk-gw-new-token-tttt' }))
    await expectRefused(await fetch(`${ENTRIES}/b1`, { method: 'DELETE' }))
    const list = (await (await fetch(ENTRIES)).json()) as { credentials: { id: string; kind: string; last4: string }[] }
    expect(list.credentials.map((c) => [c.id, c.kind, c.last4])).toEqual([['b1', 'anthropic_api_key', 'BBBB']])
  })

  it('still renames, resets and orders it, as the API allows', async () => {
    const renamed = await fetch(`${ENTRIES}/b1/name`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'Team' }) })
    expect(renamed.status).toBe(200)
    expect((await fetch(`${ENTRIES}/b1/reset`, { method: 'POST' })).status).toBe(200)
    const order = await fetch('/api/v1/ai/credentials/order', { method: 'PUT', headers: json, body: JSON.stringify({ ids: ['b1'] }) })
    expect(order.status).toBe(200)
  })
})
