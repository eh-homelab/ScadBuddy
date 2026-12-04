import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../../../api/client'
import type { Resolved } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { FLOWS_TOPIC } from '../../../lib/flows'
import { setFlowState } from '../../../mocks/features/flows'
import { emitRealtime } from '../../../mocks/realtime'
import { renderPage } from '../../../test/utils'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { codeLabel } from '../../../lib/resolvedCode'
import { CodeCard } from './CodeCard'

const place: Resolved = { kind: 'location', id: 'loc-1', code: 'L-4', name: 'Slot 1 of AMS-A', archived: false }
const spool: Resolved = { kind: 'spool', id: 'sp-1', code: 'S-142', name: null, archived: false }
const kind: Resolved = { kind: 'item_kind', id: 'k12', code: 'K-12', name: 'H2C', archived: false }

describe('CodeCard (#7273, the hand-held Scan mode)', () => {
  it('names a place by its code, with its name under it, and opens its page', () => {
    renderPage(<CodeCard resolved={place} />)
    const card = screen.getByRole('region', { name: 'Place L-4' })
    expect(within(card).getByRole('heading', { name: 'Place L-4' })).toBeInTheDocument()
    expect(within(card).getByText('Slot 1 of AMS-A')).toBeInTheDocument()
    expect(within(card).queryByText('Archived')).toBeNull()
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', filamentLinks.location('loc-1'))
  })

  it('names a spool by its code and opens its page', () => {
    renderPage(<CodeCard resolved={spool} />)
    const card = screen.getByRole('region', { name: 'Spool S-142' })
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', filamentLinks.spool('sp-1'))
  })

  it('names an item kind by its code and opens the list of its items (#6949)', () => {
    renderPage(<CodeCard resolved={kind} />)
    const card = screen.getByRole('region', { name: 'Kind K-12' })
    expect(within(card).getByText('H2C')).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', inventoryPaths.kind('k12'))
  })

  it('says when the thing is archived', () => {
    renderPage(<CodeCard resolved={{ ...place, archived: true }} />)
    expect(within(screen.getByRole('region', { name: 'Place L-4' })).getByText('Archived')).toBeInTheDocument()
  })

  // #9833 — src/mocks/features/flows.ts's `weigh-spool` takes a spool, `count-shelf` a place.
  it('offers the flows that take a place, each with Start', async () => {
    renderPage(<CodeCard resolved={place} />)
    const card = screen.getByRole('region', { name: 'Place L-4' })
    const offer = await within(card).findByRole('region', { name: 'Start a flow' })
    expect(within(offer).getByRole('button', { name: 'Start count-shelf' })).toBeInTheDocument()
    expect(within(offer).getByText('Fills Shelf')).toBeInTheDocument()
    expect(within(offer).queryByRole('button', { name: 'Start weigh-spool' })).toBeNull()
  })

  it('offers the flows that take a spool', async () => {
    renderPage(<CodeCard resolved={spool} />)
    const offer = await screen.findByRole('region', { name: 'Start a flow' })
    expect(within(offer).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Start weigh-spool'])
  })

  it('shows nothing extra when no flow takes the thing, or the thing is archived', async () => {
    const listFlows = vi.spyOn(api, 'listFlows')
    renderPage(<CodeCard resolved={kind} />)
    renderPage(<CodeCard resolved={{ ...place, archived: true }} />)
    await waitFor(() => expect(listFlows).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('region', { name: 'Start a flow' })).toBeNull()
  })

  // #9850 — a flow archived after a scan is not offered to the next code the same card shows.
  it('reads the flows again for the next code once a flow changed', async () => {
    const { rerender } = renderPage(<CodeCard resolved={place} />)
    const offer = await screen.findByRole('region', { name: 'Start a flow' })
    expect(within(offer).getByRole('button', { name: 'Start count-shelf' })).toBeInTheDocument()
    setFlowState({ name: 'count-shelf', archived_at: '2026-12-04T00:00:00Z' })
    emitRealtime('flow.changed', [FLOWS_TOPIC])
    rerender(<CodeCard resolved={{ ...place, id: 'loc-2', code: 'L-5' }} />)
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Start a flow' })).toBeNull())
  })

  it('labels a thing by its kind and code', () => {
    expect(codeLabel(place)).toBe('Place L-4')
    expect(codeLabel(spool)).toBe('Spool S-142')
    expect(codeLabel(kind)).toBe('Kind K-12')
  })
})
