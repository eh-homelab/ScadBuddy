import { SpanStatusCode, trace } from '@opentelemetry/api'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { api, ApiError } from '../api/client'
import { choicesView, queuedResult } from '../mocks/choices'
import type { SlotChoice } from '../api/types'
import { installTestTracing } from '../test/tracing'
import { DEFAULT_NOZZLES } from './printChoices'
import type { PrintSelection } from './usePrintChoices'
import { printRunBody, useRunPrint } from './useRunPrint'

const OUTPUT = 'a'.repeat(32)
/** Hoisted: a fresh `[]` per render would itself count as a change of plan. */
const PLAN: SlotChoice[] = []

const selection: PrintSelection = {
  nozzles: DEFAULT_NOZZLES,
  tier: 'standard',
  processName: null,
  bedType: 'Textured PEI Plate',
  overrides: {},
  plate: 'all',
  sides: {},
}

/**
 * The run's inputs. Every array and object in them is shared, so two calls are the same
 * choices and only an override is a change.
 */
function input(overrides: Partial<PrintSelection> = {}) {
  return {
    source: { kind: 'output' as const, output: { id: OUTPUT, slug: 'name-keychain' } },
    choices: choicesView,
    printerId: 1,
    selection: { ...selection, ...overrides },
    plan: PLAN,
    planChanged: false,
    copies: null,
    projectId: null,
    options: {},
    printSequence: null,
    rackPosition: null,
    rackAlgorithm: 'least_used' as const,
    onRan: vi.fn(),
  }
}

