import { screen, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { api } from '../../../api/client'
import { type PullReport } from '../../../api/filament'
import { afterEach, describe, expect, it } from 'vitest'
import { EMPTY_PULL, leaveImportUnfinished, leaveUnresolvedPresets, linkOtherBambuddy } from '../../../mocks/features/filament/sync'
import { mockSettings } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { region, renderSettingsSection } from '../testing'
import { SECTION_REGISTRY } from '../registry'
import { Component as Imports } from './bambuddy-imports'

async function seeded() {
  await screen.findByRole('button', { name: 'Import spools from Bambuddy now' })
}

describe('Imports', () => {
  it('lists both imports and saves nothing, so it has no Save', async () => {
    renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    expect(within(imports).getByRole('button', { name: 'Import presets from Bambuddy now' })).toBeInTheDocument()
    expect(within(imports).queryByRole('button', { name: /^Save/ })).toBeNull()
    expect(SECTION_REGISTRY.find((section) => section.id === 'bambuddy-imports')?.entries?.map((e) => e.title)).toEqual([
      'Import spools from Bambuddy now',
      'Import presets from Bambuddy now',
    ])
  })
})

describe("Import Bambuddy's presets (#7244)", () => {
  it('imports once whatever the presets direction says, and says what it found', async () => {
    await api.putSettings({ filament_sync: { spools: 'bb_to_sb', weights: 'bb_to_sb', tags: 'bb_to_sb', presets: 'sb_to_bb', suppliers: 'off', locations: 'off' } })
    let calls = 0
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST' && request.url.endsWith('/api/v1/filament/presets/bambuddy-import')) calls += 1
    })
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    const button = within(imports).getByRole('button', { name: 'Import presets from Bambuddy now' })
    await user.click(button)
    expect(await within(imports).findByText("Imported: 2 new presets from Bambuddy, 1 preset updated to Bambuddy's version.")).toBeInTheDocument()
    await user.click(button)
    expect(await within(imports).findByText("Nothing to import: no spool or type names a Bambuddy preset, and none taken from Bambuddy changed since.")).toBeInTheDocument()
    // A binding Bambuddy can no longer fill is said, never "nothing to import".
    leaveUnresolvedPresets(1)
    await user.click(button)
    expect(
      await within(imports).findByText(
        'Nothing imported. 1 Bambuddy preset that spools or types name could not be imported: for example, Bambuddy no longer holds it, or it is not a filament preset. Choose a ScadBuddy preset for those spools and types.',
      ),
    ).toBeInTheDocument()
    expect(calls).toBe(3)
    // The import saves nothing of the form: the direction stays as it was.
    expect(mockSettings().filament_sync).toMatchObject({ presets: 'sb_to_bb' })
  })

  it('links to Connection when no Bambuddy is set up', async () => {
    server.use(
      http.post('*/api/v1/filament/presets/bambuddy-import', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'no Bambuddy URL is configured; set one in Settings' }, { status: 409 }),
      ),
    )
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: 'Import presets from Bambuddy now' }))
    const alert = await within(imports).findByRole('alert')
    expect(within(alert).getByRole('link', { name: 'Connection' })).toHaveAttribute('href', expect.stringContaining('/settings/bambuddy/connection#connection'))
  })

  it('says to reset the links while they belong to another Bambuddy', async () => {
    linkOtherBambuddy('0ld0ld0ld0ld')
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: 'Import presets from Bambuddy now' }))
    const alert = await within(imports).findByRole('alert')
    expect(alert).toHaveTextContent('The Bambuddy links belong to another Bambuddy. Reset them under Filament sync, then try again.')
    expect(within(alert).getByRole('link', { name: 'Filament sync' })).toHaveAttribute('href', expect.stringContaining('/settings/bambuddy/filament-sync#bambuddy-sync'))
  })
})

