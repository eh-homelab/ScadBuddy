import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { api } from '../api/client'
import type { AnalysisReport, AnalysisRequest } from '../api/types'
import { analysisReport } from '../mocks/analyzers'
import * as fixtures from '../mocks/fixtures'
import { fakeRealtime } from './realtime.fake'
import {
  ANALYSIS_DEBOUNCE_MS,
  ANALYSIS_POLL_MAX_MS,
  ANALYSIS_REPAIR_POLL_MS,
  analysisPollMs,
  useAnalysis,
} from './useAnalysis'

const OUTPUT = fixtures.outputs[0]!
const TARGET = { output_id: OUTPUT.id }

type Size = NonNullable<AnalysisRequest['choices']>['nozzles'][number]['size']

function request(size: Size): AnalysisRequest {
  return {
    printer_id: 1,
    plate_id: 1,
    all_plates: false,
    choices: {
      nozzles: [{ size, flow: 'standard' }],
      tier: 'standard',
      bed_type: 'Textured PEI Plate',
    },
  }
}

function report(headline: string): AnalysisReport {
  const built = analysisReport(OUTPUT, request('0.4'))
  return { ...built, summary: { ...built.summary, headline } }
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('useAnalysis', () => {
  let run: MockInstance<typeof api.runAnalyzers>
  let realtime: ReturnType<typeof fakeRealtime>

  beforeEach(() => {
    vi.useFakeTimers()
    run = vi.spyOn(api, 'runAnalyzers')
    realtime = fakeRealtime({ confirm: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('judges the output against the request, in advanced detail', async () => {
    run.mockResolvedValue(report('1 suggestion'))
    const { result } = renderHook(() => useAnalysis(TARGET, request('0.4')))
    await settle()
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith({
      target: { output_id: OUTPUT.id },
      request: request('0.4'),
      detail: 'advanced',
    })
    expect(result.current.report?.summary.headline).toBe('1 suggestion')
    expect(result.current.checking).toBe(false)
  })

  it('judges a library file by its id, as any print is (#1753)', async () => {
    run.mockResolvedValue(report('1 suggestion'))
    const target = { library_file_id: 89 }
    renderHook(() => useAnalysis(target, request('0.4')))
    await settle()
    expect(run).toHaveBeenCalledWith({
      target: { library_file_id: 89 },
      request: request('0.4'),
      detail: 'advanced',
    })
  })

  it('never judges a new target with the request that settled for the target before it (#10312)', async () => {
    run.mockResolvedValue(report('first'))
    type Props = { target: { output_id: string } | { library_file_id: number }; wanted: AnalysisRequest | null }
    const other = { library_file_id: 89 }
    const { result, rerender } = renderHook(({ target, wanted }: Props) => useAnalysis(target, wanted), {
      initialProps: { target: TARGET, wanted: request('0.4') } as Props,
    })
    await settle()
    expect(run).toHaveBeenCalledTimes(1)

    // The next dialog: another file, whose choices are not read yet.
    rerender({ target: other, wanted: null })
    await settle()
    await settle(ANALYSIS_DEBOUNCE_MS * 2)
    expect(run).toHaveBeenCalledTimes(1)
    expect(result.current.report).toBeNull()

    run.mockResolvedValue(report('second'))
    rerender({ target: other, wanted: request('0.2') })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(run.mock.calls.slice(1).map(([body]) => body)).toEqual([
      { target: other, request: request('0.2'), detail: 'advanced' },
    ])
    expect(result.current.report?.summary.headline).toBe('second')
  })

  it('never judges a new target with the request before it, when both change in one render (#10312)', async () => {
    run.mockResolvedValue(report('first'))
    type Props = { target: { output_id: string } | { library_file_id: number }; wanted: AnalysisRequest }
    const other = { library_file_id: 89 }
    const { rerender } = renderHook(({ target, wanted }: Props) => useAnalysis(target, wanted), {
      initialProps: { target: TARGET, wanted: request('0.4') } as Props,
    })
    await settle()
    rerender({ target: other, wanted: request('0.2') })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(run.mock.calls.slice(1).map(([body]) => body)).toEqual([
      { target: other, request: request('0.2'), detail: 'advanced' },
    ])
  })

  it('runs nothing until the dialog has a request', async () => {
    const { result } = renderHook(() => useAnalysis(TARGET, null))
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(run).not.toHaveBeenCalled()
    expect(result.current.report).toBeNull()
    expect(realtime.following()).toEqual([])
  })

  it('waits for the choices to settle, and keeps the last report while it re-runs', async () => {
    run.mockResolvedValue(report('first'))
    const { result, rerender } = renderHook(({ size }) => useAnalysis(TARGET, request(size)), {
      initialProps: { size: '0.4' as Size },
    })
    await settle()
    run.mockResolvedValue(report('second'))

    rerender({ size: '0.6' })
    rerender({ size: '0.8' })
    await settle(ANALYSIS_DEBOUNCE_MS / 2)
    expect(run).toHaveBeenCalledTimes(1)
    expect(result.current.checking).toBe(true)
    expect(result.current.report?.summary.headline).toBe('first')

    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1]![0].request).toEqual(request('0.8'))
    expect(result.current.report?.summary.headline).toBe('second')
    expect(result.current.checking).toBe(false)
  })

  it('reads again when a decision is recorded anywhere', async () => {
    run.mockResolvedValue(report('before'))
    const { result } = renderHook(() => useAnalysis(TARGET, request('0.4')))
    await settle()
    expect(realtime.following()).toEqual(['analyzers'])

    run.mockResolvedValue(report('after'))
    await realtime.signal('analyzers', 'analyzer.decision')
    await settle()
    expect(run).toHaveBeenCalledTimes(2)
    expect(result.current.report?.summary.headline).toBe('after')
  })

  it('reports a run that failed rather than an old report', async () => {
    run.mockResolvedValue(report('ok'))
    const { result } = renderHook(() => useAnalysis(TARGET, request('0.4')))
    await settle()
    run.mockRejectedValue(new Error('down'))
    act(() => result.current.reload())
    await settle()
    expect(result.current.error?.message).toBe('down')
    expect(result.current.report).toBeNull()
  })

  it('reads a pending report again, each time after a longer wait, up to a longest (#10194)', async () => {
    run.mockImplementation(() => Promise.resolve({ ...report('still measured'), geometry_pending: true }))
    renderHook(() => useAnalysis(TARGET, request('0.4')))
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(run).toHaveBeenCalledTimes(1)

    // Just before each wait ends nothing is read; at its end one more read goes out.
    for (let reads = 0; reads < 4; reads += 1) {
      await settle(analysisPollMs(reads) - 1)
      expect(run).toHaveBeenCalledTimes(reads + 1)
      await settle(1)
      expect(run).toHaveBeenCalledTimes(reads + 2)
    }
    expect(analysisPollMs(0)).toBe(ANALYSIS_REPAIR_POLL_MS)
    expect(analysisPollMs(1)).toBeGreaterThan(analysisPollMs(0))
    expect(analysisPollMs(50)).toBe(ANALYSIS_POLL_MAX_MS)
  })
})
