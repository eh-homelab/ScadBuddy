import { trace } from '@opentelemetry/api'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { api, printRunPoll } from '../api/client'
import type { Job, Output, Settings } from '../api/types'
import { bridge } from '../agent/bridge'
import { NO_EXTRA, type InputsExtra } from '../lib/inputs'
import { outputs } from '../mocks/fixtures'
import { installTestTracing } from '../test/tracing'
import { renderPage } from '../test/utils'
import { ActionBar } from './ActionBar'
import { chooseProject, pickerValue } from '../test/projectPicker'
import { CURSOR_HEADER, trackRequest } from '../lib/readCursor'
import { getRealtime } from '../lib/realtime'
import { fakeRealtime } from '../lib/realtime.fake'
import { http } from 'msw'
import { server } from '../mocks/server'
import { setHotPath } from '../mocks/features/hotPath'
import { mockSettings } from '../mocks/handlers'

const job: Job = {
  id: 'a'.repeat(32),
  slug: 'name-keychain',
  status: 'done',
  created_at: '2026-09-29T00:00:00Z',
  preview_url: '/api/v1/jobs/aaaa/preview.glb',
  colors: ['#FF0000'],
}

function setup(
  rendering = false,
  job_: Job | undefined = job,
  output: Output | undefined = undefined,
  overrides: Partial<ComponentProps<typeof ActionBar>> = {},
) {
  const view = renderPage(
    <ActionBar
      slug="name-keychain"
      job={job_}
      rendering={rendering}
      output={output}
      capture={async () => null}
      captureImage={async () => null}
      viewSize={() => ({ width: 800, height: 500 })}
      extra={NO_EXTRA}
      fit={undefined}
      onPrinterModel={() => undefined}
      onGenerated={() => undefined}
      onSent={() => undefined}
      onRan={() => undefined}
      {...overrides}
    />,
  )
  return view
}

