import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '../api/client'
import type { FilamentWarning, PreviewStarted, PrintRunRequest, SlicePreview } from '../api/types'
import type { PrintSource } from './printSource'
import { fakeRealtime } from './realtime.fake'
import { RESLICE_DEBOUNCE_MS, RESLICE_POLL_MS, usePreviewSlice } from './usePreviewSlice'

/** The native slicer's progress and its `?slicer` reads (plan 2026-10-16 Task 14). */

const source = { kind: 'output', output: { id: 'out-1', slug: 'demo' } } as PrintSource
const request = { printer_id: 1, copies: 1, filament_plan: { slots: [] }, choices: { nozzles: [] } } as unknown as PrintRunRequest

function running(progress: number | null, slicer: SlicePreview['slicer']): SlicePreview {
  return { job_id: 5, status: 'running', slots: [], progress, slicer, warnings: [] } as SlicePreview
}

function completed(slicer: SlicePreview['slicer']): SlicePreview {
  return { job_id: 5, status: 'completed', slots: [], print_time_seconds: 60, slicer, warnings: [] } as SlicePreview
}

function started(slicer: PreviewStarted['slicer']): PreviewStarted {
  return { job_id: 5, plate_id: 1, nozzle_plan: null, slicer }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('usePreviewSlice and another source (#10312)', () => {
  const other = { kind: 'library', file: { id: 89, filename: 'two-colour.3mf' } } as PrintSource
  const first = { ...request, repair_mesh: true, filament_plan: { slots: [{ slot_id: 1, spool_id: -1 }] } } as unknown as PrintRunRequest
  const second = {
    ...request,
    filament_plan: { slots: [{ slot_id: 1, spool_id: -35 }, { slot_id: 2, spool_id: -33 }] },
  } as unknown as PrintRunRequest
  type Props = { from: PrintSource; wanted: PrintRunRequest | null }

  beforeEach(() => {
    vi.useFakeTimers()
    fakeRealtime({ confirm: false })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('never slices a new source with the request that settled for the source before it', async () => {
    const output = vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    const library = vi.spyOn(api, 'previewLibrarySlice').mockResolvedValue(started('native'))
    vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('native'))
    vi.spyOn(api, 'getLibraryPreviewSlice').mockResolvedValue(completed('native'))
    const { result, rerender } = renderHook(({ from, wanted }: Props) => usePreviewSlice(from, wanted), {
      initialProps: { from: source, wanted: first } as Props,
    })
    await advance(RESLICE_DEBOUNCE_MS)
    expect(output).toHaveBeenCalledTimes(1)
    expect(result.current.result).not.toBeNull()

    // The next dialog: another file, whose choices are not read yet.
    rerender({ from: other, wanted: null })
    await advance(0)
    expect(library).not.toHaveBeenCalled()
    expect(result.current.result).toBeNull()
    expect(result.current.slicing).toBe(false)
    await advance(RESLICE_DEBOUNCE_MS * 2)
    expect(library).not.toHaveBeenCalled()

    // Its own choices: sliced once they settle, and only those.
    rerender({ from: other, wanted: second })
    await advance(RESLICE_DEBOUNCE_MS - 1)
    expect(library).not.toHaveBeenCalled()
    await advance(1)
    expect(library).toHaveBeenCalledTimes(1)
    expect(library.mock.calls[0]![0]).toBe(89)
    expect(library.mock.calls[0]![1]).toEqual(second)
    expect(output).toHaveBeenCalledTimes(1)
  })

  it('never slices a new source with the request before it, when both change in one render', async () => {
    const library = vi.spyOn(api, 'previewLibrarySlice').mockResolvedValue(started('native'))
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('native'))
    vi.spyOn(api, 'getLibraryPreviewSlice').mockResolvedValue(completed('native'))
    const { rerender } = renderHook(({ from, wanted }: Props) => usePreviewSlice(from, wanted), {
      initialProps: { from: source, wanted: first } as Props,
    })
    await advance(RESLICE_DEBOUNCE_MS)
    rerender({ from: other, wanted: second })
    await advance(RESLICE_DEBOUNCE_MS)
    expect(library.mock.calls.map((call) => call[1])).toEqual([second])
  })
})

describe('usePreviewSlice on the native slicer', () => {
  let realtime: ReturnType<typeof fakeRealtime>
  beforeEach(() => {
    vi.useFakeTimers()
    realtime = fakeRealtime({ confirm: false })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(['native', 'bambuddy'] as const)(
    'says the slice starts until the request that starts it answers, on the %s slicer (#10287)',
    async (slicer) => {
      let answer: (value: PreviewStarted) => void = () => undefined
      vi.spyOn(api, 'previewSlice').mockReturnValue(
        new Promise<PreviewStarted>((resolve) => {
          answer = resolve
        }),
      )
      // A read of the running slice that says its slicer prepares: not the start.
      vi.spyOn(api, 'getPreviewSlice').mockResolvedValue({ ...running(null, slicer), preparing: true })
      const { result, unmount } = renderHook(() => usePreviewSlice(source, request))

      await advance(RESLICE_DEBOUNCE_MS)
      expect(result.current.slicing).toBe(true)
      expect(result.current.starting).toBe(true)

      await act(async () => {
        answer(started(slicer))
        await Promise.resolve()
      })
      await advance(0)
      expect(result.current.slicing).toBe(true)
      expect(result.current.starting).toBe(false)
      unmount()
    },
  )

  it.each(['answers', 'fails'] as const)(
    'keeps saying the slice starts when an older start %s after new choices started another (#10298)',
    async (outcome) => {
      const starts: { resolve: (value: PreviewStarted) => void; reject: (cause: unknown) => void }[] = []
      vi.spyOn(api, 'previewSlice').mockImplementation(
        () =>
          new Promise<PreviewStarted>((resolve, reject) => {
            starts.push({ resolve, reject })
          }),
      )
      vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(running(null, 'native'))
      const { result, rerender } = renderHook(({ wanted }) => usePreviewSlice(source, wanted), {
        initialProps: { wanted: request },
      })
      await advance(RESLICE_DEBOUNCE_MS)
      expect(starts).toHaveLength(1)

      rerender({ wanted: { ...request, copies: 2 } as PrintRunRequest })
      await advance(RESLICE_DEBOUNCE_MS)
      expect(starts).toHaveLength(2)
      expect(result.current.starting).toBe(true)

      await act(async () => {
        if (outcome === 'answers') starts[0]?.resolve(started('native'))
        else starts[0]?.reject(new Error('down'))
        await Promise.resolve()
      })
      await advance(0)
      expect(result.current.slicing).toBe(true)
      expect(result.current.starting).toBe(true)
      expect(result.current.error).toBeNull()

      await act(async () => {
        starts[1]?.resolve(started('native'))
        await Promise.resolve()
      })
      await advance(0)
      expect(result.current.slicing).toBe(true)
      expect(result.current.starting).toBe(false)
    },
  )

  it('stops saying the slice starts when the start fails (#10287)', async () => {
    vi.spyOn(api, 'previewSlice').mockRejectedValue(new Error('down'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.slicing).toBe(false)
    expect(result.current.starting).toBe(false)
  })

  it('follows the progress of each read while the slice runs, one read per event (#265)', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    const read = vi
      .spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce(running(20, 'native'))
      .mockResolvedValueOnce(running(60, 'native'))
      .mockResolvedValueOnce(completed('native'))
    const { result } = renderHook(() => usePreviewSlice(source, request))

    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.progress).toBe(20)
    expect(realtime.following()).toEqual(['preview-slice:native:5'])
    // The socket is up: no event, no read, however long the slice takes.
    await advance(RESLICE_POLL_MS * 5)
    expect(read).toHaveBeenCalledTimes(1)

    await realtime.signal('preview-slice:native:5', 'preview_slice.progress')
    expect(result.current.progress).toBe(60)
    await realtime.signal('preview-slice:native:5', 'preview_slice.settled')
    expect(result.current.slicing).toBe(false)
    expect(result.current.progress).toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
    expect(realtime.following()).toEqual([])
  })

  it('reads on a timer only while the realtime socket is unavailable (#265)', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('bambuddy'))
    const read = vi
      .spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce(running(null, 'bambuddy'))
      .mockResolvedValueOnce(running(null, 'bambuddy'))
      .mockResolvedValueOnce(completed('bambuddy'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    await advance(RESLICE_POLL_MS * 3)
    expect(read).toHaveBeenCalledTimes(1)

    realtime.setStatus('unavailable')
    await advance(RESLICE_POLL_MS)
    expect(read).toHaveBeenCalledTimes(2)
    await advance(RESLICE_POLL_MS)
    expect(read).toHaveBeenCalledTimes(3)
    expect(result.current.slicing).toBe(false)
    expect(result.current.result?.status).toBe('completed')
    await advance(RESLICE_POLL_MS * 3)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('reads on its timer while the backend says it does not follow the slice, and still sees the end (#265 review)', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    const read = vi
      .spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce({ ...running(20, 'native'), followed: false })
      .mockResolvedValueOnce({ ...running(70, 'native'), followed: false })
      .mockResolvedValueOnce(completed('native'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.progress).toBe(20)

    // The socket is up, but no event will come for this slice.
    await advance(RESLICE_POLL_MS)
    expect(result.current.progress).toBe(70)
    await advance(RESLICE_POLL_MS)
    expect(result.current.slicing).toBe(false)
    expect(result.current.result?.status).toBe('completed')
    await advance(RESLICE_POLL_MS * 3)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('stops the timer once a read says the slice is followed again (#265 review)', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    const read = vi
      .spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce({ ...running(20, 'native'), followed: false })
      .mockResolvedValue({ ...running(30, 'native'), followed: true })
    renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    await advance(RESLICE_POLL_MS)
    expect(read).toHaveBeenCalledTimes(2)
    await advance(RESLICE_POLL_MS * 4)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reads again once the subscription is confirmed, so a change before it is seen (#265)', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('bambuddy'))
    vi.spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce(running(null, 'bambuddy'))
      .mockResolvedValueOnce(completed('bambuddy'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.slicing).toBe(true)

    await realtime.confirm('preview-slice:bambuddy:5')

    expect(result.current.slicing).toBe(false)
    expect(result.current.result?.status).toBe('completed')
  })

  it('reads a native start, and its toolpath, with slicer=native', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    const read = vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('native'))
    const { result } = renderHook(() => usePreviewSlice(source, request))

    await advance(RESLICE_DEBOUNCE_MS)

    expect(read).toHaveBeenCalledWith('out-1', 5, 'native')
    expect(result.current.toolpathUrl).toMatch(/\/preview-slices\/5\/toolpath\?slicer=native$/)
  })

  it('reads a library file\u2019s native slice with slicer=native too (Task 14/15 review M5)', async () => {
    const library = { kind: 'library', file: { id: 7, filename: 'a.3mf' } } as PrintSource
    vi.spyOn(api, 'previewLibrarySlice').mockResolvedValue(started('native'))
    const read = vi.spyOn(api, 'getLibraryPreviewSlice').mockResolvedValue(completed('native'))
    const { result } = renderHook(() => usePreviewSlice(library, request))

    await advance(RESLICE_DEBOUNCE_MS)

    expect(read).toHaveBeenCalledWith(7, 5, 'native')
    expect(result.current.toolpathUrl).toMatch(/\/print\/library\/7\/preview-slices\/5\/toolpath\?slicer=native$/)
  })

  it('drops the progress when the choices change mid-slice (Task 14/15 review M5)', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    vi.spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce(running(40, 'native'))
      .mockResolvedValue(running(null, 'native'))
    const { result, rerender } = renderHook(({ wanted }) => usePreviewSlice(source, wanted), {
      initialProps: { wanted: request },
    })
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.progress).toBe(40)

    rerender({ wanted: { ...request, copies: 2 } as PrintRunRequest })
    await advance(0)

    expect(result.current.progress).toBeNull()
  })

  it('reads a Bambuddy start, and its toolpath, with no slicer at all', async () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('bambuddy'))
    const read = vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('bambuddy'))
    const { result } = renderHook(() => usePreviewSlice(source, request))

    await advance(RESLICE_DEBOUNCE_MS)

    expect(read).toHaveBeenCalledWith('out-1', 5, 'bambuddy')
    expect(result.current.toolpathUrl).toMatch(/\/preview-slices\/5\/toolpath$/)
  })
})

