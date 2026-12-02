import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { postTagRead, type TagReadResult } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { server } from '../../../mocks/server'
import { entityMock } from '../../../mocks/features/entities'
import { renderPage } from '../../../test/utils'
import { DecodedFields, NewTag } from './NewTag'

const hex = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')
const OPENSPOOL = [{ record_type: 'mime', media_type: 'application/json', data_hex: hex('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","min_temp":"220","max_temp":"240"}') }]

describe('NewTag (#7273)', () => {
  it('shows only the decoded fields that are set, and creates the spool from the draft', async () => {
    const uid = '04:01:02:03:04:05:06'
    const result = await postTagRead({ uid, records: OPENSPOOL })
    expect(result.next).toBe('bind_or_create')
    const bound = vi.fn<(next: TagReadResult) => void>()
    const { user } = renderPage(<NewTag uid={uid} records={OPENSPOOL} result={result} onBound={bound} />)
    const decoded = screen.getByRole('region', { name: 'On the tag' })
    expect(within(decoded).getByText('OpenSpool 1.0')).toBeInTheDocument()
    expect(within(decoded).queryByText('Brand')).toBeNull()
    expect(within(decoded).getByText('220–240 °C')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Filament label' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create a spool from this tag' }))
    await waitFor(() => expect(bound).toHaveBeenCalledOnce())
    expect(bound.mock.calls[0]![0].next).toBe('open_spool')
  })

  it('says which fields were cut apart from the fields it could not read', () => {
    const decoded = { format: 'openspool' as const, version: '1.0', warnings: ['min_temp', 'type cut to 128 characters', 'brand cut to 128 characters'] }
    renderPage(<DecodedFields decoded={decoded} />)
    const region = screen.getByRole('region', { name: 'On the tag' })
    expect(within(region).getByText('Cut to 128 characters: type, brand.')).toBeInTheDocument()
    expect(within(region).getByText('Some fields could not be read: min_temp.')).toBeInTheDocument()
  })

  it("shows every key a read OpenSpool tag holds, its unknown keys as text (#8364)", async () => {
    const tag = '{"protocol":"openspool","version":"1.0","type":"PLA+","subtype":"Silk","color_hex":"779E7C","additional_color_hexes":["112233"],"weight":"250","diameter":"1.75","bed_min_temp":"45","bed_max_temp":"55","lot":"<img src=x onerror=alert(1)>","batch":7}'
    const result = await postTagRead({ uid: '04:01:02:03:04:05:0a', records: [{ record_type: 'mime', media_type: 'application/json', data_hex: hex(tag) }] })
    renderPage(<DecodedFields decoded={result.decoded!} />)
    const region = screen.getByRole('region', { name: 'On the tag' })
    expect(within(region).getByText('PLA+ Silk')).toBeInTheDocument()
    expect(within(region).getByText('250 g')).toBeInTheDocument()
    expect(within(region).getByText('1.75 mm')).toBeInTheDocument()
    expect(within(region).getByText('45–55 °C')).toBeInTheDocument()
    expect(within(region).getByText('#112233FF')).toBeInTheDocument()
    const other = within(region).getByRole('region', { name: 'Other keys on the tag' })
    expect(within(other).getByText('ScadBuddy does not use these.')).toBeInTheDocument()
    expect(within(other).getByText('"<img src=x onerror=alert(1)>"')).toBeInTheDocument()
    expect(within(other).getByText('7')).toBeInTheDocument()
    expect(other.querySelector('img')).toBeNull()
  })

  it('binds the spool it made when the bind failed, and makes no second spool', async () => {
    const uid = '04:01:02:03:04:05:08'
    const result = await postTagRead({ uid, records: OPENSPOOL })
    let creates = 0
    const count = ({ request }: { request: Request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname === '/api/v1/filament/spools') creates += 1
    }
    server.events.on('request:start', count)
    let refuse = true
    server.use(
      http.post('*/api/v1/filament/tags/reads', () => {
        if (!refuse) return undefined
        refuse = false
        return HttpResponse.json({ type: 'about:blank', title: 'Internal Server Error', status: 500, detail: 'the database did not answer' }, { status: 500 })
      }),
    )
    try {
      const bound = vi.fn<(next: TagReadResult) => void>()
      const { user } = renderPage(<NewTag uid={uid} records={OPENSPOOL} result={result} onBound={bound} />)
      await user.click(screen.getByRole('button', { name: 'Create a spool from this tag' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/^Spool #\d+ was made, but the tag was not bound to it/)
      expect(screen.queryByRole('button', { name: 'Create a spool from this tag' })).toBeNull()
      await user.click(screen.getByRole('button', { name: /^Bind to spool #\d+$/ }))
      await waitFor(() => expect(bound).toHaveBeenCalledOnce())
      expect(bound.mock.calls[0]![0].next).toBe('open_spool')
      expect(creates).toBe(1)
    } finally {
      server.events.removeListener('request:start', count)
    }
  })

  // #8472: the owner's lavender Bambu tag, unbound from spool #57.
  it('says no spool holds a Bambu tag, lists its last spool first, then its Bambu fields', () => {
    const last = {
      spool_id: '57575757-5757-4757-8757-575757575757',
      number: 57,
      material: 'PLA',
      colour_name: 'Translucent Lavender',
      rgba: '#B8ACD680',
      reasons: ['last_bound', 'tray_uuid_seen', 'same_colour'],
      unbound_at: '2026-11-28T05:19:42Z',
      in_tray: null,
    }
    const result = {
      tag: null,
      spool: null,
      decoded: null,
      draft: null,
      next: 'bind_or_create',
      bambu: { filament_type: 'PLA', detailed_filament_type: 'PLA Translucent', material_id: 'GFA17', color: '#B8ACD680' },
      candidates: [last],
    } as unknown as TagReadResult
    renderPage(<NewTag uid="9CC69CE300000100" records={[]} result={result} onBound={() => {}} />)
    expect(screen.getByText('No spool holds this tag.')).toBeInTheDocument()
    expect(screen.queryByText(/holds no spool data/)).toBeNull()
    const candidates = screen.getByRole('list', { name: 'Spools this tag may belong to' })
    const fields = screen.getByRole('region', { name: 'On the Bambu tag' })
    expect(candidates.compareDocumentPosition(fields) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(candidates).getByRole('button', { name: 'This is spool #57' })).toBeInTheDocument()
    const search = screen.getByRole('searchbox', { name: 'Find a spool' })
    expect(candidates.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the fields of an OpenPrintTag tag no spool holds (#8067)', () => {
    const openprinttag = { format: 'openprinttag', decoder_version: 1, main: { brand_name: 'Prusament', material_name: 'PLA Prusa Galaxy Black' }, aux: {} }
    const result = { tag: null, spool: null, decoded: null, draft: null, next: 'bind_or_create', openprinttag } as unknown as TagReadResult
    renderPage(<NewTag uid="BC6F2F66080104E0" records={[]} result={result} onBound={() => {}} />)
    expect(screen.getByRole('region', { name: 'On the OpenPrintTag tag' })).toHaveTextContent('Prusament PLA Prusa Galaxy Black')
    expect(screen.queryByText(/holds no spool data/)).toBeNull()
  })

  it('says a tag with no data and no Bambu fields holds no spool data', () => {
    const result = { tag: null, spool: null, decoded: null, draft: null, next: 'bind_or_create' } as unknown as TagReadResult
    renderPage(<NewTag uid="04C10001" records={[]} result={result} onBound={() => {}} />)
    expect(screen.getByText('No spool holds this tag.')).toBeInTheDocument()
    expect(screen.getByText('The tag holds no spool data ScadBuddy can read.')).toBeInTheDocument()
  })

  it('links to a hand-made spool when the tag names no known material', async () => {
    const uid = '04:01:02:03:04:05:07'
    const result = await postTagRead({ uid, records: [] })
    renderPage(<NewTag uid={uid} records={[]} result={result} onBound={() => {}} />)
    expect(screen.getByRole('link', { name: 'Make the spool by hand' })).toHaveAttribute('href', filamentLinks.newSpool)
    expect(screen.queryByRole('button', { name: 'Create a spool from this tag' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Bind to a spool' })).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Find a spool' })).toBeInTheDocument()
  })

  describe('the shared list binds only on "Bind to S-n" (#8756)', () => {
    const uid = '04:01:02:03:04:05:0b'
    const candidate = { spool_id: '11111111-1111-4111-8111-111111111111', number: 41, reasons: ['same_material'] }
    const read = async () => ({ ...(await postTagRead({ uid, records: [] })), candidates: [candidate] }) as TagReadResult

    it('ArrowDown through the list posts no bind', async () => {
      const result = await read()
      const bodies: Record<string, unknown>[] = []
      server.use(
        http.post('*/api/v1/filament/tags/reads', async ({ request }) => {
          bodies.push((await request.clone().json()) as Record<string, unknown>)
          return undefined
        }),
      )
      const bound = vi.fn<(next: TagReadResult) => void>()
      const { user } = renderPage(<NewTag uid={uid} records={[]} result={result} onBound={bound} />)
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      const first = (await within(list).findAllByRole('radio'))[0]!
      first.focus()
      // Radix checks the row that took focus only while the arrow key is held.
      await user.keyboard('{ArrowDown>}')
      await waitFor(() => expect(screen.getByRole('button', { name: /^Bind to S-\d+$/ })).toBeEnabled())
      await user.keyboard('{/ArrowDown}')
      expect(bodies.filter((body) => body.bind_spool_id)).toHaveLength(0)
      expect(bound).not.toHaveBeenCalled()
    })

    it('a pick and "Bind to S-n" post once; after a 409 the same button posts again', async () => {
      const result = await read()
      const bodies: Record<string, unknown>[] = []
      let refuse = true
      server.use(
        http.post('*/api/v1/filament/tags/reads', async ({ request }) => {
          bodies.push((await request.clone().json()) as Record<string, unknown>)
          if (!refuse) return undefined
          refuse = false
          return HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'spool is archived' }, { status: 409 })
        }),
      )
      const bound = vi.fn<(next: TagReadResult) => void>()
      const { user } = renderPage(<NewTag uid={uid} records={[]} result={result} onBound={bound} />)
      expect(screen.getByRole('heading', { name: 'Is it one of these spools?' })).toBeInTheDocument()
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      const radios = await within(list).findAllByRole('radio')
      expect(radios.length).toBeGreaterThan(1)
      await user.click(radios[0]!)
      expect(bodies).toHaveLength(0)
      await user.click(await screen.findByRole('button', { name: /^Bind to S-\d+$/ }))
      expect(await screen.findByRole('alert')).toHaveTextContent('spool is archived')
      expect(bound).not.toHaveBeenCalled()
      expect(bodies).toHaveLength(1)
      expect(bodies[0]!.bind_spool_id).toEqual(expect.any(String))
      expect(within(screen.getByRole('radiogroup', { name: 'Spools' })).getAllByRole('radio').length).toBe(radios.length)
      await user.click(screen.getByRole('button', { name: /^Bind to S-\d+$/ }))
      await waitFor(() => expect(bound).toHaveBeenCalledOnce())
      expect(bodies).toHaveLength(2)
      expect(bodies[1]!.bind_spool_id).toBe(bodies[0]!.bind_spool_id)
    })

    it('names the picked spool on the button and in a failed bind\'s alert', async () => {
      const result = await read()
      server.use(
        http.post('*/api/v1/filament/tags/reads', () => HttpResponse.error()),
      )
      const { user } = renderPage(<NewTag uid={uid} records={[]} result={result} onBound={() => {}} />)
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      const radios = await within(list).findAllByRole('radio')
      await user.click(radios[1]!)
      const button = await screen.findByRole('button', { name: /^Bind to S-\d+$/ })
      const code = /S-\d+/.exec(button.textContent ?? '')![0]
      await user.click(button)
      expect(await screen.findByRole('alert')).toHaveTextContent(`bind the tag to spool ${code}`)
    })
  })

  it('a new tag spool shows the required fields and sends them with the create (#7703)', async () => {
    entityMock.schemas.spool = { ...entityMock.schemas.spool!, required: ['lot_number'] }
    const uid = '04:01:02:03:04:05:09'
    const result = await postTagRead({ uid, records: OPENSPOOL })
    const bound = vi.fn<(next: TagReadResult) => void>()
    const { user } = renderPage(<NewTag uid={uid} records={OPENSPOOL} result={result} onBound={bound} />)
    const field = await screen.findByLabelText('lot_number')
    await user.click(screen.getByRole('button', { name: 'Create a spool from this tag' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Fill the required properties first: lot_number.')
    expect(bound).not.toHaveBeenCalled()
    await user.type(field, 'L-42')
    await user.click(screen.getByRole('button', { name: 'Create a spool from this tag' }))
    await waitFor(() => expect(bound).toHaveBeenCalledOnce())
    const made = [...entityMock.properties].find(([, list]) => list.some((p) => p.value === 'L-42'))
    expect(made?.[0]).toMatch(/^spool:/)
  })
})