describe("Import Bambuddy's spools (#6261)", () => {
  // The request listeners each test adds end with it.
  afterEach(() => server.events.removeAllListeners())

  const IMPORT = 'Import spools from Bambuddy now'

  it('pulls the spools once, says what it made, and saves nothing of the form', async () => {
    await api.putSettings({ filament_sync: { spools: 'off', weights: 'bb_to_sb', tags: 'bb_to_sb', presets: 'bb_to_sb', suppliers: 'off', locations: 'off' } })
    let calls = 0
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST' && request.url.endsWith('/api/v1/filament/bambuddy/import')) calls += 1
    })
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    const button = within(imports).getByRole('button', { name: IMPORT })
    await user.click(button)
    expect(
      await within(imports).findByText(
        'Imported: 2 new spools, 1 spool linked, 1 spool updated. 1 spool needs a type: choose one in Filament. 1 Bambuddy row could not be read.',
      ),
    ).toBeInTheDocument()
    await user.click(button)
    expect(await within(imports).findByText("Nothing to import: ScadBuddy has every Bambuddy spool, and none changed since the last pull.")).toBeInTheDocument()
    expect(calls).toBe(2)
    expect(mockSettings().filament_sync).toMatchObject({ spools: 'off' })
  })

  const answering = (report: Partial<PullReport>) =>
    server.use(http.post('*/api/v1/filament/bambuddy/import', () => HttpResponse.json({ ...EMPTY_PULL, ...report })))

  it.each([
    [{ moved: 2 }, 'Changed: 2 spools moved to their Bambuddy place.'],
    [{ usage_booked: 3 }, 'Changed: 3 Bambuddy print ends booked.'],
    [{ suppliers: 1, locations: 2, colours: 4 }, 'Changed: 1 supplier, 2 places, 4 colours.'],
    [{ archived_deferred: 3 }, "3 archived Bambuddy spools were not imported yet: Bambuddy's usage could not be read. Import again later."],
    [{ conflicts: 1 }, '1 supplier or place field changed on both sides was kept as ScadBuddy has it.'],
    [{ failed_bb_ids: [7, 8] }, '2 Bambuddy spools could not be imported.'],
    [{ catalog_failed: true }, "Bambuddy's spool catalog could not be read, so no insert type was set."],
    [{ colours_failed: true }, "Bambuddy's colours could not be read."],
    [{ rfid_duplicates: 1 }, '1 RFID duplicate skipped.'],
    [{ created: 3, archived_created: 2 }, 'Imported: 3 new spools (2 of them archived).'],
    [{ archived: 2 }, '2 archived ScadBuddy spools were left as they are.'],
    [{ claimed: 1 }, '1 Bambuddy row was left to a create still in progress.'],
    [{ catalog_skipped: 2 }, "2 entries of Bambuddy's spool catalog were skipped (no name or weight, or a name another type has), so spools naming them got no insert type."],
    [{ names_skipped: 1 }, '1 catalog name with no letter or digit was left out.'],
    [{ usage_unlinked: 4 }, '4 Bambuddy usage rows name a spool ScadBuddy has not linked.'],
    [{ colours_kept: 5 }, '5 colours were kept as a person or another source set them.'],
  ] as [Partial<PullReport>, string][])('says what a pull with %o did, never "Nothing to import"', async (report, text) => {
    answering(report)
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: IMPORT }))
    const status = await within(imports).findByText((_, node) => node?.getAttribute('role') === 'status' && (node.textContent ?? '').includes(text))
    expect(status).not.toHaveTextContent('Nothing to import')
  })

  it('says how a Bambuddy spool is linked or made', async () => {
    renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    expect(within(region('Imports')).getByText(/a Bambuddy spool whose tag a ScadBuddy spool holds is linked to it; any other becomes a new spool, except Bambuddy's copy of a tag a linked spool holds, which is skipped now and in later pulls/)).toBeInTheDocument()
  })

  it('links to Connection when no Bambuddy is set up', async () => {
    server.use(
      http.post('*/api/v1/filament/bambuddy/import', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'no Bambuddy URL is configured; set one in Settings' }, { status: 409 }),
      ),
    )
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: IMPORT }))
    const alert = await within(imports).findByRole('alert')
    expect(within(alert).getByRole('link', { name: 'Connection' })).toHaveAttribute('href', expect.stringContaining('/settings/bambuddy/connection#connection'))
  })

  it('says to reset the links while they belong to another Bambuddy', async () => {
    linkOtherBambuddy('0ld0ld0ld0ld')
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: IMPORT }))
    const alert = await within(imports).findByRole('alert')
    expect(alert).toHaveTextContent('The Bambuddy links belong to another Bambuddy. Reset them under Filament sync, then try again.')
    expect(within(alert).getByRole('link', { name: 'Filament sync' })).toHaveAttribute('href', expect.stringContaining('/settings/bambuddy/filament-sync#bambuddy-sync'))
  })

  it('shows the detail of a 503 that is not an unfinished import', async () => {
    server.use(
      http.post('*/api/v1/filament/bambuddy/import', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Service Unavailable', status: 503, detail: 'the blob store is not reachable' }, { status: 503 }),
      ),
    )
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: IMPORT }))
    const alert = await within(imports).findByRole('alert')
    expect(alert).toHaveTextContent('the blob store is not reachable')
    expect(alert).not.toHaveTextContent('may still be running')
  })

  it('says to import again when the Bambuddy URL changed during the import', async () => {
    server.use(
      http.post('*/api/v1/filament/bambuddy/import', () =>
        HttpResponse.json(
          { type: 'https://scadbuddy.dev/problems/bambuddy-not-configured', title: 'Conflict', status: 409, detail: 'the Bambuddy URL changed during the import; import again', code: 'url_changed' },
          { status: 409 },
        ),
      ),
    )
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: IMPORT }))
    const alert = await within(imports).findByRole('alert')
    expect(alert).toHaveTextContent('The Bambuddy URL changed during the import. Import again.')
    expect(within(alert).queryByRole('link', { name: 'Connection' })).not.toBeInTheDocument()
  })

  it('says to check the spools before importing again when the worker did not finish in time', async () => {
    // The mock's own switch, which the dev preview and e2e use too.
    leaveImportUnfinished()
    const { user } = renderSettingsSection(<Imports />, { route: '/settings/bambuddy/imports' })
    await seeded()
    const imports = region('Imports')
    await user.click(within(imports).getByRole('button', { name: IMPORT }))
    expect(await within(imports).findByRole('alert')).toHaveTextContent('The import did not finish in time and may still be running. Check the spools before you import again.')
  })
})
