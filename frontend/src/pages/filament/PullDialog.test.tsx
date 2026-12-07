import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { getPreset, type PresetDetail } from '../../api/filamentPresets'
import { BEHIND_FORK, FORK_BASE, writesOff } from '../../mocks/features/filament/presets'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { PullDialog } from './PullDialog'

const problem = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}) =>
  HttpResponse.json({ type: 'about:blank', title: detail, status, detail, code, ...extra }, { status, headers: { 'Content-Type': 'application/problem+json' } })

const PULL = `/api/v1/filament/presets/${BEHIND_FORK}/pull`

/** Every pull the dialog sends, with its key; the mock's answer unless `answer` gives one. */
function pulls(answer?: () => Response | Promise<Response>) {
  const seen: { body: unknown; key: string | null }[] = []
  server.use(
    http.post(PULL, async ({ request }) => {
      seen.push({ body: await request.clone().json(), key: request.headers.get('Idempotency-Key') })
      return answer ? answer() : undefined
    }),
  )
  return seen
}

async function open(preset?: PresetDetail) {
  const fork = preset ?? (await getPreset(BEHIND_FORK))
  const calls = { onPulled: vi.fn(), onMoved: vi.fn(), onPending: vi.fn(), onClose: vi.fn(), onOff: vi.fn() }
  const view = renderPage(<PullDialog preset={fork} {...calls} />)
  const dialog = await screen.findByRole('alertdialog', { name: `Pull sb-${FORK_BASE} v2?` })
  return { ...view, ...calls, dialog }
}

describe('PullDialog', () => {
  it('keeps every conflict by default and sends no take_base', async () => {
    const seen = pulls()
    const { user, dialog, onPulled } = await open()
    const colour = within(dialog).getByRole('radiogroup', { name: 'filament_colour' })
    const mine = within(colour).getByRole('radio', { name: 'Keep mine' })
    const theirs = within(colour).getByRole('radio', { name: "Take the base's" })
    expect(mine).toBeChecked()
    expect(theirs).not.toBeChecked()
    expect(mine).toHaveAccessibleDescription('#C12E1F')
    expect(theirs).toHaveAccessibleDescription('#F5F5F5')
    expect(within(dialog).queryByRole('radiogroup', { name: 'nozzle_temperature' })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    await waitFor(() => expect(onPulled).toHaveBeenCalledTimes(1))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.body).toEqual({ expected_version: 1, base_version: 2 })
    expect(seen[0]!.key).toBeTruthy()
    expect(onPulled.mock.calls[0]![0]).toMatchObject({ changed: true, preset: { version: 2, base_version: 2 } })
  })

  it('sends the keys a person takes from the base', async () => {
    const seen = pulls()
    const { user, dialog, onPulled } = await open()
    const colour = within(dialog).getByRole('radiogroup', { name: 'filament_colour' })
    await user.click(within(colour).getByRole('radio', { name: "Take the base's" }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Commit message' }), 'Take the new white')
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    await waitFor(() => expect(onPulled).toHaveBeenCalledTimes(1))
    expect(seen[0]!.body).toEqual({ expected_version: 1, base_version: 2, take_base: ['filament_colour'], message: 'Take the new white' })
    expect(onPulled.mock.calls[0]![0].preset.document.filament_colour).toEqual(['#F5F5F5'])
  })

  it('says there is no conflict when the fork sets none of the changed keys', async () => {
    const fork = await getPreset(BEHIND_FORK)
    const { dialog } = await open({ ...fork, conflicts: [] })
    expect(within(dialog).queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(within(dialog).getByText('None of the changed keys is one you set. Every change comes in.')).toBeInTheDocument()
  })

  it('sends the same key and body again after a 503 preset_write_pending', async () => {
    let calls = 0
    const seen = pulls(() => {
      calls += 1
      return calls === 1 ? problem(503, 'preset_write_pending', 'not done yet') : HttpResponse.json({ changed: true, preset: { id: BEHIND_FORK } })
    })
    const { user, dialog, onPulled, onPending } = await open()
    const colour = within(dialog).getByRole('radiogroup', { name: 'filament_colour' })
    await user.click(within(colour).getByRole('radio', { name: "Take the base's" }))
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    expect(await within(dialog).findByText('The write has not finished yet, and it may still run. Try again: it is not done twice.')).toBeInTheDocument()
    expect(onPending).toHaveBeenCalledTimes(1)
    expect(within(colour).getByRole('radio', { name: 'Keep mine' })).toBeDisabled()
    expect(within(dialog).getByRole('textbox', { name: 'Commit message' })).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    await waitFor(() => expect(onPulled).toHaveBeenCalledTimes(1))
    expect(seen).toHaveLength(2)
    expect(seen[1]).toEqual(seen[0])
    expect(seen[0]!.body).toEqual({ expected_version: 1, base_version: 2, take_base: ['filament_colour'] })
  })

  it('hands a base that moved to the page', async () => {
    pulls(() => problem(409, 'base_moved', 'the base is at version 3 now', { current_base_version: 3 }))
    const { user, dialog, onMoved, onPulled } = await open()
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1))
    expect(onMoved.mock.calls[0]![0].text).toBe('The base has a newer version: check its changes and pull again.')
    expect(onPulled).not.toHaveBeenCalled()
  })

  it('hands another edit that came first to the page', async () => {
    pulls(() => problem(409, 'version_moved', 'another edit came first', { current_version: 2 }))
    const { user, dialog, onMoved } = await open()
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1))
    expect(onMoved.mock.calls[0]![0].moved).toBe(true)
  })

  it("says in its own words that a key is not a conflict", async () => {
    pulls(() => problem(422, 'not_a_conflict', 'filament_colour is not a conflict', { key: 'filament_colour' }))
    const { user, dialog } = await open()
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    expect(await within(dialog).findByText('The key filament_colour is not a conflict of this pull. Load the preset again and check its changes.')).toBeInTheDocument()
  })

  it('tells the page when the server has no writes', async () => {
    writesOff()
    const { user, dialog, onOff } = await open()
    await user.click(within(dialog).getByRole('button', { name: 'Pull' }))
    await waitFor(() => expect(onOff).toHaveBeenCalledTimes(1))
  })
})
