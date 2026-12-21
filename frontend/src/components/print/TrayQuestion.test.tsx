import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { api, ApiError } from '../../api/client'
import { bulkArchiveSpools, getSpool } from '../../api/filament'
import type { FilamentSpool, SpoolOption, UnknownTray } from '../../api/types'
import { clearToasts, getToasts } from '../../lib/toast'
import { howFull, linkKey, linkOf, useDeclinedTrays } from '../../lib/trays'
import { spoolId } from '../../mocks/features/filament/seed'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { TrayQuestion } from './TrayQuestion'

const tray: UnknownTray = {
  ams_id: 3,
  tray_id: 3,
  label: 'AMS-D slot 4',
  material: 'PLA',
  colour: '#27272C',
  colour_word: 'black',
  fingerprint: 'PLA|#27272C|11',
  spool_id: -52,
  candidates: [16, 18],
}
const black: SpoolOption = {
  spool_id: 16,
  material: 'PLA',
  brand: 'Inland',
  color_name: 'Black',
  colour: '#1A1A1A',
  remaining_g: 515,
  label_weight_g: 1000,
  storage_location: 'Shelf B',
}
const empty: SpoolOption = { ...black, spool_id: 18, remaining_g: 0, storage_location: null }

async function typeCode(user: ReturnType<typeof renderPage>['user'], code: string) {
  await user.click(screen.getByRole('radio', { name: 'Scan a label, barcode or tag' }))
  const field = screen.getByLabelText('Spool code')
  await user.clear(field)
  await user.type(field, `${code}{Enter}`)
}

