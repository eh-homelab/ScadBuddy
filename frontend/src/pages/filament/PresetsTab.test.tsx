import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { listTypes } from '../../api/filament'
import { listPresets } from '../../api/filamentPresets'
import { BEHIND_FORK, DROPPED_PROCESS, EVEN_FORK, FORK_BASE, mirrorShows, presetsOff, PROCESS_FORK, PROCESS_PRESET, writesOff } from '../../mocks/features/filament/presets'
import { T } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { http, HttpResponse } from 'msw'
import { Route, Routes, useLocation } from 'react-router'
import { addToQueryBox } from '../../test/queryBox'
import { renderPage } from '../../test/utils'
import { PresetsTab } from './PresetsTab'

const presets = () => screen.findByRole('table', { name: 'Presets' })
const presetRows = (table: HTMLElement) => within(table).getAllByRole('row').filter((row) => row.dataset.preset)
const rowOf = (rows: HTMLElement[], id: number) => rows.find((one) => one.dataset.preset === String(id))!

describe('the Presets tab', () => {
  it('lists each preset with its source, version and mirror state', async () => {
    renderPage(<PresetsTab />)
    const rows = presetRows(await presets())
    const { rows: all } = await listPresets()
    expect(rows).toHaveLength(all.length)
    const failed = all.find((row) => row.mirror === 'failed')!
    const row = rowOf(rows, failed.id)
    expect(within(row).getByText('Manual')).toBeInTheDocument()
    expect(within(row).getByText(`v${failed.version}`)).toBeInTheDocument()
    expect(within(row).getByText('Failed')).toHaveAttribute('title', failed.mirror_error)
    expect(within(row).getByText(failed.mirror_error!)).toBeVisible()
    const sent = rowOf(rows, all.find((one) => one.mirror === 'sent')!.id)
    expect(within(sent).getByText('3DFP')).toBeInTheDocument()
    expect(within(sent).getByText('Sent')).toBeInTheDocument()
  })

  it('filters by source', async () => {
    const { user } = renderPage(<PresetsTab />)
    await presets()
    await addToQueryBox(user, 'Search presets', 'source:')
    await user.click(await screen.findByRole('option', { name: 'Bambuddy' }))
    expect(screen.getByRole('combobox', { name: 'Search presets' })).toHaveValue('source:bambuddy ')
    const rows = presetRows(await presets())
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByText('Bambuddy')).toBeInTheDocument()
  })

  it('filters by type from the URL', async () => {
    const { user } = renderPage(<PresetsTab />, { route: `/?type_id=${T.ORANGE}` })
    const types = await listTypes({ includeArchived: true })
    const code = types.find((type) => type.id === T.ORANGE)!.code
    const rows = presetRows(await presets())
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByRole('link', { name: code })).toHaveAttribute('href', `/filament/types/${T.ORANGE}`)
    // The box names the type by its code (#9487).
    const box = screen.getByRole('combobox', { name: 'Search presets' })
    await waitFor(() => expect(box).toHaveValue(`type:${code}`))
    await user.clear(box)
    expect(presetRows(await presets()).length).toBeGreaterThan(1)
  })

  it('says no preset has the type when the type filter matches nothing', async () => {
    renderPage(<PresetsTab />, { route: '/?type_id=00000000-0000-4000-8000-000000000000' })
    expect(await screen.findByText('No preset has this type.')).toBeInTheDocument()
    expect(screen.queryByText(/^No presets yet/)).not.toBeInTheDocument()
  })

  it('keeps the type filter\'s clear button when the list fails', async () => {
    server.use(http.get('/api/v1/filament/presets', () => HttpResponse.json({ detail: 'bad type', code: 'invalid_type_id' }, { status: 422 })))
    const { user } = renderPage(<PresetsTab />, { route: '/?type_id=not-a-uuid' })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    server.resetHandlers()
    await user.click(screen.getByRole('button', { name: /^Clear the type filter/ }))
    expect(presetRows(await presets()).length).toBeGreaterThan(1)
  })

  it('shows no rows of the last type while the new type loads', async () => {
    let release: () => void = () => {}
    const { user } = renderPage(<PresetsTab />, { route: `/?type_id=${T.ORANGE}` })
    expect(presetRows(await presets())).toHaveLength(1)
    const gate = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/filament/presets', async () => {
        await gate
        return undefined
      }),
    )
    await user.clear(screen.getByRole('combobox', { name: 'Search presets' }))
    expect(await screen.findByText('Loading presets…')).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Presets' })).not.toBeInTheDocument()
    release()
    expect(presetRows(await presets()).length).toBeGreaterThan(1)
  })

  it('uses the singular for a count of one', async () => {
    renderPage(<PresetsTab />)
    await presets()
    expect(await screen.findByText('1 type, 2 spools')).toBeInTheDocument()
  })

  it('names a type by the start of its id when the types cannot be loaded', async () => {
    server.use(http.get('/api/v1/filament/types', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    renderPage(<PresetsTab />)
    const row = presetRows(await presets()).find((one) => one.dataset.preset === '1')!
    const link = within(row).getByRole('link', { name: `Type ${T.JADE}` })
    expect(link).toHaveTextContent(T.JADE.slice(0, 8))
  })

  it("opens a preset's page from its name", async () => {
    renderPage(<PresetsTab />)
    const { rows: all } = await listPresets()
    const first = all[0]!
    const row = rowOf(presetRows(await presets()), first.id)
    expect(within(row).getByRole('link', { name: first.name })).toHaveAttribute('href', `/filament/presets/${first.id}`)
  })

  it('shows the Bambuddy id, or none', async () => {
    renderPage(<PresetsTab />)
    const { rows: all } = await listPresets()
    const rows = presetRows(await presets())
    const withId = all.find((row) => row.bb_preset_id !== null)!
    const without = all.find((row) => row.bb_preset_id === null)!
    expect(within(rowOf(rows, withId.id)).getByText(String(withId.bb_preset_id))).toBeInTheDocument()
    expect(within(rowOf(rows, without.id)).getByText('None')).toBeInTheDocument()
  })

  it('says presets are not on when the area is off', async () => {
    presetsOff()
    renderPage(<PresetsTab />)
    expect(await screen.findByText('Presets are not on yet on this server.')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Manual' })).not.toBeInTheDocument()
  })

  it('sends a failed preset again and shows the new state', async () => {
    const { user } = renderPage(<PresetsTab />)
    const { rows: all } = await listPresets()
    const failed = all.find((row) => row.mirror === 'failed')!
    const rows = presetRows(await presets())
    await user.click(within(rowOf(rows, failed.id)).getByRole('button', { name: 'Send again' }))
    expect(await screen.findByText('My PLA, slower: Sent to Bambuddy.')).toBeInTheDocument()
    const row = rowOf(presetRows(await presets()), failed.id)
    expect(within(row).getByText('Sent')).toBeInTheDocument()
    expect(within(row).queryByText(failed.mirror_error!)).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
  })

  it('offers Send again only for a failed or pending send', async () => {
    renderPage(<PresetsTab />)
    const { rows: all } = await listPresets()
    const rows = presetRows(await presets())
    for (const row of all) {
      const button = within(rowOf(rows, row.id)).queryByRole('button', { name: 'Send again' })
      if (row.mirror === 'failed' || row.mirror === 'pending') expect(button).toBeInTheDocument()
      else expect(button).not.toBeInTheDocument()
    }
  })

  it('says writes are not on yet and offers no retry when the server has no writes', async () => {
    writesOff()
    const { user } = renderPage(<PresetsTab />)
    const { rows: all } = await listPresets()
    const failed = all.find((row) => row.mirror === 'failed')!
    await user.click(within(rowOf(presetRows(await presets()), failed.id)).getByRole('button', { name: 'Send again' }))
    expect(await screen.findByText('Writes are not on yet on this server.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
  })

  describe('forks (#9990)', () => {
    it('lists each fork under its base, with how far behind it is', async () => {
      renderPage(<PresetsTab />)
      const rows = presetRows(await presets())
      const ids = rows.map((row) => Number(row.dataset.preset))
      const at = ids.indexOf(FORK_BASE)
      // By name the forks would sort apart from their base; under it they sit in name order.
      expect(ids.slice(at, at + 3)).toEqual([FORK_BASE, EVEN_FORK, BEHIND_FORK])
      const behind = rowOf(rows, BEHIND_FORK)
      expect(behind.dataset.depth).toBe('1')
      expect(within(behind).getByRole('img', { name: 'Fork of Bambu PLA Matte @H2C 0.4 at v1' })).toBeInTheDocument()
      expect(within(behind).getByText('2 changes behind')).toBeInTheDocument()
      const even = rowOf(rows, EVEN_FORK)
      expect(within(even).getByRole('img', { name: 'Fork of Bambu PLA Matte @H2C 0.4 at v2' })).toBeInTheDocument()
      expect(within(even).queryByText(/behind/i)).not.toBeInTheDocument()
      expect(rowOf(rows, FORK_BASE).dataset.depth).toBe('0')
      expect(within(rowOf(rows, FORK_BASE)).queryByRole('img', { name: /^Fork of/ })).not.toBeInTheDocument()
    })

    it('a fork whose base is filtered out stays in the list', async () => {
      renderPage(<PresetsTab />, { route: '/?source=manual' })
      const rows = presetRows(await presets())
      const { rows: all } = await listPresets()
      const manual = all.filter((row) => row.source === 'manual').map((row) => row.id)
      // The server's order is by name; with the base not listed, each fork keeps its place in it.
      expect(rows.map((row) => Number(row.dataset.preset))).toEqual(manual)
      expect(manual).toContain(BEHIND_FORK)
      const behind = rowOf(rows, BEHIND_FORK)
      expect(behind.dataset.depth).toBe('0')
      expect(within(behind).getByRole('img', { name: 'Fork of Bambu PLA Matte @H2C 0.4 at v1' })).toBeInTheDocument()
      expect(within(behind).getByText('2 changes behind')).toBeInTheDocument()
    })

    it('a behind fork with no listed change says Behind', async () => {
      const { rows: all } = await listPresets()
      server.use(
        http.get('/api/v1/filament/presets', () =>
          HttpResponse.json(all.map((row) => (row.id === BEHIND_FORK ? { ...row, changes: [], conflicts: [] } : row.id === EVEN_FORK ? { ...row, behind: true, changes: null, conflicts: null, changes_error: 'document_missing' } : row))),
        ),
      )
      renderPage(<PresetsTab />)
      const rows = presetRows(await presets())
      expect(within(rowOf(rows, BEHIND_FORK)).getByText('Behind')).toBeInTheDocument()
      expect(within(rowOf(rows, EVEN_FORK)).getByText('Behind')).toBeInTheDocument()
    })
  })

  it('says a failed send again in active words', async () => {
    mirrorShows('failed')
    const { user } = renderPage(<PresetsTab />)
    const { rows: all } = await listPresets()
    const failed = all.find((row) => row.mirror === 'failed')!
    await user.click(within(rowOf(presetRows(await presets()), failed.id)).getByRole('button', { name: 'Send again' }))
    expect(await screen.findByText('My PLA, slower: The send failed. See the reason with the preset.')).toBeInTheDocument()
  })

  describe('process presets (#9991)', () => {
    const columns = () => within(screen.getByRole('table', { name: 'Presets' })).getAllByRole('columnheader').map((cell) => cell.textContent)

    it('lists process presets under the Process switch and keeps filament as the default', async () => {
      const { user } = renderPage(<PresetsTab />)
      const filament = presetRows(await presets())
      const { rows: all } = await listPresets()
      expect(filament).toHaveLength(all.length)
      expect(screen.getByRole('radio', { name: 'Filament' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.queryByRole('button', { name: 'New from a Bambu process' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('radio', { name: 'Process' }))
      expect(screen.getByRole('radio', { name: 'Process' })).toHaveAttribute('aria-checked', 'true')
      await waitFor(() => expect(presetRows(screen.getByRole('table', { name: 'Presets' })).map((row) => Number(row.dataset.preset))).toEqual([PROCESS_PRESET, PROCESS_FORK, DROPPED_PROCESS]))
      // A fork sits under its base, as for filament.
      const fork = rowOf(presetRows(await presets()), PROCESS_FORK)
      expect(fork.dataset.depth).toBe('1')
      expect(within(fork).getByRole('img', { name: /^Fork of Draft 0.20mm Standard @H2C at v1$/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'New from a Bambu process' })).toBeInTheDocument()
      await user.click(screen.getByRole('radio', { name: 'Filament' }))
      await waitFor(() => expect(presetRows(screen.getByRole('table', { name: 'Presets' }))).toHaveLength(all.length))
    })

    it('keeps the switch when the process list fails', async () => {
      server.use(http.get('/api/v1/filament/presets', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
      const { user } = renderPage(<PresetsTab />, { route: '/?kind=process' })
      expect(await screen.findByRole('alert')).toHaveTextContent('down')
      server.resetHandlers()
      await user.click(screen.getByRole('radio', { name: 'Filament' }))
      const { rows: all } = await listPresets()
      expect(presetRows(await presets())).toHaveLength(all.length)
    })

    it('shows no filament preset under Process when the server does not know kinds', async () => {
      const { rows: filament } = await listPresets()
      server.use(http.get('/api/v1/filament/presets', () => HttpResponse.json(filament.map(({ kind: _kind, ...row }) => row))))
      renderPage(<PresetsTab />, { route: '/?kind=process' })
      expect(await screen.findByText('No process presets yet. Copy a Bambu process to make one.')).toBeInTheDocument()
    })

    it('opens on the process list from the URL', async () => {
      renderPage(<PresetsTab />, { route: '/?kind=process' })
      const rows = presetRows(await presets())
      expect(rows.map((row) => Number(row.dataset.preset))).toEqual([PROCESS_PRESET, PROCESS_FORK, DROPPED_PROCESS])
    })

    it('a process preset row shows no type or mirror', async () => {
      renderPage(<PresetsTab />, { route: '/?kind=process' })
      const row = rowOf(presetRows(await presets()), PROCESS_PRESET)
      expect(columns()).not.toContain('Source')
      expect(columns()).not.toContain('Type')
      expect(columns()).not.toContain('Bambuddy')
      expect(columns()).not.toContain('Bambuddy id')
      expect(within(row).getByRole('link', { name: 'Draft 0.20mm Standard @H2C' })).toHaveAttribute('href', `/filament/presets/${PROCESS_PRESET}`)
      expect(within(row).getByText('H2C 0.4 mm')).toBeInTheDocument()
      expect(within(row).queryByText('Manual')).not.toBeInTheDocument()
      expect(within(row).queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
    })

    it('copies a Bambu process and opens it', async () => {
      function Opened() {
        return <p>{`Opened ${useLocation().pathname}`}</p>
      }
      const { user } = renderPage(
        <Routes>
          <Route path="/filament/presets" element={<PresetsTab />} />
          <Route path="/filament/presets/:id" element={<Opened />} />
        </Routes>,
        { route: '/filament/presets?kind=process' },
      )
      await presets()
      await user.click(screen.getByRole('button', { name: 'New from a Bambu process' }))
      const dialog = await screen.findByRole('dialog', { name: 'New from a Bambu process' })
      await user.click(await within(dialog).findByRole('radio', { name: /0\.16mm Optimal @BBL H2C/ }))
      expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveValue('0.16mm Optimal @BBL H2C (ScadBuddy)')
      await user.click(within(dialog).getByRole('button', { name: 'Copy process' }))
      const opened = await screen.findByText(/^Opened \/filament\/presets\/\d+$/)
      const id = Number(opened.textContent!.split('/').pop())
      const { rows } = await listPresets({ kind: 'process' })
      expect(rows.find((row) => row.id === id)).toMatchObject({ name: '0.16mm Optimal @BBL H2C (ScadBuddy)', kind: 'process' })
    })
  })
})
