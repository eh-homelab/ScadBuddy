import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CredentialError } from '../src/credentials.js'
import { kekFromBase64 } from '../src/secrets.js'
import type { Database } from './support/database.js'
import { TEST_DATABASE_URL, TEST_DATABASE_URL_ENV, throwawayDatabase } from './support/postgres.js'
import { FLEET_ROW_MESSAGE, SHARED_ROW_MESSAGE, SqlCredentials } from './support/sql/credentials.js'

// #7983: the SQL fake of the API's credential routes refuses the agent's caller every change to
// a fleet row, as backend agent_data/credentials.py and core's secrets/credentials.go do. Since
// #8587 it also refuses the changes the API refuses on a row whose scope is both (#8610).

const kek = kekFromBase64(randomBytes(32).toString('base64'))
const KEY = 'sk-ant-api03-fleet-fake-aaaa'
const LOGIN = JSON.stringify({
  accessToken: 'sk-ant-oat01-fleet-fake-llll',
  refreshToken: 'sk-ant-ort01-fleet-fake-rrrr',
  expiresAt: 1795000000000,
  accountUuid: '8d2c3a4e-0000-4000-8000-00000000000a',
  subscriptionType: 'max',
})

async function refused(p: Promise<unknown>): Promise<[number, string]> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(CredentialError)
  return [(err as CredentialError).status, (err as Error).message]
}

