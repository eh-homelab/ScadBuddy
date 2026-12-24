import { screen, waitFor, within } from '@testing-library/react'
import { http } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getSpool, listSpoolEvents, moveSpool } from '../../api/filament'
import { seedHomeReturn } from '../../mocks/features/filament'
import { seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { undoSteps, type DoneStep } from '../../lib/undo'
import { resetMockState } from '../../mocks/handlers'
import { getToasts } from '../../lib/toast'
import { server } from '../../mocks/server'
import { installNdefStub } from '../../test/ndefStub'
import { NeedsYouHarness } from '../../test/needsYou'
import { renderPage } from '../../test/utils'
import { NeedsYouList } from '../activity/NeedsYou'
import { HomeReturnDialog } from './HomeReturnDialog'

const TITLE = 'Which spool goes into Dry box 2?'

/**
 * The bodies of every move request, kept by a handler before the mock answers (it falls
 * through to it); `server.resetHandlers` takes it off after each test.
 */
function moves() {
  const bodies: unknown[] = []
  server.use(
    http.post('/api/v1/filament/spools/:id/move', async ({ params, request }) => {
      bodies.push({ spool: params.id, body: await request.clone().json() })
      return undefined
    }),
  )
  return bodies
}

async function show(options: { empty?: boolean } = {}) {
  const { box } = seedHomeReturn(options)
  const spool = await getSpool(spoolId(11))
  const onDone = vi.fn()
  const onOpenChange = vi.fn()
  const view = renderPage(<HomeReturnDialog spool={spool} open onOpenChange={onOpenChange} onDone={onDone} />)
  const dialog = await screen.findByRole('dialog', { name: TITLE })
  return { ...view, box, dialog, onDone, onOpenChange }
}

async function pick(user: ReturnType<typeof renderPage>['user'], dialog: HTMLElement, code: string) {
  await user.click(within(dialog).getByRole('radio', { name: 'Pick by hand' }))
  const list = await within(dialog).findByRole('radiogroup', { name: 'Spools' })
  await user.click(await within(list).findByRole('radio', { name: new RegExp(`^${code}\\b`) }))
}

async function say(user: ReturnType<typeof renderPage>['user'], dialog: HTMLElement, code: string, answer: string | RegExp) {
  const question = await within(dialog).findByRole('radiogroup', { name: `What happened to ${code}?` })
  await user.click(await within(question).findByRole('radio', { name: answer }))
  return question
}

describe('HomeReturnDialog (#7167)', () => {
  beforeEach(() => resetMockState())

  it('names where the spool came from and the box, with no spool chosen', async () => {
    const { dialog } = await show()
    expect(within(dialog).getByRole('button', { name: 'Put in box' })).toBeDisabled()
    for (const way of within(within(dialog).getByRole('radiogroup', { name: 'How do you name the spool?' })).getAllByRole('radio')) {
      expect(way).toHaveAttribute('aria-checked', 'false')
    }
    expect(within(dialog).getByText(/S-7 is in Dry box 2 now/)).toBeInTheDocument()
    // #11547: it asks about the box, not about a spool that goes into the printer.
    expect(await within(dialog).findByText(/S-11 came out of 3DP-31B-598 H2C AMS-A slot 1, and Dry box 2 is its home\. Name the spool you put in the box, not one you load into the printer/)).toBeInTheDocument()
    expect(within(dialog).queryByRole('radiogroup', { name: /What happened/ })).toBeNull()
  })

  it('puts the box’s own spool back with refuse, answering the prompt', async () => {
    const sent = moves()
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-7')
    expect(within(dialog).getByText('S-7 stays in Dry box 2.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(sent).toEqual([{ spool: spoolId(7), body: { location_id: box, if_occupied: 'refuse', answers: spoolId(11) } }])
  })

  it('asks what happened to the box’s spool, with no answer chosen, and sends nothing before (#11547)', async () => {
    const sent = moves()
    const { user, dialog } = await show()
    await pick(user, dialog, 'S-11')
    const question = within(dialog).getByRole('radiogroup', { name: 'What happened to S-7?' })
    for (const answer of within(question).getAllByRole('radio')) expect(answer).toHaveAttribute('aria-checked', 'false')
    expect(within(dialog).getByText('Say what happened to S-7 first. Dry box 2 holds one spool.')).toBeInTheDocument()
    expect(await within(dialog).findByText('No AMS slot holds a spool that ScadBuddy doesn’t know.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Put in box' })).toBeDisabled()
    expect(within(dialog).queryByText(/archived/)).toBeNull()
    expect(sent).toEqual([])
  })

  it('archives the box’s spool only when it is used up, saying what it books', async () => {
    const sent = moves()
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-11')
    await say(user, dialog, 'S-7', 'It is empty, so remove it')
    expect(within(dialog).getByText('S-7 is archived at 0 g, and its 300 g are booked as non-print waste.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(sent).toEqual([{ spool: spoolId(11), body: { location_id: box, if_occupied: 'replace', answers: spoolId(11), expected_occupant_id: spoolId(7) } }])
    const replaced = await getSpool(spoolId(7))
    expect(replaced.archived_at).not.toBeNull()
    expect((await getSpool(spoolId(11))).home_asked_at).toBeNull()
  })

  it('keeps the box’s spool with its grams, in no place, when the person doesn’t know (#11547)', async () => {
    const sent = moves()
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-11')
    await say(user, dialog, 'S-7', 'I don’t know')
    expect(within(dialog).getByText('S-11 goes into Dry box 2. S-7 goes to no place and keeps its 300 g.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(sent).toEqual([
      { spool: spoolId(7), body: { location_id: null, if_occupied: 'refuse', expected_location_id: box } },
      { spool: spoolId(11), body: { location_id: box, if_occupied: 'refuse', answers: spoolId(11) } },
    ])
    expect(await getSpool(spoolId(7))).toMatchObject({ archived_at: null, location_id: null, grams_left: 300 })
    expect((await listSpoolEvents(spoolId(7))).some((event) => event.kind === 'non_print_waste')).toBe(false)
  })

  it('moves the box’s spool to the place the person names (#11547)', async () => {
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-11')
    const question = await say(user, dialog, 'S-7', 'It is in another place')
    const put = within(dialog).getByRole('button', { name: 'Put in box' })
    expect(within(dialog).getByText('Name the place S-7 is in.')).toBeInTheDocument()
    expect(put).toBeDisabled()
    await user.click(within(question).getByRole('radio', { name: 'Pick by hand' }))
    await user.click(await within(question).findByRole('radio', { name: /Shelf A/ }))
    await waitFor(() => expect(put).toBeEnabled())
    await user.click(put)
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(await getSpool(spoolId(7))).toMatchObject({ archived_at: null, location_id: L.SHELF_A, grams_left: 300 })
    expect((await getSpool(spoolId(11))).location_id).toBe(box)
  })

  it('leaves everything as it is when the spool is still in the box, and answers the prompt (#11547)', async () => {
    const sent = moves()
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-9')
    await say(user, dialog, 'S-7', 'It is still in Dry box 2')
    expect(within(dialog).getByText('S-7 stays in Dry box 2, and S-9 does not go in.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Keep S-7 in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(sent).toEqual([{ spool: spoolId(7), body: { location_id: box, if_occupied: 'refuse', answers: spoolId(11), expected_location_id: box } }])
    expect((await getSpool(spoolId(11))).home_asked_at).toBeNull()
  })

  it('offers each AMS slot with an unknown spool, and links the box’s spool to it first (#11547)', async () => {
    seedUnknownTray()
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-11')
    await say(user, dialog, 'S-7', /^It is in 3DP-31B-598 AMS-A slot 2/)
    await user.click(within(dialog).getByRole('button', { name: 'Link S-7…' }))
    const link = await screen.findByRole('dialog', { name: 'Unknown spool in 3DP-31B-598 AMS-A slot 2' })
    // The person named S-7 already: no picker, only the weight.
    expect(within(link).queryByRole('radiogroup')).toBeNull()
    expect(await within(link).findByText(/links? .*to this tray/)).toHaveTextContent('S-7')
    const weight = within(link).getByLabelText('Weight on the scale (g)')
    // Its grams on record are filled in.
    await waitFor(() => expect(weight).toHaveValue('300'))
    await user.clear(weight)
    // The mock knows no empty weight for S-7, so the number is the filament alone.
    await user.type(weight, '290')
    await user.click(within(link).getByRole('button', { name: 'Link with 290 g of filament' }))
    expect(await within(dialog).findByText('Dry box 2 is empty.')).toBeInTheDocument()
    expect(within(dialog).getByText('S-11 goes into Dry box 2.')).toBeInTheDocument()
    expect(onDone).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    const linked = await getSpool(spoolId(7))
    expect(linked.archived_at).toBeNull()
    expect(linked.location_id).not.toBe(box)
    expect((await getSpool(spoolId(11))).location_id).toBe(box)
  })

  it('starts on the slot that fits the box’s spool, and the person can change it (#11547)', async () => {
    // S-9 is gold PLA, and so is what the printer reports in slot 2.
    seedUnknownTray('no-tag', { colour_rgba: '#D0AA30FF' })
    const { box: empty } = seedHomeReturn({ empty: true })
    await moveSpool(spoolId(9), empty)
    const { user, dialog, box, onDone } = await show({ empty: true })
    await pick(user, dialog, 'S-11')
    const question = within(dialog).getByRole('radiogroup', { name: 'What happened to S-9?' })
    const likely = await within(question).findByRole('radio', { name: /^It is in 3DP-31B-598 AMS-A slot 2.*Likely$/ })
    expect(likely).toHaveAttribute('aria-checked', 'true')
    expect(within(dialog).getByText('First link S-9 to AMS-A slot 2. Then S-11 goes into Dry box 2.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Link S-9…' })).toBeEnabled()
    await user.click(within(question).getByRole('radio', { name: 'I don’t know' }))
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Put S-11 in Dry box 2', expect.anything()))
    expect((await getSpool(spoolId(11))).location_id).toBe(box)
    expect((await getSpool(spoolId(9))).location_id).toBeNull()
  })

  it('leaves an empty box empty, and answers the prompt (#11547)', async () => {
    const sent = moves()
    const { user, dialog, onDone } = await show({ empty: true })
    await pick(user, dialog, 'S-9')
    await user.click(within(dialog).getByRole('button', { name: 'Leave Dry box 2 empty' }))
    expect(within(dialog).getByText('Dry box 2 stays empty.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Leave box empty' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Dry box 2 is empty', expect.anything()))
    expect(sent).toEqual([{ spool: spoolId(11), body: { location_id: null, if_occupied: 'refuse', answers: spoolId(11), expected_location_id: null } }])
    expect(await getSpool(spoolId(11))).toMatchObject({ location_id: null, home_asked_at: null })
  })

  it('asks what happened to the box’s spool when the box is left empty too (#11547)', async () => {
    const { user, dialog, onDone } = await show()
    await user.click(within(dialog).getByRole('button', { name: 'Leave Dry box 2 empty' }))
    await say(user, dialog, 'S-7', 'It is empty, so remove it')
    await user.click(within(dialog).getByRole('button', { name: 'Leave box empty' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Dry box 2 is empty', expect.anything()))
    expect((await getSpool(spoolId(7))).archived_at).not.toBeNull()
    expect((await getSpool(spoolId(11))).home_asked_at).toBeNull()
  })

  it('archives nothing when the box’s spool left before the box is left empty (#11547)', async () => {
    const { user, dialog, onDone } = await show()
    await user.click(within(dialog).getByRole('button', { name: 'Leave Dry box 2 empty' }))
    await say(user, dialog, 'S-7', 'It is empty, so remove it')
    // S-7 leaves the box before the click.
    await moveSpool(spoolId(7), L.SHELF_A)
    await user.click(within(dialog).getByRole('button', { name: 'Leave box empty' }))
    expect(await within(dialog).findByText('S-7 is not in Dry box 2 any more. Check what happens, then try again.')).toBeInTheDocument()
    expect(onDone).not.toHaveBeenCalled()
    expect(await getSpool(spoolId(7))).toMatchObject({ archived_at: null, location_id: L.SHELF_A, grams_left: 300 })
  })

  it.each([
    ['I don’t know', 'S-11'],
    ['It is empty, so remove it', 'S-11'],
    ['It is still in Dry box 2', 'S-11'],
    ['It is empty, so remove it', 'S-9'],
    ['I don’t know', null],
    ['It is empty, so remove it', null],
  ])('undoes “%s” with %s going in: every spool and the prompt are as they were (#11547)', async (answer, goesIn) => {
    const ids = [spoolId(7), spoolId(9), spoolId(11)]
    const state = async () => (await Promise.all(ids.map((id) => getSpool(id)))).map((one) => ({ at: one.location_id ?? null, left: one.grams_left, archived: one.archived_at != null, asked: one.home_asked_at != null }))
    const { user, dialog, onDone } = await show()
    const before = await state()
    if (goesIn) await pick(user, dialog, goesIn)
    else await user.click(within(dialog).getByRole('button', { name: 'Leave Dry box 2 empty' }))
    await say(user, dialog, 'S-7', answer)
    await user.click(within(dialog).getByRole('button', { name: /^(Put in box|Leave box empty|Keep S-7 in box)$/ }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(await state()).not.toEqual(before)
    await undoSteps(onDone.mock.calls[0]![1] as DoneStep[])
    expect(await state()).toEqual(before)
    expect((await listSpoolEvents(spoolId(7))).some((event) => event.kind === 'non_print_waste')).toBe(false)
  })

  it('undoes a link with the put that followed it (#11547)', async () => {
    seedUnknownTray()
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-11')
    await say(user, dialog, 'S-7', /^It is in 3DP-31B-598 AMS-A slot 2/)
    await user.click(within(dialog).getByRole('button', { name: 'Link S-7…' }))
    const link = await screen.findByRole('dialog', { name: 'Unknown spool in 3DP-31B-598 AMS-A slot 2' })
    await user.click(await within(link).findByRole('button', { name: 'Link with 300 g of filament' }))
    await within(dialog).findByText('Dry box 2 is empty.')
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    await undoSteps(onDone.mock.calls[0]![1] as DoneStep[])
    expect((await getSpool(spoolId(7))).location_id).toBe(box)
    expect(await getSpool(spoolId(11))).toMatchObject({ location_id: null, home_asked_at: expect.any(String) })
  })

  it('puts a spool into an empty box with refuse', async () => {
    const sent = moves()
    const { user, dialog, box, onDone } = await show({ empty: true })
    expect(within(dialog).getByText('Dry box 2 is empty.')).toBeInTheDocument()
    await pick(user, dialog, 'S-9')
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(sent).toEqual([{ spool: spoolId(9), body: { location_id: box, if_occupied: 'refuse', answers: spoolId(11) } }])
  })

  it('reads the box again after a 409 box_full and shows the new occupant', async () => {
    const { user, dialog, box, onDone } = await show({ empty: true })
    await pick(user, dialog, 'S-11')
    // Someone else fills the box meanwhile.
    await moveSpool(spoolId(9), box)
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    expect(await within(dialog).findByText('S-9 went into Dry box 2 meanwhile. Check which spool goes in, then try again.')).toBeInTheDocument()
    expect(within(dialog).getByRole('radiogroup', { name: 'What happened to S-9?' })).toBeInTheDocument()
    expect(onDone).not.toHaveBeenCalled()
    expect((await getSpool(spoolId(9))).archived_at).toBeNull()
  })

  it('archives no spool it did not show: a new occupant is a 409, shown (review M4)', async () => {
    const { user, dialog, box, onDone } = await show()
    await pick(user, dialog, 'S-11')
    await say(user, dialog, 'S-7', 'It is empty, so remove it')
    // S-7 leaves and S-9 goes in before the click.
    await moveSpool(spoolId(7), L.SHELF_A)
    await moveSpool(spoolId(9), box)
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    expect(await within(dialog).findByText('S-9 went into Dry box 2 meanwhile. Check which spool goes in, then try again.')).toBeInTheDocument()
    expect(onDone).not.toHaveBeenCalled()
    expect((await getSpool(spoolId(9))).archived_at).toBeNull()
    expect((await getSpool(spoolId(11))).location_id).toBeNull()
    // The answer was about S-7: S-9 is asked about afresh.
    for (const answer of within(within(dialog).getByRole('radiogroup', { name: 'What happened to S-9?' })).getAllByRole('radio')) {
      expect(answer).toHaveAttribute('aria-checked', 'false')
    }
  })

  it('names no spool once the person changes the code or the way (review I1)', async () => {
    const sent = moves()
    const { user, dialog } = await show()
    const put = within(dialog).getByRole('button', { name: 'Put in box' })
    await user.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
    const field = within(dialog).getByLabelText('Spool code')
    await user.type(field, 'S-7{Enter}')
    await waitFor(() => expect(put).toBeEnabled())
    await user.type(field, '7{Enter}')
    expect(await within(dialog).findByText('No spool has the code S-77.')).toBeInTheDocument()
    expect(put).toBeDisabled()
    expect(within(dialog).getByRole('status', { name: 'What happens' }).textContent).toBe('')
    await user.clear(field)
    await user.type(field, 'S-7{Enter}')
    await waitFor(() => expect(put).toBeEnabled())
    await user.click(within(dialog).getByRole('radio', { name: 'Pick by hand' }))
    expect(put).toBeDisabled()
    await user.click(put)
    expect(sent).toEqual([])
  })

  it('keeps its outcome live region mounted, and fills it when a spool is named (review M6)', async () => {
    const { user, dialog } = await show()
    const outcome = within(dialog).getByRole('status', { name: 'What happens' })
    expect(outcome.textContent).toBe('')
    await pick(user, dialog, 'S-7')
    expect(within(dialog).getByRole('status', { name: 'What happens' })).toBe(outcome)
    expect(outcome).toHaveTextContent('S-7 stays in Dry box 2.')
  })

  it('opens from its Needs-you row, and the row goes once the box is answered', async () => {
    seedHomeReturn()
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouList />
      </NeedsYouHarness>,
    )
    const row = await waitFor(() => {
      const found = screen.getAllByTestId('needs-you-item').find((one) => one.dataset.kind === 'home-return')
      if (!found) throw new Error('no home-return row')
      return found
    })
    expect(within(row).getByText('S-11 came out of its tray. Which spool goes into its dry box?')).toBeInTheDocument()
    await user.click(within(row).getByRole('button', { name: 'Choose the spool…' }))
    const dialog = await screen.findByRole('dialog', { name: TITLE })
    await pick(user, dialog, 'S-7')
    await user.click(within(dialog).getByRole('button', { name: 'Put in box' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.queryAllByTestId('needs-you-item').filter((one) => one.dataset.kind === 'home-return')).toHaveLength(0))
    // #11547: the toast offers the undo, which opens the prompt again.
    const done = getToasts().at(-1)!
    expect(done.title).toBe('Put S-7 in Dry box 2')
    expect(done.actions?.[0]?.label).toBe('Undo')
    done.actions![0]!.onClick!()
    await waitFor(() => expect(screen.queryAllByTestId('needs-you-item').filter((one) => one.dataset.kind === 'home-return')).toHaveLength(1))
  })

  it('in a frame, offers no tag way and no camera, and asks once (review 3)', async () => {
    // A frame (`isEmbedded`: `window.top` is another window), with Web NFC and BarcodeDetector there.
    const top = window.top
    let asked = 0
    Object.defineProperty(window, 'top', {
      get: () => {
        asked += 1
        return {}
      },
      configurable: true,
    })
    const nfc = installNdefStub()
    ;(window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
      detect() {
        return Promise.resolve([])
      }
    }
    try {
      const { user, dialog } = await show()
      await user.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
      await user.type(within(dialog).getByLabelText('Spool code'), 'S-7')
      expect(within(dialog).queryByRole('button', { name: 'Use camera' })).toBeNull()
      // The dialog asks once for its life, not on each render.
      expect(asked).toBe(1)
    } finally {
      Object.defineProperty(window, 'top', { value: top, configurable: true })
      nfc.restore()
      delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector
    }
  })

  it('keeps the focus inside, and Escape closes it with nothing sent', async () => {
    const sent = moves()
    const { user, dialog, onOpenChange } = await show()
    for (let at = 0; at < 8; at += 1) {
      await user.tab()
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(sent).toEqual([])
  })
})