describe('useRunPrint', () => {
  let runPrint: MockInstance<typeof api.runPrint>

  beforeEach(() => {
    runPrint = vi.spyOn(api, 'runPrint').mockResolvedValue(queuedResult)
    vi.spyOn(api, 'putModelChoices').mockResolvedValue(undefined as never)
    vi.spyOn(api, 'putPrinterBedType').mockResolvedValue(undefined as never)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('stops following the run when the dialog unmounts', async () => {
    let signal: AbortSignal | undefined
    runPrint.mockImplementationOnce((_output, _body, given) => {
      signal = given
      return new Promise(() => undefined)
    })
    const { result, unmount } = renderHook(() => useRunPrint(input()))
    void act(() => void result.current.run())
    await waitFor(() => expect(signal).toBeDefined())
    expect(signal?.aborted).toBe(false)

    unmount()

    expect(signal?.aborted).toBe(true)
  })

  it('sends the selection, leaving an unset quantity to the remembered one', async () => {
    const props = input()
    const { result } = renderHook(() => useRunPrint(props))
    await act(() => result.current.run())

    const body = runPrint.mock.calls[0]?.[1]
    expect(body).toMatchObject({ printer_id: 1, plate_id: 1, all_plates: true })
    expect(body?.choices).toMatchObject({ tier: 'standard', bed_type: 'Textured PEI Plate' })
    expect(body).not.toHaveProperty('copies')
    expect(body).not.toHaveProperty('accepted_fixes')
    expect(result.current.result).toEqual(queuedResult)
    expect(props.onRan).toHaveBeenCalledWith(queuedResult)
  })

  it('sends the accepted analyzer fixes the panel holds (#284), never in the batch body', async () => {
    const fixes = ['b'.repeat(32)]
    const { result } = renderHook(() => useRunPrint({ ...input(), acceptedFixes: fixes }))
    await act(() => result.current.run())

    expect(runPrint.mock.calls[0]?.[1]).toMatchObject({ accepted_fixes: fixes })
    expect(
      printRunBody({
        printerId: 1,
        plan: PLAN,
        printChoices: { nozzles: DEFAULT_NOZZLES, tier: 'standard', process_name: null, bed_type: 'x' },
        copies: null,
        plate: 'all',
        projectId: null,
        options: {},
        printSequence: null,
        rackPosition: null,
        rackAlgorithm: null,
      }),
    ).not.toHaveProperty('accepted_fixes')
  })

  it("remembers the file's own process as no choice, and its settings only when off (#11654)", async () => {
    const own = input({ tier: null, processName: '0.12mm High Quality @BBL H2C' })
    const { result, rerender } = renderHook(
      ({ off }: { off: boolean }) =>
        useRunPrint({ ...own, fileProcess: '0.12mm High Quality @BBL H2C', fileSettings: !off }),
      { initialProps: { off: false } },
    )
    await act(() => result.current.run())
    await waitFor(() => expect(api.putModelChoices).toHaveBeenCalledTimes(1))
    const first = vi.mocked(api.putModelChoices).mock.calls[0]![1]
    expect(first).toMatchObject({ tier: null, process_name: null })
    expect(first).not.toHaveProperty('file_settings')
    expect(runPrint.mock.calls[0]![1]).toMatchObject({ choices: { process_name: '0.12mm High Quality @BBL H2C' } })
    expect(runPrint.mock.calls[0]![1]).not.toHaveProperty('file_settings')

    rerender({ off: true })
    await act(() => result.current.run())
    await waitFor(() => expect(api.putModelChoices).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.putModelChoices).mock.calls[1]![1]).toMatchObject({ file_settings: false })
    expect(runPrint.mock.calls[1]![1]).toMatchObject({ file_settings: false })
  })

  it("remembers a LAN-only printer's plate by its registry id (#4971)", async () => {
    const { result } = renderHook(() => useRunPrint({ ...input(), printerId: null, registryPrinter: 'lan-row' }))
    await act(() => result.current.run())

    await waitFor(() => expect(api.putPrinterBedType).toHaveBeenCalledWith('lan-row', 'Textured PEI Plate'))
  })

  it("remembers every printer by its registry id, beside a linked one's Bambuddy id (#4971, #5167)", async () => {
    const lan = renderHook(() => useRunPrint({ ...input(), printerId: null, registryPrinter: 'lan-row' }))
    await act(() => lan.result.current.run())
    await waitFor(() =>
      expect(api.putModelChoices).toHaveBeenCalledWith(
        'name-keychain',
        expect.objectContaining({ printer_id: null, printer: 'lan-row' }),
      ),
    )

    vi.mocked(api.putModelChoices).mockClear()
    const linked = renderHook(() => useRunPrint({ ...input(), registryPrinter: 'linked-row' }))
    await act(() => linked.result.current.run())
    await waitFor(() =>
      expect(api.putModelChoices).toHaveBeenCalledWith(
        'name-keychain',
        expect.objectContaining({ printer_id: 1, printer: 'linked-row' }),
      ),
    )
  })

  it('a 422 refuses these choices until one of them changes', async () => {
    runPrint.mockRejectedValueOnce(new ApiError(422, 'No process for 0.2 mm.'))
    const { result, rerender } = renderHook((props) => useRunPrint(props), {
      initialProps: input(),
    })
    await act(() => result.current.run())
    expect(result.current.runError).toBe('No process for 0.2 mm.')
    expect(result.current.refused).toBe(true)

    // The same choices again are still refused.
    rerender(input())
    expect(result.current.refused).toBe(true)
    expect(result.current.runError).toBe('No process for 0.2 mm.')

    rerender(input({ tier: 'fine' }))
    await waitFor(() => expect(result.current.refused).toBe(false))
    expect(result.current.runError).toBeNull()
  })

  it('another destination after a 422 is worth another try (#3651)', async () => {
    runPrint.mockRejectedValueOnce(new ApiError(422, 'folder 9 is not a library folder a print can be filed in'))
    const { result, rerender } = renderHook((props) => useRunPrint(props), {
      initialProps: { ...input(), folderId: 9 },
    })
    await act(() => result.current.run())
    expect(result.current.refused).toBe(true)

    rerender({ ...input(), folderId: 10 })
    await waitFor(() => expect(result.current.refused).toBe(false))
  })

  it("gives a failed run's plate-named object-conflict warning, until a choice changes (#6737)", async () => {
    const conflict = {
      kind: 'object-conflict',
      plate_id: 3,
      message: 'Plate 3: the slicer found the prime tower stands on an object, or objects overlap.',
    }
    runPrint.mockRejectedValueOnce(
      new ApiError({ title: 'Slice failed', status: 502, detail: 'Object conflicts were detected', warnings: [conflict] }),
    )
    const { result, rerender } = renderHook((props) => useRunPrint(props), { initialProps: input() })
    await act(() => result.current.run())
    expect(result.current.runError).toBe('Object conflicts were detected')
    expect(result.current.runWarnings).toEqual([conflict])

    rerender(input({ tier: 'fine' }))
    await waitFor(() => expect(result.current.runWarnings).toEqual([]))
  })

  it('gives no run warnings for a refusal without them (#6737)', async () => {
    runPrint.mockRejectedValueOnce(new ApiError(502, 'Bambuddy is down.'))
    const props = input()
    const { result } = renderHook(() => useRunPrint(props))
    await act(() => result.current.run())
    expect(result.current.runWarnings).toEqual([])
  })

  it('anything but a 422 is worth retrying as it stands', async () => {
    runPrint.mockRejectedValueOnce(new ApiError(502, 'Bambuddy is down.'))
    const props = input()
    const { result } = renderHook(() => useRunPrint(props))
    await act(() => result.current.run())
    expect(result.current.runError).toBe('Bambuddy is down.')
    expect(result.current.refused).toBe(false)
  })
})

describe('useRunPrint, traced', () => {
  afterEach(() => vi.restoreAllMocks())

  it('records the run as a print span naming the output, printer and plate, with the run request inside it', async () => {
    const tracing = installTestTracing()
    try {
      let active: string | undefined
      vi.spyOn(api, 'runPrint').mockImplementation(async () => {
        active = trace.getActiveSpan()?.spanContext().spanId
        return queuedResult
      })
      vi.spyOn(api, 'putModelChoices').mockResolvedValue(undefined as never)
      vi.spyOn(api, 'putPrinterBedType').mockResolvedValue(undefined as never)
      const { result } = renderHook(() => useRunPrint(input()))
      await act(() => result.current.run())

      const [span] = tracing.exporter.getFinishedSpans()
      expect(span?.name).toBe('print')
      expect(span?.attributes).toEqual({
        'scadbuddy.print_source': 'output',
        'scadbuddy.output_id': OUTPUT,
        'scadbuddy.printer_id': 1,
        'scadbuddy.plate_id': 1,
        'scadbuddy.all_plates': true,
      })
      expect(active).toBe(span?.spanContext().spanId)
    } finally {
      tracing.uninstall()
    }
  })

  it("says a library file was printed, but not its id, which is Bambuddy's (spec §6, #1231)", async () => {
    const tracing = installTestTracing()
    try {
      vi.spyOn(api, 'runLibraryPrint').mockResolvedValue(queuedResult)
      vi.spyOn(api, 'putPrinterBedType').mockResolvedValue(undefined as never)
      const props = { ...input(), source: { kind: 'library' as const, file: { id: 42, filename: 'cube.3mf' } } }
      const { result } = renderHook(() => useRunPrint(props))
      await act(() => result.current.run())

      const [span] = tracing.exporter.getFinishedSpans()
      expect(span?.name).toBe('print')
      expect(span?.attributes).toEqual({
        'scadbuddy.print_source': 'library',
        'scadbuddy.printer_id': 1,
        'scadbuddy.plate_id': 1,
        'scadbuddy.all_plates': true,
      })
    } finally {
      tracing.uninstall()
    }
  })

  it('marks a run left by closing the dialog as abandoned, not an error', async () => {
    const tracing = installTestTracing()
    try {
      vi.spyOn(api, 'runPrint').mockImplementation(
        (_output, _body, signal) =>
          new Promise((_, reject) =>
            signal?.addEventListener('abort', () => reject(new DOMException('closed', 'AbortError'))),
          ),
      )
      vi.spyOn(api, 'putModelChoices').mockResolvedValue(undefined as never)
      vi.spyOn(api, 'putPrinterBedType').mockResolvedValue(undefined as never)
      const { result, unmount } = renderHook(() => useRunPrint(input()))
      void act(() => void result.current.run())
      await waitFor(() => expect(api.runPrint).toHaveBeenCalled())
      unmount()
      await waitFor(() => expect(tracing.exporter.getFinishedSpans()).toHaveLength(1))
      const [span] = tracing.exporter.getFinishedSpans()
      expect(span?.status.code).not.toBe(SpanStatusCode.ERROR)
      expect(span?.attributes['scadbuddy.outcome']).toBe('abandoned')
    } finally {
      tracing.uninstall()
    }
  })

  it('marks a refused run as an error with its problem type', async () => {
    const tracing = installTestTracing()
    try {
      vi.spyOn(api, 'runPrint').mockRejectedValue(
        new ApiError({ type: 'https://scadbuddy.dev/problems/unresolvable', title: 'No', status: 422, detail: 'secret' }),
      )
      const { result } = renderHook(() => useRunPrint(input()))
      await act(() => result.current.run())
      const [span] = tracing.exporter.getFinishedSpans()
      expect(span?.status.code).toBe(SpanStatusCode.ERROR)
      expect(span?.attributes['scadbuddy.failure_class']).toBe('https://scadbuddy.dev/problems/unresolvable')
    } finally {
      tracing.uninstall()
    }
  })
})

describe('printRunBody', () => {
  it("carries the supports and filament profiles Print sends, so a batch step keeps them (#2672)", () => {
    const body = printRunBody({
      printerId: 1,
      plan: PLAN,
      printChoices: { nozzles: [...DEFAULT_NOZZLES], tier: 'standard' } as unknown as Parameters<typeof printRunBody>[0]['printChoices'],
      copies: null,
      plate: [1],
      projectId: undefined,
      options: {} as Parameters<typeof printRunBody>[0]['options'],
      printSequence: null,
      supports: { enabled: true } as unknown as Parameters<typeof printRunBody>[0]['supports'],
      filamentProfiles: ['p1'],
      rackPosition: null,
      rackAlgorithm: null,
    })
    expect(body).toMatchObject({ supports: { enabled: true }, filament_profiles: ['p1'] })
  })
})