describe('the preview reads', () => {
  it('ask for slicer=native only for a native slice', () => {
    expect(api.previewToolpathUrl('o', 3, 'native')).toMatch(/\/print\/outputs\/o\/preview-slices\/3\/toolpath\?slicer=native$/)
    expect(api.previewToolpathUrl('o', 3, 'bambuddy')).toMatch(/\/print\/outputs\/o\/preview-slices\/3\/toolpath$/)
    expect(api.libraryPreviewToolpathUrl(7, 3, 'native')).toMatch(/\/print\/library\/7\/preview-slices\/3\/toolpath\?slicer=native$/)
    expect(api.libraryPreviewToolpathUrl(7, 3, 'bambuddy')).toMatch(/\/print\/library\/7\/preview-slices\/3\/toolpath$/)
  })
})

describe('usePreviewSlice: Reslice (#4433)', () => {
  let realtime: ReturnType<typeof fakeRealtime>
  beforeEach(() => {
    vi.useFakeTimers()
    realtime = fakeRealtime({ confirm: false })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('slices the same choices again with fresh, the old result kept and marked stale', async () => {
    const start = vi.spyOn(api, 'previewSlice').mockResolvedValue(started('bambuddy'))
    vi.spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce(completed('bambuddy'))
      .mockResolvedValueOnce(running(null, 'bambuddy'))
      .mockResolvedValueOnce({ ...completed('bambuddy'), print_time_seconds: 90 })
    const { result } = renderHook(() => usePreviewSlice(source, request))

    await advance(RESLICE_DEBOUNCE_MS)
    expect(start).toHaveBeenLastCalledWith('out-1', request, false)
    expect(result.current.canReslice).toBe(true)
    expect(result.current.stale).toBe(false)

    act(() => result.current.reslice())
    await advance(0)

    expect(start).toHaveBeenCalledTimes(2)
    expect(start).toHaveBeenLastCalledWith('out-1', request, true)
    expect(result.current.reslicing).toBe(true)
    expect(result.current.canReslice).toBe(false)
    expect(result.current.stale).toBe(true)
    expect(result.current.result?.print_time_seconds).toBe(60)

    await realtime.signal('preview-slice:bambuddy:5', 'preview_slice.settled')

    expect(result.current.reslicing).toBe(false)
    expect(result.current.stale).toBe(false)
    expect(result.current.canReslice).toBe(true)
    expect(result.current.result?.print_time_seconds).toBe(90)
  })

  it('says why a Reslice failed and can be tried again', async () => {
    const start = vi
      .spyOn(api, 'previewSlice')
      .mockResolvedValueOnce(started('bambuddy'))
      .mockRejectedValueOnce(new ApiError(502, 'slice job not found or expired'))
      .mockResolvedValueOnce(started('bambuddy'))
    vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('bambuddy'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)

    act(() => result.current.reslice())
    await advance(0)

    expect(result.current.error).toBe('slice job not found or expired')
    expect(result.current.reslicing).toBe(false)
    expect(result.current.canReslice).toBe(true)
    expect(result.current.result).not.toBeNull()

    act(() => result.current.reslice())
    await advance(0)

    expect(start).toHaveBeenCalledTimes(3)
    expect(start).toHaveBeenLastCalledWith('out-1', request, true)
    expect(result.current.error).toBeNull()
  })

  it('names the failed mesh repair of a slice, until the next slice starts (#10219)', async () => {
    const failed = new ApiError({
      type: 'https://scadbuddy.dev/problems/mesh-repair-failed',
      title: 'Service Unavailable',
      status: 503,
      detail: 'The mesh repair failed, so the file was not sliced or sent: the mesh repair failed: ConnectTimeout. Try again, or turn off "Repair the mesh" to use the file as it is.',
      reason: 'mesh_repair_failed',
      repair_detail: 'the mesh repair failed: ConnectTimeout',
    })
    const start = vi
      .spyOn(api, 'previewSlice')
      .mockRejectedValueOnce(failed)
      .mockRejectedValueOnce(new ApiError(502, 'slice job not found or expired'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    expect(result.current.repairFailure).toBeNull()
    await advance(RESLICE_DEBOUNCE_MS)

    expect(result.current.error).toBe(failed.detail)
    expect(result.current.repairFailure).toBe('the mesh repair failed: ConnectTimeout')
    expect(result.current.canReslice).toBe(true)

    // Another failure is not the repair's.
    act(() => result.current.reslice())
    await advance(0)
    expect(start).toHaveBeenCalledTimes(2)
    expect(result.current.error).toBe('slice job not found or expired')
    expect(result.current.repairFailure).toBeNull()
  })

  function layoutProblem(reason: string, detail: string, status = 422): ApiError {
    return new ApiError({
      type: 'https://scadbuddy.dev/problems/layout-refused',
      title: 'Unprocessable Content',
      status,
      detail,
      reason,
      layout_detail: 'ParseError: unclosed token: line 14, column 5',
    })
  }

  it('names a file that cannot be read until a slice of it completes (#10311)', async () => {
    const unreadable = layoutProblem(
      'layout_unreadable',
      'This file cannot be read, so it was not sliced or sent (ParseError: unclosed token: line 14, column 5). It is damaged, or it is not a 3MF that ScadBuddy can read. Generate or export it again.',
    )
    const start = vi
      .spyOn(api, 'previewSlice')
      .mockRejectedValueOnce(unreadable)
      .mockRejectedValueOnce(new ApiError(502, 'slice job not found or expired'))
      .mockResolvedValue(started('native'))
    vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('native'))
    const { result, rerender } = renderHook(({ wanted }) => usePreviewSlice(source, wanted), {
      initialProps: { wanted: request },
    })
    expect(result.current.layoutFailure).toBeNull()
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.error).toBe(unreadable.detail)
    expect(result.current.layoutFailure).toEqual({ reason: 'layout_unreadable', text: unreadable.detail })

    // Other choices do not make the file readable: it stays named while they slice, and
    // after a failure that is not the layout's.
    rerender({ wanted: { ...request, copies: 2 } as PrintRunRequest })
    await advance(RESLICE_DEBOUNCE_MS)
    expect(start).toHaveBeenCalledTimes(2)
    expect(result.current.error).toBe('slice job not found or expired')
    expect(result.current.layoutFailure?.reason).toBe('layout_unreadable')

    // A slice that completes read the file.
    act(() => result.current.reslice())
    await advance(0)
    expect(result.current.result).not.toBeNull()
    expect(result.current.layoutFailure).toBeNull()
  })

  it.each(['layout_unsupported', 'layout_too_large', 'layout_failed'])(
    'names a slice stopped as %s until the next slice starts (#10311)',
    async (reason) => {
      const stopped = layoutProblem(reason, 'This file cannot be laid out for the printer, so it was not sliced or sent (NoSuchPlateError: there is no plate 3; the 3MF has 2).')
      vi.spyOn(api, 'previewSlice')
        .mockRejectedValueOnce(stopped)
        .mockReturnValue(new Promise(() => {}))
      const { result, rerender } = renderHook(({ wanted }) => usePreviewSlice(source, wanted), {
        initialProps: { wanted: request },
      })
      await advance(RESLICE_DEBOUNCE_MS)
      expect(result.current.layoutFailure).toEqual({ reason, text: stopped.detail })

      // Another plate or setting may lay out: the next slice says.
      rerender({ wanted: { ...request, copies: 2 } as PrintRunRequest })
      await advance(RESLICE_DEBOUNCE_MS)
      expect(result.current.slicing).toBe(true)
      expect(result.current.layoutFailure).toBeNull()
    },
  )

  it('names no layout failure for a problem of another type whose reason starts alike (#10311)', async () => {
    const other = new ApiError({
      type: 'https://scadbuddy.dev/problems/blob-not-found',
      title: 'Not Found',
      status: 404,
      detail: 'The kept layout is gone.',
      reason: 'layout_not_found',
    })
    vi.spyOn(api, 'previewSlice').mockRejectedValue(other)
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.error).toBe('The kept layout is gone.')
    expect(result.current.layoutFailure).toBeNull()
  })

  it('names no layout failure for a failure of another kind (#10311)', async () => {
    vi.spyOn(api, 'previewSlice').mockRejectedValue(new ApiError(500, 'ScadBuddy failed unexpectedly while doing this'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.error).toBe('ScadBuddy failed unexpectedly while doing this')
    expect(result.current.layoutFailure).toBeNull()
  })

  it('keeps the shown slice stale after a failed native Reslice of the same job, until a slice completes', async () => {
    // #4433 review: the fresh start answers the same job_id the shown slice has, and that
    // job then fails. The old figures stay, marked stale, with the error under them.
    const start = vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    vi.spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce(completed('native'))
      .mockResolvedValueOnce({ ...running(null, 'native'), status: 'failed', failure: 'The slicer failed: x' })
      .mockResolvedValueOnce({ ...completed('native'), print_time_seconds: 90 })
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)
    expect(result.current.stale).toBe(false)

    act(() => result.current.reslice())
    await advance(0)

    expect(start).toHaveBeenLastCalledWith('out-1', request, true)
    expect(result.current.error).toBe('The slicer failed: x')
    expect(result.current.reslicing).toBe(false)
    expect(result.current.slicing).toBe(false)
    expect(result.current.result?.print_time_seconds).toBe(60)
    expect(result.current.result?.job_id).toBe(5)
    expect(result.current.stale).toBe(true)
    expect(result.current.canReslice).toBe(true)

    act(() => result.current.reslice())
    await advance(0)

    expect(result.current.stale).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.result?.print_time_seconds).toBe(90)
  })

  it('gives the plate-named object-conflict warning of a failed slice, until the next slice starts (#6737)', async () => {
    const conflict: FilamentWarning = {
      kind: 'object-conflict',
      plate_id: 2,
      message: 'Plate 2: the slicer found the prime tower stands on an object, or objects overlap.',
    }
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('native'))
    vi.spyOn(api, 'getPreviewSlice')
      .mockResolvedValueOnce({
        ...running(null, 'native'),
        status: 'failed',
        failure: 'Object conflicts were detected',
        slice_warnings: [conflict],
      })
      .mockResolvedValueOnce(completed('native'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)

    expect(result.current.error).toBe('Object conflicts were detected')
    expect(result.current.warnings).toEqual([conflict])

    act(() => result.current.reslice())
    await advance(0)

    expect(result.current.error).toBeNull()
    expect(result.current.warnings).toEqual([])
  })

  it('keeps the shown slice stale after a Reslice whose start failed', async () => {
    vi.spyOn(api, 'previewSlice')
      .mockResolvedValueOnce(started('native'))
      .mockRejectedValueOnce(new ApiError(502, 'no slicer'))
    vi.spyOn(api, 'getPreviewSlice').mockResolvedValue(completed('native'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    await advance(RESLICE_DEBOUNCE_MS)

    act(() => result.current.reslice())
    await advance(0)

    expect(result.current.error).toBe('no slicer')
    expect(result.current.stale).toBe(true)
  })

  it('cannot reslice before the choices have settled', () => {
    vi.spyOn(api, 'previewSlice').mockResolvedValue(started('bambuddy'))
    const { result } = renderHook(() => usePreviewSlice(source, request))
    expect(result.current.canReslice).toBe(false)
  })
})
