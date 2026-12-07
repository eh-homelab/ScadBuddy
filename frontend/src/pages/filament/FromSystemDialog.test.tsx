import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { noSystemPresets, writePending, writesOff } from '../../mocks/features/filament/presets'
import { server } from '../../mocks/server'
import { widthLimits } from '../../test/fieldWidth'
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
  it('lists each Bambu process with the printer models and nozzle sizes its printers name, and searches them', async () => {
    const { user, dialog } = await open()
    const standard = await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) })
    expect(standard).toHaveAccessibleName(`${STANDARD} H2C 0.4 mm`)
    expect(within(dialog).getByRole('radio', { name: /0\.28mm Extra Draft @BBL H2C/ })).toHaveAccessibleName('0.28mm Extra Draft @BBL H2C H2C 0.4 mm, 0.6 mm')
    expect(within(dialog).getByRole('radio', { name: /@BBL X1C/ })).toHaveAccessibleName('0.20mm Standard @BBL X1C X1 Carbon, X1, P1S 0.4 mm')
    await user.type(within(dialog).getByRole('searchbox', { name: 'Search Bambu processes' }), 'x1c')
    expect(within(dialog).getAllByRole('radio')).toHaveLength(1)
    expect(within(dialog).getByRole('radio', { name: /@BBL X1C/ })).toBeInTheDocument()
    await user.type(within(dialog).getByRole('searchbox', { name: 'Search Bambu processes' }), 'zzz')
    expect(within(dialog).getByText(/No Bambu process matches/)).toBeInTheDocument()
  })

  it('opens with the focus in the search box', async () => {
    const { dialog } = await open()
    const search = within(dialog).getByRole('searchbox', { name: 'Search Bambu processes' })
    await waitFor(() => expect(search).toHaveFocus())
    await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) })
    expect(search).toHaveFocus()
  })

  it('filters the list by a term typed before the list arrives (#10080)', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/v1/filament/presets/system', async () => {
        await held
        return undefined
      }),
    )
    const { user, dialog } = await open()
    const search = within(dialog).getByRole('searchbox', { name: 'Search Bambu processes' })
    expect(search).toBeEnabled()
    await user.type(search, 'x1c')
    expect(within(dialog).queryByRole('radio')).not.toBeInTheDocument()
    release()
    await within(dialog).findByRole('radio', { name: /@BBL X1C/ })
    expect(within(dialog).getAllByRole('radio')).toHaveLength(1)
  })

  it('gives the commit message the width of the name field', async () => {
    const { dialog } = await open()
    const name = within(dialog).getByRole('textbox', { name: 'Name' })
    expect(widthLimits(name, dialog)).not.toEqual([])
    expect(widthLimits(within(dialog).getByRole('textbox', { name: 'Commit message' }), dialog)).toEqual(widthLimits(name, dialog))
  })

  it('lists the H2C processes first, then the rest, each by name', async () => {
    const { dialog } = await open()
    await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) })
    const names = within(dialog)
      .getAllByRole('radio')
      .map((radio) => radio.getAttribute('value'))
    expect(names.at(-1)).toBe('0.20mm Standard @BBL X1C')
    const h2c = names.slice(0, -1)
    expect(h2c).toEqual([...h2c].sort())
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

  it('sends the same key and body again after an answer that was lost', async () => {
    // Registered before `watch`, which then sees each send first.
    server.use(http.post('/api/v1/filament/presets/from-system', () => HttpResponse.error(), { once: true }))
    const sent = watch()
    const { user, dialog, onMade } = await open()
    await user.click(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) }))
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument()
    // The copy may have run: the fields are fixed, so the retry sends the same body.
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    await waitFor(() => expect(onMade).toHaveBeenCalledTimes(1))
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
  })

  it('takes a new key after a refusal, so another pick can be copied', async () => {
    server.use(
      http.post(
        '/api/v1/filament/presets/from-system',
        () =>
          HttpResponse.json(
            { type: 'about:blank', title: 'Not found', status: 404, detail: 'Bambu Studio has no process preset of that name.', code: 'system_preset_not_found' },
            { status: 404, headers: { 'Content-Type': 'application/problem+json' } },
          ),
        { once: true },
      ),
    )
    const sent = watch()
    const { user, dialog, onMade } = await open()
    await user.click(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) }))
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Bambu Studio on this server has no process of that name.')
    // The refusal is final: the fields stay open for another pick.
    await user.click(within(dialog).getByRole('radio', { name: /0\.16mm Optimal @BBL H2C/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
    await waitFor(() => expect(onMade).toHaveBeenCalledTimes(1))
    expect(sent).toHaveLength(2)
    expect(sent[1]!.body).toMatchObject({ system_name: '0.16mm Optimal @BBL H2C' })
    expect(sent[1]!.key).not.toBe(sent[0]!.key)
  })

  it('holds "Read again" while the list is read', async () => {
    noSystemPresets()
    const { user, dialog } = await open()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This server has no Bambu Studio presets to copy from.')
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.get(
        '/api/v1/filament/presets/system',
        async () => {
          await answered
          return undefined
        },
        { once: true },
      ),
    )
    noSystemPresets(false)
    await user.click(within(dialog).getByRole('button', { name: 'Read again' }))
    expect(within(dialog).getByRole('button', { name: /Read/ })).toBeDisabled()
    answer()
    expect(await within(dialog).findByRole('radio', { name: new RegExp(STANDARD) })).toBeInTheDocument()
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
