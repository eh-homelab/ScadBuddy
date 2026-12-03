import { screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import type { ModelDiagnostics } from '../api/types'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { RenderDiagnostics } from './RenderDiagnostics'

const SLUG = 'name-keychain'
const ROUTE = `/api/v1/models/${SLUG}/diagnostics`

const answer = (body: Partial<ModelDiagnostics> & Pick<ModelDiagnostics, 'job_id' | 'status'>) => {
  const reads: string[] = []
  server.use(
    http.get(ROUTE, () => {
      reads.push(body.job_id)
      return HttpResponse.json({ diagnostics: [], diagnostics_dropped: 0, ...body })
    }),
  )
  return reads
}

const failed: ModelDiagnostics = {
  job_id: 'j1',
  status: 'failed',
  error: 'OpenSCAD failed',
  diagnostics: [
    { severity: 'warning', message: 'Ignoring unknown variable "size"', line: 4, file: 'model.scad' },
    { severity: 'warning', message: 'Too many unnamed arguments', line: 12, file: 'BOSL2/std.scad' },
    { severity: 'error', message: 'Assertion failed', line: 9, file: 'model.scad' },
    { severity: 'trace', message: "called by 'assert'", line: 9, file: 'model.scad' },
  ],
  diagnostics_dropped: 0,
}

describe('RenderDiagnostics (#8186)', () => {
  it('shows nothing when the latest render has no warnings or errors', async () => {
    const reads = answer({ job_id: 'j1', status: 'failed', diagnostics: [] })
    const { container } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed' }} />)
    await waitFor(() => expect(reads).toEqual(['j1']))
    expect(container).toBeEmptyDOMElement()
  })

  it('counts the warnings and errors, and lists them with their place once opened', async () => {
    answer(failed)
    const { user } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed' }} />)
    const toggle = await screen.findByRole('button', { name: /OpenSCAD: 1 error, 2 warnings/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Assertion failed')).not.toBeInTheDocument()

    await user.click(toggle)
    const list = screen.getByRole('list', { name: 'OpenSCAD messages' })
    expect(list).toHaveTextContent('Line 9')
    expect(list).toHaveTextContent('Assertion failed')
    expect(list).toHaveTextContent('BOSL2/std.scad:12')
    expect(list).toHaveTextContent('Too many unnamed arguments')
    expect(list).toHaveTextContent("called by 'assert'")
  })

  it('leaves out a done render the preview already shows', async () => {
    const reads = answer({ ...failed, job_id: 'j2', status: 'done' })
    const { container } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j2', status: 'done' }} />)
    await waitFor(() => expect(reads).toEqual(['j2']))
    expect(container).toBeEmptyDOMElement()
  })

  it("leaves out another render's answer: a done render reused from cache keeps its first finished_at", async () => {
    // done(j1), then failed(j2), then the first parameters again: the page gets j1 back
    // from cache, and the route still answers j2, the newest by finished_at.
    const reads = answer({ ...failed, job_id: 'j2' })
    const { container } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'done' }} />)
    await waitFor(() => expect(reads).toEqual(['j2']))
    expect(container).toBeEmptyDOMElement()
  })

  it('reads again when the next render settles, and not while it runs', async () => {
    const reads = answer(failed)
    const { rerender } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed' }} />)
    await screen.findByRole('button', { name: /1 error/ })
    rerender(<RenderDiagnostics slug={SLUG} job={{ id: 'j3', status: 'running' }} />)
    // The last render's messages stay while the next one runs.
    expect(screen.getByRole('button', { name: /1 error/ })).toBeInTheDocument()
    answer({ job_id: 'j3', status: 'failed', diagnostics: [{ severity: 'error', message: 'Parser error', line: 2 }] })
    rerender(<RenderDiagnostics slug={SLUG} job={{ id: 'j3', status: 'failed' }} />)
    await screen.findByRole('button', { name: 'OpenSCAD: 1 error' })
    expect(reads).toEqual(['j1'])
  })

  it('shows nothing when the read fails', async () => {
    let asked = false
    server.use(
      http.get(ROUTE, () => {
        asked = true
        return HttpResponse.json({ title: 'Internal error' }, { status: 500 })
      }),
    )
    const { container } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed' }} />)
    await waitFor(() => expect(asked).toBe(true))
    expect(container).toBeEmptyDOMElement()
  })
})
