import { screen, waitFor, within } from '@testing-library/react'
import { http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { noSystemPresets, writePending, writesOff } from '../../mocks/features/filament/presets'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { FromSystemDialog } from './FromSystemDialog'

const STANDARD = '0.20mm Standard @BBL H2C'

async function open() {
  const calls = { onMade: vi.fn(), onClose: vi.fn() }
  const view = renderPage(<FromSystemDialog {...calls} />)
  const dialog = await screen.findByRole('dialog', { name: 'New from a Bambu process' })
  return { ...view, ...calls, dialog }
}

/** Every from-system body and key the dialog sends; the mock answers. */
function watch() {
  const sent: { body: unknown; key: string | null }[] = []
  server.use(
    http.post('/api/v1/filament/presets/from-system', async ({ request }) => {
      sent.push({ body: await request.clone().json(), key: request.headers.get('Idempotency-Key') })
      return undefined
    }),
  )
  return sent
}

describe('FromSystemDialog', () => {
  it('lists each Bambu process with the nozzle sizes its printers name, and searches them', async () => {
    const { user, dialog } = await open()
    const standard = await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) })
    expect(standard).toHaveAccessibleName(`${STANDARD} 0.4 mm`)
    expect(within(dialog).getByRole('radio', { name: /0\.28mm Extra Draft @BBL H2C/ })).toHaveAccessibleName('0.28mm Extra Draft @BBL H2C 0.4 mm, 0.6 mm')
    await user.type(within(dialog).getByRole('searchbox', { name: 'Search Bambu processes' }), 'x1c')
    expect(within(dialog).getAllByRole('radio')).toHaveLength(1)
    expect(within(dialog).getByRole('radio', { name: /@BBL X1C/ })).toBeInTheDocument()
    await user.type(within(dialog).getByRole('searchbox', { name: 'Search Bambu processes' }), 'zzz')
    expect(within(dialog).getByText(/No Bambu process matches/)).toBeInTheDocument()
  })

  it('copies a Bambu process and opens it', async () => {
    const sent = watch()
    const { user, dialog, onMade } = await open()
    await user.click(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) }))
    const name = within(dialog).getByRole('textbox', { name: 'Name' })
    expect(name).toHaveValue(`${STANDARD} (ScadBuddy)`)
    await user.clear(name)
    await user.type(name, 'Draft walls')
    await user.type(within(dialog).getByRole('textbox', { name: 'Commit message' }), 'For quick drafts')
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    await waitFor(() => expect(onMade).toHaveBeenCalledTimes(1))
    expect(onMade.mock.calls[0]![0]).toMatchObject({ kind: 'process', name: 'Draft walls', document: { inherits: STANDARD } })
    expect(sent).toEqual([{ body: { kind: 'process', system_name: STANDARD, name: 'Draft walls', message: 'For quick drafts' }, key: expect.any(String) }])
  })

  it('keeps an edited name when another process is picked', async () => {
    const { user, dialog } = await open()
    await user.click(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) }))
    const name = within(dialog).getByRole('textbox', { name: 'Name' })
    await user.clear(name)
    await user.type(name, 'Mine')
    await user.click(within(dialog).getByRole('radio', { name: /0\.16mm Optimal @BBL H2C/ }))
    expect(name).toHaveValue('Mine')
  })

  it("refuses a name equal to the Bambu process's", async () => {
    const sent = watch()
    const { user, dialog } = await open()
    await user.click(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) }))
    const name = within(dialog).getByRole('textbox', { name: 'Name' })
    await user.clear(name)
    await user.type(name, ` ${STANDARD}`)
    expect(within(dialog).getByRole('alert')).toHaveTextContent("Give the copy a name other than the Bambu process's.")
    expect(name).toHaveAttribute('aria-invalid', 'true')
    expect(within(dialog).getByRole('button', { name: 'Copy process' })).toBeDisabled()
    expect(sent).toEqual([])
  })

  it('sends the same key again after a failure', async () => {
    const sent = watch()
    writePending()
    const { user, dialog, onMade } = await open()
    await user.click(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) }))
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The copy has not finished yet')
    // The write may still run: the fields are fixed, so the retry sends the same body.
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toBeDisabled()
    writePending(false)
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    await waitFor(() => expect(onMade).toHaveBeenCalledTimes(1))
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
  })

  it('says why the list cannot be read, and reads it again', async () => {
    noSystemPresets()
    const { user, dialog } = await open()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This server has no Bambu Studio presets to copy from.')
    noSystemPresets(false)
    await user.click(within(dialog).getByRole('button', { name: 'Read again' }))
    expect(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) })).toBeInTheDocument()
  })

  it('says writes are not on yet, and offers no copy', async () => {
    writesOff()
    const { dialog } = await open()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Writes are not on yet on this server.')
    expect(within(dialog).queryByRole('button', { name: 'Read again' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Copy process' })).toBeDisabled()
  })
})
