import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { Link, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { archiveSpool, getLocation, getSpool, moveSpool, upsertLocation } from '../../api/filament'
import { mockSignedIn } from '../../mocks/features/auth'
import { L, LK, spoolId } from '../../mocks/features/filament/seed'
import { resetMockState } from '../../mocks/handlers'
import { getToasts } from '../../lib/toast'
import { server } from '../../mocks/server'
import { installNdefStub } from '../../test/ndefStub'
import { filamentLinks } from '../../lib/filamentLinks'
import { signOut } from '../../lib/signIn'
import { KINDS_WAIT_MS } from '../../lib/swapChain'
import { renderPage } from '../../test/utils'
import { SwapPage } from './SwapPage'

type User = ReturnType<typeof renderPage>['user']
type Sent = { spool: string; body: Record<string, unknown> }

/** The bodies of every move request, kept before the mock answers (it falls through to it). */
function moves() {
  const bodies: Sent[] = []
  server.use(
    http.post('/api/v1/filament/spools/:id/move', async ({ params, request }) => {
      bodies.push({ spool: String(params.id), body: (await request.clone().json()) as Record<string, unknown> })
      return undefined
    }),
  )
  return bodies
}

/** Two dry boxes of one spool each: S-6 in Dry box A, S-9 in Dry box B. */
const box = (name: string) => upsertLocation({ name, kind_id: LK.DRY_BOX, parent_id: L.WORKSHOP, capacity: 1 })

async function seedBoxes() {
  const a = await box('Dry box A')
  const b = await box('Dry box B')
  await moveSpool(spoolId(6), a.id)
  await moveSpool(spoolId(9), b.id)
  return { a: a.id, b: b.id }
}

/** The move answers 409 `move_conflict` once; the handlers added before it see nothing of that answer. */
function conflictOnce() {
  server.use(
    http.post(
      '/api/v1/filament/spools/:id/move',
      () => HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'the move met another move; try again', code: 'move_conflict' }, { status: 409, headers: { 'Content-Type': 'application/problem+json' } }),
      { once: true },
    ),
  )
}

/** S-6 in Dry box A waits for Dry box B; S-9, in Dry box B, is named for Dry box A: the full-box panel offers the take-out. */
async function toCycle(user: User) {
  await pickSpool(user, 'S-6')
  await pickPlace(user, 'Dry box B')
  await user.click(await screen.findByRole('button', { name: 'Move' }))
  await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
  await pickPlace(user, 'Dry box A')
  await user.click(await screen.findByRole('button', { name: 'Move' }))
  return screen.findByRole('button', { name: 'Take S-6 out first' })
}

async function pickSpool(user: User, code: string) {
  const ways = await screen.findByRole('radiogroup', { name: 'How do you name the spool?' })
  await user.click(within(ways).getByRole('radio', { name: 'Pick by hand' }))
  const list = await screen.findByRole('radiogroup', { name: 'Spools' })
  await user.click(await within(list).findByRole('radio', { name: new RegExp(`^${code}\\b`) }))
}

async function pickPlace(user: User, name: string) {
  const ways = await screen.findByRole('radiogroup', { name: 'How do you name the place?' })
  await user.click(within(ways).getByRole('radio', { name: 'Pick by hand' }))
  const list = await screen.findByRole('radiogroup', { name: 'Places' })
  await user.click(await within(list).findByRole('radio', { name: new RegExp(`^L-\\d+ ${name}\\b`) }))
}

const logOf = () => screen.getByRole('list', { name: 'Moves done' })
/** The log's row that reads `text`; its spool and place are links of their own (#11551). */
const logged = (text: string) => within(logOf()).getByText((_, element) => element?.tagName === 'LI' && [...element.children].map((part) => part.textContent).join(' ') === text)

