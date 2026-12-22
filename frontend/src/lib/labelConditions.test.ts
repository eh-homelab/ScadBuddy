import { renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import type { LabelCondition } from '../api/labelPrinting'
import { clearLabelConditions, seedLabelCondition } from '../mocks/features/labelPrinting'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { labelConditionAsk, labelConditionDetail, labelConditionTitle, useLabelConditions } from './labelConditions'

const cond = (kind: LabelCondition['kind'], detail = ''): LabelCondition => ({ queue: 'Q', kind, detail, since: '2026-12-22T09:00:00Z' })

describe('labelConditionTitle (#9037)', () => {
  it('names each kind as the issue words it', () => {
    const now = Date.parse('2026-12-22T09:12:30Z')
    expect(
      (['queue_stopped', 'queue_not_accepting', 'paused', 'media_empty', 'media_needed', 'cover_open', 'door_open'] as const).map((kind) =>
        labelConditionTitle(cond(kind), now),
      ),
    ).toEqual([
      'Label queue Q is stopped',
      'Label queue Q is not taking jobs',
      'Label printer on Q is paused',
      'Label printer on Q is out of labels',
      'Label printer on Q is out of labels',
      "The label printer's cover is open",
      "The label printer's cover is open",
    ])
    expect(labelConditionTitle(cond('job_waiting', '42'), now)).toBe('Job 42 on Q has waited 12 min')
    expect(labelConditionTitle(cond('printer_error', 'head-open-error, ribbon-empty-error'), now)).toBe(
      'Label printer on Q reports head-open-error, ribbon-empty-error',
    )
  })

  it("gives a stopped queue's CUPS message as its detail, else the queue", () => {
    expect(labelConditionDetail(cond('queue_stopped', 'Paused by someone@example.com'))).toBe('Paused by someone@example.com')
    expect(labelConditionDetail(cond('paused'))).toBe('Queue Q')
    expect(labelConditionAsk(cond('queue_stopped', 'Unplugged'))).toBe('CUPS says: Unplugged. Labels wait until the queue is started again in CUPS.')
  })
})

describe('useLabelConditions (#9037)', () => {
  beforeEach(() => resetMockState())

  it('reads the list, and again on each needs_you.changed of label_printers', async () => {
    const { result } = renderHook(() => useLabelConditions())
    await waitFor(() => expect(result.current.conditions).toEqual([]))
    seedLabelCondition({ kind: 'media_empty' })
    await waitFor(() => expect(result.current.conditions?.map((c) => c.kind)).toEqual(['media_empty']))
    clearLabelConditions()
    await waitFor(() => expect(result.current.conditions).toEqual([]))
  })

  it('reads a 404 as no conditions: the area is not served', async () => {
    server.use(http.get('/api/v1/label-printing/conditions', () => HttpResponse.json({ status: 404 }, { status: 404 })))
    const { result } = renderHook(() => useLabelConditions())
    await waitFor(() => expect(result.current.conditions).toEqual([]))
  })
})
