import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { BEHIND_FORK, DROPPED_PROCESS, EVEN_FORK, FORK_BASE, LOST_PRESET, mirrorShows, PROCESS_FORK, PROCESS_PRESET, PROCESS_VALUES, PROCESS_VALUES_FORK, presetsOff, writesOff } from '../../mocks/features/filament/presets'
import { setProcessValues } from '../../mocks/features/processValues'
import { server } from '../../mocks/server'
import { copyPreset, detachPreset, editPreset, forkPreset, getPreset, presetFromSystem, type PresetDetach } from '../../api/filamentPresets'
import { T } from '../../mocks/features/filament/seed'
import { widthLimits } from '../../test/fieldWidth'
import { choose, optionsOf } from '../../test/select'
import { renderPage } from '../../test/utils'
import { PresetPage } from './PresetPage'

const show = (id: number) => renderPage(<PresetPage />, { route: `/filament/presets/${id}`, path: '/filament/presets/:id' })

const problem = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}) =>
  HttpResponse.json({ type: 'about:blank', title: detail, status, detail, code, ...extra }, { status, headers: { 'Content-Type': 'application/problem+json' } })

const detail = (over: Record<string, unknown>) => ({
  id: 3,
  ref: 'sb-3',
  name: 'Stub',
  source: 'manual',
  version: 1,
  type_id: null,
  printer_model: null,
  nozzle_diameter: null,
  filament_type: null,
  filament_colour: null,
  compatible_printers: [],
  sha256: 'a',
  bb_preset_id: null,
  bb_instance: null,
  mirror: 'sent',
  mirror_error: null,
  mirror_error_at: null,
  used_by_types: 0,
  used_by_spools: 0,
  created_at: '2026-11-26T10:00:00Z',
  updated_at: '2026-11-26T10:00:00Z',
  base: null,
  base_version: null,
  own_keys: null,
  behind: false,
  changes: null,
  conflicts: null,
  changes_error: null,
  versions: [{ version: 1, sha256: 'a', made_by: null, made_at: '2026-11-26T10:00:00Z', fetch_run_id: null, bb_updated_at: null, commit: null, message: null, base_id: null, base_version: null, pulled: false }],
  document: {},
  document_error: null,
  forks: [],
  ...over,
})

