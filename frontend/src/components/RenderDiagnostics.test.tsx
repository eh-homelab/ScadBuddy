import { screen } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import type { Diagnostic } from '../api/types'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { RenderDiagnostics } from './RenderDiagnostics'

const SLUG = 'name-keychain'

const DIAGNOSTICS: Diagnostic[] = [
  { severity: 'warning', message: 'Ignoring unknown variable "size"', line: 4, file: 'model.scad' },
  { severity: 'warning', message: 'Too many unnamed arguments', line: 12, file: 'BOSL2/std.scad' },
  { severity: 'error', message: 'Assertion failed', line: 9, file: 'model.scad' },
  { severity: 'trace', message: "called by 'assert'", line: 9, file: 'model.scad' },
]

/** Records every read of the model's latest-render route, which the component must not make. */
const watchRoute = () => {
  const reads: string[] = []
  server.use(
    http.get(`/api/v1/models/${SLUG}/diagnostics`, () => {
      reads.push(SLUG)
      return HttpResponse.json({
        job_id: 'j2',
        status: 'failed',
        diagnostics: [{ severity: 'error', message: 'Another tab', line: 1 }],
        diagnostics_dropped: 0,
      })
    }),
  )
  return reads
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

describe('RenderDiagnostics (#8186)', () => {
  it('shows nothing when the failed render has no warnings or errors', () => {
    const { container } = renderPage(
      <RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed', diagnostics: [] }} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('counts the warnings and errors, and lists them with their place once opened', async () => {
    const { user } = renderPage(
      <RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed', diagnostics: DIAGNOSTICS }} />,
    )
    const toggle = screen.getByRole('button', { name: /OpenSCAD: 1 error, 2 warnings/ })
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

  it('says how many messages OpenSCAD printed past the cap', async () => {
    const { user } = renderPage(
      <RenderDiagnostics
        slug={SLUG}
        job={{ id: 'j1', status: 'failed', diagnostics: DIAGNOSTICS, diagnostics_dropped: 3 }}
      />,
    )
    await user.click(screen.getByRole('button', { name: /OpenSCAD/ }))
    expect(screen.getByText('OpenSCAD printed 3 more messages, not kept.')).toBeInTheDocument()
  })

  it('leaves out a done render the preview already shows', () => {
    const { container } = renderPage(
      <RenderDiagnostics slug={SLUG} job={{ id: 'j2', status: 'done', diagnostics: DIAGNOSTICS }} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("shows the page's own failed render when another render finished later (#9695)", async () => {
    // Another tab's render (j2) finished after the page's: the model's latest-render route
    // answers j2, and the page still shows its own j1's messages.
    const reads = watchRoute()
    renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed', diagnostics: DIAGNOSTICS }} />)
    expect(screen.getByRole('button', { name: 'OpenSCAD: 1 error, 2 warnings' })).toBeInTheDocument()
    await settle()
    expect(reads).toEqual([])
  })

  it('makes no request for a cancelled render and shows nothing (#9695)', async () => {
    const reads = watchRoute()
    const { container } = renderPage(<RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'cancelled' }} />)
    await settle()
    expect(reads).toEqual([])
    expect(container).toBeEmptyDOMElement()
  })

  it('keeps the last failed render while the next one runs, then shows the next', () => {
    const { rerender } = renderPage(
      <RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed', diagnostics: DIAGNOSTICS }} />,
    )
    expect(screen.getByRole('button', { name: /1 error, 2 warnings/ })).toBeInTheDocument()
    rerender(<RenderDiagnostics slug={SLUG} job={{ id: 'j3', status: 'running' }} />)
    expect(screen.getByRole('button', { name: /1 error, 2 warnings/ })).toBeInTheDocument()
    rerender(
      <RenderDiagnostics
        slug={SLUG}
        job={{ id: 'j3', status: 'failed', diagnostics: [{ severity: 'error', message: 'Parser error', line: 2 }] }}
      />,
    )
    expect(screen.getByRole('button', { name: 'OpenSCAD: 1 error' })).toBeInTheDocument()
  })

  it('drops the last failed render once the next one is cancelled', () => {
    const { rerender, container } = renderPage(
      <RenderDiagnostics slug={SLUG} job={{ id: 'j1', status: 'failed', diagnostics: DIAGNOSTICS }} />,
    )
    rerender(<RenderDiagnostics slug={SLUG} job={{ id: 'j3', status: 'cancelled' }} />)
    expect(container).toBeEmptyDOMElement()
  })
})
