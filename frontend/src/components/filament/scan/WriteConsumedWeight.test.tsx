import { screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import type { NfcvPlan } from '../../../lib/nfcv'
import { WriteConsumedWeight } from './WriteConsumedWeight'

const SPOOL = '11111111-1111-4111-8111-111111111111'
const UID = 'BC6F2F66080104E0'
const MEMORY = 'e1402701'

/** The app's bridge, as nfc-polyfill.js gives it. */
function withBridge(write = vi.fn<(plan: NfcvPlan) => Promise<{ written: number }>>(async () => ({ written: 1 }))) {
  const read = vi.fn(async () => ({ uid: UID, blockSize: 4, memoryHex: MEMORY }))
  window.ScadBuddyNfc = { native: true, nfcv: true, lastMifare: null, nfcvRead: read, nfcvWrite: write }
  return { read, write }
}

function plan(writes: { block: number; old_hex: string; new_hex: string }[]) {
  return { tag_id: 't', consumed_weight_g: 250, previous_consumed_weight_g: null, block_size: 4, aux_first_block: 69, aux_last_block: 77, writes }
}

afterEach(() => {
  delete window.ScadBuddyNfc
})

describe('WriteConsumedWeight (#8067)', () => {
  it('is not offered outside the ScadBuddy app', () => {
    renderPage(<WriteConsumedWeight spoolId={SPOOL} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('reads the tag, asks core for the blocks and writes them', async () => {
    const { read, write } = withBridge()
    let posted: Record<string, unknown> | null = null
    server.use(
      http.post('*/api/v1/filament/tags/openprinttag/consumed-weight', async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(plan([{ block: 69, old_hex: 'a0000000', new_hex: 'a10018fa' }]))
      }),
    )
    const { user } = renderPage(<WriteConsumedWeight spoolId={SPOOL} />)
    await user.click(screen.getByRole('button', { name: 'Write the used weight to the tag' }))
    expect(await screen.findByText('The tag now says 250 g used.')).toBeInTheDocument()
    expect(read).toHaveBeenCalledOnce()
    expect(posted).toEqual({ uid: UID, spool_id: SPOOL, memory_hex: MEMORY, block_size: 4 })
    expect(write).toHaveBeenCalledWith({
      uid: UID,
      blockSize: 4,
      auxFirstBlock: 69,
      auxLastBlock: 77,
      writes: [{ block: 69, oldHex: 'a0000000', newHex: 'a10018fa' }],
    })
  })

  it('writes nothing when the tag already says it', async () => {
    const { write } = withBridge()
    server.use(http.post('*/api/v1/filament/tags/openprinttag/consumed-weight', () => HttpResponse.json(plan([]))))
    const { user } = renderPage(<WriteConsumedWeight spoolId={SPOOL} />)
    await user.click(screen.getByRole('button', { name: 'Write the used weight to the tag' }))
    expect(await screen.findByText('The tag already says 250 g used.')).toBeInTheDocument()
    expect(write).not.toHaveBeenCalled()
  })

  it("says why core refused, and writes nothing", async () => {
    const { write } = withBridge()
    server.use(
      http.post('*/api/v1/filament/tags/openprinttag/consumed-weight', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Conflict', status: 409, detail: "the spool's weight left is not known; weigh it first", code: 'spool_weight_unknown' },
          { status: 409 },
        ),
      ),
    )
    const { user } = renderPage(<WriteConsumedWeight spoolId={SPOOL} />)
    await user.click(screen.getByRole('button', { name: 'Write the used weight to the tag' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("the spool's weight left is not known; weigh it first")
    expect(write).not.toHaveBeenCalled()
  })

  it("says why the app's write failed", async () => {
    withBridge(vi.fn(async () => {
      throw new DOMException('The tag changed since it was read. Read it again. Nothing was written.', 'InvalidStateError')
    }))
    server.use(
      http.post('*/api/v1/filament/tags/openprinttag/consumed-weight', () => HttpResponse.json(plan([{ block: 69, old_hex: 'a0000000', new_hex: 'a10018fa' }]))),
    )
    const { user } = renderPage(<WriteConsumedWeight spoolId={SPOOL} />)
    await user.click(screen.getByRole('button', { name: 'Write the used weight to the tag' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The tag changed since it was read.'))
  })
})