describe("Generate's menu", () => {
  it('opens the rendered image dialog from its item', async () => {
    const { user } = setup()
    const toggle = screen.getByRole('button', { name: 'More to generate' })
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    await user.click(screen.getByRole('menuitem', { name: /Rendered image/ }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Rendered image' })).toBeInTheDocument()
  })

  it('offers the colour breakdown only for a render with more than one colour (#1289)', async () => {
    const { user } = setup()
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    expect(screen.queryByRole('menuitem', { name: /Colours/ })).not.toBeInTheDocument()
  })

  it('opens the colour breakdown of the render on screen (#1289)', async () => {
    const getJobColours = vi
      .spyOn(api, 'getJobColours')
      .mockResolvedValue({ image: new Blob(['png']), colours: ['#FF0000', '#00FF00'], columns: 2 })
    URL.createObjectURL = vi.fn(() => 'blob:colours')
    URL.revokeObjectURL = vi.fn()
    const { user } = setup(false, { ...job, colors: ['#FF0000', '#00FF00'] })
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    await user.click(screen.getByRole('menuitem', { name: /Colours/ }))

    expect(screen.getByRole('dialog', { name: 'Colours' })).toBeInTheDocument()
    expect(await screen.findByText('Tile 2: Extruder 2, #00FF00')).toBeInTheDocument()
    expect(getJobColours).toHaveBeenCalledWith(job.id, 'iso', expect.any(AbortSignal))
    getJobColours.mockRestore()
  })

  it('links "Sell on storefront…" to the listing filled in from the render on screen (#6131)', async () => {
    const { user } = setup()
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    expect(screen.getByRole('menuitem', { name: /Sell on storefront/ })).toHaveAttribute('href', `/storefront?sell=job%3A${job.id}`)
  })

  it('offers no "Sell on storefront…" while the values on screen differ from the render (#6140 review)', async () => {
    const { user } = setup(false, job, undefined, { upToDate: false })
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    expect(screen.queryByRole('menuitem', { name: /Sell on storefront/ })).toBeNull()
  })

  it('offers "Add to order…" once an output exists, opening its dialog (#4249)', async () => {
    const { user, unmount } = setup()
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    expect(screen.getByRole('menuitem', { name: /Add to order/ })).toHaveAttribute('aria-disabled', 'true')
    await user.keyboard('{Escape}')
    unmount()
    const output = { id: 'a'.repeat(32), slug: 'name-keychain', name: 'Reagan' } as unknown as Output
    const { user: again } = setup(false, job, output)
    await again.click(screen.getByRole('button', { name: 'More to generate' }))
    await again.click(screen.getByRole('menuitem', { name: /Add to order/ }))
    expect(await screen.findByRole('dialog', { name: 'Add to order' })).toBeInTheDocument()
  })

  it('closes on a click outside it, and not on one inside it', async () => {
    const { user } = setup()
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    const menu = screen.getByRole('menu')

    fireEvent.mouseDown(menu)
    expect(screen.getByRole('menu')).toBeInTheDocument()

    await user.click(screen.getByText('1 colour'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More to generate' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
  })

  it('closes on Escape', async () => {
    const { user } = setup()
    await user.click(screen.getByRole('button', { name: 'More to generate' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('toggles closed from its own button', async () => {
    const { user } = setup()
    const toggle = screen.getByRole('button', { name: 'More to generate' })
    await user.click(toggle)
    await user.click(toggle)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  describe('menu button keyboard pattern (#968, WAI-ARIA APG Menu Button)', () => {
    it('opens on Enter with focus on the first item, and Escape returns focus to the button', async () => {
      const { user } = setup()
      const toggle = screen.getByRole('button', { name: 'More to generate' })
      toggle.focus()
      await user.keyboard('{Enter}')
      const item = screen.getByRole('menuitem', { name: /Rendered image/ })
      expect(item).toHaveFocus()

      await user.keyboard('{Escape}')
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(toggle).toHaveFocus()
    })

    it('opens on ArrowDown and ArrowUp too', async () => {
      const { user } = setup()
      const toggle = screen.getByRole('button', { name: 'More to generate' })
      toggle.focus()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('menuitem', { name: /Rendered image/ })).toHaveFocus()
      await user.keyboard('{Escape}')

      await user.keyboard('{ArrowUp}')
      expect(screen.getByRole('menuitem', { name: /Rendered image/ })).toHaveFocus()
    })

    it('keeps arrow keys on its items', async () => {
      const { user } = setup()
      screen.getByRole('button', { name: 'More to generate' }).focus()
      await user.keyboard('{Enter}')
      // The enabled items: "Add to order…" waits for an output and is skipped.
      const image = screen.getByRole('menuitem', { name: /Rendered image/ })
      const sell = screen.getByRole('menuitem', { name: /Sell on storefront/ })
      for (const [key, item] of [['{ArrowDown}', sell], ['{ArrowUp}', image], ['{End}', sell], ['{Home}', image]] as const) {
        await user.keyboard(key)
        expect(item).toHaveFocus()
      }
    })

    it('closes when Tab leaves it, rather than staying open behind', async () => {
      const { user } = setup()
      screen.getByRole('button', { name: 'More to generate' }).focus()
      await user.keyboard('{Enter}')
      await user.tab()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(document.activeElement).not.toBe(document.body)
    })

    it('chooses an item with Enter', async () => {
      const { user } = setup()
      screen.getByRole('button', { name: 'More to generate' }).focus()
      await user.keyboard('{Enter}')
      await user.keyboard('{Enter}')
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(screen.getByRole('dialog', { name: 'Rendered image' })).toBeInTheDocument()
    })
  })

  it('cannot open while the preview is rendering', () => {
    setup(true)
    expect(screen.getByRole('button', { name: 'More to generate' })).toBeDisabled()
  })
})

describe('Generate', () => {
  // #754 — between a param edit settling and the new render's `rendering` flag
  // flipping true, `job`/`rendering` still describe the PREVIOUS, already-`done`
  // render: `upToDate` is the only prop that already knows the preview is stale.
  it('is disabled while a newer render is pending, even though the previous job is done', () => {
    setup(false, job, undefined, { upToDate: false })
    expect(screen.getByRole('button', { name: 'Generate' })).toBeDisabled()
  })

  it('does nothing when clicked in that state', async () => {
    const onGenerated = vi.fn()
    const { user } = setup(false, job, undefined, { upToDate: false, onGenerated })
    await user.click(screen.getByRole('button', { name: 'Generate' }))
    expect(onGenerated).not.toHaveBeenCalled()
  })
})

describe('Generate, traced', () => {
  it('is one generate span, with the output request and the later thumbnail inside it', async () => {
    const tracing = installTestTracing()
    try {
      const active: Record<string, string | undefined> = {}
      vi.spyOn(api, 'createOutput').mockImplementation(async () => {
        active.create = trace.getActiveSpan()?.spanContext().spanId
        return outputs[0]!
      })
      vi.spyOn(api, 'putThumbnail').mockImplementation(async () => {
        active.thumbnail = trace.getActiveSpan()?.spanContext().spanId
      })
      const onGenerated = vi.fn()
      const extra = { demo: { touched: true } }
      const { user } = setup(false, job, undefined, {
        onGenerated,
        extra,
        capture: async () => new Blob(['png'], { type: 'image/png' }),
      })
      await user.click(screen.getByRole('button', { name: 'Generate' }))
      // With the UI state it saved with: a stale or default one would show "Saved …"
      // against the wrong state (#1471).
      await waitFor(() =>
        expect(onGenerated).toHaveBeenCalledWith(expect.objectContaining({ id: outputs[0]!.id }), extra),
      )
      await waitFor(() => expect(tracing.exporter.getFinishedSpans()).toHaveLength(1))

      const [span] = tracing.exporter.getFinishedSpans()
      expect(span?.name).toBe('generate')
      expect(span?.attributes).toEqual({
        'scadbuddy.slug': 'name-keychain',
        'scadbuddy.job_id': job.id,
        'scadbuddy.output_id': outputs[0]!.id,
      })
      // The thumbnail goes after an await (the capture): only `within` keeps it in the trace.
      expect(active).toEqual({ create: span?.spanContext().spanId, thumbnail: span?.spanContext().spanId })
    } finally {
      vi.restoreAllMocks()
      tracing.uninstall()
    }
  })
})

describe("the agent's generate (#1471)", () => {
  afterEach(() => vi.restoreAllMocks())

  function bar(extra: InputsExtra, output: Output | undefined, onGenerated: (o: Output, e: InputsExtra) => void) {
    return (
      <ActionBar
        slug="name-keychain"
        job={job}
        rendering={false}
        output={output}
        capture={async () => null}
        captureImage={async () => null}
        viewSize={() => ({ width: 800, height: 500 })}
        extra={extra}
        fit={undefined}
        onPrinterModel={() => undefined}
        onGenerated={onGenerated}
        onSent={() => undefined}
        onRan={() => undefined}
      />
    )
  }

  it('resolves, and says the output is superseded, when the UI state moves while it saves', async () => {
    let release!: (output: Output) => void
    const create = vi.spyOn(api, 'createOutput').mockImplementation(
      () => new Promise<Output>((resolve) => (release = resolve)),
    )
    const before = { demo: { step: 1 } }
    const onGenerated = vi.fn()
    const { rerender } = renderPage(bar(before, undefined, onGenerated))
    const outcome = bridge.call('generate', { timeout_ms: 5000 })
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    rerender(bar({ demo: { step: 2 } }, undefined, onGenerated))
    release(outputs[0]!)
    expect(await outcome).toMatchObject({
      ok: true,
      result: { output: { id: outputs[0]!.id }, superseded: true, note: expect.stringMatching(/generate again/i) },
    })
    expect(onGenerated).toHaveBeenCalledWith(expect.objectContaining({ id: outputs[0]!.id }), before)
  })

  it('does not call the output it shows superseded', async () => {
    vi.spyOn(api, 'createOutput').mockResolvedValue(outputs[0]!)
    const extra = { demo: { step: 1 } }
    let shown: Output | undefined
    const view = renderPage(bar(extra, undefined, (created) => (shown = created)))
    const outcome = bridge.call('generate', { timeout_ms: 5000 })
    await waitFor(() => expect(shown).toBeDefined())
    view.rerender(bar(extra, shown, () => undefined))
    const result = await outcome
    expect(result).toMatchObject({ ok: true, result: { output: { id: outputs[0]!.id } } })
    expect(result.ok && result.result).not.toHaveProperty('superseded')
  })
})

describe('keyboard focus and announcements (#967)', () => {
  /** Holds a promise open until `release`, so the busy state can be looked at. */
  function deferred<T>() {
    let release!: (value: T) => void
    const promise = new Promise<T>((resolve) => {
      release = resolve
    })
    return { promise, release }
  }

  afterEach(() => vi.restoreAllMocks())

  it('keeps focus on Generate while it runs and after, and announces the result', async () => {
    const held = deferred<Output>()
    const create = vi.spyOn(api, 'createOutput').mockImplementation(() => held.promise)
    const { user } = setup()
    const generate = screen.getByRole('button', { name: 'Generate' })
    generate.focus()

    await user.keyboard('{Enter}')
    const busy = screen.getByTestId('generate')
    expect(busy).toHaveTextContent('Generating')
    expect(busy).toHaveFocus()
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    // Busy, so a second press is not a second output.
    await user.keyboard('{Enter}')
    expect(create).toHaveBeenCalledTimes(1)

    held.release(outputs[0]!)
    await waitFor(() => expect(screen.getByTestId('generate')).toHaveTextContent(/^Generate$/))
    expect(screen.getByTestId('generate')).toHaveFocus()
    expect(screen.getByTestId('generate')).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('action-status')).toHaveTextContent(
      `Generated ${outputs[0]!.name ?? outputs[0]!.id.slice(0, 8)}. Download 3MF, Send to Bambuddy or Print it.`,
    )
    expect(screen.getByTestId('action-status')).toHaveAttribute('role', 'status')
  })

  it('announces a failed Generate in the live region', async () => {
    vi.spyOn(api, 'createOutput').mockRejectedValue(new Error('boom'))
    const { user } = setup()
    screen.getByRole('button', { name: 'Generate' }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(screen.getByTestId('action-status')).toHaveTextContent('Could not save this output.'),
    )
    expect(screen.getByRole('button', { name: 'Generate' })).toHaveFocus()
  })

  it('keeps focus on Download 3MF while it downloads, and announces it', async () => {
    const held = deferred<Response>()
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => held.promise)
    const { user } = setup(false, job, outputs[0])
    const download = screen.getByRole('button', { name: 'Download 3MF' })
    download.focus()

    await user.keyboard('{Enter}')
    expect(download).toHaveFocus()
    expect(download).toHaveAttribute('aria-disabled', 'true')

    held.release(new Response(new Blob(['3mf'])))
    await waitFor(() => expect(download).not.toHaveAttribute('aria-disabled', 'true'))
    expect(download).toHaveFocus()
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent('Downloaded'))
  })

  it('makes the project for the printer as an operation, says so while it runs, then downloads it (#10164, #10194)', async () => {
    const id = outputs[0]!.id
    const file = `/api/v1/print/outputs/${id}/printer-exports/${'e'.repeat(64)}/printer.3mf`
    const operation = {
      id: 'op1',
      kind: 'printer_export',
      subject: `printer_export:${id}`,
      status: 'running',
      result: null,
      error: null,
      created_at: '2026-12-10T12:00:00Z',
      finished_at: null,
    }
    const made = { name: `name-keychain-${id}-printer.3mf`, url: file, size: 3, sha256: 'e'.repeat(64) }
    // The operation's read is held, so the wait can be seen.
    let finish!: (response: Response) => void
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/printer-export')) return Promise.resolve(Response.json(operation, { status: 202 }))
      if (url.endsWith('/operations/op1')) return new Promise((resolve) => (finish = resolve))
      return Promise.resolve(new Response(new Blob(['3mf'])))
    })
    const interval = printRunPoll.intervalMs
    printRunPoll.intervalMs = 1
    onTestFinished(() => {
      printRunPoll.intervalMs = interval
    })
    const { user } = setup(false, job, outputs[0])

    await user.click(screen.getByRole('button', { name: 'Download for printer' }))

    const making = await screen.findByTestId('download-making')
    expect(making).toHaveAttribute('role', 'status')
    expect(making).toHaveTextContent(/^Making the file for the printer: \d+:\d\d$/)
    expect(screen.getByRole('button', { name: 'Download for printer' })).toHaveAttribute('aria-busy', 'true')
    await waitFor(() => expect(finish).toBeDefined())
    finish(Response.json({ ...operation, status: 'succeeded', result: made }))

    await waitFor(() =>
      expect(screen.getByTestId('action-status')).toHaveTextContent(`Downloaded name-keychain-${id}-printer.3mf.`),
    )
    expect(screen.queryByTestId('download-making')).not.toBeInTheDocument()
    expect(fetched).toHaveBeenCalledWith(file)
  })

  it("says why the printer's project was refused", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({ title: 'Unprocessable', status: 422, detail: 'Slot 2 has no spool.' }, { status: 422 }),
      ),
    )
    const { user } = setup(false, job, outputs[0])

    await user.click(screen.getByRole('button', { name: 'Download for printer' }))

    await waitFor(() =>
      expect(screen.getByTestId('action-status')).toHaveTextContent(
        'Download for printer failed: Slot 2 has no spool.',
      ),
    )
  })

  it('has no download before an output exists', () => {
    setup()
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Download for printer' })).toBeDisabled()
  })

  it("says the server's reason when the saved 3MF is refused too (#10192)", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(Response.json({ title: 'Gone', status: 410, detail: 'The file is no longer stored.' }, { status: 410 })),
    )
    const { user } = setup(false, job, outputs[0])

    await user.click(screen.getByRole('button', { name: 'Download 3MF' }))

    await waitFor(() =>
      expect(screen.getByTestId('action-status')).toHaveTextContent('Download 3MF failed: The file is no longer stored.'),
    )
  })

  it('keeps a download busy, and then its failure, while More is closed on a phone (#10192)', async () => {
    // #1741 — at a phone's width the downloads are in More, which unmounts them when it closes.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    try {
      const held = deferred<Response>()
      // A copy for each request: a body can be read only once.
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => held.promise.then((response) => response.clone()))
      const { user } = setup(false, job, outputs[0])
      await user.click(screen.getByTestId('more-actions'))
      await user.click(screen.getByRole('button', { name: 'Download for printer' }))
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Download for printer' })).not.toBeInTheDocument())

      await user.click(screen.getByTestId('more-actions'))
      expect(screen.getByRole('button', { name: 'Download for printer' })).toHaveAttribute('aria-busy', 'true')
      expect(screen.getByRole('button', { name: 'Download 3MF' })).toHaveAttribute('aria-disabled', 'true')
      await user.keyboard('{Escape}')

      held.release(Response.json({ status: 422, detail: 'Slot 2 has no spool.' }, { status: 422 }))
      // In the bar itself, so it is seen with More closed.
      expect(
        await screen.findByText('Download for printer failed: Slot 2 has no spool.', { selector: '[role="alert"]' }),
      ).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("the remembered project across a model change (#1660, #2142's review)", () => {
  afterEach(() => vi.restoreAllMocks())

  function bar(slug: string) {
    return (
      <ActionBar
        slug={slug}
        job={{ ...job, slug }}
        rendering={false}
        output={undefined}
        capture={async () => null}
        captureImage={async () => null}
        viewSize={() => ({ width: 800, height: 500 })}
        extra={NO_EXTRA}
        fit={undefined}
        onPrinterModel={() => undefined}
        onGenerated={() => undefined}
        onSent={() => undefined}
        onRan={() => undefined}
      />
    )
  }

  it("never moves the picker to the last model's project once the page is on another", async () => {
    vi.spyOn(api, 'getModelProjects').mockImplementation(async (slug) => ({
      projects: slug === 'apple' ? [{ preset_id: null, project_id: 1 }] : [],
    }))
    vi.spyOn(api, 'createOutput').mockResolvedValue(outputs[0]!)
    vi.spyOn(api, 'fileIntoProject').mockResolvedValue({ file_id: 1, folder_id: 2, name: 'x.3mf' } as never)
    let release!: () => void
    vi.spyOn(api, 'putModelProject').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ projects: [{ preset_id: null, project_id: 2 }] })
        }),
    )
    const { user, rerender } = renderPage(bar('apple'))
    const picker = () => screen.getByTestId('customize-project-select')
    await waitFor(() => expect(pickerValue(picker())).toBe('1'))
    await chooseProject(user, picker(), 2)
    await user.click(screen.getByRole('button', { name: 'Generate' }))
    await user.click(await screen.findByTestId('generate-file-chosen'))
    await waitFor(() => expect(api.putModelProject).toHaveBeenCalledOnce())

    // The page moves to a model filed nowhere, then apple's filing answers.
    rerender(bar('keychain'))
    await waitFor(() => expect(pickerValue(picker())).toBe(''))
    release()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pickerValue(picker())).toBe('')
    // And back on apple, its own projects are read again, not the late answer's.
    rerender(bar('apple'))
    await waitFor(() => expect(pickerValue(picker())).toBe('1'))
  })

  it('keeps a project picked before the remembered projects are read (#11138)', async () => {
    let release!: () => void
    vi.spyOn(api, 'getModelProjects').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ projects: [{ preset_id: null, project_id: 1 }] })
        }),
    )
    const { user } = renderPage(bar('apple'))
    const picker = () => screen.getByTestId('customize-project-select')
    await screen.findByTestId('customize-project-select')
    await chooseProject(user, picker(), 2)
    expect(pickerValue(picker())).toBe('2')
    act(() => release())
    await waitFor(() => expect(api.getModelProjects).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pickerValue(picker())).toBe('2')
  })

  describe("and the settings subscription's confirmation (#1039)", () => {
    /** `getModelProjects`, answering with cursor `e5` the way the server stamps a read. */
    function counted() {
      let reads = 0
      vi.spyOn(api, 'getModelProjects').mockImplementation(() => {
        const answered = trackRequest()
        reads += 1
        return Promise.resolve().then(() => {
          answered(new Headers({ [CURSOR_HEADER]: 'e5' }))
          return { projects: [] }
        })
      })
      return () => reads
    }

    it("reads the remembered projects once when the read saw the server's last event", async () => {
      const reads = counted()
      fakeRealtime({ confirmation: { last: 'e5' } })
      const check = vi.spyOn(getRealtime(), 'check')
      renderPage(bar('apple'))
      await waitFor(() => expect(reads()).toBe(1))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(reads()).toBe(1)
      expect(check).not.toHaveBeenCalled()
    })

    it('reads them again when the server says settings changed since', async () => {
      const reads = counted()
      fakeRealtime({ confirmation: { last: 'e9' } })
      const check = vi.spyOn(getRealtime(), 'check').mockResolvedValue(['settings'])
      renderPage(bar('apple'))
      await waitFor(() => expect(reads()).toBe(2))
      expect(check).toHaveBeenCalledWith(['e5'], ['settings'])
    })
  })
})

