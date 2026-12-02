import { describe, expect, it } from 'vitest'
import { api, ApiError } from '../../api/client'
import type { BatchChoice, PrintBatch, PrintRunRequest } from '../../api/types'
import { setMockPrintBatchOutcome } from './library'

// The batch print mock keeps in step with the backend's store and routes (#3798, #3932
// review), so the dialog's tests see what the real API answers.

const NO_SUCH_FILE = 999_999
const RUN = { plate: 1, copies: 1 } as unknown as PrintRunRequest
const choice = (request: PrintRunRequest): BatchChoice => ({ request, skipped: false, removed: false })

/** The batch once its Queue all has ended: the mock sends one file per read (#9479). */
async function settled(batchId: string): Promise<PrintBatch> {
  for (;;) {
    const read = await api.getPrintBatch(batchId)
    if (!read.queueing) return read
  }
}

describe('batch print mock', () => {
  it('marks a refusal stale against the choices refused, so an edit back clears it', async () => {
    const batch = await api.createPrintBatch([{ library_file_id: NO_SUCH_FILE, filename: 'gone.3mf', sliced: false }])
    await api.putPrintBatchItem(batch.id, 0, choice(RUN))
    expect((await api.queuePrintBatch(batch.id)).queueing).toBe(true)
    const queued = await settled(batch.id)
    expect(queued.items[0]?.outcome?.status).toBe('refused')

    const away = await api.putPrintBatchItem(batch.id, 0, choice({ ...RUN, copies: 2 } as PrintRunRequest))
    expect(away.items[0]?.outcome?.stale).toBe(true)
    const back = await api.putPrintBatchItem(batch.id, 0, choice(RUN))
    expect(back.items[0]?.outcome?.stale).toBe(false)
    // As jsonb compares them: the same choices in another key order are the same (#3932 review).
    const reordered = await api.putPrintBatchItem(batch.id, 0, choice({ copies: 1, plate: 1 } as unknown as PrintRunRequest))
    expect(reordered.items[0]?.outcome?.stale).toBe(false)
  })

  it('sends one file per read, joins a Queue all sent again, and answers a settled batch at once (#9479)', async () => {
    const batch = await api.createPrintBatch([
      { library_file_id: 89, filename: 'a.3mf', sliced: false },
      { library_file_id: 91, filename: 'b.3mf', sliced: false },
    ])
    for (const position of [0, 1]) await api.putPrintBatchItem(batch.id, position, choice(RUN))
    expect((await api.queuePrintBatch(batch.id)).queueing).toBe(true)
    const first = await api.getPrintBatch(batch.id)
    expect(first.queueing).toBe(true)
    expect(first.items.map((item) => item.outcome?.status ?? null)).toEqual(['started', null])
    // Joined: the run goes on from where it was.
    expect((await api.queuePrintBatch(batch.id)).queueing).toBe(true)
    const done = await api.getPrintBatch(batch.id)
    expect(done.queueing).toBe(false)
    expect(done.status).toBe('queued')
    expect(done.items[0]?.outcome?.run_id).toBe(first.items[0]?.outcome?.run_id)

    const again = await api.queuePrintBatch(batch.id)
    expect(again.status).toBe('queued')
    expect(again.queueing).toBe(false)
  })

  it('refuses to delete a batch that follows a file still being checked, 409', async () => {
    const batch = await api.createPrintBatch([{ library_file_id: NO_SUCH_FILE, filename: 'gone.3mf', sliced: false }])
    setMockPrintBatchOutcome(batch.id, 0, { status: 'pending', run_id: null, detail: null, attempt: 0, stale: false })

    const error = await api.deletePrintBatch(batch.id).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(409)
    expect((await api.getPrintBatch(batch.id)).id).toBe(batch.id)
  })
})