describe.skipIf(!TEST_DATABASE_URL)(`the SQL credentials fake and the fleet's rows${TEST_DATABASE_URL ? '' : ` (skipped: ${TEST_DATABASE_URL_ENV} is not set)`}`, () => {
  let db: Database
  let drop: () => Promise<void>
  let repo: SqlCredentials
  beforeAll(async () => {
    ;({ db, drop } = await throwawayDatabase())
    repo = new SqlCredentials(db.sql, kek)
  })
  afterAll(async () => {
    await drop()
  })
  beforeEach(async () => {
    await db.sql`DELETE FROM ai_credentials`
  })

  it('refuses a claude_login or a fleet row on create and save', async () => {
    for (const update of [
      { kind: 'claude_login' as const, secret: LOGIN },
      { kind: 'anthropic_api_key' as const, secret: KEY, scope: 'fleet' as const },
    ]) {
      expect(await refused(repo.create(update))).toEqual([409, FLEET_ROW_MESSAGE])
    }
    const fleet = await repo.seedFleet({ kind: 'anthropic_api_key', secret: KEY + 'f', scope: 'fleet' })
    expect(await refused(repo.put({ kind: 'anthropic_api_key', secret: KEY }, fleet.id))).toEqual([409, FLEET_ROW_MESSAGE])
  })

  it('keeps a claude_login’s account and email in clear', async () => {
    const login = await repo.seedFleet({ kind: 'claude_login', secret: LOGIN, email: 'ops@example.com' })
    expect([login.kind, login.scope, login.account_uuid, login.subscription_type, login.email]).toEqual([
      'claude_login',
      'fleet',
      '8d2c3a4e-0000-4000-8000-00000000000a',
      'max',
      'ops@example.com',
    ])
  })

  it('refuses the agent’s caller a delete, rename, reset, event or reorder of a fleet row', async () => {
    const login = await repo.seedFleet({ kind: 'claude_login', secret: LOGIN })
    const own = await repo.create({ kind: 'anthropic_api_key', secret: KEY })
    const fleet = await repo.seedFleet({ kind: 'anthropic_api_key', secret: KEY + 'f', scope: 'fleet' })
    // A row whose scope is both is the fleet's caller's to write (#8587).
    const both = await repo.seedFleet({ kind: 'anthropic_api_key', secret: KEY + 'b', scope: 'both' })
    for (const row of [login, fleet]) {
      expect(await refused(repo.delete(row.id))).toEqual([409, FLEET_ROW_MESSAGE])
      expect(await refused(repo.reset(row.id))).toEqual([409, FLEET_ROW_MESSAGE])
      expect(await refused(repo.rename(row.id, 'Mine'))).toEqual([409, FLEET_ROW_MESSAGE])
      expect(await refused(repo.record(row.id, 0, { kind: 'disabled', reason: 'HTTP 401' }))).toEqual([409, FLEET_ROW_MESSAGE])
    }
    expect(await refused(repo.reorder([login.id, both.id, own.id]))).toEqual([409, FLEET_ROW_MESSAGE])
    const order = await repo.reorder([both.id, own.id])
    expect(order.map((c) => c.id)).toEqual([login.id, both.id, fleet.id, own.id])
    // With no id: the first row the agent uses, never the fleet's login before it.
    expect((await repo.get())?.id).toBe(both.id)
    // That first row is shared with the fleet, so a save or a delete with no id is a 409 (#8587).
    expect(await refused(repo.put({ kind: 'anthropic_api_key', secret: KEY + 'n' }))).toEqual([409, SHARED_ROW_MESSAGE])
    expect(await refused(repo.delete())).toEqual([409, SHARED_ROW_MESSAGE])
    expect(await repo.delete(own.id)).toBe(true)
    const left = await repo.list()
    expect(left.map((c) => [c.id, c.priority, c.status, c.epoch, c.name])).toEqual([
      [login.id, 0, 'active', 0, null],
      [both.id, 1, 'active', 0, null],
      [fleet.id, 2, 'active', 0, null],
    ])
  })

  // #8587, #8610: the fake refuses what the API refuses the agent's caller on a row whose scope
  // is both, with the same 409, and clamps its cooldown of such a row to one hour.
  it('refuses the agent’s caller a scope other than agent, as the API does', async () => {
    for (const scope of ['both', 'fleet'] as const) {
      const message = scope === 'fleet' ? FLEET_ROW_MESSAGE : SHARED_ROW_MESSAGE
      expect(await refused(repo.create({ kind: 'anthropic_api_key', secret: KEY, scope }))).toEqual([409, message])
      expect(await refused(repo.create({ kind: 'gateway', base_url: 'https://gw.example', secret: KEY, scope }))).toEqual([409, message])
    }
    const own = await repo.create({ kind: 'anthropic_api_key', secret: KEY, scope: 'agent' })
    expect(await refused(repo.put({ kind: 'anthropic_api_key', scope: 'both' }, own.id))).toEqual([409, SHARED_ROW_MESSAGE])
    expect(await refused(repo.put({ kind: 'anthropic_api_key', secret: KEY + 'n', scope: 'both' }, own.id))).toEqual([409, SHARED_ROW_MESSAGE])
    expect((await repo.list()).map((c) => [c.id, c.scope, c.epoch])).toEqual([[own.id, 'agent', 0]])
  })

  it('refuses the agent’s caller a save, a delete or a disable of a shared row, and keeps it', async () => {
    const both = await repo.seedFleet({ kind: 'anthropic_api_key', secret: KEY + 'b', scope: 'both' })
    for (const update of [
      { kind: 'anthropic_api_key' as const, secret: KEY + 'n' },
      { kind: 'anthropic_api_key' as const, scope: 'agent' as const },
      { kind: 'claude_oauth_token' as const, secret: 'sk-ant-oat01-shared-new-oooo' },
      { kind: 'gateway' as const, base_url: 'https://gw.example', secret: KEY + 'g' },
    ]) {
      expect(await refused(repo.put(update, both.id))).toEqual([409, SHARED_ROW_MESSAGE])
    }
    expect(await refused(repo.delete(both.id))).toEqual([409, SHARED_ROW_MESSAGE])
    expect(await refused(repo.record(both.id, both.epoch, { kind: 'disabled', reason: 'HTTP 401' }))).toEqual([409, SHARED_ROW_MESSAGE])
    const [kept] = await repo.list()
    expect([kept?.id, kept?.kind, kept?.scope, kept?.last4, kept?.status, kept?.epoch]).toEqual([both.id, 'anthropic_api_key', 'both', 'aaab', 'active', 0])
  })

  it('still lets the agent’s caller use, rename, reset and reorder a shared row', async () => {
    const both = await repo.seedFleet({ kind: 'anthropic_api_key', secret: KEY + 'b', scope: 'both' })
    const own = await repo.create({ kind: 'anthropic_api_key', secret: KEY })
    expect((await repo.reveal(both.id))?.secret).toBe(KEY + 'b')
    expect(await repo.record(both.id, both.epoch, { kind: 'used' })).toMatchObject({ after: 'active' })
    expect(await repo.record(both.id, both.epoch, { kind: 'transient', reason: 'overloaded' })).toMatchObject({ after: 'active' })
    expect((await repo.rename(both.id, 'Team'))?.name).toBe('Team')
    expect((await repo.reorder([own.id, both.id])).map((c) => c.id)).toEqual([own.id, both.id])
    expect((await repo.reset(both.id))?.status).toBe('active')
  })

  it('clamps the agent’s caller’s cooldown of a shared row to one hour, and not of its own', async () => {
    const both = await repo.seedFleet({ kind: 'anthropic_api_key', secret: KEY + 'b', scope: 'both' })
    const own = await repo.create({ kind: 'anthropic_api_key', secret: KEY })
    const far = new Date(Date.now() + 24 * 3600_000)
    for (const row of [both, own]) {
      expect(await repo.record(row.id, row.epoch, { kind: 'cooling_down', reason: 'HTTP 429', until: far })).toMatchObject({ after: 'cooling_down' })
    }
    const shared = Date.parse((await repo.get(both.id))?.cooldown_until ?? '')
    expect(shared).toBeGreaterThan(Date.now() + 59 * 60_000)
    // The database's clock sets the cap: a few seconds of margin for the two clocks.
    expect(shared).toBeLessThanOrEqual(Date.now() + 3600_000 + 5_000)
    expect(Date.parse((await repo.get(own.id))?.cooldown_until ?? '')).toBe(far.getTime())
  })
})
