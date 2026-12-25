import { screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import type { BoxOffer } from '../../api/spoolOffers'
import { getSpool, type Spool } from '../../api/filament'
import { seedHomeReturn } from '../../mocks/features/filament'
import { spoolId } from '../../mocks/features/filament/seed'
import { OFFERED_BOX, seedBoxOffer } from '../../mocks/features/filament/spoolOffers'
import { getToasts } from '../../lib/toast'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { useHomeReturnDialog } from './useHomeReturnDialog'

function Host({ offer, spool }: { offer: BoxOffer; spool: Spool }) {
  const { open, openOffer, dialog } = useHomeReturnDialog(() => {})
  return (
    <>
      <button onClick={() => openOffer(offer)}>open the offer</button>
      <button onClick={() => open(spool)}>open the spool</button>
      {dialog}
    </>
  )
}

describe('useHomeReturnDialog (#7167, #11554)', () => {
  beforeEach(() => resetMockState())

  it('shows a dialog on the click, and the box once its spool is read', async () => {
    seedHomeReturn({ empty: true })
    const offer = seedBoxOffer(11, 7)
    const { user } = renderPage(<Host offer={offer} spool={await getSpool(spoolId(11))} />)
    await user.click(screen.getByRole('button', { name: 'open the offer' }))
    expect(await screen.findByRole('heading', { name: `Which spool goes into ${OFFERED_BOX.name}?` })).toBeInTheDocument()
  })

  it('drops an offer whose spool is still read when the person closes it and opens another', async () => {
    seedHomeReturn({ empty: true })
    const offer = seedBoxOffer(11, 7)
    const spool = await getSpool(spoolId(11))
    let answer = () => {}
    const held = new Promise<void>((resolve) => (answer = resolve))
    let reads = 0
    server.use(
      http.get(`/api/v1/filament/spools/${offer.spool.id}`, async () => {
        reads += 1
        await held
      }),
    )
    const { user } = renderPage(<Host offer={offer} spool={spool} />)
    await user.click(screen.getByRole('button', { name: 'open the offer' }))
    await waitFor(() => expect(reads).toBe(1))
    expect(screen.getByRole('dialog', { name: `Does S-11 go into ${OFFERED_BOX.name}?` })).toHaveTextContent('Loading…')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'open the spool' }))
    expect(await screen.findByRole('heading', { name: 'Which spool goes into Dry box 2?' })).toBeInTheDocument()
    answer()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('heading', { name: `Which spool goes into ${OFFERED_BOX.name}?` })).toBeNull()
  })

  it('closes and says so when the offered spool could not be read (#11792)', async () => {
    seedHomeReturn({ empty: true })
    const offer = seedBoxOffer(11, 7)
    const spool = await getSpool(spoolId(11))
    server.use(http.get(`/api/v1/filament/spools/${offer.spool.id}`, () => HttpResponse.json({ detail: 'boom' }, { status: 500 })))
    const { user } = renderPage(<Host offer={offer} spool={spool} />)
    await user.click(screen.getByRole('button', { name: 'open the offer' }))
    await waitFor(() => expect(getToasts().at(-1)?.title).toBe('S-11 could not be read'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