describe('the preset page', () => {
  it('shows the versions newest first and the keys that changed from the previous version', async () => {
    show(3)
    expect(await screen.findByRole('heading', { level: 1, name: 'My PLA, slower' })).toBeInTheDocument()
    const versions = Array.from((await screen.findByRole('list', { name: 'Versions' })).children) as HTMLElement[]
    expect(versions).toHaveLength(2)
    expect(within(versions[0]!).getByText('v2')).toBeInTheDocument()
    expect(within(versions[1]!).getByText('v1')).toBeInTheDocument()
    expect(await within(versions[0]!).findByText('nozzle_temperature')).toBeInTheDocument()
    expect(within(versions[0]!).getByText('filament_max_volumetric_speed')).toBeInTheDocument()
    expect(within(versions[1]!).getByText('First version.')).toBeInTheDocument()
  })

  it('compares any two versions the person picks', async () => {
    const { user } = show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    await choose(user, within(compare).getByRole('combobox', { name: 'From' }), 'v2')
    await choose(user, within(compare).getByRole('combobox', { name: 'To' }), 'v1')
    const table = await within(compare).findByRole('table', { name: 'Changed keys, v2 to v1' })
    const row = within(table).getByText('nozzle_temperature').closest('tr')!
    expect(within(row).getByText('220')).toBeInTheDocument()
    expect(within(row).getByText('215')).toBeInTheDocument()
  })

  it('labels each side of a changed key in its own cell, for the stacked rows of a narrow screen', async () => {
    const { user } = show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    await choose(user, within(compare).getByRole('combobox', { name: 'From' }), 'v1')
    await choose(user, within(compare).getByRole('combobox', { name: 'To' }), 'v2')
    const table = await within(compare).findByRole('table', { name: 'Changed keys, v1 to v2' })
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Key', 'Before', 'After'])
    const [before, after] = within(within(table).getByText('nozzle_temperature').closest('tr')!).getAllByRole('cell')
    expect(before).toHaveTextContent(/^Before215$/)
    expect(after).toHaveTextContent(/^After220$/)
  })

  it("shows the current document's keys with a filter box", async () => {
    const { user } = show(3)
    const doc = await screen.findByRole('region', { name: 'Document' })
    expect(await within(doc).findByText('nozzle_temperature')).toBeInTheDocument()
    expect(within(doc).getByText('filament_max_volumetric_speed')).toBeInTheDocument()
    const box = within(doc).getByRole('combobox', { name: 'Filter keys' })
    await user.type(box, 'volumetric')
    expect(within(doc).queryByText('nozzle_temperature')).not.toBeInTheDocument()
    expect(within(doc).getByText('filament_max_volumetric_speed')).toBeInTheDocument()
    await user.clear(box)
    await user.type(box, 'zzz')
    expect(within(doc).getByText('No key matches “zzz”.')).toBeInTheDocument()
  })

  it('shows a list value as one line for each item', async () => {
    server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ document: { compatible_printers: ['H2C 0.4', 'H2C 0.6'] } }))))
    show(3)
    const doc = await screen.findByRole('region', { name: 'Document' })
    expect(await within(doc).findByText('H2C 0.4')).toBeInTheDocument()
    expect(within(doc).getByText('H2C 0.6')).toBeInTheDocument()
  })

  it("shows a message when a version's document is missing", async () => {
    show(LOST_PRESET)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    await waitFor(() => expect(within(compare).getByRole('combobox', { name: 'To' })).toHaveTextContent('v2'))
    expect(await within(compare).findByText('The document of one of these versions is not in the store.')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Versions' })).toBeInTheDocument()
  })

  it('says why the document is not shown when the store is not set up', async () => {
    server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ document: null, document_error: 'store_not_configured' }))))
    show(3)
    expect(await screen.findByText('The blob store is not set up, so the document cannot be read.')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Versions' })).toBeInTheDocument()
  })

  it('shows a message in the compare area when a diff answers 503', async () => {
    server.use(http.get('/api/v1/filament/presets/3/diff', () => problem(503, 'store_unavailable', 'down')))
    show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    expect(await within(compare).findByText('The blob store did not answer. Try again.')).toBeInTheDocument()
  })

  it('asks again when the same pair is picked after a failure', async () => {
    let calls = 0
    server.use(
      http.get('/api/v1/filament/presets/3/diff', () => {
        calls += 1
        return calls === 1 ? problem(503, 'store_unavailable', 'down') : HttpResponse.json({ preset_id: 3, from_version: 1, to_version: 2, changes: [] })
      }),
    )
    const { user } = show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    expect(await within(compare).findByText('The blob store did not answer. Try again.')).toBeInTheDocument()
    expect(calls).toBe(1)
    await choose(user, within(compare).getByRole('combobox', { name: 'From' }), 'v2')
    await choose(user, within(compare).getByRole('combobox', { name: 'From' }), 'v1')
    await waitFor(() => expect(calls).toBe(2))
    expect(await within(compare).findByText('No key changed.')).toBeInTheDocument()
  })

  it('asks again when Try again is clicked after a failure', async () => {
    let calls = 0
    server.use(
      http.get('/api/v1/filament/presets/3/diff', () => {
        calls += 1
        return calls === 1 ? problem(503, 'store_unavailable', 'down') : HttpResponse.json({ preset_id: 3, from_version: 1, to_version: 2, changes: [{ key: 'nozzle_temperature', before: '200', after: '210' }] })
      }),
    )
    const { user } = show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    expect(await within(compare).findByText('The blob store did not answer. Try again.')).toBeInTheDocument()
    expect(calls).toBe(1)
    await user.click(within(compare).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(calls).toBe(2))
    expect(await within(compare).findByRole('table', { name: 'Changed keys, v1 to v2' })).toBeInTheDocument()
    expect(within(compare).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('says presets are not on when the area is off', async () => {
    presetsOff()
    show(3)
    expect(await screen.findByText('Presets are not on yet on this server.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Presets' })).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Versions' })).not.toBeInTheDocument()
  })

  it('says there is no such preset on a 404 with a code', async () => {
    show(999)
    expect(await screen.findByText('There is no such preset.')).toBeInTheDocument()
  })

  const versionsOf = (numbers: number[]) => numbers.map((version) => ({ version, sha256: `a${version}`, made_by: null, made_at: '2026-11-26T10:00:00Z', fetch_run_id: null, bb_updated_at: null, commit: null, message: null, base_id: null, base_version: null, pulled: false }))

  it('asks for the changed keys of the newest 10 versions until Show more is clicked', async () => {
    const numbers = Array.from({ length: 12 }, (_, at) => 12 - at)
    const asked: string[] = []
    server.use(
      http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ version: 12, versions: versionsOf(numbers), document: {} }))),
      http.get('/api/v1/filament/presets/3/diff', ({ request }) => {
        const url = new URL(request.url)
        asked.push(`${url.searchParams.get('from_version')}:${url.searchParams.get('to_version')}`)
        return HttpResponse.json({ preset_id: 3, from_version: 0, to_version: 0, changes: [] })
      }),
    )
    const { user } = show(3)
    const list = await screen.findByRole('list', { name: 'Versions' })
    await waitFor(() => expect(within(list).getAllByText('No key changed.').length).toBeGreaterThan(0))
    // 10 versions shown: 10 diffs, and the Compare pair (11:12) is one of them.
    expect(list.children).toHaveLength(10)
    expect(asked.length).toBeLessThanOrEqual(10)
    expect(asked).not.toContain('1:2')
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(list.children).toHaveLength(12))
    await waitFor(() => expect(asked).toContain('1:2'))
    expect(asked.length).toBeLessThanOrEqual(12)
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument()
  })

  it('asks for the pair of the newest two versions once', async () => {
    const asked: string[] = []
    server.use(
      http.get('/api/v1/filament/presets/3/diff', ({ request }) => {
        const url = new URL(request.url)
        asked.push(`${url.searchParams.get('from_version')}:${url.searchParams.get('to_version')}`)
        return HttpResponse.json({ preset_id: 3, from_version: 1, to_version: 2, changes: [] })
      }),
    )
    show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    await within(compare).findByText('No key changed.')
    expect(asked.filter((pair) => pair === '1:2')).toHaveLength(1)
  })

  it('starts the compare from the newest version before the current one when numbers have a gap', async () => {
    const asked: string[] = []
    server.use(
      http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ version: 3, versions: versionsOf([3, 1]), document: {} }))),
      http.get('/api/v1/filament/presets/3/diff', ({ request }) => {
        const url = new URL(request.url)
        asked.push(`${url.searchParams.get('from_version')}:${url.searchParams.get('to_version')}`)
        return HttpResponse.json({ preset_id: 3, from_version: 1, to_version: 3, changes: [] })
      }),
    )
    show(3)
    const compare = await screen.findByRole('region', { name: 'Compare versions' })
    expect(within(compare).getByRole('combobox', { name: 'From' })).toHaveTextContent('v1')
    await waitFor(() => expect(asked).toEqual(['1:3']))
  })

  it('uses the singular for one type and one spool', async () => {
    server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_types: 1, used_by_spools: 1 }))))
    show(3)
    expect(await screen.findByText('Used by 1 type, 1 spool')).toBeInTheDocument()
  })

  describe('history (#9989)', () => {
    const versionItem = async (version: number) => {
      const list = await screen.findByRole('list', { name: 'Versions' })
      return (Array.from(list.children) as HTMLElement[]).find((item) => within(item).queryByText(`v${version}`))!
    }

    it("shows each version's message and short commit", async () => {
      show(3)
      const v2 = await versionItem(2)
      expect(within(v2).getByText('Slower for the 0.2 nozzle')).toBeInTheDocument()
      expect(within(v2).getByText('It strung at the old speed.')).toBeInTheDocument()
      const commit = within(v2).getByText('3b18e51')
      expect(commit).toHaveAttribute('title', '3b18e5120c4d9f7a6e1b0c2d3e4f5a6b7c8d9e0f')
      expect(commit.closest('a')).toBeNull()
      expect(commit.parentElement).toHaveTextContent(/^commit 3b18e51$/)
      const v1 = await versionItem(1)
      expect(within(v1).getByText('Not committed yet')).toBeInTheDocument()
    })

    it("names each version's document hash, so it does not read as a second commit", async () => {
      show(3)
      const v2 = await versionItem(2)
      const sha = '32'.padStart(64, 'a')
      const hash = within(v2).getByText(sha.slice(0, 8))
      expect(hash).toHaveAttribute('title', `Document sha256 ${sha}`)
      expect(hash.parentElement).toHaveTextContent(new RegExp(`^document ${sha.slice(0, 8)}$`))
    })

    it('offers no restore on the current version or on a preset that is not manual', async () => {
      show(3)
      const v2 = await versionItem(2)
      expect(within(v2).queryByRole('button', { name: /^Restore/ })).not.toBeInTheDocument()
      expect(within(await versionItem(1)).getByRole('button', { name: 'Restore this version, v1' })).toBeInTheDocument()
      cleanup()
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ source: '3dfp', version: 2, versions: versionsOf([2, 1]) }))))
      show(3)
      await versionItem(1)
      expect(screen.queryByRole('button', { name: /^Restore/ })).not.toBeInTheDocument()
    })

    it('restores an older version with a message and shows the new version', async () => {
      const { user } = show(3)
      await user.click(within(await versionItem(1)).getByRole('button', { name: 'Restore this version, v1' }))
      const dialog = screen.getByRole('alertdialog', { name: 'Restore v1?' })
      await user.type(within(dialog).getByRole('textbox', { name: 'Commit message' }), 'Back to the slow one')
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await screen.findByText('Restored v1 as v3. Sent to Bambuddy.')).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      await waitFor(() => expect(screen.getByText('Restored v1 as v3. Sent to Bambuddy.')).toHaveFocus())
      const v3 = await versionItem(3)
      expect(within(v3).getByText('Back to the slow one')).toBeInTheDocument()
      expect(within(v3).getByText('Current')).toBeInTheDocument()
      const doc = screen.getByRole('region', { name: 'Document' })
      expect(within(doc).getByText('215')).toBeInTheDocument()
    })

    const restoreBody = (answer: () => Response | Promise<Response>) => {
      const seen: { body: unknown; key: string | null }[] = []
      server.use(
        http.post('/api/v1/filament/presets/3/restore', async ({ request }) => {
          seen.push({ body: await request.json(), key: request.headers.get('Idempotency-Key') })
          return answer()
        }),
      )
      return seen
    }

    const openRestore = async (user: ReturnType<typeof show>['user']) => {
      await user.click(within(await versionItem(1)).getByRole('button', { name: 'Restore this version, v1' }))
      return screen.getByRole('alertdialog', { name: 'Restore v1?' })
    }

    it('leaves the message out of a restore when the field is empty', async () => {
      const seen = restoreBody(() => HttpResponse.json({ changed: true, preset: detail({ version: 3, versions: versionsOf([3, 2, 1]) }) }))
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ version: 1, expected_version: 2 })
      expect(seen[0]!.key).toBeTruthy()
    })

    it('says so when the version is the same as the current one', async () => {
      restoreBody(() => HttpResponse.json({ changed: false, preset: detail({ version: 2, versions: versionsOf([2, 1]) }) }))
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await screen.findByText('That version is the same as the current one. No new version was made.')).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })

    it('says another change came first and reads the preset again', async () => {
      let reads = 0
      server.use(
        http.get('/api/v1/filament/presets/3', () => {
          reads += 1
          return HttpResponse.json(detail({ name: reads > 1 ? 'Edited elsewhere' : 'My PLA, slower', version: reads > 1 ? 3 : 2, versions: versionsOf(reads > 1 ? [3, 2, 1] : [2, 1]) }))
        }),
      )
      restoreBody(() => problem(409, 'version_moved', 'another edit came first', { current_version: 3 }))
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await screen.findByText('Another change came first. The preset is loaded again. Choose the version to restore again.')).toBeInTheDocument()
      expect(await screen.findByRole('heading', { level: 1, name: 'Edited elsewhere' })).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })

    it('reads the preset again after a 503 preset_write_pending, and sends the same key and body again', async () => {
      let reads = 0
      server.use(
        http.get('/api/v1/filament/presets/3', () => {
          reads += 1
          return HttpResponse.json(detail({ version: 2, versions: versionsOf([2, 1]) }))
        }),
      )
      let calls = 0
      const seen = restoreBody(() => {
        calls += 1
        return calls === 1 ? problem(503, 'preset_write_pending', 'not done yet') : HttpResponse.json({ changed: true, preset: detail({ version: 3, versions: versionsOf([3, 2, 1]) }) })
      })
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.type(within(dialog).getByRole('textbox', { name: 'Commit message' }), 'Back to v1')
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await within(dialog).findByText('The restore has not finished yet, and it may still run. Try again: a restore is not done twice.')).toBeInTheDocument()
      await waitFor(() => expect(reads).toBe(2))
      expect(within(dialog).getByRole('textbox', { name: 'Commit message' })).toBeDisabled()
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      await waitFor(() => expect(seen).toHaveLength(2))
      expect(seen[0]!.body).toEqual({ version: 1, expected_version: 2, message: 'Back to v1' })
      expect(seen[1]).toEqual(seen[0])
      expect(await screen.findByText(/^Restored v1 as v3/)).toBeInTheDocument()
    })

    it.each([
      ['version_not_found', 404, 'There is no such version of this preset.'],
      ['document_missing', 409, 'The settings of that version are not in the store, so it cannot be restored.'],
      ['not_manual', 409, 'Only a manual preset can be restored. Make a copy first.'],
    ] as const)('says %s in its own words in the dialog', async (code, status, text) => {
      restoreBody(() => problem(status, code, 'refused'))
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await within(dialog).findByText(text)).toBeInTheDocument()
    })

    it.each([
      ['cycle', 'This restore would make the preset follow itself or one of its own forks. Restore another version.'],
      ['depth_exceeded', 'This restore would make a chain of forks that is at its longest. Restore another version.'],
    ] as const)('says %s in its own words in the dialog', async (code, text) => {
      restoreBody(() => problem(409, code, 'filament preset 5 is a base of filament preset 3'))
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await within(dialog).findByText(text)).toBeInTheDocument()
    })

    it("says so when the old version's name is another preset's (409 name_taken, #10093)", async () => {
      await editPreset(3, { expected_version: 2, name: 'Renamed PLA' }, 'rename')
      const copy = await copyPreset(1, 'My PLA, slower', 'copy')
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(`Another filament preset, ${copy.ref}, has this name: choose another name.`)
    })

    describe('the pin', () => {
      const pinned = (current: { id: number; version: number } | null, old: { id: number; version: number } | null) => {
        const versions = versionsOf([2, 1]).map((one) => (one.version === 1 && old ? { ...one, base_id: old.id, base_version: old.version } : one))
        server.use(
          http.get('/api/v1/filament/presets/3', () =>
            HttpResponse.json(
              detail({
                version: 2,
                versions,
                base: current && { id: current.id, ref: `sb-${current.id}`, name: 'Base', version: 9 },
                base_version: current?.version ?? null,
                own_keys: current && ['name'],
              }),
            ),
          ),
        )
      }

      it('says a restore of a whole version detaches a fork', async () => {
        pinned({ id: 6, version: 2 }, null)
        const { user } = show(3)
        const dialog = await openRestore(user)
        expect(within(dialog).getByText(/It no longer follows sb-6\.$/)).toBeInTheDocument()
      })

      it('says a restore re-attaches a preset, or moves the pin, to the version before', async () => {
        pinned(null, { id: 6, version: 1 })
        const { user } = show(3)
        const dialog = await openRestore(user)
        expect(within(dialog).getByText(/It follows sb-6 at v1 again\.$/)).toBeInTheDocument()
      })

      it('says nothing of the pin when the restore leaves it as it is', async () => {
        pinned({ id: 6, version: 1 }, { id: 6, version: 1 })
        const { user } = show(3)
        const dialog = await openRestore(user)
        expect(within(dialog).queryByText(/follows/)).not.toBeInTheDocument()
      })
    })

    it('refuses a restore message whose first line is over 200 characters, and sends nothing', async () => {
      const seen = restoreBody(() => HttpResponse.json({ changed: true, preset: detail({ version: 3 }) }))
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('textbox', { name: 'Commit message' }))
      await user.paste('s'.repeat(201))
      expect(within(dialog).getByText('The first line, the summary, is at most 200 characters. It has 201.')).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Restore' })).toBeDisabled()
      expect(seen).toHaveLength(0)
    })

    it('says writes are not on yet when the server has no writes', async () => {
      writesOff()
      const { user } = show(3)
      const dialog = await openRestore(user)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
      expect(await screen.findByText('Writes are not on yet on this server.')).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(within(await versionItem(1)).getByRole('button', { name: 'Restore this version, v1' })).toBeDisabled()
    })
  })

  describe('writes', () => {
    it('sends a failed preset again and shows the new state', async () => {
      const { user } = show(3)
      expect(await screen.findByText('Send to Bambuddy failed')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Send again' }))
      expect(await screen.findByText('Sent to Bambuddy.')).toBeInTheDocument()
      expect(screen.getByText('Sent to Bambuddy', { selector: 'span' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
    })

    it('says writes are not on yet, with no retry, when the server has no writes', async () => {
      writesOff()
      const { user } = show(3)
      await user.click(await screen.findByRole('button', { name: 'Send again' }))
      expect(await screen.findByText('Writes are not on yet on this server.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Send again' })).toBeDisabled()
    })

    it('makes a manual copy and opens it', async () => {
      const { user } = show(1)
      await user.click(await screen.findByRole('button', { name: 'Make a copy' }))
      const name = screen.getByRole('textbox', { name: 'Name' })
      expect(name).toHaveValue('Bambu PLA Basic @H2C 0.4 copy')
      await user.clear(name)
      await user.type(name, 'My own PLA')
      await user.click(screen.getByRole('button', { name: 'Create copy' }))
      expect(await screen.findByRole('heading', { level: 1, name: 'My own PLA' })).toBeInTheDocument()
      expect(screen.getByText('Manual')).toBeInTheDocument()
    })

    const copyBodies = () => {
      const seen: unknown[] = []
      server.use(
        http.post('/api/v1/filament/presets/:id/copy', async ({ request }) => {
          seen.push(await request.clone().json())
        }),
      )
      return seen
    }

    it("sends the copy's commit message", async () => {
      const seen = copyBodies()
      const { user } = show(1)
      await user.click(await screen.findByRole('button', { name: 'Make a copy' }))
      await user.type(screen.getByRole('textbox', { name: 'Commit message' }), 'Start from Bambu{Enter}{Enter}For the slow nozzle.')
      await user.click(screen.getByRole('button', { name: 'Create copy' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]).toEqual({ name: 'Bambu PLA Basic @H2C 0.4 copy', message: 'Start from Bambu\n\nFor the slow nozzle.' })
      expect(await screen.findByRole('heading', { level: 1, name: 'Bambu PLA Basic @H2C 0.4 copy' })).toBeInTheDocument()
    })

    it('sends no message with a copy when the field is empty', async () => {
      const seen = copyBodies()
      const { user } = show(1)
      await user.click(await screen.findByRole('button', { name: 'Make a copy' }))
      await user.click(screen.getByRole('button', { name: 'Create copy' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]).toEqual({ name: 'Bambu PLA Basic @H2C 0.4 copy' })
    })

    it("names the commit message's problem in the field's description", async () => {
      const { user } = show(1)
      await user.click(await screen.findByRole('button', { name: 'Make a copy' }))
      const message = screen.getByRole('textbox', { name: 'Commit message' })
      expect(message).not.toHaveAccessibleDescription(/cannot be blank/)
      await user.type(message, '{Enter}body')
      expect(message).toHaveAccessibleDescription(/The first line, the summary, cannot be blank\./)
      expect(screen.getByRole('button', { name: 'Create copy' })).toBeDisabled()
    })

    it('offers edit only on a manual preset', async () => {
      show(1)
      expect(await screen.findByText('Only a manual preset can be edited. Make a copy first.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    })

    it('shows the edit button on a manual preset', async () => {
      show(3)
      expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument()
      expect(screen.queryByText('Only a manual preset can be edited. Make a copy first.')).not.toBeInTheDocument()
    })

    const patchBody = (answer: () => Response | Promise<Response>) => {
      const seen: { body: unknown; key: string | null }[] = []
      server.use(
        http.patch('/api/v1/filament/presets/3', async ({ request }) => {
          seen.push({ body: await request.json(), key: request.headers.get('Idempotency-Key') })
          return answer()
        }),
      )
      return seen
    }

    const openEdit = async (user: ReturnType<typeof show>['user']) => {
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      return screen.getByRole('form', { name: 'Edit preset' })
    }

    it('saves an edit as a new version and shows the mirror state', async () => {
      const { user } = show(3)
      const form = await openEdit(user)
      const temp = within(form).getByRole('textbox', { name: 'Value of nozzle_temperature' })
      await user.clear(temp)
      await user.type(temp, '225')
      await user.click(within(form).getByRole('checkbox', { name: 'Remove filament_max_volumetric_speed' }))
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText('Saved as v3. Sent to Bambuddy.')).toBeInTheDocument()
      expect(screen.queryByRole('form', { name: 'Edit preset' })).not.toBeInTheDocument()
      const doc = screen.getByRole('region', { name: 'Document' })
      expect(within(doc).getByText('225')).toBeInTheDocument()
      expect(within(doc).queryByText('filament_max_volumetric_speed')).not.toBeInTheDocument()
    })

    it('sends expected_version, set and unset', async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      const temp = within(form).getByRole('textbox', { name: 'Value of nozzle_temperature' })
      await user.clear(temp)
      await user.type(temp, '225')
      await user.click(within(form).getByRole('checkbox', { name: 'Remove filament_max_volumetric_speed' }))
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'cool_plate_temp')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), '35')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { nozzle_temperature: ['225'], cool_plate_temp: '35' }, unset: ['filament_max_volumetric_speed'] })
      expect(seen[0]!.key).toBeTruthy()
    })

    it("sends the edit's commit message", async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
      await user.type(within(form).getByRole('textbox', { name: 'Commit message' }), 'Add k{Enter}{Enter}For the test.')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { k: 'v' }, message: 'Add k\n\nFor the test.' })
    })

    it('refuses a commit message with a blank first line, and sends no message when the field is empty', async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
      const message = within(form).getByRole('textbox', { name: 'Commit message' })
      await user.type(message, '{Enter}body')
      expect(within(form).getByText('The first line, the summary, cannot be blank.')).toBeInTheDocument()
      expect(within(form).getByRole('button', { name: 'Save edit' })).toBeDisabled()
      await user.clear(message)
      expect(within(form).queryByText('The first line, the summary, cannot be blank.')).not.toBeInTheDocument()
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { k: 'v' } })
    })

    it('sends no message key when the message is only whitespace', async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
      await user.type(within(form).getByRole('textbox', { name: 'Commit message' }), '  {Enter} ')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { k: 'v' } })
      expect(seen[0]!.body).not.toHaveProperty('message')
    })

    it('drops an added setting with its Remove button', async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'dropped_key')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), '1')
      await user.click(within(form).getByRole('button', { name: 'Remove setting dropped_key' }))
      expect(within(form).queryByRole('textbox', { name: 'New key' })).not.toBeInTheDocument()
      await user.click(within(form).getByRole('button', { name: 'Add another' }))
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'kept_key')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), '2')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { kept_key: '2' } })
    })

    it('says nothing changed when the server made no version', async () => {
      patchBody(() => HttpResponse.json({ changed: false, preset: detail({ id: 3, version: 2 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.clear(within(form).getByRole('textbox', { name: 'Name' }))
      await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Renamed')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText('Nothing changed. No new version was made.')).toBeInTheDocument()
    })

    it('says another edit came first and reloads', async () => {
      let reads = 0
      server.use(
        http.get('/api/v1/filament/presets/3', () => {
          reads += 1
          return HttpResponse.json(detail({ name: reads > 1 ? 'Edited elsewhere' : 'My PLA, slower', version: reads > 1 ? 3 : 2, versions: versionsOf(reads > 1 ? [3, 2, 1] : [2, 1]) }))
        }),
      )
      patchBody(() => problem(409, 'version_moved', 'another edit came first'))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText('Another edit came first. The preset is loaded again. Make your change again.')).toBeInTheDocument()
      expect(await screen.findByRole('heading', { level: 1, name: 'Edited elsewhere' })).toBeInTheDocument()
      expect(reads).toBe(2)
      expect(screen.queryByRole('form', { name: 'Edit preset' })).not.toBeInTheDocument()
    })

    it('sends the same key again after a 503 preset_write_pending', async () => {
      let calls = 0
      const seen = patchBody(() => {
        calls += 1
        return calls === 1 ? problem(503, 'preset_write_pending', 'not done yet') : HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) })
      })
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
      await user.type(within(form).getByRole('textbox', { name: 'Commit message' }), 'Add k')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await within(form).findByText('The write has not finished yet, and it may still run. Try again: a copy or an edit is not done twice.')).toBeInTheDocument()
      expect(within(form).getByRole('textbox', { name: 'Commit message' })).toBeDisabled()
      expect(within(form).getByRole('textbox', { name: 'New value' })).toBeDisabled()
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(2))
      expect(seen[1]).toEqual(seen[0])
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { k: 'v' }, message: 'Add k' })
      expect(seen[1]!.key).toBe(seen[0]!.key)
      expect(seen[0]!.key).toBeTruthy()
      expect(await screen.findByText(/^Saved as v3/)).toBeInTheDocument()
    })

    it('sends a new key when the form is opened again', async () => {
      const seen = patchBody(() => problem(422, 'key_refused', 'the key bad cannot be set or unset', { key: 'bad' }))
      const { user } = show(3)
      for (let round = 0; round < 2; round += 1) {
        const form = await openEdit(user)
        await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'bad')
        await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
        await user.click(within(form).getByRole('button', { name: 'Save edit' }))
        expect(await within(form).findByText('The key bad is not allowed in this edit. Change it or take it out.')).toBeInTheDocument()
        await user.click(within(form).getByRole('button', { name: 'Cancel' }))
      }
      expect(seen[0]!.key).not.toBe(seen[1]!.key)
    })

    it('says in its own words that the server did not accept the edit', async () => {
      patchBody(() => problem(422, 'invalid_input', 'an edit needs a name, a key to set or a key to unset'))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'v')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await within(form).findByText('The change is not valid: an edit needs a name, a key to set or a key to unset.')).toBeInTheDocument()
    })

    describe('a name another preset has (409 name_taken, #10093)', () => {
      const TAKEN = 'Another filament preset, sb-2, has this name: choose another name.'

      it('says so in the copy form', async () => {
        const { user } = show(1)
        await user.click(await screen.findByRole('button', { name: 'Make a copy' }))
        const name = screen.getByRole('textbox', { name: 'Name' })
        await user.clear(name)
        await user.type(name, 'Bambuddy PETG HF')
        await user.click(screen.getByRole('button', { name: 'Create copy' }))
        expect(await screen.findByRole('alert')).toHaveTextContent(TAKEN)
        expect(screen.getByRole('heading', { level: 1, name: 'Bambu PLA Basic @H2C 0.4' })).toBeInTheDocument()
      })

      it('says so in the edit form', async () => {
        const { user } = show(3)
        const form = await openEdit(user)
        const name = within(form).getByRole('textbox', { name: 'Name' })
        await user.clear(name)
        await user.type(name, 'Bambuddy PETG HF')
        await user.click(within(form).getByRole('button', { name: 'Save edit' }))
        expect(await within(form).findByRole('alert')).toHaveTextContent(TAKEN)
      })

      it('says so in the fork form', async () => {
        const { user } = show(1)
        await user.click(await screen.findByRole('button', { name: 'Fork' }))
        const form = screen.getByRole('form', { name: 'Fork this preset' })
        const name = within(form).getByRole('textbox', { name: 'Name' })
        await user.clear(name)
        await user.type(name, 'Bambuddy PETG HF')
        await user.click(within(form).getByRole('button', { name: 'Create fork' }))
        expect(await within(form).findByRole('alert')).toHaveTextContent(TAKEN)
      })
    })

    it('says why Edit is off when the preset has no document', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ version: 2, document: null, document_error: 'document_missing', versions: versionsOf([2, 1]) }))))
      show(3)
      expect(await screen.findByRole('button', { name: 'Edit' })).toBeDisabled()
      expect(screen.getByText('The document is not in the store, so this preset cannot be edited.')).toBeInTheDocument()
    })

    it('gives the commit message the width of the name field', async () => {
      const { user } = show(3)
      const form = await openEdit(user)
      const name = within(form).getByRole('textbox', { name: 'Name' })
      expect(widthLimits(name, form)).not.toEqual([])
      expect(widthLimits(within(form).getByRole('textbox', { name: 'Commit message' }), form)).toEqual(widthLimits(name, form))
    })

    it('shows a one-line value as one line with no resize grip, and gives a list a line for each item', async () => {
      const { user } = show(3)
      const form = await openEdit(user)
      const temp = within(form).getByRole('textbox', { name: 'Value of nozzle_temperature' })
      expect(temp).toHaveValue('220')
      expect(temp).toHaveAttribute('rows', '1')
      expect(temp).toHaveClass('resize-none')
      await user.type(temp, '{Enter}230')
      expect(temp).toHaveAttribute('rows', '2')
      expect(temp).not.toHaveClass('resize-none')
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      const added = within(form).getByRole('textbox', { name: 'New value' })
      expect(added).toHaveAttribute('rows', '1')
      expect(added).toHaveClass('resize-none')
      await user.type(added, 'a{Enter}b')
      expect(added).toHaveAttribute('rows', '2')
      expect(added).not.toHaveClass('resize-none')
    })

    it('refuses an empty list item in the form, and sends nothing', async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      const temp = within(form).getByRole('textbox', { name: 'Value of nozzle_temperature' })
      await user.clear(temp)
      await user.type(temp, '225{Enter}{Enter}230')
      expect(within(form).getByText('nozzle_temperature: a list item is empty. Fill it in or delete the line.')).toBeInTheDocument()
      expect(within(form).getByRole('button', { name: 'Save edit' })).toBeDisabled()
      await user.clear(temp)
      await user.type(temp, '225{Enter}230')
      expect(within(form).queryByText(/a list item is empty/)).not.toBeInTheDocument()
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { nozzle_temperature: ['225', '230'] } })
    })

    it('sends an empty list when the whole list text is cleared', async () => {
      const seen = patchBody(() => HttpResponse.json({ changed: true, preset: detail({ id: 3, version: 3 }) }))
      const { user } = show(3)
      const form = await openEdit(user)
      await user.clear(within(form).getByRole('textbox', { name: 'Value of nozzle_temperature' }))
      expect(within(form).queryByText(/a list item is empty/)).not.toBeInTheDocument()
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]!.body).toEqual({ expected_version: 2, set: { nozzle_temperature: [] } })
    })

    it('refuses an empty line in a new list value too', async () => {
      const { user } = show(3)
      const form = await openEdit(user)
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'k')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), 'a{Enter}')
      expect(within(form).getByText('k: a list item is empty. Fill it in or delete the line.')).toBeInTheDocument()
      expect(within(form).getByRole('button', { name: 'Save edit' })).toBeDisabled()
    })

    it.each([
      ['mirror_off', 'The send to Bambuddy is off in Settings.'],
      ['not_configured', 'Bambuddy is not set up in Settings.'],
      ['instance_changed', 'Bambuddy changed. Reset the Bambuddy links in Settings first.'],
    ] as const)('says %s in its own words on a send again', async (code, text) => {
      mirrorShows(code)
      const { user } = show(3)
      await user.click(await screen.findByRole('button', { name: 'Send again' }))
      expect(await screen.findByText(text)).toBeInTheDocument()
    })

    it.each([
      ['busy', 'A send is running now. Wait a moment, then send again.'],
      ['pending', 'The send is queued. Bambuddy has not got this version yet.'],
      ['failed', 'The send failed. See the reason with the preset.'],
    ] as const)('says the outcome %s of a send again', async (outcome, text) => {
      mirrorShows(outcome)
      const { user } = show(3)
      await user.click(await screen.findByRole('button', { name: 'Send again' }))
      expect(await screen.findByText(text)).toBeInTheDocument()
    })
  })

  describe('forks (#9990)', () => {
    const rowOf = (table: HTMLElement, key: string) => within(table).getByText(key).closest('tr')!

    it("shows a fork's base and marks inherited values", async () => {
      show(BEHIND_FORK)
      expect(await screen.findByRole('heading', { level: 1, name: 'Signal Red PLA Matte' })).toBeInTheDocument()
      const base = screen.getByRole('link', { name: 'Bambu PLA Matte @H2C 0.4' })
      expect(base).toHaveAttribute('href', `/filament/presets/${FORK_BASE}`)
      expect(base.closest('p')).toHaveTextContent('Fork of Bambu PLA Matte @H2C 0.4 at v1')

      const doc = within(screen.getByRole('region', { name: 'Document' })).getByRole('table', { name: 'Document keys' })
      expect(within(rowOf(doc, 'filament_colour')).getByText('own')).toBeInTheDocument()
      expect(within(rowOf(doc, 'nozzle_temperature')).getByText(`from sb-${FORK_BASE} v1`)).toBeInTheDocument()

      const versions = await screen.findByRole('list', { name: 'Versions' })
      expect(within(versions).getByText(`sb-${FORK_BASE} v1`)).toBeInTheDocument()
      expect(within(versions).queryByText('pulled')).not.toBeInTheDocument()

      const changes = screen.getByRole('region', { name: 'Base changes' })
      const table = within(changes).getByRole('table', { name: `Changes in sb-${FORK_BASE} since v1` })
      expect(within(rowOf(table, 'filament_colour')).getByText('Conflict')).toBeInTheDocument()
      expect(within(rowOf(table, 'nozzle_temperature')).queryByText('Conflict')).not.toBeInTheDocument()
      expect(within(rowOf(table, 'nozzle_temperature')).getByText('225')).toBeInTheDocument()
      expect(within(changes).getByRole('button', { name: 'Pull v2' })).toBeInTheDocument()
    })

    it('shows no base changes on a fork that is not behind', async () => {
      show(EVEN_FORK)
      expect(await screen.findByRole('heading', { level: 1, name: 'Arctic Blue PLA Matte' })).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Base changes' })).not.toBeInTheDocument()
    })

    it('pulls the base and marks the new version as pulled', async () => {
      const { user } = show(BEHIND_FORK)
      await user.click(await screen.findByRole('button', { name: 'Pull v2' }))
      const dialog = screen.getByRole('alertdialog', { name: `Pull sb-${FORK_BASE} v2?` })
      await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
      expect(await screen.findByText(`Pulled sb-${FORK_BASE} v2 as v2. Sent to Bambuddy.`)).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Base changes' })).not.toBeInTheDocument()
      const versions = await screen.findByRole('list', { name: 'Versions' })
      const v2 = (Array.from(versions.children) as HTMLElement[]).find((item) => within(item).queryByText('v2'))!
      expect(within(v2).getByText(`sb-${FORK_BASE} v2`)).toBeInTheDocument()
      expect(within(v2).getByText('pulled')).toBeInTheDocument()
      const doc = within(screen.getByRole('region', { name: 'Document' })).getByRole('table', { name: 'Document keys' })
      expect(within(rowOf(doc, 'nozzle_temperature')).getByText('225')).toBeInTheDocument()
      expect(within(rowOf(doc, 'filament_colour')).getByText('#C12E1F')).toBeInTheDocument()
    })

    const forkAt = (baseVersion: number, changes: { key: string; before: unknown; after: unknown }[], conflicts: string[]) =>
      detail({
        id: BEHIND_FORK,
        ref: `sb-${BEHIND_FORK}`,
        name: 'Signal Red PLA Matte',
        base: { id: FORK_BASE, ref: `sb-${FORK_BASE}`, name: 'Bambu PLA Matte @H2C 0.4', version: baseVersion },
        base_version: 1,
        own_keys: ['filament_colour', 'name'],
        behind: true,
        changes,
        conflicts,
        versions: [{ version: 1, sha256: 'a', made_by: 'fork', made_at: '2026-11-26T10:00:00Z', fetch_run_id: null, bb_updated_at: null, commit: null, message: null, base_id: FORK_BASE, base_version: 1, pulled: false }],
        document: { name: 'Signal Red PLA Matte', nozzle_temperature: ['220'], filament_colour: ['#C12E1F'] },
      })

    it('reloads and shows the new changes when the base moved again', async () => {
      let reads = 0
      const sent: unknown[] = []
      const colour = { key: 'filament_colour', before: ['#FFFFFF'], after: ['#F5F5F5'] }
      server.use(
        http.get(`/api/v1/filament/presets/${BEHIND_FORK}`, () => {
          reads += 1
          return HttpResponse.json(reads === 1 ? forkAt(2, [colour], ['filament_colour']) : forkAt(3, [colour, { key: 'hot_plate_temp', before: ['55'], after: ['60'] }], ['filament_colour']))
        }),
        http.post(`/api/v1/filament/presets/${BEHIND_FORK}/pull`, async ({ request }) => {
          sent.push(await request.json())
          return problem(409, 'base_moved', 'the base is at version 3 now', { current_base_version: 3 })
        }),
      )
      const { user } = show(BEHIND_FORK)
      await user.click(await screen.findByRole('button', { name: 'Pull v2' }))
      await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Pull' }))
      const moved = 'The base has a newer version: check its changes and pull again.'
      expect(await screen.findByText(moved)).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      const changes = await screen.findByRole('region', { name: 'Base changes' })
      expect(await within(changes).findByRole('button', { name: 'Pull v3' })).toBeInTheDocument()
      expect(within(changes).getByText('hot_plate_temp')).toBeInTheDocument()
      expect(reads).toBe(2)
      // The notice outlives the second read and holds the focus.
      expect(screen.getByText(moved)).toHaveFocus()

      await user.click(within(changes).getByRole('button', { name: 'Pull v3' }))
      const dialog = screen.getByRole('alertdialog', { name: `Pull sb-${FORK_BASE} v3?` })
      const choice = within(dialog).getByRole('radiogroup', { name: 'filament_colour' })
      expect(within(choice).getByRole('radio', { name: 'Keep mine' })).toBeChecked()
      await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
      await waitFor(() => expect(sent).toHaveLength(2))
      expect(sent[1]).toEqual({ expected_version: 1, base_version: 3 })
    })

    it('says why the base changes cannot be shown, and still offers the pull', async () => {
      server.use(http.get(`/api/v1/filament/presets/${BEHIND_FORK}`, () => HttpResponse.json({ ...forkAt(2, [], []), changes: null, conflicts: null, changes_error: 'store_unavailable' })))
      show(BEHIND_FORK)
      const changes = await screen.findByRole('region', { name: 'Base changes' })
      expect(within(changes).getByText('The blob store did not answer. Reload to try again.')).toBeInTheDocument()
      expect(within(changes).getByRole('button', { name: 'Pull v2' })).toBeInTheDocument()
    })

    it("names the base's documents, not the fork's, when one is missing", async () => {
      server.use(http.get(`/api/v1/filament/presets/${BEHIND_FORK}`, () => HttpResponse.json({ ...forkAt(2, [], []), changes: null, conflicts: null, changes_error: 'document_missing' })))
      show(BEHIND_FORK)
      const changes = await screen.findByRole('region', { name: 'Base changes' })
      expect(within(changes).getByText("The base's document at v1 or v2 is not in the store.")).toBeInTheDocument()
    })

    it('an edit of a fork offers no remove for an inherited key', async () => {
      const { user } = show(BEHIND_FORK)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      expect(within(form).queryByRole('checkbox', { name: /nozzle_temperature/ })).not.toBeInTheDocument()
      expect(within(form).queryByRole('checkbox', { name: /^Remove / })).not.toBeInTheDocument()
      await user.click(within(form).getByRole('checkbox', { name: "Use the base's value for filament_colour" }))
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText(/^Saved as v2/)).toBeInTheDocument()
      const doc = within(screen.getByRole('region', { name: 'Document' })).getByRole('table', { name: 'Document keys' })
      expect(within(rowOf(doc, 'filament_colour')).getByText('#FFFFFF')).toBeInTheDocument()
      expect(within(rowOf(doc, 'filament_colour')).getByText(`from sb-${FORK_BASE} v1`)).toBeInTheDocument()
    })

    it("says in the fork's words that a key comes from the base", async () => {
      server.use(http.patch(`/api/v1/filament/presets/${BEHIND_FORK}`, () => problem(422, 'key_inherited', 'the key comes from the base', { key: 'filament_colour' })))
      const { user } = show(BEHIND_FORK)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      await user.click(within(form).getByRole('checkbox', { name: "Use the base's value for filament_colour" }))
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await within(form).findByText('The key filament_colour comes from the base, so it cannot be removed. Set your own value, or detach the preset first.')).toBeInTheDocument()
    })

    it("the base's page lists its forks", async () => {
      show(FORK_BASE)
      const forks = await screen.findByRole('region', { name: 'Forks' })
      const behind = within(forks).getByRole('link', { name: 'Signal Red PLA Matte' })
      expect(behind).toHaveAttribute('href', `/filament/presets/${BEHIND_FORK}`)
      expect(within(behind.closest('li')!).getByText('Behind')).toBeInTheDocument()
      const even = within(forks).getByRole('link', { name: 'Arctic Blue PLA Matte' })
      expect(even).toHaveAttribute('href', `/filament/presets/${EVEN_FORK}`)
      expect(within(even.closest('li')!).queryByText('Behind')).not.toBeInTheDocument()
      expect(screen.queryByText(/^Fork of/)).not.toBeInTheDocument()
    })

    it('labels the fork name field and gives it the width of the commit message', async () => {
      const { user } = show(1)
      await user.click(await screen.findByRole('button', { name: 'Fork' }))
      const form = screen.getByRole('form', { name: 'Fork this preset' })
      const name = within(form).getByLabelText('Name')
      expect(name).toBe(within(form).getByRole('textbox', { name: 'Name' }))
      expect(within(form).getByText('Name').tagName).toBe('LABEL')
      expect(widthLimits(name, form)).not.toEqual([])
      expect(widthLimits(name, form)).toEqual(widthLimits(within(form).getByLabelText('Commit message'), form))
    })

    it('closes the inline fork form when "Fork for colours" or "Re-base" opens', async () => {
      const { user } = show(3)
      const form = () => screen.queryByRole('form', { name: 'Fork this preset' })
      await user.click(await screen.findByRole('button', { name: 'Fork' }))
      expect(form()).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Fork for colours…' }))
      expect(await screen.findByRole('dialog', { name: 'Fork for colours' })).toBeInTheDocument()
      expect(form()).not.toBeInTheDocument()
      await user.click(within(screen.getByRole('dialog', { name: 'Fork for colours' })).getByRole('button', { name: 'Cancel' }))
      await user.click(screen.getByRole('button', { name: 'Fork' }))
      expect(form()).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Re-base…' }))
      expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
      expect(form()).not.toBeInTheDocument()
    })

    it('forks a preset and opens the fork', async () => {
      const seen: unknown[] = []
      server.use(
        http.post('/api/v1/filament/presets/1/fork', async ({ request }) => {
          seen.push(await request.clone().json())
        }),
      )
      const { user } = show(1)
      await user.click(await screen.findByRole('button', { name: 'Fork' }))
      const form = screen.getByRole('form', { name: 'Fork this preset' })
      const create = within(form).getByRole('button', { name: 'Create fork' })
      expect(create).toBeDisabled()
      await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Jade for the slow nozzle')
      await user.click(create)
      expect(await screen.findByRole('heading', { level: 1, name: 'Jade for the slow nozzle' })).toBeInTheDocument()
      expect(screen.getByText(/^Fork of/).closest('p')).toHaveTextContent('Fork of Bambu PLA Basic @H2C 0.4 at v1')
      expect(seen).toEqual([{ name: 'Jade for the slow nozzle' }])
    })

    it('detaches a fork after a confirm', async () => {
      const { user } = show(BEHIND_FORK)
      await user.click(await screen.findByRole('button', { name: 'Detach' }))
      const dialog = screen.getByRole('alertdialog', { name: `Detach from sb-${FORK_BASE}?` })
      expect(dialog).toHaveTextContent(`It keeps its values and no longer follows sb-${FORK_BASE}.`)
      await user.click(within(dialog).getByRole('button', { name: 'Detach' }))
      expect(await screen.findByText(`Detached from sb-${FORK_BASE} as v2. Sent to Bambuddy.`)).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(screen.queryByText(/^Fork of/)).not.toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Base changes' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Detach' })).not.toBeInTheDocument()
    })

    it('keeps the detach open when a reload after a 503 shows it landed, and says so on the retry', async () => {
      let calls = 0
      server.use(
        http.post(`/api/v1/filament/presets/${BEHIND_FORK}/detach`, async ({ request }) => {
          calls += 1
          // The second call is the detach that lands behind the 503: the mock runs it.
          if (calls === 2) return undefined
          if (calls === 1) {
            await detachPreset(BEHIND_FORK, (await request.clone().json()) as PresetDetach, 'landed-behind-the-503')
            return problem(503, 'preset_write_pending', 'not done yet')
          }
          return HttpResponse.json({ changed: true, preset: await getPreset(BEHIND_FORK) })
        }),
      )
      const { user } = show(BEHIND_FORK)
      await user.click(await screen.findByRole('button', { name: 'Detach' }))
      const dialog = screen.getByRole('alertdialog', { name: `Detach from sb-${FORK_BASE}?` })
      await user.click(within(dialog).getByRole('button', { name: 'Detach' }))
      expect(await within(dialog).findByText(/The write has not finished yet/)).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByText(/^Fork of/)).not.toBeInTheDocument())
      expect(dialog).toBeInTheDocument()
      await user.click(within(dialog).getByRole('button', { name: 'Detach' }))
      expect(await screen.findByText(new RegExp(`^Detached from sb-${FORK_BASE} as v2\\.`))).toBeInTheDocument()
      expect(calls).toBe(3)
    })

    it('offers no detach on a preset that is not a fork', async () => {
      show(3)
      expect(await screen.findByRole('button', { name: 'Fork' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Detach' })).not.toBeInTheDocument()
    })

    it('re-bases a preset onto another and offers neither itself nor its forks', async () => {
      await forkPreset(3, 'Child of my PLA', 'key-child')
      const { user } = show(3)
      await user.click(await screen.findByRole('button', { name: 'Re-base…' }))
      const dialog = screen.getByRole('alertdialog', { name: 'Re-base My PLA, slower' })
      const pick = within(dialog).getByRole('combobox', { name: 'New base' })
      await waitFor(() => expect(pick).toBeEnabled())
      const offered = await optionsOf(user, pick)
      expect(offered.some((name) => name.includes('Bambu PLA Basic @H2C 0.4'))).toBe(true)
      expect(offered.some((name) => name.includes('My PLA, slower'))).toBe(false)
      expect(offered.some((name) => name.includes('Child of my PLA'))).toBe(false)
      expect(within(dialog).getByRole('button', { name: 'Re-base' })).toBeDisabled()
      await choose(user, pick, /Bambu PLA Basic @H2C 0.4/)
      expect(dialog).toHaveTextContent('The keys only the base has join this preset.')
      await user.click(within(dialog).getByRole('button', { name: 'Re-base' }))
      expect(await screen.findByText('Re-based onto sb-1 v1 as v3. Sent to Bambuddy.')).toBeInTheDocument()
      expect(screen.getByText(/^Fork of/).closest('p')).toHaveTextContent('Fork of Bambu PLA Basic @H2C 0.4 at v1')
    })

    it('offers no re-base on a preset that is not manual', async () => {
      show(1)
      expect(await screen.findByRole('button', { name: 'Fork' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Re-base…' })).not.toBeInTheDocument()
    })

    it('offers "Fork for colours" on a preset with a printer model and a nozzle', async () => {
      const { user } = show(3)
      await user.click(await screen.findByRole('button', { name: 'Fork for colours…' }))
      expect(await screen.findByRole('dialog', { name: 'Fork for colours' })).toBeInTheDocument()
    })

    it('is not offered on a preset with no printer model', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ printer_model: null, nozzle_diameter: '0.4' }))))
      show(3)
      expect(await screen.findByRole('button', { name: 'Fork' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Fork for colours…' })).not.toBeInTheDocument()
    })

    it('is not offered on a preset with no nozzle', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ printer_model: 'H2C', nozzle_diameter: null }))))
      show(3)
      expect(await screen.findByRole('button', { name: 'Fork' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Fork for colours…' })).not.toBeInTheDocument()
    })

    it('says which types "Fork for colours" did not bind when it is closed', async () => {
      server.use(http.put(`/api/v1/filament/types/${T.JADE}/presets`, () => problem(422, 'invalid_input', 'the row is not valid')))
      const { user } = show(FORK_BASE)
      await user.click(await screen.findByRole('button', { name: 'Fork for colours…' }))
      const dialog = await screen.findByRole('dialog', { name: 'Fork for colours' })
      await user.type(within(dialog).getByRole('searchbox', { name: 'Search types' }), 'jade')
      await user.click(await within(dialog).findByRole('checkbox', { name: /Jade White/ }))
      await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
      expect(await within(dialog).findByText(/the row is not valid/)).toBeInTheDocument()
      await user.click(within(dialog.querySelector<HTMLElement>('[data-slot="dialog-footer"]')!).getByRole('button', { name: 'Close' }))
      const notice = await screen.findByText('Made 1 fork. This type is not bound to a fork: Jade White.')
      expect(notice).toHaveFocus()
    })

    it('says what "Fork for colours" made, and lists it, when writes go off mid-run', async () => {
      let forked = 0
      server.use(http.post(`/api/v1/filament/presets/${FORK_BASE}/fork`, () => (++forked === 2 ? problem(503, 'writes_not_configured', 'writes are off') : undefined)))
      const { user } = show(FORK_BASE)
      await user.click(await screen.findByRole('button', { name: 'Fork for colours…' }))
      const dialog = await screen.findByRole('dialog', { name: 'Fork for colours' })
      const search = within(dialog).getByRole('searchbox', { name: 'Search types' })
      await user.type(search, 'jade')
      await user.click(await within(dialog).findByRole('checkbox', { name: /Jade White/ }))
      await user.clear(search)
      await user.type(search, 'pink')
      await user.click(await within(dialog).findByRole('checkbox', { name: /Hot Pink/ }))
      await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
      expect(await screen.findByText('Made 1 fork. This type is not bound to a fork: Hot Pink. Writes are not on yet on this server.')).toBeInTheDocument()
      expect(screen.queryByRole('dialog', { name: 'Fork for colours' })).not.toBeInTheDocument()
      const forks = await screen.findByRole('region', { name: 'Forks' })
      expect(await within(forks).findByRole('link', { name: 'Bambu PLA Matte Jade White @H2C 0.4' })).toBeInTheDocument()
    })

    it('shows no forks section on a preset with no forks', async () => {
      show(3)
      expect(await screen.findByRole('heading', { level: 1, name: 'My PLA, slower' })).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Forks' })).not.toBeInTheDocument()
    })
  })

  describe('process presets (#9991)', () => {
    it("a process preset's page names its kind and what it inherits", async () => {
      show(PROCESS_PRESET)
      expect(await screen.findByRole('heading', { level: 1, name: 'Draft 0.20mm Standard @H2C' })).toBeInTheDocument()
      expect(screen.getByText('Process preset')).toBeInTheDocument()
      expect(screen.getByText(/^Inherits/).closest('p')).toHaveTextContent('Inherits 0.20mm Standard @BBL H2C')
      expect(screen.getByText('H2C 0.4 mm')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Process presets' })).toHaveAttribute('href', '/filament/presets?kind=process')
      expect(screen.queryByText('Not sent to Bambuddy')).not.toBeInTheDocument()
      expect(screen.queryByText(/^Used by/)).not.toBeInTheDocument()
      expect(screen.queryByText('Manual')).not.toBeInTheDocument()
    })

    describe('why the native slicer does not offer it (#10020)', () => {
      const NOT_OFFERED = /^Not offered when ScadBuddy slices/
      /** Counts the reads of the process values; each goes on to the mock's own answer. */
      const countReads = () => {
        const seen = { reads: 0, answered: 0 }
        const onAnswer = ({ request }: { request: Request }) => {
          if (new URL(request.url).pathname === '/api/v1/print/process-values') seen.answered += 1
        }
        server.events.on('response:mocked', onAnswer)
        onTestFinished(() => server.events.removeListener('response:mocked', onAnswer))
        server.use(
          http.post('/api/v1/print/process-values', () => {
            seen.reads += 1
          }),
        )
        return seen
      }
      /** The read reached the mock and its answer went out; a tick later the page has applied it. */
      const settled = async (seen: { answered: number }) => {
        await waitFor(() => expect(seen.answered).toBe(1))
        await act(() => new Promise((done) => setTimeout(done, 0)))
      }

      it('says why while the slicer lists the preset as dropped', async () => {
        show(DROPPED_PROCESS)
        expect((await screen.findByText(NOT_OFFERED)).closest('p')).toHaveTextContent(
          'Not offered when ScadBuddy slices: preset Retired 0.20mm Standard inherits 0.20mm Standard @BBL X1E: no such preset',
        )
      })

      const saveAnEdit = async (user: ReturnType<typeof show>['user']) => {
        await user.click(await screen.findByRole('button', { name: 'Edit' }))
        const form = screen.getByRole('form', { name: 'Edit preset' })
        await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'wall_loops')
        await user.type(within(form).getByRole('textbox', { name: 'New value' }), '3')
        await user.click(within(form).getByRole('button', { name: 'Save edit' }))
        expect(await screen.findByText('Saved as v2.')).toBeInTheDocument()
      }

      it('reads the drop list again after an edit saves a new version, and drops the line once fixed', async () => {
        const { user } = show(DROPPED_PROCESS)
        expect(await screen.findByText(NOT_OFFERED)).toBeInTheDocument()
        setProcessValues({ process: { source: 'cloud', id: 'GP004' }, resolved: true, values: {}, own_process_presets_dropped: [] })
        const seen = countReads()
        await saveAnEdit(user)
        await waitFor(() => expect(seen.reads).toBe(1))
        await waitFor(() => expect(screen.queryByText(NOT_OFFERED)).not.toBeInTheDocument())
      })

      it('shows the line after an edit that breaks the preset', async () => {
        setProcessValues({ process: { source: 'cloud', id: 'GP004' }, resolved: true, values: {}, own_process_presets_dropped: [] })
        const seen = countReads()
        const { user } = show(DROPPED_PROCESS)
        expect(await screen.findByText('Process preset')).toBeInTheDocument()
        await waitFor(() => expect(seen.reads).toBe(1))
        await settled(seen)
        expect(screen.queryByText(NOT_OFFERED)).not.toBeInTheDocument()
        setProcessValues({
          process: { source: 'cloud', id: 'GP004' },
          resolved: true,
          values: {},
          own_process_presets_dropped: [{ ref: `sb-${DROPPED_PROCESS}`, reason: 'preset Retired 0.20mm Standard inherits Gone: no such preset' }],
        })
        await saveAnEdit(user)
        expect((await screen.findByText(NOT_OFFERED)).closest('p')).toHaveTextContent('inherits Gone: no such preset')
      })

      it('says nothing for a process preset the slicer offers', async () => {
        const seen = countReads()
        show(PROCESS_PRESET)
        expect(await screen.findByText('Process preset')).toBeInTheDocument()
        await waitFor(() => expect(seen.reads).toBe(1))
        await settled(seen)
        expect(screen.queryByText(NOT_OFFERED)).not.toBeInTheDocument()
      })

      it('says nothing when the read is not served', async () => {
        server.use(http.post('/api/v1/print/process-values', () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
        const seen = countReads()
        show(DROPPED_PROCESS)
        expect(await screen.findByText('Process preset')).toBeInTheDocument()
        await waitFor(() => expect(seen.reads).toBe(1))
        await settled(seen)
        expect(screen.queryByText(NOT_OFFERED)).not.toBeInTheDocument()
      })

      it("says nothing on Bambuddy's slicer, which applies no ScadBuddy process preset", async () => {
        setProcessValues({ process: { source: 'cloud', id: 'GP004' }, resolved: true, values: {}, own_process_presets_dropped: [] })
        const seen = countReads()
        show(DROPPED_PROCESS)
        expect(await screen.findByText('Process preset')).toBeInTheDocument()
        await waitFor(() => expect(seen.reads).toBe(1))
        await settled(seen)
        expect(screen.queryByText(NOT_OFFERED)).not.toBeInTheDocument()
      })

      it('does not read it for a filament preset', async () => {
        const seen = countReads()
        show(3)
        expect(await screen.findByRole('heading', { level: 1, name: 'My PLA, slower' })).toBeInTheDocument()
        await new Promise((done) => setTimeout(done, 50))
        expect(seen.reads).toBe(0)
      })
    })

    it('names no parent when the document inherits no name', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ kind: 'process', mirror: 'none', document: { name: 'Stub', inherits: ['not a name'] } }))))
      show(3)
      expect(await screen.findByText('Process preset')).toBeInTheDocument()
      expect(screen.queryByText(/^Inherits/)).not.toBeInTheDocument()
    })

    it('a process preset offers no send and no Fork for colours', async () => {
      // The fields a filament preset shows them for are set, so only the kind hides them.
      server.use(
        http.get('/api/v1/filament/presets/3', () =>
          HttpResponse.json(
            detail({ kind: 'process', mirror: 'failed', mirror_error: 'Bambuddy said no', type_id: T.JADE, printer_model: 'H2C', nozzle_diameter: '0.4', document: { name: 'Stub', inherits: '0.20mm Standard @BBL H2C' } }),
          ),
        ),
      )
      show(3)
      expect(await screen.findByText('Process preset')).toBeInTheDocument()
      for (const name of ['Make a copy', 'Edit', 'Fork', 'Re-base…']) expect(screen.getByRole('button', { name })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Fork for colours…' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Type' })).not.toBeInTheDocument()
      expect(screen.queryByText('Send to Bambuddy failed')).not.toBeInTheDocument()
      expect(screen.queryByText('Bambuddy said no')).not.toBeInTheDocument()
    })

    it('a re-base of a process preset offers only process presets', async () => {
      const other = await presetFromSystem({ kind: 'process', system_name: '0.16mm Optimal @BBL H2C', name: 'Fine walls' }, 'key-fine')
      const { user } = show(PROCESS_FORK)
      await user.click(await screen.findByRole('button', { name: 'Re-base…' }))
      const dialog = screen.getByRole('alertdialog', { name: 'Re-base Draft, four walls' })
      const pick = within(dialog).getByRole('combobox', { name: 'New base' })
      await waitFor(() => expect(pick).toBeEnabled())
      expect(await optionsOf(user, pick)).toEqual([`Fine walls${other.ref} v1`, `Retired 0.20mm Standardsb-${DROPPED_PROCESS} v1`])
      await choose(user, pick, /Fine walls/)
      await user.click(within(dialog).getByRole('button', { name: 'Re-base' }))
      expect(await screen.findByText(`Re-based onto ${other.ref} v1 as v2.`)).toBeInTheDocument()
    })

    it('an edit of a process preset sets any key', async () => {
      const { user } = show(PROCESS_PRESET)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      await user.type(within(form).getByRole('textbox', { name: 'New key' }), 'wall_loops')
      await user.type(within(form).getByRole('textbox', { name: 'New value' }), '3')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText('Saved as v2.')).toBeInTheDocument()
      const row = within(screen.getByRole('region', { name: 'Document' })).getByText('wall_loops').closest('tr')!
      expect(row).toHaveTextContent('3')
    })
  })

  describe("a filament preset's process values (#9992)", () => {
    const processTable = () => within(screen.getByRole('region', { name: 'Document' })).getByRole('table', { name: 'Process values' })
    const rowOf = (table: HTMLElement, key: string) => within(table).getByText(key, { exact: true }).closest('tr')!

    it("lists a filament preset's process values", async () => {
      show(PROCESS_VALUES)
      expect(await screen.findByRole('heading', { level: 1, name: 'Quiet PLA walls' })).toBeInTheDocument()
      const doc = screen.getByRole('region', { name: 'Document' })
      expect(within(doc).getByRole('heading', { name: 'Process values' })).toBeInTheDocument()
      const table = processTable()
      expect(rowOf(table, 'outer_wall_speed')).toHaveTextContent('120')
      expect(rowOf(table, 'bridge_flow')).toHaveTextContent('0.9')
      const keys = within(doc).getByRole('table', { name: 'Document keys' })
      expect(within(keys).getByText('nozzle_temperature')).toBeInTheDocument()
      expect(within(keys).queryByText('process_overrides')).not.toBeInTheDocument()
    })

    it('says a filament preset sets no process values, and a process preset shows no such section', async () => {
      show(3)
      const doc = await screen.findByRole('region', { name: 'Document' })
      expect(await within(doc).findByText('This preset sets no process values.')).toBeInTheDocument()
      cleanup()
      show(PROCESS_PRESET)
      expect(await screen.findByText('Process preset')).toBeInTheDocument()
      expect(within(screen.getByRole('region', { name: 'Document' })).queryByRole('heading', { name: 'Process values' })).not.toBeInTheDocument()
    })

    it('explains how the slice applies the values, and names the switch', async () => {
      show(PROCESS_VALUES)
      const doc = await screen.findByRole('region', { name: 'Document' })
      const text = within(doc).getByText(/Apply filament process values/).textContent!
      expect(text).toContain('whole plate')
      expect(text).toContain('most careful value')
      expect(text).toContain('template')
    })

    it('does not say a filter matches no key while process values match it', async () => {
      const { user } = show(PROCESS_VALUES)
      const doc = await screen.findByRole('region', { name: 'Document' })
      await user.type(within(doc).getByRole('combobox', { name: 'Filter keys' }), 'bridge_flow')
      expect(within(doc).queryByText(/No key matches/)).not.toBeInTheDocument()
      expect(rowOf(processTable(), 'bridge_flow')).toBeInTheDocument()
      await user.clear(within(doc).getByRole('combobox', { name: 'Filter keys' }))
      await user.type(within(doc).getByRole('combobox', { name: 'Filter keys' }), 'zzz')
      expect(within(doc).getByText('No key matches “zzz”.')).toBeInTheDocument()
    })

    it("an edit form's filter that matches only process values does not say no key matches", async () => {
      const { user } = show(PROCESS_VALUES)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      await user.type(within(form).getByRole('combobox', { name: 'Filter keys to edit' }), 'bridge_flow')
      expect(within(form).queryByText(/No key matches/)).not.toBeInTheDocument()
      expect(within(form).getByRole('textbox', { name: 'Value of process value bridge_flow' })).toBeInTheDocument()
      await user.clear(within(form).getByRole('combobox', { name: 'Filter keys to edit' }))
      await user.type(within(form).getByRole('combobox', { name: 'Filter keys to edit' }), 'zzz')
      expect(within(form).getByText('No key matches “zzz”.')).toBeInTheDocument()
    })

    it('an edit form of a process preset has no process values block', async () => {
      const { user } = show(PROCESS_PRESET)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      expect(within(form).queryByText('Process values')).not.toBeInTheDocument()
      expect(within(form).queryByRole('textbox', { name: 'New process key' })).not.toBeInTheDocument()
    })

    it("puts the process values above the document's keys (#10073)", async () => {
      show(PROCESS_VALUES)
      const doc = await screen.findByRole('region', { name: 'Document' })
      const process = within(doc).getByRole('table', { name: 'Process values' })
      const keys = within(doc).getByRole('table', { name: 'Document keys' })
      expect(process.compareDocumentPosition(keys) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(within(doc).getByRole('heading', { name: 'Bambu Studio keys' })).toBeInTheDocument()
    })

    it('the empty state opens the edit at an empty process value row (#10073)', async () => {
      const { user } = show(3)
      const doc = await screen.findByRole('region', { name: 'Document' })
      await user.click(await within(doc).findByRole('button', { name: 'Add a process value' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      const row = within(form).getByRole('textbox', { name: 'New process key' })
      expect(row).toHaveValue('')
      await waitFor(() => expect(row).toHaveFocus())
      expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-expanded', 'true')
    })

    it('the empty state focuses the process value row of an edit already open (#10073)', async () => {
      const { user } = show(3)
      const name = (await screen.findByRole('heading', { level: 1 })).textContent
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      expect(within(form).getByRole('textbox', { name: 'New process key' })).not.toHaveFocus()
      await user.type(within(form).getByRole('textbox', { name: 'Name' }), ' 2')
      await user.click(within(screen.getByRole('region', { name: 'Document' })).getByRole('button', { name: 'Add a process value' }))
      // The same form: what was typed stays.
      expect(within(form).getByRole('textbox', { name: 'Name' })).toHaveValue(`${name} 2`)
      await waitFor(() => expect(within(form).getByRole('textbox', { name: 'New process key' })).toHaveFocus())
    })

    it('the empty state moves the focus to the add-another button once the empty process value row holds text (#10081)', async () => {
      const { user } = show(3)
      await user.click(await within(await screen.findByRole('region', { name: 'Document' })).findByRole('button', { name: 'Add a process value' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      const row = within(form).getByRole('textbox', { name: 'New process key' })
      await waitFor(() => expect(row).toHaveFocus())
      await user.type(row, 'bridge_flow')
      await user.click(within(screen.getByRole('region', { name: 'Document' })).getByRole('button', { name: 'Add a process value' }))
      // No empty row is left, so the focus goes to the button that adds one; no row is added for it.
      await waitFor(() => expect(within(form).getByRole('button', { name: 'Add another process value' })).toHaveFocus())
      expect(within(form).getAllByRole('textbox', { name: 'New process key' })).toHaveLength(1)
    })

    it('does not offer "Add a process value" once writes are off', async () => {
      const { user } = show(3)
      const doc = await screen.findByRole('region', { name: 'Document' })
      expect(await within(doc).findByRole('button', { name: 'Add a process value' })).toBeInTheDocument()
      writesOff()
      await user.click(await screen.findByRole('button', { name: 'Restore this version, v1' }))
      await user.click(within(screen.getByRole('alertdialog', { name: 'Restore v1?' })).getByRole('button', { name: 'Restore' }))
      expect(await screen.findByText('Writes are not on yet on this server.')).toBeInTheDocument()
      expect(within(screen.getByRole('region', { name: 'Document' })).queryByRole('button', { name: 'Add a process value' })).not.toBeInTheDocument()
    })

    it('an edit sends a dotted process key', async () => {
      const seen: unknown[] = []
      server.use(
        http.patch(`/api/v1/filament/presets/${PROCESS_VALUES}`, async ({ request }) => {
          seen.push(await request.json())
          return HttpResponse.json({ changed: true, preset: detail({ id: PROCESS_VALUES, version: 2 }) })
        }),
      )
      const { user } = show(PROCESS_VALUES)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      expect(within(form).queryByRole('textbox', { name: 'Value of process_overrides' })).not.toBeInTheDocument()
      const speed = within(form).getByRole('textbox', { name: 'Value of process value outer_wall_speed' })
      await user.clear(speed)
      await user.type(speed, '100')
      await user.click(within(form).getByRole('checkbox', { name: 'Remove process value bridge_flow' }))
      await user.type(within(form).getByRole('textbox', { name: 'New process key' }), 'inner_wall_speed')
      await user.type(within(form).getByRole('textbox', { name: 'New process value' }), '150')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      await waitFor(() => expect(seen).toHaveLength(1))
      expect(seen[0]).toEqual({
        expected_version: 1,
        set: { 'process_overrides.outer_wall_speed': '100', 'process_overrides.inner_wall_speed': '150' },
        unset: ['process_overrides.bridge_flow'],
      })
    })

    it('a saved edit shows the new value, and the versions name each changed process value', async () => {
      const { user } = show(PROCESS_VALUES)
      await user.click(await screen.findByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      const speed = within(form).getByRole('textbox', { name: 'Value of process value outer_wall_speed' })
      await user.clear(speed)
      await user.type(speed, '100')
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText('Saved as v2. Sent to Bambuddy.')).toBeInTheDocument()
      expect(rowOf(processTable(), 'outer_wall_speed')).toHaveTextContent('100')
      const versions = await screen.findByRole('list', { name: 'Keys changed in v2' })
      expect(await within(versions).findByText('process_overrides.outer_wall_speed')).toBeInTheDocument()
      expect(within(versions).queryByText('process_overrides')).not.toBeInTheDocument()
      const compare = screen.getByRole('table', { name: 'Changed keys, v1 to v2' })
      const row = within(compare).getByText('process_overrides.outer_wall_speed').closest('tr')!
      expect(within(row).getByText('120')).toBeInTheDocument()
      expect(within(row).getByText('100')).toBeInTheDocument()
      expect(within(compare).queryByText('process_overrides.bridge_flow')).not.toBeInTheDocument()
    })

    it('a fork marks its own process value', async () => {
      const { user } = show(PROCESS_VALUES_FORK)
      expect(await screen.findByRole('heading', { level: 1, name: 'Quiet PLA walls, slower' })).toBeInTheDocument()
      const table = processTable()
      expect(within(rowOf(table, 'outer_wall_speed')).getByText('own')).toBeInTheDocument()
      expect(rowOf(table, 'outer_wall_speed')).toHaveTextContent('80')
      expect(within(rowOf(table, 'bridge_flow')).getByText(`from sb-${PROCESS_VALUES} v1`)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Edit' }))
      const form = screen.getByRole('form', { name: 'Edit preset' })
      expect(within(form).getByRole('checkbox', { name: "Use the base's value for process value outer_wall_speed" })).toBeInTheDocument()
      expect(within(form).queryByRole('checkbox', { name: /bridge_flow/ })).not.toBeInTheDocument()
      await user.click(within(form).getByRole('checkbox', { name: "Use the base's value for process value outer_wall_speed" }))
      await user.click(within(form).getByRole('button', { name: 'Save edit' }))
      expect(await screen.findByText(/^Saved as v2/)).toBeInTheDocument()
      expect(rowOf(processTable(), 'outer_wall_speed')).toHaveTextContent('120')
      expect(within(rowOf(processTable(), 'outer_wall_speed')).getByText(`from sb-${PROCESS_VALUES} v1`)).toBeInTheDocument()
    })
  })

  describe('delete (#10123)', () => {
    const deletes = () => {
      const seen: { key: string | null; version: string | null }[] = []
      server.use(
        http.delete('/api/v1/filament/presets/:id', ({ request }) => {
          seen.push({ key: request.headers.get('Idempotency-Key'), version: new URL(request.url).searchParams.get('expected_version') })
        }),
      )
      return seen
    }

    it('deletes an unused preset after a confirm, with its version and a key, and says what came of its Bambuddy copy', async () => {
      const seen = deletes()
      const { user } = show(2)
      await user.click(await screen.findByRole('button', { name: 'Delete…' }))
      const dialog = await screen.findByRole('alertdialog', { name: 'Delete Bambuddy PETG HF?' })
      expect(within(dialog).getByText(/Its copy in Bambuddy is deleted too/)).toBeInTheDocument()
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
      expect(await screen.findByRole('heading', { level: 1, name: 'Deleted Bambuddy PETG HF' })).toBeInTheDocument()
      expect(screen.getByText(/Its copy in Bambuddy was deleted too/)).toBeInTheDocument()
      expect(seen).toEqual([{ key: expect.any(String), version: '1' }])
      await expect(getPreset(2)).rejects.toThrow()
    })

    it('keeps the preset when the confirm is cancelled', async () => {
      const seen = deletes()
      const { user } = show(2)
      await user.click(await screen.findByRole('button', { name: 'Delete…' }))
      await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(seen).toEqual([])
      expect(screen.getByRole('heading', { level: 1, name: 'Bambuddy PETG HF' })).toBeInTheDocument()
    })

    it('turns the button off and says what uses the preset', async () => {
      show(1)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toBeDisabled()
      expect(button).toHaveAccessibleDescription('In use by 1 type and 2 spools. Move them to another preset first.')
    })

    it('says "it" when one thing uses the preset', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_types: 1, used_by_spools: 0 }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toHaveAccessibleDescription('In use by 1 type. Move it to another preset first.')
    })

    it('says "it" for one AMS slot', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_types: 0, used_by_spools: 0, used_by_slots: 1 }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toHaveAccessibleDescription('In use by 1 AMS slot. Move it to another preset first.')
    })

    it('asks to detach or delete a fork, which no move takes away', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_types: 0, used_by_spools: 0, forks: [{ id: 4, ref: 'sb-4', name: 'Mine', base_version: 1, behind: false }] }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toHaveAccessibleDescription('In use by 1 fork. Detach or delete the fork first.')
    })

    it('names several bindings and forks in the plural', async () => {
      const fork = (id: number) => ({ id, ref: `sb-${id}`, name: `Mine ${id}`, base_version: 1, behind: false })
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_types: 1, used_by_spools: 2, forks: [fork(4), fork(5)] }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toHaveAccessibleDescription('In use by 1 type, 2 spools and 2 forks. Move the type and the 2 spools to another preset. Detach or delete the forks first.')
    })

    it("counts a base's forks and the AMS slots that name it", async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_slots: 1, forks: [{ id: 4, ref: 'sb-4', name: 'Mine', base_version: 1, behind: false }] }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toBeDisabled()
      expect(button).toHaveAccessibleDescription('In use by 1 AMS slot and 1 fork. Move the AMS slot to another preset. Detach or delete the fork first.')
    })

    // #10158: the delete also refuses while a remembered print choice or an open order quote names the preset.
    it('asks to change a remembered print choice', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_choices: 1, used_by_quotes: 0 }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toBeDisabled()
      expect(button).toHaveAccessibleDescription('In use by 1 remembered print choice. Change the remembered choice first.')
    })

    it('asks to requote or close the order items of open quotes', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_choices: 0, used_by_quotes: 2 }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toBeDisabled()
      expect(button).toHaveAccessibleDescription("In use by 2 open order quotes. Requote or close the quotes' order items first.")
    })

    it('names a binding beside remembered choices, and moves only the binding', async () => {
      server.use(http.get('/api/v1/filament/presets/3', () => HttpResponse.json(detail({ used_by_types: 1, used_by_choices: 2 }))))
      show(3)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toHaveAccessibleDescription('In use by 1 type and 2 remembered print choices. Move the type to another preset. Change the 2 remembered choices first.')
    })

    it("counts a process preset's remembered choice, open quote and fork", async () => {
      show(PROCESS_PRESET)
      const button = await screen.findByRole('button', { name: 'Delete…' })
      expect(button).toBeDisabled()
      expect(button).toHaveAccessibleDescription(
        "In use by 1 remembered print choice, 1 open order quote and 1 fork. Change the remembered choice. Requote or close the quote's order item. Detach or delete the fork first.",
      )
    })

    it('names what the server says uses it, and loads the preset again', async () => {
      server.use(
        http.delete('/api/v1/filament/presets/:id', () =>
          problem(409, 'preset_in_use', 'in use', {
            used_by: { types: [{ id: T.JADE, code: 'PLA-JADE' }], spools: [{ id: 'x', number: 12 }], slots: [], forks: [] },
          }),
        ),
      )
      const { user } = show(2)
      await user.click(await screen.findByRole('button', { name: 'Delete…' }))
      await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
      expect(await screen.findByText('Something uses this preset now: type PLA-JADE, spool #12. Nothing was deleted.')).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })

    it('names the remembered print choices and the order quotes that use it', async () => {
      server.use(
        http.delete('/api/v1/filament/presets/:id', () =>
          problem(409, 'preset_in_use', 'in use', {
            used_by: {
              types: [],
              spools: [],
              slots: [],
              forks: [],
              choices: [
                { subject: 'library:12', template: null, library_file_id: 12, field: 'process_name' },
                { subject: 'tag', template: 'tag', library_file_id: null, field: 'process_name' },
              ],
              quotes: [{ quote_id: 'q1', order_id: 'o1', order_item_id: 'i1', field: 'process_name' }],
            },
          }),
        ),
      )
      const { user } = show(2)
      await user.click(await screen.findByRole('button', { name: 'Delete…' }))
      await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
      expect(
        await screen.findByText(
          'Something uses this preset now: the remembered print choices of library file 12, the remembered print choices of template tag, a quote of an open order item. Nothing was deleted.',
        ),
      ).toBeInTheDocument()
    })

    it('keeps the preset and says so when Bambuddy refuses to delete its copy', async () => {
      server.use(http.delete('/api/v1/filament/presets/:id', () => problem(502, 'bambuddy_failed', 'Bambuddy did not delete local preset 12: 403')))
      const { user } = show(2)
      await user.click(await screen.findByRole('button', { name: 'Delete…' }))
      const dialog = await screen.findByRole('alertdialog')
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
      expect(await within(dialog).findByText('Bambuddy did not delete its copy, so nothing was deleted: Bambuddy did not delete local preset 12: 403.')).toBeInTheDocument()
      expect(await getPreset(2)).toMatchObject({ id: 2 })
    })
  })
})
