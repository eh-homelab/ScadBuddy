import { describe, expect, it, vi } from 'vitest'
import { ChatConnection } from '../src/routes/chat.js'
import { parseClientFrame } from '../src/sessions/clientProtocol.js'
import type { SessionManager } from '../src/sessions/manager.js'
import type { ServerEvent } from '../src/sessions/protocol.js'
import { TAG_SCANS_MAX } from '../src/sessions/tagScans.js'

// #7905: a `user.message` names the tag scans the person attached, by read id.

const ID = '8d6f3c1e-0000-4000-8000-0000000061b2'
const ref = (id = ID) => ({ kind: 'tag_read', id })

const frame = (tagScans: unknown, images?: unknown) =>
  JSON.stringify({ v: 1, type: 'user.message', text: 'what is this spool?', context: { route: '/filament' }, tagScans, images })

describe('user.message tag scans', () => {
  it('takes a message with no scans, as before', () => {
    const parsed = parseClientFrame(frame(undefined))
    expect(parsed.ok).toBe(true)
    expect(parsed.ok && 'tagScans' in parsed.value).toBe(false)
  })

  it('takes up to TAG_SCANS_MAX scans and refuses one more', () => {
    const max = Array.from({ length: TAG_SCANS_MAX }, () => ref())
    expect(parseClientFrame(frame(max))).toMatchObject({ ok: true, value: { tagScans: max } })
    expect(parseClientFrame(frame([...max, ref()])).ok).toBe(false)
    expect(parseClientFrame(frame([])).ok).toBe(false)
  })

  it('refuses a scan whose id is no UUID, which has another key, or of another kind', () => {
    expect(parseClientFrame(frame([ref('not-a-uuid')])).ok).toBe(false)
    expect(parseClientFrame(frame([{ ...ref(), uid: '04AABBCCDDEEFF' }])).ok).toBe(false)
    expect(parseClientFrame(frame([{ kind: 'ndef', id: ID }])).ok).toBe(false)
    expect(parseClientFrame(frame([{ id: ID }])).ok).toBe(false)
  })

  it('takes scans beside images', () => {
    const images = [{ kind: 'attachment', id: '0b6f7a1e-3c2d-4e5f-8a9b-0c1d2e3f4a5b' }]
    expect(parseClientFrame(frame([ref()], images))).toMatchObject({ ok: true, value: { tagScans: [ref()], images } })
  })
})

describe('user.message tag scans with a blank prompt', () => {
  // The REST start route and sessions_start refuse it too: a new session trims its
  // prompt, so its scans would go nowhere.
  it('refuses a new session whose text is spaces only, and starts none', async () => {
    const start = vi.fn()
    const manager = { start, snapshot: vi.fn() } as unknown as SessionManager
    const events: ServerEvent[] = []
    const connection = new ChatConnection(manager, (e) => events.push(e), { log: () => {} })
    await connection.receive(
      JSON.stringify({ v: 1, type: 'user.message', text: '   ', context: { route: '/filament' }, tagScans: [ref()] }),
    )
    expect(start).not.toHaveBeenCalled()
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'invalid', message: 'tag scans are sent with a prompt: give the prompt too' }),
    )
  })
})
