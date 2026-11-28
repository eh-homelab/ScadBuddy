import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import type { TagReadResult } from '../../../api/filament'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import { NewTag } from './NewTag'
import { candidatesOf, type TagCandidate } from './candidates'

// The fixture spool of #8161: one side of its two tags.
const UID = '9CC69CE300000100'

const near: TagCandidate = {
  spool_id: '11111111-1111-4111-8111-111111111111',
  number: 41,
  material: 'PLA',
  colour_name: 'Lilac',
  rgba: '#B8ACD6FF',
  reasons: ['tray_uuid_seen', 'no_tag', 'same_material', 'some_new_reason'],
}
const far: TagCandidate = { spool_id: '22222222-2222-4222-8222-222222222222', number: 7, material: 'PLA', rgba: '#0000FFFF', reasons: ['same_material'] }

function unbound(candidates: unknown): TagReadResult {
  return { tag: null, spool: null, decoded: null, draft: null, next: 'bind_or_create', candidates } as unknown as TagReadResult
}

describe('TagCandidates (#8633)', () => {
  it('lists the ranked spools first, each with its reasons, and binds the one chosen', async () => {
    let posted: Record<string, unknown> | null = null
    server.use(
      http.post('*/api/v1/filament/tags/reads', async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ tag: null, spool: null, decoded: null, draft: null, next: 'open_spool' })
      }),
    )
    const bound = vi.fn<(next: TagReadResult) => void>()
    const { user } = renderPage(<NewTag uid={UID} records={[]} result={unbound([near, far])} onBound={bound} />)
    const list = screen.getByRole('list', { name: 'Spools this tag may belong to' })
    const rows = within(list).getAllByRole('button', { name: /^This is spool #\d+$/ })
    expect(rows.map((row) => row.textContent?.trim())).toEqual(['This is spool #41', 'This is spool #7'])
    const why = screen.getByRole('list', { name: 'Why spool #41' })
    expect(within(why).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Seen with this tag before', 'No tag yet', 'Same material'])
    await user.click(screen.getByRole('button', { name: 'This is spool #41' }))
    await waitFor(() => expect(bound).toHaveBeenCalledOnce())
    expect(posted).toMatchObject({ uid: UID, bind_spool_id: near.spool_id })
  })

  it('says why a bind failed', async () => {
    server.use(
      http.post('*/api/v1/filament/tags/reads', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'Spool #7 holds another tag.' }, { status: 409 }),
      ),
    )
    const bound = vi.fn<(next: TagReadResult) => void>()
    const { user } = renderPage(<NewTag uid={UID} records={[]} result={unbound([far])} onBound={bound} />)
    await user.click(screen.getByRole('button', { name: 'This is spool #7' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Spool #7 holds another tag.')
    expect(bound).not.toHaveBeenCalled()
  })

  it('shows nothing for a read with no candidates, and skips a malformed one', () => {
    expect(candidatesOf(unbound([{ number: 3 }, null, 'x', far]))).toEqual([far])
    expect(candidatesOf(unbound('none'))).toEqual([])
    renderPage(<NewTag uid={UID} records={[]} result={unbound(undefined)} onBound={() => {}} />)
    expect(screen.queryByRole('list', { name: 'Spools this tag may belong to' })).toBeNull()
  })
})