describe('SwapPage (#7168)', () => {
  beforeEach(() => resetMockState())
  afterEach(() => vi.restoreAllMocks())

  it('moves a named spool into a named place, carrying where it was read', async () => {
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    expect(screen.getByRole('heading', { level: 1, name: 'Swap spools' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
    await pickSpool(user, 'S-3')
    expect(await screen.findByRole('heading', { name: 'Where does it go?' })).toBeInTheDocument()
    await pickPlace(user, 'Dry box 1')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await waitFor(() => expect(logged('S-3 → Dry box 1')).toBeInTheDocument())
    expect(sent).toEqual([{ spool: spoolId(3), body: { location_id: L.DRY_BOX, if_occupied: 'refuse', expected_location_id: L.SHELF_A } }])
    expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
  })

  describe('the log links (#11551)', () => {
    const openWithPages = () => {
      const user = userEvent.setup()
      render(
        <MemoryRouter initialEntries={['/swap']}>
          <Routes>
            <Route path="/swap" element={<SwapPage />} />
            <Route path="*" element={<Link to="/swap">Back to Swap</Link>} />
          </Routes>
        </MemoryRouter>,
      )
      return user
    }

    it('opens the spool and the place of a move, and is there on the way back', async () => {
      const user = openWithPages()
      await pickSpool(user, 'S-3')
      await pickPlace(user, 'Dry box 1')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-3 → Dry box 1')).toBeInTheDocument())
      expect(within(logOf()).getByRole('link', { name: 'Dry box 1' })).toHaveAttribute('href', filamentLinks.location(L.DRY_BOX))
      const spool = within(logOf()).getByRole('link', { name: 'S-3' })
      expect(spool).toHaveAttribute('href', filamentLinks.spool(spoolId(3)))
      await user.click(spool)
      await user.click(await screen.findByRole('link', { name: 'Back to Swap' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
      expect(logged('S-3 → Dry box 1')).toBeInTheDocument()
    })

    it('starts empty after a sign-out with the page open, and stays so for the next person', async () => {
      mockSignedIn()
      const user = openWithPages()
      await pickSpool(user, 'S-3')
      await pickPlace(user, 'Dry box 1')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-3 → Dry box 1')).toBeInTheDocument())
      await act(() => signOut())
      expect(within(logOf()).queryAllByRole('listitem')).toHaveLength(0)
      await user.click(await screen.findByRole('radio', { name: /^S-6\b/ }))
      await pickPlace(user, 'Shelf A')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-6 → Shelf A')).toBeInTheDocument())
      expect(within(logOf()).getAllByRole('listitem')).toHaveLength(1)
    })

    it('starts the swap over at a sign-out: no spool, no waiting move and the first step (#11586)', async () => {
      await seedBoxes()
      mockSignedIn()
      const user = openWithPages()
      await pickSpool(user, 'S-6')
      await pickPlace(user, 'Dry box B')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
      expect(await screen.findByRole('heading', { name: 'Where does it go?' })).toBeInTheDocument()
      expect(screen.getByText(/S-6 waits for Dry box B/)).toBeInTheDocument()
      await act(() => signOut())
      expect(screen.getByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Waiting' })).toBeNull()
      expect(screen.queryByText(/S-6 waits for/)).toBeNull()
      // The next person's spool waits for nothing that the last one named, so its place step can go back.
      // The page keeps the way to name a spool (by hand), so the list is there with no press.
      await user.click(await screen.findByRole('radio', { name: /^S-3\b/ }))
      expect(await screen.findByRole('button', { name: 'Change spool' })).toBeInTheDocument()
    })

    it('lists no move that answers after a sign-out, and sends none of the moves that waited for it (#11586)', async () => {
      await seedBoxes()
      mockSignedIn()
      const sent: string[] = []
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.post('/api/v1/filament/spools/:id/move', async ({ params }) => {
          sent.push(String(params.id))
          if (params.id === spoolId(9)) await held
          return undefined
        }),
      )
      const user = openWithPages()
      await pickSpool(user, 'S-6')
      await pickPlace(user, 'Dry box B')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
      await pickPlace(user, 'Shelf A')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await screen.findByRole('heading', { name: 'Moving…' })
      await waitFor(() => expect(sent).toEqual([spoolId(6), spoolId(9)]))
      await act(() => signOut())
      release()
      await waitFor(async () => expect((await getSpool(spoolId(9))).location_id).toBe(L.SHELF_A))
      // The next person's own move comes after that answer. The way to name a spool is kept, as above.
      await user.click(await screen.findByRole('radio', { name: /^S-3\b/ }))
      await pickPlace(user, 'Dry box 1')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-3 → Dry box 1')).toBeInTheDocument())
      expect(within(logOf()).getAllByRole('listitem')).toHaveLength(1)
      expect(sent).toEqual([spoolId(6), spoolId(9), spoolId(3)])
      expect(getToasts().map((one) => one.title)).toEqual(['Moved S-3'])
    })

    it('asks before a link leaves a swap that a spool still waits in', async () => {
      await seedBoxes()
      const user = openWithPages()
      await pickSpool(user, 'S-3')
      await pickPlace(user, 'Shelf A')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-3 → Shelf A')).toBeInTheDocument())
      // The list to pick from by hand is still the way chosen.
      await user.click(await screen.findByRole('radio', { name: /^S-6\b/ }))
      await pickPlace(user, 'Dry box B')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
      await user.click(within(logOf()).getByRole('link', { name: 'S-3' }))
      const ask = await screen.findByRole('alertdialog', { name: 'Leave this swap?' })
      expect(ask).toHaveTextContent('S-6 still waits for a move.')
      await user.click(within(ask).getByRole('button', { name: 'Stay' }))
      expect(screen.getByRole('heading', { name: 'Where does it go?' })).toBeInTheDocument()
      await user.click(within(logOf()).getByRole('link', { name: 'S-3' }))
      await user.click(await screen.findByRole('button', { name: 'Leave' }))
      expect(await screen.findByRole('link', { name: 'Back to Swap' })).toBeInTheDocument()
    })
  })

  it('sends null for a spool that was in no place', async () => {
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-6')
    await pickPlace(user, 'Shelf A')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await waitFor(() => expect(logged('S-6 → Shelf A')).toBeInTheDocument())
    expect(sent).toEqual([{ spool: spoolId(6), body: { location_id: L.SHELF_A, if_occupied: 'refuse', expected_location_id: null } }])
  })

  it('shows where a spool went meanwhile, and moves it only when the person confirms', async () => {
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    // Another wizard moves S-3 between the steps.
    await moveSpool(spoolId(3), L.DRY_BOX)
    const sent = moves()
    await pickPlace(user, 'Workshop')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    expect(await screen.findByText('S-3 is now in Dry box 1.')).toBeInTheDocument()
    const confirm = screen.getByRole('button', { name: 'Move S-3 to Workshop' })
    expect(sent).toHaveLength(1)
    await user.click(confirm)
    await waitFor(() => expect(logged('S-3 → Workshop')).toBeInTheDocument())
    expect(sent.map((one) => one.body.expected_location_id)).toEqual([L.SHELF_A, L.DRY_BOX])
  })

  it('goes back to "Which spool?" when the spool was archived meanwhile', async () => {
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    await archiveSpool(spoolId(3))
    const sent = moves()
    await pickPlace(user, 'Workshop')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    expect(await screen.findByText('S-3 was archived.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
    expect(sent).toHaveLength(1)
  })

  it('archives the box’s spool only with the occupant the person saw', async () => {
    const { a, b } = await seedBoxes()
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-6')
    await pickPlace(user, 'Dry box B')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    expect(await screen.findByText(/S-9 is in Dry box B/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose another place' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Archive S-9' }))
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(sent.at(-1)).toEqual({ spool: spoolId(6), body: { location_id: b, if_occupied: 'replace', expected_occupant_id: spoolId(9), expected_location_id: a } })
    expect((await getSpool(spoolId(9))).archived_at).not.toBeNull()
    // #11547: one undo takes back the move and the archive.
    const done = getToasts().at(-1)!
    expect(done.title).toBe('Moved S-6')
    done.actions![0]!.onClick!()
    await waitFor(() => expect(logged('S-6 is back in Dry box A')).toBeInTheDocument())
    expect((await getSpool(spoolId(6))).location_id).toBe(a)
    expect(await getSpool(spoolId(9))).toMatchObject({ location_id: b, archived_at: null })
  })

  it('moves the box’s spool first, then sends the waiting move by itself', async () => {
    const { a, b } = await seedBoxes()
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-6')
    await pickPlace(user, 'Dry box B')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
    expect(await screen.findByRole('heading', { name: 'Where does it go?' })).toBeInTheDocument()
    expect(screen.getByText(/S-6 waits for Dry box B/)).toBeInTheDocument()
    await pickPlace(user, 'Shelf A')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(logged('S-9 → Shelf A')).toBeInTheDocument()
    expect(sent.slice(1)).toEqual([
      { spool: spoolId(9), body: { location_id: L.SHELF_A, if_occupied: 'refuse', expected_location_id: b } },
      { spool: spoolId(6), body: { location_id: b, if_occupied: 'refuse', expected_location_id: a } },
    ])
  })

  it('breaks a cycle by taking the waiting spool out first', async () => {
    const { a, b } = await seedBoxes()
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-6')
    await pickPlace(user, 'Dry box B')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
    await pickPlace(user, 'Dry box A')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    const out = await screen.findByRole('button', { name: 'Take S-6 out first' })
    expect(sent).toHaveLength(2)
    await user.click(out)
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(sent.slice(2)).toEqual([
      { spool: spoolId(6), body: { location_id: null, if_occupied: 'refuse', expected_location_id: a } },
      { spool: spoolId(9), body: { location_id: a, if_occupied: 'refuse', expected_location_id: b } },
      { spool: spoolId(6), body: { location_id: b, if_occupied: 'refuse', expected_location_id: null } },
    ])
  })

  it('offers "Try again" after a move conflict, which sends the same move', async () => {
    // The recorder goes on after the conflict, so it sees the first move too (msw tries the newest handler first).
    conflictOnce()
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    await pickPlace(user, 'Dry box 1')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(logged('S-3 → Dry box 1')).toBeInTheDocument())
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
  })

  it('focuses the step heading when the step changes, and not on the first view', async () => {
    const { user } = renderPage(<SwapPage />)
    const first = screen.getByRole('heading', { name: 'Which spool?' })
    expect(document.activeElement).not.toBe(first)
    await pickSpool(user, 'S-3')
    const next = await screen.findByRole('heading', { name: 'Where does it go?' })
    await waitFor(() => expect(document.activeElement).toBe(next))
  })

  it('describes the stale step on its focused heading', async () => {
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    await moveSpool(spoolId(3), L.DRY_BOX)
    await pickPlace(user, 'Workshop')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    const heading = await screen.findByRole('heading', { name: 'The spool moved meanwhile' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    expect(heading).toHaveAccessibleDescription(/S-3 is now in Dry box 1\./)
  })

  it('offers "Try again" after a network error, which sends the same move', async () => {
    server.use(http.post('/api/v1/filament/spools/:id/move', () => HttpResponse.error(), { once: true }))
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    await pickPlace(user, 'Dry box 1')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('ScadBuddy could not reach its server')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(logged('S-3 → Dry box 1')).toBeInTheDocument())
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
  })

  it('says once that the current spool was archived, and asks before the waiting spool moves', async () => {
    const { b } = await seedBoxes()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-6')
    await pickPlace(user, 'Dry box B')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
    await archiveSpool(spoolId(9))
    const sent = moves()
    await pickPlace(user, 'Shelf A')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    const confirm = await screen.findByRole('button', { name: 'Move S-6 to Dry box B' })
    expect(screen.getAllByText('S-9 was archived.')).toHaveLength(1)
    expect(sent).toHaveLength(1)
    await user.click(confirm)
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(sent.at(-1)?.body).toMatchObject({ location_id: b, if_occupied: 'refuse' })
  })

  it('archives a box’s spool for a waiting move, and "Try again" keeps the archive in the log', async () => {
    const { a, b } = await seedBoxes()
    const c = await box('Dry box C')
    await moveSpool(spoolId(3), c.id)
    const sent = moves()
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-6')
    await pickPlace(user, 'Dry box B')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
    await pickPlace(user, 'Dry box C')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    const archive = await screen.findByRole('button', { name: 'Archive S-3' })
    conflictOnce()
    await user.click(archive)
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(logged('S-3 archived')).toBeInTheDocument()
    expect(logged('S-9 → Dry box C')).toBeInTheDocument()
    expect(sent.slice(-2)).toEqual([
      { spool: spoolId(9), body: { location_id: c.id, if_occupied: 'replace', expected_occupant_id: spoolId(3), expected_location_id: b } },
      { spool: spoolId(6), body: { location_id: b, if_occupied: 'refuse', expected_location_id: a } },
    ])
  })

  it('shows a waiting spool that moved before its take-out, and asks before the next move', async () => {
    const { a, b } = await seedBoxes()
    const { user } = renderPage(<SwapPage />)
    const out = await toCycle(user)
    await moveSpool(spoolId(6), L.SHELF_A)
    const sent = moves()
    await user.click(out)
    expect(await screen.findByText('S-6 is now in Shelf A.')).toBeInTheDocument()
    const confirm = screen.getByRole('button', { name: 'Move S-9 to Dry box A' })
    expect(sent).toHaveLength(1)
    await user.click(confirm)
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(sent.slice(1)).toEqual([
      { spool: spoolId(9), body: { location_id: a, if_occupied: 'refuse', expected_location_id: b } },
      { spool: spoolId(6), body: { location_id: b, if_occupied: 'refuse', expected_location_id: L.SHELF_A } },
    ])
  })

  it('drops a waiting spool archived before its take-out, and asks before the next move', async () => {
    const { a, b } = await seedBoxes()
    const { user } = renderPage(<SwapPage />)
    const out = await toCycle(user)
    await archiveSpool(spoolId(6))
    const sent = moves()
    await user.click(out)
    const confirm = await screen.findByRole('button', { name: 'Move S-9 to Dry box A' })
    expect(screen.getAllByText('S-6 was archived.')).toHaveLength(1)
    expect(screen.queryByRole('list', { name: 'Waiting moves' })).toBeNull()
    await user.click(confirm)
    await waitFor(() => expect(logged('S-9 → Dry box A')).toBeInTheDocument())
    expect(sent.slice(1)).toEqual([{ spool: spoolId(9), body: { location_id: a, if_occupied: 'refuse', expected_location_id: b } }])
    // S-9 went into Dry box A, so its box's place is asked first (#11263).
    await screen.findByRole('heading', { name: 'Where does the dry box go?' })
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
  })

  it('in a frame, offers its own tab and starts no NFC and no camera', async () => {
    const top = window.top
    Object.defineProperty(window, 'top', { value: {}, configurable: true })
    const reader = vi.fn()
    const getUserMedia = vi.fn()
    ;(window as unknown as { NDEFReader: unknown }).NDEFReader = reader
    // A camera and a BarcodeDetector, so the page offers "Use camera" outside a frame (IdentifySpool.test.tsx `installCamera`).
    ;(window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
      detect() {
        return Promise.resolve([])
      }
    }
    const media = navigator.mediaDevices
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    try {
      const { user } = renderPage(<SwapPage />)
      await user.click(screen.getByRole('button', { name: 'Open the swap page in its own tab' }))
      expect(open).toHaveBeenCalledWith(window.location.href, '_blank', 'noopener')
      const ways = screen.getByRole('radiogroup', { name: 'How do you name the spool?' })
      await user.click(within(ways).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
      expect(screen.queryByRole('button', { name: 'Use camera' })).toBeNull()
      await pickSpool(user, 'S-3')
      await screen.findByRole('heading', { name: 'Where does it go?' })
      const placeWays = screen.getByRole('radiogroup', { name: 'How do you name the place?' })
      expect(within(placeWays).queryByRole('radio', { name: 'Scan tag' })).toBeNull()
      await user.click(within(placeWays).getByRole('radio', { name: 'QR code' }))
      expect(screen.queryByRole('button', { name: 'Use camera' })).toBeNull()
      expect(screen.queryByRole('button', { name: /^Write tag/ })).toBeNull()
      expect(reader).not.toHaveBeenCalled()
      expect(getUserMedia).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'top', { value: top, configurable: true })
      Object.defineProperty(navigator, 'mediaDevices', { value: media, configurable: true })
      delete (window as unknown as { NDEFReader?: unknown }).NDEFReader
      delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector
    }
  })

  it('after a failed take-out, "Choose another place" names a place for the taken-out spool', async () => {
    const { a, b } = await seedBoxes()
    const { user } = renderPage(<SwapPage />)
    const out = await toCycle(user)
    server.use(http.post('/api/v1/filament/spools/:id/move', () => HttpResponse.error(), { once: true }))
    await user.click(out)
    await screen.findByRole('alert')
    const sent = moves()
    await user.click(screen.getByRole('button', { name: 'Choose another place' }))
    expect(await screen.findByRole('heading', { name: 'Where does it go?' })).toBeInTheDocument()
    expect(screen.getByText(/in Dry box A/)).toBeInTheDocument()
    await pickPlace(user, 'Shelf A')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(logged('S-6 → Shelf A')).toBeInTheDocument()
    expect(logged('S-9 → Dry box A')).toBeInTheDocument()
    expect(sent).toEqual([
      { spool: spoolId(6), body: { location_id: L.SHELF_A, if_occupied: 'refuse', expected_location_id: a } },
      { spool: spoolId(9), body: { location_id: a, if_occupied: 'refuse', expected_location_id: b } },
      { spool: spoolId(6), body: { location_id: b, if_occupied: 'refuse', expected_location_id: L.SHELF_A } },
    ])
  })

  it('a full box for a waiting spool offers no "Move first"', async () => {
    await seedBoxes()
    const c = await box('Dry box C')
    await moveSpool(spoolId(3), c.id)
    const { user } = renderPage(<SwapPage />)
    const out = await toCycle(user)
    server.use(http.post('/api/v1/filament/spools/:id/move', () => HttpResponse.error(), { once: true }))
    await user.click(out)
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Choose another place' }))
    await pickPlace(user, 'Dry box C')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    expect(await screen.findByRole('button', { name: 'Archive S-3' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose another place' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Move S-3 first' })).toBeNull()
  })

  it('a retry that finds the spool already in its target counts the move as done', async () => {
    server.use(http.post('/api/v1/filament/spools/:id/move', () => HttpResponse.error(), { once: true }))
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    await pickPlace(user, 'Dry box 1')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await screen.findByRole('alert')
    // The first move went through; only its answer was lost.
    await moveSpool(spoolId(3), L.DRY_BOX)
    const sent = moves()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('S-3 is already in Dry box 1.')).toBeInTheDocument()
    expect(logged('S-3 → Dry box 1')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Move S-3 to Dry box 1' })).toBeNull()
    expect(sent).toHaveLength(1)
  })

  it('a retry for a taken-out spool that is already out goes on with the chain', async () => {
    const { a, b } = await seedBoxes()
    const { user } = renderPage(<SwapPage />)
    const out = await toCycle(user)
    server.use(http.post('/api/v1/filament/spools/:id/move', () => HttpResponse.error(), { once: true }))
    await user.click(out)
    await screen.findByRole('alert')
    await moveSpool(spoolId(6), null)
    const sent = moves()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
    expect(logged('S-6 → no place')).toBeInTheDocument()
    expect(sent.slice(1)).toEqual([
      { spool: spoolId(9), body: { location_id: a, if_occupied: 'refuse', expected_location_id: b } },
      { spool: spoolId(6), body: { location_id: b, if_occupied: 'refuse', expected_location_id: null } },
    ])
  })

  it('does not move the focus to the heading while the move is sending', async () => {
    let answer: () => void = () => undefined
    const held = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.post(
        '/api/v1/filament/spools/:id/move',
        async () => {
          await held
          return undefined
        },
        { once: true },
      ),
    )
    const { user } = renderPage(<SwapPage />)
    await pickSpool(user, 'S-3')
    await pickPlace(user, 'Dry box 1')
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    const sending = await screen.findByRole('heading', { name: 'Moving…' })
    expect(document.activeElement).not.toBe(sending)
    answer()
    const next = await screen.findByRole('heading', { name: 'Which spool?' })
    await waitFor(() => expect(document.activeElement).toBe(next))
  })

  it('names each "Write tag" button by what it writes', async () => {
    const stub = installNdefStub()
    try {
      const { user } = renderPage(<SwapPage />)
      await pickSpool(user, 'S-3')
      const spoolWrite = await screen.findByRole('button', { name: 'Write tag for S-3' })
      expect(spoolWrite).toHaveTextContent('Write tag')
      await pickPlace(user, 'Dry box 1')
      const placeWrite = await screen.findByRole('button', { name: 'Write tag for Dry box 1' })
      expect(placeWrite).toHaveTextContent('Write tag')
    } finally {
      stub.restore()
    }
  })

  describe('the dry box’s place (#11263)', () => {
    /** S-6 into the empty Dry box C, a dry box of one spool in the Workshop. */
    async function intoBox(user: User) {
      const c = await box('Dry box C')
      await pickSpool(user, 'S-6')
      await pickPlace(user, 'Dry box C')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-6 → Dry box C')).toBeInTheDocument())
      return c
    }

    it('after a move into a dry box, shows the box where it is and moves it to the place named', async () => {
      const sent: Record<string, unknown>[] = []
      server.use(
        http.patch('/api/v1/filament/locations/:id', async ({ request }) => {
          sent.push((await request.clone().json()) as Record<string, unknown>)
          return undefined
        }),
      )
      const { user } = renderPage(<SwapPage />)
      const c = await intoBox(user)
      const heading = await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      await waitFor(() => expect(document.activeElement).toBe(heading))
      expect(await screen.findByText('In Workshop')).toBeInTheDocument()
      await pickPlace(user, 'Shelf A')
      await user.click(screen.getByRole('button', { name: 'Move the box' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
      expect(sent).toEqual([{ parent_id: L.SHELF_A }])
      const moved = await getLocation(c.id)
      expect(logged(`${moved.code} Dry box C → Shelf A`)).toBeInTheDocument()
      expect(moved.parent_id).toBe(L.SHELF_A)
    })

    it('asks about the box when the move answers before the location kinds do (#11301)', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/filament/catalog/location-kinds', async () => {
          await held
          return undefined
        }),
      )
      const { user } = renderPage(<SwapPage />)
      await intoBox(user)
      expect(screen.queryByRole('heading', { name: 'Which spool?' })).toBeNull()
      release()
      expect(await screen.findByRole('heading', { name: 'Where does the dry box go?' })).toBeInTheDocument()
    })

    it('ends a wait for the location kinds when the page is left before they answer (#11301)', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/filament/catalog/location-kinds', async () => {
          await held
          return undefined
        }),
      )
      const { user, unmount } = renderPage(<SwapPage />)
      await intoBox(user)
      const asked: string[] = []
      const record = ({ request }: { request: Request }) => void asked.push(`${request.method} ${new URL(request.url).pathname}`)
      // A wait that does not end on a left page queues the same callback on the read again and again, in microtasks
      // that never let a timer run, so the run would hang. Past a bound the queue is refused, which ends the loop.
      // Promise.prototype.then is replaced by hand: vi.spyOn's wrapper calls then itself.
      const then = Promise.prototype.then
      const queued = new Map<unknown, number>()
      let looped = false
      server.events.on('request:start', record)
      // The spy is made before the patch and restored after it, so its wrapper is not counted.
      const errors = vi.spyOn(console, 'error')
      let logged: unknown[][] | undefined
      Promise.prototype.then = function (this: Promise<unknown>, ...args: Parameters<Promise<unknown>['then']>) {
        const [done] = args
        if (typeof done === 'function') {
          const times = (queued.get(done) ?? 0) + 1
          queued.set(done, times)
          if (times > 50) {
            looped = true
            throw new Error('a callback waits on the same promise again and again')
          }
        }
        return then.apply(this, args)
      } as typeof then
      try {
        unmount()
        release()
        await new Promise((resolve) => setTimeout(resolve, 0))
      } finally {
        Promise.prototype.then = then
        server.events.removeListener('request:start', record)
        logged = [...errors.mock.calls]
        errors.mockRestore()
      }
      expect(looped).toBe(false)
      expect(logged).toEqual([])
      // Nothing is moved or read for the left page.
      expect(asked).toEqual([])
    })

    it('says it checks the dry boxes while "Change spool" waits for the location kinds (#11307)', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/filament/catalog/location-kinds', async () => {
          await held
          return undefined
        }),
      )
      const { user } = renderPage(<SwapPage />)
      await chainThroughC(user)
      server.use(
        http.post('/api/v1/filament/spools/:id/move', ({ params }) =>
          String(params.id) === spoolId(6) ? HttpResponse.json({ detail: 'The store is down.' }, { status: 500 }) : undefined,
        ),
      )
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await user.click(await screen.findByRole('button', { name: 'Choose another place' }))
      await user.click(await screen.findByRole('button', { name: 'Change spool' }))
      expect(await screen.findByRole('heading', { name: 'Checking the dry boxes…' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Reading which places are dry boxes')
      expect(screen.queryByRole('button', { name: 'Change spool' })).toBeNull()
      release()
      expect(await screen.findByRole('heading', { name: 'Where does the dry box go?' })).toBeInTheDocument()
    })

    it('goes on to the next spool when the location kinds do not answer in time (#11301)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        server.use(http.get('/api/v1/filament/catalog/location-kinds', () => new Promise<never>(() => {})))
        const { user } = renderPage(<SwapPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
        await intoBox(user)
        expect(screen.queryByRole('heading', { name: 'Which spool?' })).toBeNull()
        await act(async () => {
          await vi.advanceTimersByTimeAsync(KINDS_WAIT_MS)
        })
        expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
      } finally {
        vi.useRealTimers()
      }
    })

    it('"Change spool" with no box filled does not wait for the location kinds (#11301)', async () => {
      server.use(http.get('/api/v1/filament/catalog/location-kinds', () => new Promise<never>(() => {})))
      const { user } = renderPage(<SwapPage />)
      await pickSpool(user, 'S-6')
      await user.click(await screen.findByRole('button', { name: 'Change spool' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
    })

    it('shows the notice the chain ended with on the box step only (#11301)', async () => {
      const c = await box('Dry box C')
      server.use(http.post('/api/v1/filament/spools/:id/move', () => HttpResponse.error(), { once: true }))
      const { user } = renderPage(<SwapPage />)
      await pickSpool(user, 'S-6')
      await pickPlace(user, 'Dry box C')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await screen.findByRole('alert')
      // The first move went through; only its answer was lost.
      await moveSpool(spoolId(6), c.id)
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      expect(screen.getByText('S-6 is already in Dry box C.')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Skip' }))
      await screen.findByRole('heading', { name: 'Which spool?' })
      expect(screen.queryByText('S-6 is already in Dry box C.')).toBeNull()
    })

    it('"Skip" leaves the box where it is and asks for the next spool', async () => {
      const sent = vi.fn()
      server.use(http.patch('/api/v1/filament/locations/:id', () => void sent()))
      const { user } = renderPage(<SwapPage />)
      const c = await intoBox(user)
      await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      await user.click(screen.getByRole('button', { name: 'Skip' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
      expect(sent).not.toHaveBeenCalled()
      expect((await getLocation(c.id)).parent_id).toBe(L.WORKSHOP)
    })

    it('does not move the box into its own place, and says why', async () => {
      const { user } = renderPage(<SwapPage />)
      await intoBox(user)
      await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      await pickPlace(user, 'Workshop')
      expect(await screen.findByText('Dry box C is in Workshop already.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Move the box' })).toBeDisabled()
    })

    it('a move into a place that is not a dry box goes on to the next spool', async () => {
      const { user } = renderPage(<SwapPage />)
      await pickSpool(user, 'S-3')
      await pickPlace(user, 'Dry box 1')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Where does the dry box go?' })).toBeNull()
    })

    it('after a chain through two dry boxes, asks for each box in turn', async () => {
      await seedBoxes()
      await box('Dry box C')
      const { user } = renderPage(<SwapPage />)
      await pickSpool(user, 'S-6')
      await pickPlace(user, 'Dry box B')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
      await pickPlace(user, 'Dry box C')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-6 → Dry box B')).toBeInTheDocument())
      // S-9 went into Dry box C first, then S-6 into Dry box B.
      await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      expect(await screen.findByText(/^L-\d+ Dry box C$/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Skip' }))
      expect(await screen.findByText(/^L-\d+ Dry box B$/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Skip' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
    })

    /** S-6 to the full Dry box B, S-9 first into the empty Dry box C; S-6's move is left to the caller's Move. */
    async function chainThroughC(user: User) {
      await seedBoxes()
      await box('Dry box C')
      await pickSpool(user, 'S-6')
      await pickPlace(user, 'Dry box B')
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await user.click(await screen.findByRole('button', { name: 'Move S-9 first' }))
      await pickPlace(user, 'Dry box C')
    }

    it('asks for a box the chain filled at once when its first spool was archived before its move', async () => {
      const { user } = renderPage(<SwapPage />)
      await chainThroughC(user)
      await archiveSpool(spoolId(6))
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-9 → Dry box C')).toBeInTheDocument())
      await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      expect(screen.getByText('S-6 was archived.')).toBeInTheDocument()
      expect(await screen.findByText(/^L-\d+ Dry box C$/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Skip' }))
      expect(await screen.findByRole('heading', { name: 'Which spool?' })).toBeInTheDocument()
    })

    it('"Change spool" after a failed last move still asks for the box the chain filled', async () => {
      const { user } = renderPage(<SwapPage />)
      await chainThroughC(user)
      server.use(
        http.post('/api/v1/filament/spools/:id/move', ({ params }) =>
          String(params.id) === spoolId(6) ? HttpResponse.json({ detail: 'The store is down.' }, { status: 500 }) : undefined,
        ),
      )
      await user.click(await screen.findByRole('button', { name: 'Move' }))
      await waitFor(() => expect(logged('S-9 → Dry box C')).toBeInTheDocument())
      await user.click(await screen.findByRole('button', { name: 'Choose another place' }))
      await user.click(await screen.findByRole('button', { name: 'Change spool' }))
      await screen.findByRole('heading', { name: 'Where does the dry box go?' })
      expect(await screen.findByText(/^L-\d+ Dry box C$/)).toBeInTheDocument()
    })

    it('reads the box again after a failed read', async () => {
      let failNext = false
      server.use(
        http.post('/api/v1/filament/spools/:id/move', () => {
          failNext = true
          return undefined
        }),
        http.get('/api/v1/filament/locations/:id', () => {
          if (!failNext) return undefined
          failNext = false
          return HttpResponse.json({ detail: 'The store is down.' }, { status: 500 })
        }),
      )
      const { user } = renderPage(<SwapPage />)
      await intoBox(user)
      expect(await screen.findByText(/Could not read the dry box/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Read again' }))
      expect(await screen.findByText(/^L-\d+ Dry box C$/)).toBeInTheDocument()
      expect(screen.queryByText(/Could not read the dry box/)).toBeNull()
    })
  })

  it('without Web NFC, says where tags work and keeps the QR and hand ways', () => {
    renderPage(<SwapPage />)
    expect(screen.getByText('Tags need Chrome on Android or the ScadBuddy app.')).toBeInTheDocument()
    const ways = screen.getByRole('radiogroup', { name: 'How do you name the spool?' })
    expect(within(ways).getByRole('radio', { name: 'Scan a label, barcode or tag' })).toBeInTheDocument()
    expect(within(ways).getByRole('radio', { name: 'Pick by hand' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open the swap page in its own tab' })).toBeNull()
  })
})
