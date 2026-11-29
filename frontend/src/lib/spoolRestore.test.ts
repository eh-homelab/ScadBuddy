import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { restoreSpool } from './spoolRestore'

const ID = '00000000-0000-4000-8000-000000000001'

/** Records each bulk-restore body and answers that the spool was restored. */
function bodies(): unknown[] {
  const sent: unknown[] = []
  server.use(
    http.post('/api/v1/filament/spools/bulk-restore', async ({ request }) => {
      sent.push(await request.json())
      return HttpResponse.json({ changed: [ID], unchanged: [], not_found: [] })
    }),
  )
  return sent
}

afterEach(() => resetMockState())

describe('restoreSpool (#8707)', () => {
  it('restores a spool for a tray with no place, so its old dry box does not refuse it', async () => {
    const sent = bodies()
    expect(await restoreSpool(ID)).toBeNull()
    expect(sent).toEqual([{ spool_ids: [ID], unplaced: true }])
  })

  it('keeps the old place for a plain restore', async () => {
    const sent = bodies()
    expect(await restoreSpool(ID, { forTray: false })).toBeNull()
    expect(sent).toEqual([{ spool_ids: [ID] }])
  })

  it('keeps the box_full text for a plain restore', async () => {
    server.use(
      http.post('/api/v1/filament/spools/bulk-restore', () =>
        HttpResponse.json(
          { title: 'full', status: 409, detail: 'the dry box already holds a spool', code: 'box_full' },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    expect(await restoreSpool(ID, { forTray: false })).toBe(
      'ScadBuddy could not restore the spool: its dry box holds another spool. Take that spool out of the box, or pick another spool.',
    )
  })
})
