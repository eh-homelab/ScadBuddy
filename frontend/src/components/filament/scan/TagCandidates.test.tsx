import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { postTagRead, type TagReadResult } from '../../../api/filament'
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

  // Review of #8649: once a create made a spool and its bind failed, the next tap binds that
  // spool, so the list is hidden.
  it('hides the candidates once a spool was made and its bind failed', async () => {
    const hex = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const records = [{ record_type: 'mime', media_type: 'application/json', data_hex: hex('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB"}') }]
    const uid = '04:01:02:03:04:05:0b'
    const read = await postTagRead({ uid, records })
    expect(read.draft).toBeTruthy()
    server.use(
      http.post('*/api/v1/filament/tags/reads', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Internal Server Error', status: 500, detail: 'the database did not answer' }, { status: 500 }),
      ),
    )
    const { user } = renderPage(<NewTag uid={uid} records={records} result={{ ...read, candidates: [far] } as unknown as TagReadResult} onBound={() => {}} />)
    expect(screen.getByRole('list', { name: 'Spools this tag may belong to' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create a spool from this tag' }))
    expect(await screen.findByRole('button', { name: /^Bind to spool #\d+$/ })).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Spools this tag may belong to' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'This is spool #7' })).toBeNull()
  })

  it('shows nothing for a read with no candidates, and skips a malformed one', () => {
    expect(candidatesOf(unbound([{ number: 3 }, null, 'x', far]))).toEqual([far])
    expect(candidatesOf(unbound('none'))).toEqual([])
    renderPage(<NewTag uid={UID} records={[]} result={unbound(undefined)} onBound={() => {}} />)
    expect(screen.queryByRole('list', { name: 'Spools this tag may belong to' })).toBeNull()
  })

  // #8472: the last spool says when the tag left it, in place of "Seen with this tag before";
  // a spool in an AMS tray names the printer and the slot.
  it('says when the tag left its last spool, and which tray holds a spool', () => {
    const unboundAt = '2026-11-28T05:19:42Z'
    const last: TagCandidate = { ...near, number: 57, reasons: ['last_bound', 'tray_uuid_seen', 'same_colour'], unbound_at: unboundAt, in_tray: null }
    const loaded: TagCandidate = { ...far, in_tray: { printer_id: 'p1', printer_name: 'H2C', slot: 'AMS-A slot 2' } }
    renderPage(<NewTag uid={UID} records={[]} result={unbound([last, loaded])} onBound={() => {}} />)
    const why = screen.getByRole('list', { name: 'Why spool #57' })
    const items = within(why).getAllByRole('listitem').map((item) => item.textContent)
    expect(items[0]).toMatch(/^Held this tag until /)
    expect(items).toEqual([items[0], 'Same colour'])
    expect(within(why).getByText((_, element) => element?.tagName === 'TIME')).toHaveAttribute('datetime', unboundAt)
    expect(within(screen.getByRole('list', { name: 'Why spool #7' })).getByText('In H2C AMS-A slot 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'This is spool #57' })).toBeInTheDocument()
  })
})
