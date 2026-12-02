import { screen, within } from '@testing-library/react'
import { useMemo, useState } from 'react'
import { describe, expect, it } from 'vitest'
import { entityMock } from '../../../mocks/features/entities'
import { T, spoolId } from '../../../mocks/features/filament/seed'
import { renderPage } from '../../../test/utils'
import { SaveCode } from './SaveCode'
import { type ScanSpool, ScanSpoolContext, useScanSpool } from './scanSpool'

// #8470: a scanned code that names nothing is added to the Scan page's open spool.

function Page({ text, start }: { text: string; start: ScanSpool | null }) {
  const [spool, open] = useState<ScanSpool | null>(start)
  const value = useMemo(() => ({ spool, open }), [spool])
  return (
    <ScanSpoolContext.Provider value={value}>
      <SaveCode text={text} />
      <OpenSpool />
    </ScanSpoolContext.Provider>
  )
}

function OpenSpool() {
  const spool = useScanSpool()?.spool
  return <output aria-label="Open spool">{spool ? `#${spool.number}` : 'none'}</output>
}

/** Spool #1 is of Type T-1 (Jade White) in the seed. */
const ONE = { id: spoolId(1), number: 1 }

describe('SaveCode', () => {
  it("adds a lot to the open spool's lot number", async () => {
    const { user } = renderPage(<Page text="01560625Z" start={ONE} />)
    const offer = await screen.findByRole('region', { name: 'Add 01560625Z to Spool #1' })
    const lot = await within(offer).findByRole('button', { name: 'Lot number' })
    expect(within(offer).getByRole('button', { name: 'GTIN' })).toBeInTheDocument()
    expect(within(offer).getByRole('button', { name: 'MPN' })).toBeInTheDocument()
    // A code that is no GTIN is not offered to the type.
    expect(within(offer).queryByRole('button', { name: /Add to Type/ })).toBeNull()
    await user.click(lot)
    expect(await within(offer).findByRole('status')).toHaveTextContent('Added 01560625Z to Spool #1 as Lot number.')
    expect(within(offer).getByRole('link', { name: 'Open Spool #1' })).toHaveAttribute('href', `/filament/spools/${spoolId(1)}`)
    expect(entityMock.propertyPatches).toEqual([{ entity: `spool:${spoolId(1)}`, set: { lot_number: '01560625Z' } }])
    // The key now holds the code.
    expect(within(offer).getByRole('button', { name: /Lot number \(has it\)/ })).toBeDisabled()
  })

  it('names the value a text key replaces', async () => {
    const { user } = renderPage(<Page text="LOT-2" start={ONE} />)
    const offer = await screen.findByRole('region', { name: 'Add LOT-2 to Spool #1' })
    await user.click(await within(offer).findByRole('button', { name: 'Lot number' }))
    await within(offer).findByRole('status')
    renderPage(<Page text="LOT-3" start={ONE} />)
    const next = await screen.findByRole('region', { name: 'Add LOT-3 to Spool #1' })
    expect(await within(next).findByRole('button', { name: 'Lot number (replaces LOT-2)' })).toBeEnabled()
  })

  it("adds a GTIN to the spool's type list, once", async () => {
    const { user } = renderPage(<Page text="6975337041234" start={ONE} />)
    const offer = await screen.findByRole('region', { name: 'Add 6975337041234 to Spool #1' })
    const add = await within(offer).findByRole('button', { name: 'Add to Type T-1 as GTIN' })
    expect(within(offer).getByText('Every spool of Type T-1 shares its GTIN.')).toBeInTheDocument()
    await user.click(add)
    expect(await within(offer).findByRole('status')).toHaveTextContent('Added 6975337041234 to Type T-1 as GTIN.')
    expect(within(offer).getByRole('link', { name: 'Open Type T-1' })).toHaveAttribute('href', `/filament/types/${T.JADE}`)
    expect(entityMock.propertyPatches).toEqual([{ entity: `spool_type:${T.JADE}`, set: { gtin: ['6975337041234'] } }])
  })

  it('adds the code under a key the person names, and refuses a key the server would refuse', async () => {
    const { user } = renderPage(<Page text="B-77" start={ONE} />)
    const offer = await screen.findByRole('region', { name: 'Add B-77 to Spool #1' })
    await user.click(await within(offer).findByRole('button', { name: 'Another key' }))
    await user.type(within(offer).getByRole('textbox', { name: 'Key' }), 'Batch')
    await user.click(within(offer).getByRole('button', { name: 'Add' }))
    expect(within(offer).getByRole('alert')).toHaveTextContent('A key starts with a lower-case letter')
    expect(entityMock.propertyPatches).toEqual([])
    await user.clear(within(offer).getByRole('textbox', { name: 'Key' }))
    await user.type(within(offer).getByRole('textbox', { name: 'Key' }), 'batch')
    await user.click(within(offer).getByRole('button', { name: 'Add' }))
    expect(await within(offer).findByRole('status')).toHaveTextContent('Added B-77 to Spool #1 as Batch.')
    expect(entityMock.propertyPatches).toEqual([{ entity: `spool:${spoolId(1)}`, set: { batch: 'B-77' } }])
  })

  it('offers the picker when no spool is open', async () => {
    const { user } = renderPage(<Page text="01560625Z" start={null} />)
    expect(screen.queryByRole('region', { name: /^Add / })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Choose a spool' }))
    expect(screen.getByText('Choose the spool to add 01560625Z to')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Choose a spool' })).toBeInTheDocument()
    expect(screen.getByLabelText('Open spool')).toHaveTextContent('none')
  })
})
