import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { api, ApiError } from '../api/client'
import type { PrintCheck, PrintRunRequest } from '../api/types'
import * as fixtures from '../mocks/fixtures'
import type { PrintSource } from './printSource'
import { ANALYSIS_DEBOUNCE_MS } from './useAnalysis'
import { MESH_REPAIR_POLL_MS, usePrintCheck } from './usePrintCheck'

const OUTPUT = fixtures.outputs[0]!
const SOURCE: PrintSource = { kind: 'output', output: OUTPUT }
const OTHER: PrintSource = { kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }

type Size = PrintRunRequest['choices']['nozzles'][number]['size']

function request(size: Size): PrintRunRequest {
  return {
    printer_id: 1,
    filament_plan: { slots: [], force_colour_match: false },
    choices: { nozzles: [{ size, flow: 'standard' }], tier: 'standard', bed_type: 'Textured PEI Plate' },
    plate_id: 1,
    all_plates: false,
  } as unknown as PrintRunRequest
}

function verdict(error: string): PrintCheck {
  return { errors: [error], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false }
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('usePrintCheck and another source (#10312)', () => {
  type Props = { from: PrintSource; wanted: PrintRunRequest | null }

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('never checks a new source with the request that settled for the source before it', async () => {
    const output = vi.spyOn(api, 'checkPrint').mockResolvedValue(verdict('first'))
    const library = vi.spyOn(api, 'checkLibraryPrint').mockResolvedValue(verdict('second'))
    const { result, rerender } = renderHook(({ from, wanted }: Props) => usePrintCheck(from, wanted), {
      initialProps: { from: SOURCE, wanted: request('0.4') } as Props,
    })
    await settle()
    expect(output).toHaveBeenCalledTimes(1)

    // The next dialog: another file, whose choices are not read yet.
    rerender({ from: OTHER, wanted: null })
    await settle()
    await settle(ANALYSIS_DEBOUNCE_MS * 2)
    expect(library).not.toHaveBeenCalled()
    expect(result.current.verdict).toBeNull()

    rerender({ from: OTHER, wanted: request('0.2') })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(library.mock.calls.map((call) => call[1])).toEqual([request('0.2')])
    expect(result.current.verdict).toEqual(verdict('second'))
    expect(result.current.current).toBe(true)
    expect(output).toHaveBeenCalledTimes(1)
  })

  it('never checks a new source with the request before it, when both change in one render', async () => {
    vi.spyOn(api, 'checkPrint').mockResolvedValue(verdict('first'))
    const library = vi.spyOn(api, 'checkLibraryPrint').mockResolvedValue(verdict('second'))
    const { rerender } = renderHook(({ from, wanted }: Props) => usePrintCheck(from, wanted), {
      initialProps: { from: SOURCE, wanted: request('0.4') } as Props,
    })
    await settle()
    rerender({ from: OTHER, wanted: request('0.2') })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(library.mock.calls.map((call) => call[1])).toEqual([request('0.2')])
  })
})

describe('usePrintCheck', () => {
  let check: MockInstance<typeof api.checkPrint>

  beforeEach(() => {
    vi.useFakeTimers()
    check = vi.spyOn(api, 'checkPrint')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reads the verdict for the request, and says it is current', async () => {
    check.mockResolvedValue(verdict('refused'))
    const { result } = renderHook(() => usePrintCheck(SOURCE, request('0.4')))
    await settle()
    expect(check).toHaveBeenCalledWith(OUTPUT.id, request('0.4'), false)
    expect(result.current.verdict).toEqual(verdict('refused'))
    expect(result.current.current).toBe(true)
    expect(result.current.error).toBeUndefined()
  })

  it('reads the check again while the mesh repair is pending, then stops (#10166)', async () => {
    const pending: PrintCheck = { ...verdict('none'), errors: [], mesh_repair_pending: true, prime_tower_pending: false }
    const report = { changed: true, skipped: null, summary: '1 loose piece removed', objects: [] }
    const ready: PrintCheck = { ...verdict('none'), errors: [], mesh_repair: report, mesh_repair_pending: false, prime_tower_pending: false }
    check.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending).mockResolvedValue(ready)
    const { result } = renderHook(() => usePrintCheck(SOURCE, request('0.4')))
    await settle()
    expect(result.current.meshRepairPending).toBe(true)
    expect(result.current.meshRepair).toBeNull()
    expect(check).toHaveBeenCalledTimes(1)

    await settle(MESH_REPAIR_POLL_MS)
    expect(check).toHaveBeenCalledTimes(2)
    expect(result.current.meshRepairPending).toBe(true)

    await settle(MESH_REPAIR_POLL_MS)
    expect(check).toHaveBeenCalledTimes(3)
    expect(result.current.meshRepairPending).toBe(false)
    expect(result.current.meshRepair).toEqual(report)

    await settle(MESH_REPAIR_POLL_MS * 3)
    expect(check).toHaveBeenCalledTimes(3)
  })

  it('reads the check again while the prime tower is still judged, then stops (#10194)', async () => {
    const pending: PrintCheck = { ...verdict('none'), errors: [], prime_tower_pending: true }
    const tower = { conflicts: [], fix: null }
    const ready: PrintCheck = { ...verdict('none'), errors: [], prime_tower: tower }
    check.mockResolvedValueOnce(pending).mockResolvedValue(ready)
    const { result } = renderHook(() => usePrintCheck(SOURCE, request('0.4')))
    await settle()
    expect(result.current.primeTowerPending).toBe(true)
    expect(result.current.verdict?.prime_tower ?? null).toBeNull()
    expect(check).toHaveBeenCalledTimes(1)

    await settle(MESH_REPAIR_POLL_MS)
    expect(check).toHaveBeenCalledTimes(2)
    expect(result.current.primeTowerPending).toBe(false)
    expect(result.current.verdict?.prime_tower).toEqual(tower)

    await settle(MESH_REPAIR_POLL_MS * 3)
    expect(check).toHaveBeenCalledTimes(2)
  })

  it("gives how long the pending repair's run has run, and nothing once it ended (#10194)", async () => {
    const pending: PrintCheck = {
      ...verdict('none'),
      errors: [],
      mesh_repair_pending: true,
      mesh_repair_started_at: '2026-12-10T10:00:00Z',
      mesh_repair_running_s: 95.4,
    }
    check.mockResolvedValueOnce(pending).mockResolvedValue({ ...verdict('none'), errors: [] })
    const { result } = renderHook(() => usePrintCheck(SOURCE, request('0.4')))
    await settle()
    expect(result.current.meshRepairRunningSeconds).toBe(95.4)
    await settle(MESH_REPAIR_POLL_MS)
    expect(result.current.meshRepairRunningSeconds).toBeNull()
  })

  it('reads nothing until the dialog has a request', async () => {
    const { result } = renderHook(() => usePrintCheck(SOURCE, null))
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check).not.toHaveBeenCalled()
    expect(result.current.verdict).toBeNull()
    expect(result.current.current).toBe(false)
  })

  it('keeps the last verdict while the choices settle, but not as current', async () => {
    check.mockResolvedValueOnce(verdict('first'))
    const { result, rerender } = renderHook(({ size }) => usePrintCheck(SOURCE, request(size)), {
      initialProps: { size: '0.4' as Size },
    })
    await settle()
    expect(result.current.verdict).toEqual(verdict('first'))

    let answer!: (value: PrintCheck) => void
    check.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    rerender({ size: '0.2' })
    // The old verdict stays on screen, but no longer gates Print.
    expect(result.current.verdict).toEqual(verdict('first'))
    expect(result.current.current).toBe(false)

    await settle(ANALYSIS_DEBOUNCE_MS - 1)
    expect(check).toHaveBeenCalledTimes(1)
    await settle(1)
    expect(check).toHaveBeenCalledTimes(2)
    expect(result.current.current).toBe(false)

    answer(verdict('second'))
    await settle()
    expect(result.current.verdict).toEqual(verdict('second'))
    expect(result.current.current).toBe(true)
  })

  it('drops a verdict read for another source', async () => {
    check.mockResolvedValue(verdict('output'))
    const library = vi.spyOn(api, 'checkLibraryPrint').mockReturnValue(new Promise(() => {}))
    const { result, rerender } = renderHook(({ source }) => usePrintCheck(source, request('0.4')), {
      initialProps: { source: SOURCE as PrintSource },
    })
    await settle()
    expect(result.current.verdict).toEqual(verdict('output'))

    rerender({ source: OTHER })
    expect(result.current.verdict).toBeNull()
    expect(result.current.current).toBe(false)
    // #10312: a request settles for its own source before it is sent.
    await settle()
    expect(library).not.toHaveBeenCalled()
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(library).toHaveBeenCalledWith(89, request('0.4'), false)
  })

  it('reports a failed read as an error, with no verdict, and reads again on reload', async () => {
    check.mockResolvedValueOnce(verdict('first'))
    const { result, rerender } = renderHook(({ size }) => usePrintCheck(SOURCE, request(size)), {
      initialProps: { size: '0.4' as Size },
    })
    await settle()

    check.mockRejectedValueOnce(new ApiError(502, 'Bambuddy did not answer'))
    rerender({ size: '0.2' })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(result.current.error).toBeInstanceOf(ApiError)
    expect(result.current.verdict).toBeNull()
    expect(result.current.current).toBe(false)

    check.mockResolvedValueOnce(verdict('again'))
    act(() => result.current.reload())
    await settle()
    expect(check).toHaveBeenCalledTimes(3)
    expect(result.current.error).toBeUndefined()
    expect(result.current.verdict).toEqual(verdict('again'))
    expect(result.current.current).toBe(true)
  })

  it("drops the process's values once the choices change, until the new check answers (#5627)", async () => {
    const parts = (top: number): PrintCheck => ({
      errors: [],
      warnings: [],
      filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false,
      rack: null,
      process_part_settings: { top_shell_layers: top },
    })
    check.mockResolvedValueOnce(parts(5)).mockResolvedValueOnce(parts(5)).mockResolvedValueOnce(parts(7))
    const { result, rerender } = renderHook(
      ({ size, top }: { size: Size; top?: number }) =>
        usePrintCheck(
          SOURCE,
          { ...request(size), ...(top === undefined ? {} : { part_settings: { '1': { top_shell_layers: top } } }) },
          true,
        ),
      { initialProps: { size: '0.4' } as { size: Size; top?: number } },
    )
    await settle()
    expect(result.current.processValuesRead).toBe(true)
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })

    // A setting typed in changes only the request's part_settings: the values still hold.
    rerender({ size: '0.4', top: 9 })
    expect(result.current.processValuesRead).toBe(true)
    await settle(ANALYSIS_DEBOUNCE_MS)

    // Another nozzle is another process: nothing is shown until its check answers.
    rerender({ size: '0.2', top: 9 })
    expect(result.current.processValuesRead).toBe(false)
    expect(result.current.processPartSettings).toBeNull()
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(result.current.processValuesRead).toBe(true)
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 7 })
  })

  it("asks for the process's values only until they are read for this process (#5686)", async () => {
    const parts: PrintCheck = { errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: { top_shell_layers: 5 } }
    check.mockResolvedValue(parts)
    const { result, rerender } = renderHook(
      ({ size, top }: { size: Size; top?: number }) =>
        usePrintCheck(
          SOURCE,
          { ...request(size), ...(top === undefined ? {} : { part_settings: { '1': { top_shell_layers: top } } }) },
          true,
        ),
      { initialProps: { size: '0.4' } as { size: Size; top?: number } },
    )
    await settle()
    expect(check).toHaveBeenCalledTimes(1)
    expect(check.mock.calls[0]![2]).toBe(true)

    // A settled edit of the settings alone checks again, but does not read the preset again.
    rerender({ size: '0.4', top: 9 })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check).toHaveBeenCalledTimes(2)
    expect(check.mock.calls[1]![2]).toBe(false)
    expect(result.current.processValuesRead).toBe(true)
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })

    // Another process asks again.
    rerender({ size: '0.2', top: 9 })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check).toHaveBeenCalledTimes(3)
    expect(check.mock.calls[2]![2]).toBe(true)
  })

  it('keeps the filament values across a slicer-setting edit and reads no preset again (#9992)', async () => {
    const baselines: PrintCheck = {
      errors: [],
      warnings: [],
      rack: null,
      filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false,
      process_part_settings: { top_shell_layers: 5 },
      filament_process_values: [{ slot: 1, ref: 'sb-41', name: 'PLA Speedy @H2C', per_part: {}, print_wide: { skirt_loops: '3' } }],
      filament_print_wide: { skirt_loops: '3' },
    }
    check.mockResolvedValue(baselines)
    const { result, rerender } = renderHook(
      ({ overrides, off }: { overrides?: Record<string, string>; off?: boolean }) =>
        usePrintCheck(
          SOURCE,
          {
            ...request('0.4'),
            ...(overrides === undefined ? {} : { process_overrides: overrides }),
            ...(off ? { filament_process_values: false } : {}),
          },
          true,
        ),
      { initialProps: {} as { overrides?: Record<string, string>; off?: boolean } },
    )
    await settle()
    expect(result.current.filamentPrintWide).toEqual({ skirt_loops: '3' })

    // A slicer setting typed in: the values hold at once, and the next check reads no preset.
    rerender({ overrides: { wall_loops: '4' } })
    expect(result.current.filamentPrintWide).toEqual({ skirt_loops: '3' })
    expect(result.current.filamentProcessValues).toHaveLength(1)
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check).toHaveBeenCalledTimes(2)
    expect(check.mock.calls[1]![2]).toBe(false)
    expect(result.current.filamentPrintWide).toEqual({ skirt_loops: '3' })

    // The switch decides them: switched off, they are dropped until the next check answers.
    check.mockResolvedValue({ ...baselines, filament_process_values: null, filament_print_wide: null })
    rerender({ overrides: { wall_loops: '4' }, off: true })
    expect(result.current.filamentPrintWide).toBeNull()
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check.mock.calls[2]![2]).toBe(true)
  })

  it('keeps the values when a slicer setting it read them with is taken away (#10069)', async () => {
    // The check's baselines are what the slice takes without the request's own slicer
    // settings, so values read with one serve the request without it.
    check.mockResolvedValue({
      errors: [],
      warnings: [],
      rack: null,
      filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false,
      process_part_settings: { top_shell_layers: 5 },
    })
    const { result, rerender } = renderHook(
      ({ overrides }: { overrides?: Record<string, string> }) =>
        usePrintCheck(
          SOURCE,
          { ...request('0.4'), ...(overrides === undefined ? {} : { process_overrides: overrides }) },
          true,
        ),
      { initialProps: { overrides: { wall_loops: '3' } } as { overrides?: Record<string, string> } },
    )
    await settle()
    expect(result.current.processValuesRead).toBe(true)

    rerender({ overrides: { skirt_loops: '2' } })
    expect(result.current.processValuesRead).toBe(true)
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check.mock.calls.at(-1)![2]).toBe(false)
    expect(result.current.processValuesRead).toBe(true)
  })

  it("asks again after a check that could not read the process's values (#5686)", async () => {
    check
      .mockResolvedValueOnce({ errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: null })
      .mockResolvedValueOnce({ errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: { top_shell_layers: 5 } })
    const { result, rerender } = renderHook(
      ({ top }: { top?: number }) =>
        usePrintCheck(
          SOURCE,
          { ...request('0.4'), ...(top === undefined ? {} : { part_settings: { '1': { top_shell_layers: top } } }) },
          true,
        ),
      { initialProps: {} as { top?: number } },
    )
    await settle()
    expect(check.mock.calls[0]![2]).toBe(true)
    expect(result.current.processPartSettings).toBeNull()

    // The same process, but its values are not known yet: the next check asks again.
    rerender({ top: 9 })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check).toHaveBeenCalledTimes(2)
    expect(check.mock.calls[1]![2]).toBe(true)
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })
  })

  it("reads the process's values again when the dialog opens again (#5698)", async () => {
    check.mockResolvedValue({ errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: { top_shell_layers: 5 } })
    const { rerender } = renderHook(({ asks }: { asks: boolean }) => usePrintCheck(SOURCE, request('0.4'), asks), {
      initialProps: { asks: true },
    })
    await settle()
    expect(check.mock.calls[0]![2]).toBe(true)

    // Closed: the dialog stops asking. Opened again with the same choices: it asks again,
    // so a preset edited in Bambuddy meanwhile is read.
    rerender({ asks: false })
    await settle(ANALYSIS_DEBOUNCE_MS)
    rerender({ asks: true })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(check.mock.calls.at(-1)![2]).toBe(true)
  })

  it('keeps the values when a late answer for a source left behind lands (#5686)', async () => {
    check.mockResolvedValue({ errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: { top_shell_layers: 5 } })
    let answer!: (value: PrintCheck) => void
    vi.spyOn(api, 'checkLibraryPrint').mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result, rerender } = renderHook(({ source }) => usePrintCheck(source, request('0.4'), true), {
      initialProps: { source: SOURCE as PrintSource },
    })
    await settle()
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })

    rerender({ source: OTHER })
    await settle()
    rerender({ source: SOURCE })
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })

    answer({ errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: { top_shell_layers: 9 } })
    await settle()
    expect(result.current.processValuesRead).toBe(true)
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })
  })

  it("keeps the process's values when a re-check fails, but never another process's (#5686)", async () => {
    const parts: PrintCheck = { errors: [], warnings: [], rack: null, filament_values_unknown: false, mesh_repair_pending: false, prime_tower_pending: false, process_part_settings: { top_shell_layers: 5 } }
    check.mockResolvedValueOnce(parts)
    const { result, rerender } = renderHook(
      ({ size, top }: { size: Size; top?: number }) =>
        usePrintCheck(
          SOURCE,
          { ...request(size), ...(top === undefined ? {} : { part_settings: { '1': { top_shell_layers: top } } }) },
          true,
        ),
      { initialProps: { size: '0.4' } as { size: Size; top?: number } },
    )
    await settle()
    expect(result.current.processValuesRead).toBe(true)

    // The check after an edit fails: the controls stay enabled on the values already read.
    check.mockRejectedValueOnce(new ApiError(502, 'Bambuddy did not answer'))
    rerender({ size: '0.4', top: 9 })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(result.current.error).toBeInstanceOf(ApiError)
    expect(result.current.verdict).toBeNull()
    expect(result.current.processValuesRead).toBe(true)
    expect(result.current.processPartSettings).toEqual({ top_shell_layers: 5 })

    // Another process whose check fails has no values: the old process's are not used.
    check.mockRejectedValueOnce(new ApiError(502, 'Bambuddy did not answer'))
    rerender({ size: '0.2', top: 9 })
    await settle(ANALYSIS_DEBOUNCE_MS)
    expect(result.current.error).toBeInstanceOf(ApiError)
    expect(result.current.processValuesRead).toBe(false)
    expect(result.current.processPartSettings).toBeNull()
  })
})