describe('TrayQuestion (#2164)', () => {
  beforeEach(() => localStorage.clear())

  it('asks plainly about the one likely spool, with what a person can check by hand', () => {
    render(<TrayQuestion printerId={1} tray={{ ...tray, candidates: [16] }} spools={[black]} onAssigned={vi.fn()} onDecline={vi.fn()} />)
    expect(screen.getByText(/AMS-D slot 4 has black PLA, but Bambuddy doesn't know which spool it is/)).toBeInTheDocument()
    expect(screen.getByText('Is the Inland Black spool (about half full, 515 g) in AMS-D slot 4?')).toBeInTheDocument()
    expect(screen.getByText(/kept in Shelf B/)).toBeInTheDocument()
    expect(screen.getByText(/spool #16/)).toBeInTheDocument()
  })

  it('records the spool on yes, and re-reads', async () => {
    const assign = vi.spyOn(api, 'assignTraySpool').mockResolvedValue({ spool_id: 16, printer_id: 1, ams_id: 3, tray_id: 3 })
    const onAssigned = vi.fn()
    render(<TrayQuestion printerId={1} tray={tray} spools={[black, empty]} onAssigned={onAssigned} onDecline={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Yes, this one' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalled())
    expect(assign).toHaveBeenCalledWith(1, 3, 3, 16)
  })

  it.each([
    [
      'skipped',
      { outcome: 'skipped', code: 'not_lan_linked', detail: 'H2C is not linked over the LAN, so ScadBuddy did not configure the tray.' },
      'The spool is recorded, but its tray was not set up.',
      'H2C is not linked over the LAN, so ScadBuddy did not configure the tray.',
    ],
    [
      'skipped with no detail',
      { outcome: 'skipped' },
      'The spool is recorded, but its tray was not set up.',
      "ScadBuddy did not send the spool's settings to the printer.",
    ],
    [
      'unconfirmed',
      { outcome: 'unconfirmed' },
      'The spool is recorded. The printer did not confirm its tray settings.',
      'Check the tray on the printer.',
    ],
  ] as const)('says when the slot configure was %s (#11021)', async (_name, configure, title, detail) => {
    vi.spyOn(api, 'assignTraySpool').mockResolvedValue({ spool_id: 16, printer_id: 1, ams_id: 3, tray_id: 3, configure })
    const onAssigned = vi.fn()
    clearToasts()
    render(<TrayQuestion printerId={1} tray={tray} spools={[black, empty]} onAssigned={onAssigned} onDecline={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Yes, this one' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalled())
    expect(getToasts()).toMatchObject([{ title, detail }])
  })

  it('says nothing when the slot configure was sent (#11021)', async () => {
    vi.spyOn(api, 'assignTraySpool').mockResolvedValue({
      spool_id: 16,
      printer_id: 1,
      ams_id: 3,
      tray_id: 3,
      configure: { outcome: 'sent' },
    })
    const onAssigned = vi.fn()
    clearToasts()
    render(<TrayQuestion printerId={1} tray={tray} spools={[black, empty]} onAssigned={onAssigned} onDecline={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Yes, this one' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalled())
    expect(getToasts()).toEqual([])
  })

  it("posts the SB spool's number on Bambuddy's path, and names ScadBuddy when it fails (#6262)", async () => {
    // On Bambuddy's path an option's spool_id is the SB spool's number (build_options).
    const sb: SpoolOption = { ...black, spool_id: 7, sb_number: 7, sb_spool_id: '8d6f3c1e-0000-4000-8000-000000000007' }
    const assign = vi.spyOn(api, 'assignTraySpool').mockRejectedValue(new Error('offline'))
    render(<TrayQuestion printerId={1} tray={{ ...tray, candidates: [7] }} spools={[sb]} onAssigned={vi.fn()} onDecline={vi.fn()} />)
    expect(screen.getByText(/spool #7/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Yes, that one' }))
    expect(await screen.findByText('ScadBuddy could not record it.')).toBeInTheDocument()
    expect(assign).toHaveBeenCalledWith(1, 3, 3, 7)
    assign.mockRestore()
  })

  it('remembers a no until the tray changes', () => {
    const { result, rerender } = renderHook(({ trays }) => useDeclinedTrays(1, trays), { initialProps: { trays: [tray] } })
    expect(result.current.open).toEqual([tray])
    act(() => result.current.decline(tray))
    expect(result.current.open).toEqual([])
    expect(result.current.offered.has(-52)).toBe(true)

    const reloaded = { ...tray, fingerprint: 'PLA|#FFFFFF|11' }
    rerender({ trays: [reloaded] })
    expect(result.current.open).toEqual([reloaded])
  })

  it('says how full a spool is in words', () => {
    expect(howFull(black)).toBe('about half full, 515 g')
    expect(howFull(empty)).toBe('empty, 0 g')
    expect(howFull({ ...black, label_weight_g: null })).toBe('515 g left')
    expect(howFull({ ...black, remaining_g: null })).toBeNull()
  })
})

// #3818 (plan 2026-10-18 D1), #6262 Task 4 — on a native run the question places an SB
// spool through ScadBuddy's own tray route, never Bambuddy's assignment.
describe('TrayQuestion on the native path', () => {
  const printer = '00000000-0000-4000-8000-0000000000c2'
  const SB = '7a2c1f0e-0000-4000-8000-000000000009'
  const placed = { id: SB, number: 9 } as FilamentSpool
  const record: SpoolOption = { ...black, storage_location: null, sb_spool_id: SB, sb_number: 16 }

  it('names a candidate by its SB spool number (#6262)', () => {
    render(
      <TrayQuestion
        native={{ printer }}
        tray={{ ...tray, candidates: [16] }}
        spools={[{ ...record, sb_number: 7 }]}
        onAssigned={vi.fn()}
        onDecline={vi.fn()}
      />,
    )
    expect(screen.getByText(/spool #7/)).toBeInTheDocument()
  })

  it('draws a candidate in RGBA and links a spool with no type to its page (#6262)', () => {
    render(
      <TrayQuestion
        native={{ printer }}
        tray={{ ...tray, candidates: [16] }}
        spools={[{ ...record, rgba: '#1A1A1A80', needs_type: true }]}
        onAssigned={vi.fn()}
        onDecline={vi.fn()}
      />,
    )
    const chips = screen.getAllByTestId('rgba-swatch')
    expect(chips.some((chip) => chip.getAttribute('data-colour') === '#1A1A1A80')).toBe(true)
    const badge = screen.getByRole('link', { name: 'Needs type' })
    expect(badge.getAttribute('href')).toMatch(new RegExp(`/filament/spools/${SB}$`))
  })

  it('posts {spool_id: <uuid>} to PUT …/trays/{ams}/{tray}/spool and re-reads', async () => {
    const link = vi.spyOn(api, 'linkTraySpool').mockResolvedValue(placed)
    const assign = vi.spyOn(api, 'assignTraySpool')
    const onAssigned = vi.fn()
    render(
      <TrayQuestion
        native={{ printer }}
        tray={{ ...tray, candidates: [16] }}
        spools={[record]}
        onAssigned={onAssigned}
        onDecline={vi.fn()}
      />,
    )
    expect(screen.getByText('AMS-D slot 4 has black PLA, but no spool record is linked to it.')).toBeInTheDocument()
    expect(screen.getByText(/spool #16/)).toBeInTheDocument()
    expect(screen.queryByText(/Bambuddy's inventory/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Yes, that one' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ spool_id: SB }))
    expect(link).toHaveBeenCalledWith(printer, 3, 3, { spool_id: SB })
    expect(assign).not.toHaveBeenCalled()
  })

  it('says so, and reports nothing linked, when the picked spool lost its SB spool', async () => {
    const link = vi.spyOn(api, 'linkTraySpool')
    const onAssigned = vi.fn()
    const other = { ...record, spool_id: 18, sb_spool_id: '7a2c1f0e-0000-4000-8000-000000000010' }
    const props = { native: { printer }, tray, onAssigned, onDecline: vi.fn() }
    const { rerender } = render(<TrayQuestion {...props} spools={[record, other]} />)
    // A re-read drops the picked candidate's spool; the pick stays on it.
    rerender(<TrayQuestion {...props} spools={[{ ...record, sb_spool_id: null }, other]} />)
    fireEvent.click(screen.getByRole('button', { name: /^Yes/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('ScadBuddy has no record of that spool to link.')
    expect(link).not.toHaveBeenCalled()
    expect(onAssigned).not.toHaveBeenCalled()
  })

  // #4511 item 4 — a link is keyed on the SB spool, never the row's `spool_id`.
  it('keys a link on the SB spool, never the positional shelf id, across a re-read', async () => {
    const grey = '7a2c1f0e-0000-4000-8000-000000000010'
    const first = { ...record, spool_id: 16 }
    const second = { ...record, spool_id: 18, color_name: 'Grey', sb_spool_id: grey }
    expect(linkOf(first)).toEqual(linkOf({ ...first, spool_id: 41 }))
    expect(linkKey(linkOf(first))).toBe(`spool:${SB}`)

    const link = vi.spyOn(api, 'linkTraySpool').mockResolvedValue(placed)
    const onAssigned = vi.fn()
    const props = { native: { printer }, onAssigned, onDecline: vi.fn() }
    const { rerender } = render(<TrayQuestion {...props} tray={{ ...tray, candidates: [16, 18] }} spools={[first, second]} />)
    // The re-read numbers the same two spools the other way round.
    rerender(
      <TrayQuestion
        {...props}
        tray={{ ...tray, candidates: [18, 16] }}
        spools={[{ ...second, spool_id: 16 }, { ...first, spool_id: 18 }]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Yes, this one' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ spool_id: SB }))
    expect(link).toHaveBeenCalledWith(printer, 3, 3, { spool_id: SB })
  })

  it('makes a new spool from the tray, with one key per question, and re-reads (#7150)', async () => {
    const make = vi.spyOn(api, 'newTraySpool').mockRejectedValueOnce(new Error('lost')).mockResolvedValue(placed)
    const onAssigned = vi.fn()
    render(<TrayQuestion native={{ printer }} tray={{ ...tray, candidates: [] }} spools={[]} onAssigned={onAssigned} onDecline={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'New spool from this tray' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not make the spool')
    fireEvent.click(screen.getByRole('button', { name: 'New spool from this tray' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ spool_id: SB }))
    expect(make).toHaveBeenCalledTimes(2)
    const [first, second] = make.mock.calls
    expect(first!.slice(0, 3)).toEqual([printer, 3, 3])
    // A retry after a lost answer sends the same key, so the server makes one spool.
    expect(second![3]).toBe(first![3])
  })

  it.each(['candidate', 'new spool'] as const)('calls onAssigned for nothing when a %s request ends after the tray changed (#8794)', async (kind) => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const held = async () => {
      await gate
      return placed
    }
    const sent = kind === 'candidate' ? vi.spyOn(api, 'linkTraySpool').mockImplementation(held) : vi.spyOn(api, 'newTraySpool').mockImplementation(held)
    const onAssigned = vi.fn()
    const props = { native: { printer }, spools: [record], onAssigned, onDecline: vi.fn() }
    const candidates = kind === 'candidate' ? [16] : []
    const { rerender } = render(<TrayQuestion {...props} tray={{ ...tray, candidates }} />)
    fireEvent.click(screen.getByRole('button', { name: kind === 'candidate' ? 'Yes, that one' : 'New spool from this tray' }))
    await waitFor(() => expect(sent).toHaveBeenCalled())
    rerender(<TrayQuestion {...props} tray={{ ...tray, tray_id: 1, candidates }} />)
    // The new tray's buttons are usable while the old request is still out.
    expect(screen.getByTestId('tray-decline')).toBeEnabled()
    release()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(onAssigned).not.toHaveBeenCalled()
    expect(screen.getByTestId('tray-decline')).toBeEnabled()
  })

  it.each(['candidate', 'new spool'] as const)('shows no error on the new tray when a %s request fails after the tray changed (#8808)', async (kind) => {
    let fail: () => void = () => {}
    const gate = new Promise<void>((resolve) => (fail = resolve))
    const held = async () => {
      await gate
      throw new Error('lost')
    }
    const sent = kind === 'candidate' ? vi.spyOn(api, 'linkTraySpool').mockImplementation(held) : vi.spyOn(api, 'newTraySpool').mockImplementation(held)
    const onAssigned = vi.fn()
    const props = { native: { printer }, spools: [record], onAssigned, onDecline: vi.fn() }
    const candidates = kind === 'candidate' ? [16] : []
    const { rerender } = render(<TrayQuestion {...props} tray={{ ...tray, candidates }} />)
    fireEvent.click(screen.getByRole('button', { name: kind === 'candidate' ? 'Yes, that one' : 'New spool from this tray' }))
    await waitFor(() => expect(sent).toHaveBeenCalled())
    rerender(<TrayQuestion {...props} tray={{ ...tray, tray_id: 1, candidates }} />)
    fail()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onAssigned).not.toHaveBeenCalled()
    expect(screen.getByTestId('tray-decline')).toBeEnabled()
  })

  it("does not offer a new spool on Bambuddy's path, which names no registry printer (#7150)", () => {
    render(<TrayQuestion printerId={1} tray={tray} spools={[black, empty]} onAssigned={vi.fn()} onDecline={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'New spool from this tray' })).not.toBeInTheDocument()
  })

  // #8703 — the shared spool picker: at once with no candidate, else under "Find another spool".
  describe('Find another spool', () => {
    beforeEach(() => resetMockState())

    it('names a spool with no candidate, and links it by its id', async () => {
      const link = vi.spyOn(api, 'linkTraySpool').mockResolvedValue(placed)
      const onAssigned = vi.fn()
      const { user } = renderPage(<TrayQuestion native={{ printer }} tray={{ ...tray, candidates: [] }} spools={[]} onAssigned={onAssigned} onDecline={vi.fn()} />)
      expect(screen.getByText('Which spool is in AMS-D slot 4?')).toBeInTheDocument()
      await typeCode(user, 'S-2')
      expect(await screen.findByText(/Link puts/)).toHaveTextContent('Link puts S-2 in AMS-D slot 4.')
      await user.click(screen.getByRole('button', { name: 'Link S-2' }))
      await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ spool_id: spoolId(2) }))
      expect(link).toHaveBeenCalledWith(printer, 3, 3, { spool_id: spoolId(2) })
    })

    it('says the spool has no place now when the native link fails after its restore (#8856)', async () => {
      // S-1 sits on a shelf; archived, a restore for a tray takes it out of that place.
      await bulkArchiveSpools([spoolId(1)], true)
      vi.spyOn(api, 'linkTraySpool').mockRejectedValue(new ApiError(409, 'the tray changed'))
      const onAssigned = vi.fn()
      const { user } = renderPage(<TrayQuestion native={{ printer }} tray={{ ...tray, candidates: [] }} spools={[]} onAssigned={onAssigned} onDecline={vi.fn()} />)
      await typeCode(user, 'S-1')
      await user.click(await screen.findByRole('button', { name: 'Link S-1' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('S-1 is restored and has no place now, but it is not linked to the tray. the tray changed')
      expect(onAssigned).not.toHaveBeenCalled()
      const spool = await getSpool(spoolId(1))
      expect(spool.archived_at).toBeNull()
      expect(spool.location_id).toBeNull()
    })

    it('does not say "no place now" when the restored spool had no place (#8857)', async () => {
      // S-9 has no place, so the restore takes it out of none.
      await bulkArchiveSpools([spoolId(9)], true)
      vi.spyOn(api, 'linkTraySpool').mockRejectedValue(new ApiError(409, 'the tray changed'))
      const { user } = renderPage(<TrayQuestion native={{ printer }} tray={{ ...tray, candidates: [] }} spools={[]} onAssigned={vi.fn()} onDecline={vi.fn()} />)
      await typeCode(user, 'S-9')
      await user.click(await screen.findByRole('button', { name: 'Link S-9' }))
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('S-9 is restored, but it is not linked to the tray. the tray changed')
      expect(alert).not.toHaveTextContent('no place now')
    })

    describe('a restore that ends late (#8765)', () => {
      /** An archived spool named by code, its restore held until `release`. */
      async function startRestore(change: 'unmount' | 'tray') {
        let release: () => void = () => {}
        const gate = new Promise<void>((resolve) => (release = resolve))
        let answered = false
        server.use(
          http.post('/api/v1/filament/spools/bulk-restore', async () => {
            await gate
            answered = true
            return HttpResponse.json({ changed: [spoolId(19)], unchanged: [], not_found: [] })
          }),
        )
        const link = vi.spyOn(api, 'linkTraySpool').mockResolvedValue(placed)
        const onAssigned = vi.fn()
        const props = { native: { printer }, spools: [], onAssigned, onDecline: vi.fn() }
        const view = renderPage(<TrayQuestion {...props} tray={{ ...tray, candidates: [] }} />)
        await typeCode(view.user, 'S-19')
        await view.user.click(await screen.findByRole('button', { name: 'Link S-19' }))
        if (change === 'unmount') view.unmount()
        else view.rerender(<TrayQuestion {...props} tray={{ ...tray, tray_id: 1, candidates: [] }} />)
        release()
        await waitFor(() => expect(answered).toBe(true))
        await new Promise((resolve) => setTimeout(resolve, 50))
        return { link, onAssigned }
      }

      it('links nothing after the question is gone', async () => {
        const { link, onAssigned } = await startRestore('unmount')
        expect(link).not.toHaveBeenCalled()
        expect(onAssigned).not.toHaveBeenCalled()
      })

      it('links nothing after the question became another tray', async () => {
        const { link, onAssigned } = await startRestore('tray')
        expect(link).not.toHaveBeenCalled()
        expect(onAssigned).not.toHaveBeenCalled()
        // The superseded run leaves the new tray's buttons usable (#8777).
        expect(screen.getByTestId('tray-decline')).toBeEnabled()
      })

      it.each(['unmount', 'tray'] as const)('calls onAssigned for nothing when the link ends after a %s (#8777)', async (change) => {
        let release: () => void = () => {}
        const gate = new Promise<void>((resolve) => (release = resolve))
        const link = vi.spyOn(api, 'linkTraySpool').mockImplementation(async () => {
          await gate
          return placed
        })
        const onAssigned = vi.fn()
        const props = { native: { printer }, spools: [], onAssigned, onDecline: vi.fn() }
        const view = renderPage(<TrayQuestion {...props} tray={{ ...tray, candidates: [] }} />)
        await typeCode(view.user, 'S-2')
        await view.user.click(await screen.findByRole('button', { name: 'Link S-2' }))
        await waitFor(() => expect(link).toHaveBeenCalled())
        if (change === 'unmount') view.unmount()
        else view.rerender(<TrayQuestion {...props} tray={{ ...tray, tray_id: 1, candidates: [] }} />)
        release()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(onAssigned).not.toHaveBeenCalled()
      })
    })

    it('refuses a spool that a tray holds', async () => {
      const { user } = renderPage(
        <TrayQuestion native={{ printer }} tray={{ ...tray, candidates: [] }} spools={[]} held={new Set([spoolId(4)])} onAssigned={vi.fn()} onDecline={vi.fn()} />,
      )
      await typeCode(user, 'S-4')
      expect(await screen.findByRole('alert')).toHaveTextContent('S-4 is in a tray already. Pick a spool that no tray holds.')
      expect(screen.queryByRole('button', { name: /^Link/ })).toBeNull()
    })

  })

  it('offers no candidate with no SB spool', () => {
    render(
      <TrayQuestion
        native={{ printer }}
        tray={{ ...tray, candidates: [16] }}
        spools={[{ ...record, sb_spool_id: null }]}
        onAssigned={vi.fn()}
        onDecline={vi.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: /^Yes/ })).not.toBeInTheDocument()
  })
})

// #8703's "Find another spool" on Bambuddy's path (`printerId`): the spool is recorded by its SB number.
describe("TrayQuestion on Bambuddy's path: Find another spool", () => {
  beforeEach(() => {
    localStorage.clear()
    resetMockState()
  })

  it("says what the slot configure came to after a spool named by \"Find another spool\" is restored and recorded (#11029)", async () => {
    vi.spyOn(api, 'assignTraySpool').mockResolvedValue({ spool_id: 19, printer_id: 1, ams_id: 3, tray_id: 3, configure: { outcome: 'unconfirmed' } })
    clearToasts()
    const onAssigned = vi.fn()
    const { user } = renderPage(<TrayQuestion printerId={1} tray={tray} spools={[black, empty]} onAssigned={onAssigned} onDecline={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Find another spool' }))
    await typeCode(user, 'S-19')
    await user.click(await screen.findByRole('button', { name: 'Link S-19' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalled())
    expect((await getSpool(spoolId(19))).archived_at).toBeNull()
    expect(getToasts()).toMatchObject([{ title: 'The spool is recorded. The printer did not confirm its tray settings.', detail: 'Check the tray on the printer.' }])
  })

  it("restores an archived spool before Bambuddy's path records it, and a candidate pick replaces it", async () => {
    const assign = vi.spyOn(api, 'assignTraySpool').mockResolvedValue({ spool_id: 19, printer_id: 1, ams_id: 3, tray_id: 3 })
    // #8840 review: Bambuddy's path leaves ScadBuddy's place alone, so its restore is a plain one.
    const restores: unknown[] = []
    const listen = async ({ request }: { request: Request }) => {
      if (request.url.endsWith('/filament/spools/bulk-restore')) restores.push(await request.clone().json())
    }
    server.events.on('request:start', listen)
    onTestFinished(() => void server.events.removeListener('request:start', listen))
    const onAssigned = vi.fn()
    const { user } = renderPage(<TrayQuestion printerId={1} tray={tray} spools={[black, empty]} onAssigned={onAssigned} onDecline={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Find another spool' }))
    await typeCode(user, 'S-19')
    expect(await screen.findByText(/is archived\. Link restores it/)).toBeInTheDocument()
    // A candidate again: the other spool is no longer the one.
    await user.click(within(screen.getByRole('radiogroup', { name: 'Spool in AMS-D slot 4' })).getAllByRole('radio')[1]!)
    expect(screen.getByRole('button', { name: 'Yes, this one' })).toBeInTheDocument()
    expect(screen.queryByText(/is archived\. Link restores it/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Find another spool' }))
    await typeCode(user, 'S-19')
    await user.click(await screen.findByRole('button', { name: 'Link S-19' }))
    await waitFor(() => expect(onAssigned).toHaveBeenCalled())
    expect(assign).toHaveBeenCalledWith(1, 3, 3, 19)
    expect((await getSpool(spoolId(19))).archived_at).toBeNull()
    expect(restores).toEqual([{ spool_ids: [spoolId(19)] }])
  })
})