// #3818 — the page's destinations are read once Settings say whose they are.
describe('ActionBar destinations on the hot path', () => {
  it('asks for no projects before Settings answer, then lists the native folders', async () => {
    setHotPath(true)
    const order: string[] = []
    let answer: (() => void) | undefined
    const settled = new Promise<void>((resolve) => (answer = resolve))
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/settings' || url.pathname === '/api/v1/print/projects') {
        order.push(`${url.pathname}${url.search}`)
      }
    }
    server.events.on('request:start', listener)
    // Held until the test lets Settings answer; the hot path's own answer follows.
    server.use(
      http.get('/api/v1/settings', async () => {
        await settled
        return undefined
      }),
    )
    try {
      setup()
      await waitFor(() => expect(order).toContain('/api/v1/settings'))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(order.filter((entry) => entry.startsWith('/api/v1/print/projects'))).toEqual([])
      answer?.()
      const trigger = await screen.findByRole('combobox', { name: 'Folder' })
      expect(trigger).toHaveTextContent('The template’s folder')
      expect(order.filter((entry) => entry.startsWith('/api/v1/print/projects'))).toEqual([
        '/api/v1/print/projects?native=true',
      ])
    } finally {
      server.events.removeListener('request:start', listener)
    }
  })

  /** The hot path's backends with a Bambuddy URL set: Bambuddy's projects, read lazily (#4601). */
  const hybrid = () => ({
    settings: {
      data: {
        ...mockSettings(),
        bambuddy_url: 'http://bambuddy.test',
        slicer_backend: 'native',
        library_backend: 'native',
        store_backend: 's3',
      } as Settings,
      error: undefined,
    },
  })
  /** The project-list reads, as they start. */
  function projectReads() {
    const asked: string[] = []
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/print/projects') asked.push(`${url.pathname}${url.search}`)
    }
    server.events.on('request:start', listener)
    onTestFinished(() => {
      server.events.removeListener('request:start', listener)
    })
    return asked
  }

  it("asks Bambuddy for its projects only once the picker opens, on the hot path's backends (#4601)", async () => {
    const asked = projectReads()
    const { user } = setup(false, job, undefined, hybrid())
    const picker = await screen.findByTestId('customize-project-select')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(asked).toEqual([])
    await user.click(picker)
    await waitFor(() => expect(asked).toEqual(['/api/v1/print/projects']))
    expect(await screen.findByTestId('customize-project-select-list')).toBeInTheDocument()
  })

  it('reads the projects at load off the hot path, as before', async () => {
    const asked = projectReads()
    setup()
    await waitFor(() => expect(asked).toEqual(['/api/v1/print/projects']))
  })

  type PageSettings = ComponentProps<typeof ActionBar>['settings']
  /** A page that shows what Generate saved, as CustomizePage does, with these Settings. */
  function GeneratingPage({ settings }: { settings: PageSettings }) {
    const [saved, setSaved] = useState<Output | undefined>()
    return (
      <ActionBar
        slug="name-keychain"
        job={job}
        rendering={false}
        output={saved}
        capture={async () => null}
        captureImage={async () => null}
        viewSize={() => ({ width: 800, height: 500 })}
        extra={NO_EXTRA}
        fit={undefined}
        onPrinterModel={() => undefined}
        onGenerated={setSaved}
        onSent={() => undefined}
        onRan={() => undefined}
        settings={settings}
      />
    )
  }
  /** Generate's save stubbed; the spy on its filing. */
  function stubGenerate() {
    vi.spyOn(api, 'createOutput').mockResolvedValue(outputs[0]!)
    return vi.spyOn(api, 'fileIntoProject').mockResolvedValue({ file_id: 1, folder_id: 2, name: 'x.3mf' } as never)
  }

  it("files the agent's generate in a project on a page whose picker was never opened (#4601)", async () => {
    const asked = projectReads()
    const filed = stubGenerate()
    renderPage(<GeneratingPage {...hybrid()} />)
    await screen.findByTestId('customize-project-select')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(asked).toEqual([])
    const result = await bridge.call('generate', { timeout_ms: 5000, project_id: 1 })
    expect(result).toMatchObject({ ok: true, result: { output: { id: outputs[0]!.id } } })
    expect(asked).toEqual(['/api/v1/print/projects'])
    expect(filed).toHaveBeenCalledWith(outputs[0]!.id, 1)
  })

  it("files the agent's generate in a project when it calls before Settings answer (#4685)", async () => {
    const asked = projectReads()
    const filed = stubGenerate()
    let answer: (() => void) | undefined
    // Settings unread when the agent calls; the hot path's, so the list then turns lazy.
    function Late() {
      const [settings, setSettings] = useState<PageSettings>({ data: undefined, error: undefined })
      answer = () => setSettings(hybrid().settings)
      return <GeneratingPage settings={settings} />
    }
    renderPage(<Late />)
    await screen.findByTestId('generate')
    const call = bridge.call('generate', { timeout_ms: 5000, project_id: 1 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(asked).toEqual([])
    act(() => answer?.())
    expect(await call).toMatchObject({ ok: true, result: { output: { id: outputs[0]!.id } } })
    expect(asked).toEqual(['/api/v1/print/projects'])
    expect(filed).toHaveBeenCalledWith(outputs[0]!.id, 1)
  })

  it('moves a picked project that a new read of the list drops to the project the picker opens on (#11174)', async () => {
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    vi.spyOn(api, 'getModelProjects').mockResolvedValue({ projects: [{ preset_id: null, project_id: 1 }] })
    const list = api.getProjects
    let dropped = false
    vi.spyOn(api, 'getProjects').mockImplementation(async (options) => {
      const choices = await list(options)
      return dropped ? { ...choices, projects: choices.projects?.filter((entry) => entry.id !== 2) } : choices
    })
    let refresh!: () => void
    // Settings read again, off the hot path now: the list turns eager and is read again.
    function Refreshed() {
      const [settings, setSettings] = useState<PageSettings>(hybrid().settings)
      refresh = () => setSettings({ data: mockSettings() as Settings, error: undefined })
      return <GeneratingPage settings={settings} />
    }
    const { user } = renderPage(<Refreshed />)
    const picker = () => screen.getByTestId('customize-project-select')
    await waitFor(() => expect(pickerValue(picker())).toBe('1'))
    await chooseProject(user, picker(), 2)
    expect(pickerValue(picker())).toBe('2')
    dropped = true
    act(() => refresh())
    await waitFor(() => expect(api.getProjects).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(pickerValue(picker())).toBe('1'))
  })

  it("takes the page's Settings read in place of its own", async () => {
    setHotPath(true)
    const read = vi.spyOn(api, 'getSettings')
    const settings = await api.getSettings()
    read.mockClear()
    setup(false, job, undefined, {
      settings: { data: settings, error: undefined },
    })
    expect(await screen.findByRole('combobox', { name: 'Folder' })).toBeInTheDocument()
    expect(read).not.toHaveBeenCalled()
  })
})
