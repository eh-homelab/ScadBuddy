import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import type { AnalysisRequest, AnalyzerDiagnostic, AnalyzerPlace } from '../../api/types'
import {
  analysisReport,
  crashedDiagnostic,
  openEdgesDiagnostic,
  overhangDiagnostic,
} from '../../mocks/analyzers'
import * as fixtures from '../../mocks/fixtures'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { MESH_NOT_REPAIRED_FALLBACK, MESH_NOT_REPAIRED_TEXT } from '../../lib/analyzers'
import {
  AnalyzerPanel,
  MESH_MEASURING_TEXT,
  MESH_REPAIRED_TEXT,
  MESH_REPAIR_PENDING_TEXT,
  PLATE_FIT_PENDING_TEXT,
} from './AnalyzerPanel'

const output = fixtures.outputs[0]!
const request: AnalysisRequest = {
  printer_id: 1,
  plate_id: 1,
  all_plates: false,
  choices: {
    nozzles: [{ size: '0.4', flow: 'standard' }],
    tier: 'standard',
    bed_type: 'Textured PEI Plate',
  },
}

/** Answer the run with these findings, sorted and counted as the backend does. */
function reportWith(diagnostics: AnalyzerDiagnostic[], extra: object = {}) {
  server.use(
    http.post('/api/v1/analyzers/run', () =>
      HttpResponse.json({ ...analysisReport(output, request, diagnostics), ...extra }),
    ),
  )
}

function renderPanel(props: { allPlates?: boolean; request?: AnalysisRequest } = {}) {
  return renderPage(<AnalyzerPanel target={{ output_id: output.id }} request={request} {...props} />)
}

// jsdom draws no WebGL: the scene shows which places it marks.
vi.mock('./PlateScene', () => ({
  PlateScene: ({ url, marks }: { url: string; marks?: { boxes: { centre: number[] }[]; active: number } }) => (
    <div data-testid="plate-scene" data-url={url} data-active={JSON.stringify(marks?.boxes[marks.active]?.centre)} />
  ),
}))

describe('AnalyzerPanel', () => {
  it('lists each finding with its severity, code, message, location and cited sources', async () => {
    renderPanel()
    expect(await screen.findByTestId('checks-headline')).toHaveTextContent('2 suggestions')

    const overhang = screen.getByTestId('diagnostic-SB1003')
    expect(overhang).toHaveTextContent('Suggestion')
    expect(overhang).toHaveTextContent('SB1003')
    expect(overhang).toHaveTextContent('Overhangs past the support threshold')
    expect(overhang).toHaveTextContent(/38 mm² of overhang/)
    expect(overhang).toHaveTextContent('Where: a 18.0 × 8.0 × 1.0 mm region')

    const link = within(overhang).getByRole('link', {
      name: 'Bambu Studio PrintConfig.cpp: support_threshold_angle',
    })
    expect(link).toHaveAttribute('href', overhangDiagnostic.sources[0]!.url)
    // A new tab: inside Bambuddy's sandboxed iframe a same-frame link would replace the app.
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(overhang).toHaveTextContent(
      'Support will be generated for overhangs whose slope angle is below the threshold.',
    )

    expect(screen.getByTestId('diagnostic-SB1002:part-2')).toHaveTextContent(
      'Where: Part 2 (Black) · 3 located edges',
    )
  })

  it('lists a crashed analyzer as a finding of its own', async () => {
    reportWith([crashedDiagnostic('SB2001', 'Silk PLA'), openEdgesDiagnostic])
    renderPanel()
    const crashed = await screen.findByTestId('diagnostic-SB0001:SB2001')
    expect(crashed).toHaveTextContent('Warning')
    expect(crashed).toHaveTextContent('An analyzer failed')
    expect(crashed).toHaveTextContent('SB2001 (Silk PLA) failed and did not run: ValueError.')
    expect(crashed).toHaveTextContent('Where: The analyzer itself')
    expect(within(crashed).getByRole('link', { name: '#284 Print analyzers & fixers' })).toBeVisible()
  })

  it('says a problem is advisory, and never that it blocks Print', async () => {
    reportWith([{ ...openEdgesDiagnostic, id: 'SB1001', key: 'SB1001:part-2', severity: 'error' }])
    renderPanel()
    expect(await screen.findByTestId('checks-headline')).toHaveTextContent('1 problem')
    expect(screen.getByTestId('diagnostic-SB1001:part-2')).toHaveTextContent('Problem')
    expect(screen.getByTestId('print-checks')).toHaveTextContent(/none of these stops Print/)
  })

  it('shows a run that failed, and runs again on request', async () => {
    // Failing until the test says otherwise: the socket's resync on subscribing reads too.
    let failing = true
    server.use(
      http.post('/api/v1/analyzers/run', () => {
        return failing
          ? HttpResponse.json(
              { title: 'Internal Server Error', status: 500, detail: 'the geometry cache is corrupt' },
              { status: 500 },
            )
          : HttpResponse.json(analysisReport(output, request))
      }),
    )
    const { user } = renderPanel()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The checks could not run: the geometry cache is corrupt',
    )
    failing = false
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByTestId('diagnostic-SB1003')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says which checks were skipped and why', async () => {
    reportWith([], {
      skipped: [
        {
          id: 'SB3002',
          title: 'Not enough filament',
          missing: [{ name: 'inventory', available: false, reason: 'the output is not uploaded yet' }],
        },
      ],
    })
    const { user } = renderPanel()
    expect(await screen.findByTestId('checks-headline')).toHaveTextContent('Nothing to report')
    await user.click(screen.getByText('1 check did not run'))
    expect(screen.getByTestId('checks-skipped')).toHaveTextContent(
      'SB3002 Not enough filament: the output is not uploaded yet',
    )
  })

  it('lists each place of a finding that has several, the rest folded (#10195)', async () => {
    const place = (index: number): AnalyzerPlace => ({
      bbox: { min: [index, 3, index], max: [index + 2, 5, index + 0.2], size: [2, 2, 0.2] },
      centre: [index + 1, 4, index],
      height_mm: index,
      area_mm2: 4,
    })
    const floating: AnalyzerDiagnostic = {
      ...overhangDiagnostic,
      id: 'SB1005',
      key: 'SB1005',
      severity: 'warning',
      title: 'Parts of the model start in mid-air',
      message: '7 places in the model start in mid-air',
      location: {
        kind: 'mesh',
        bbox: { min: [1, 3, 1], max: [9, 5, 7.2], size: [8, 2, 6.2] },
        edges_truncated: false,
        places: [1, 2, 3, 4, 5, 6, 7].map(place),
      },
    }
    reportWith([floating])
    const { user } = renderPanel()
    const finding = await screen.findByTestId('diagnostic-SB1005')
    expect(finding).toHaveTextContent('Where: 7 located places · all inside a 8.0 × 2.0 × 6.2 mm region')
    const places = within(finding).getByTestId('places-SB1005')
    expect(within(places).getAllByRole('listitem')).toHaveLength(5)
    expect(places).toHaveTextContent('x 2.0, y 4.0, 1.0 mm above the bed · 2.0 × 2.0 × 0.2 mm')
    await user.click(within(places).getByText('2 more places'))
    expect(within(places).getAllByRole('listitem')).toHaveLength(7)
    expect(places).toHaveTextContent('x 8.0, y 4.0, 7.0 mm above the bed')
  })

  it("shows each place on the plate model, moved by the report's frame (#10230)", async () => {
    const floating: AnalyzerDiagnostic = {
      ...overhangDiagnostic,
      id: 'SB1005',
      key: 'SB1005',
      location: {
        kind: 'mesh',
        bbox: { min: [0, 0, 1], max: [10, 4, 3], size: [10, 4, 2] },
        edges_truncated: false,
        places: [
          { bbox: { min: [0, 0, 1], max: [2, 2, 1.2], size: [2, 2, 0.2] }, centre: [1, 1, 1], height_mm: 1, area_mm2: 4 },
          { bbox: { min: [8, 2, 3], max: [10, 4, 3.2], size: [2, 2, 0.2] }, centre: [9, 3, 3], height_mm: 3, area_mm2: 4 },
        ],
      },
    }
    reportWith([floating], { mesh_frame: { plate: 2, offset: [100, 50, 0] } })
    const { user } = renderPanel()
    const places = await screen.findByTestId('places-SB1005')
    await user.click(within(places).getByRole('button', { name: 'Show place 2 on the model' }))
    const dialog = await screen.findByRole('dialog', { name: 'Overhangs past the support threshold' })
    const scene = await within(dialog).findByTestId('plate-scene')
    expect(scene).toHaveAttribute('data-url', `/api/v1/outputs/${output.id}/preview.glb?plate=2`)
    // x + 100, z, −(y + 50), as the plate's GLB places the part.
    expect(scene).toHaveAttribute('data-active', JSON.stringify([109, 3.1, -53]))
    expect(within(dialog).getByTestId('place-view-text')).toHaveTextContent('Place 2 of 2: x 9.0, y 3.0')
    await user.click(within(dialog).getByRole('button', { name: 'Previous place' }))
    expect(scene).toHaveAttribute('data-active', JSON.stringify([101, 1.1, -51]))
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('offers no place on the model when the report has no frame for it (#10230)', async () => {
    reportWith([overhangDiagnostic], { mesh_frame: null })
    renderPanel()
    expect(await screen.findByTestId('diagnostic-SB1003')).toBeVisible()
    expect(screen.queryByRole('button', { name: /on the model/ })).toBeNull()
  })

  it("shows a mesh finding's one region on the model (#10230)", async () => {
    reportWith([overhangDiagnostic])
    const { user } = renderPanel()
    const finding = await screen.findByTestId('diagnostic-SB1003')
    await user.click(within(finding).getByRole('button', { name: 'Show this finding on the model' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByTestId('place-view-text')).toHaveTextContent('a 18.0 × 8.0 × 1.0 mm region')
    expect(within(dialog).queryByRole('button', { name: 'Next place' })).toBeNull()
  })

  it("shows a finding's one place on the model from its Where line (#10230)", async () => {
    const floating: AnalyzerDiagnostic = {
      ...overhangDiagnostic,
      id: 'SB1005',
      key: 'SB1005',
      location: {
        kind: 'mesh',
        bbox: { min: [8, 2, 3], max: [10, 4, 3.2], size: [2, 2, 0.2] },
        edges_truncated: false,
        places: [
          { bbox: { min: [8, 2, 3], max: [10, 4, 3.2], size: [2, 2, 0.2] }, centre: [9, 3, 3], height_mm: 3, area_mm2: 4 },
        ],
      },
    }
    reportWith([floating])
    const { user } = renderPanel()
    const finding = await screen.findByTestId('diagnostic-SB1005')
    await user.click(within(finding).getByRole('button', { name: 'Show this finding on the model' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByTestId('place-view-text')).toHaveTextContent('x 9.0, y 3.0')
    expect(within(dialog).getByTestId('place-view-text')).not.toHaveTextContent('Place 1 of 1')
  })

  it('says nothing about the mesh for a print that does not repair it (#10191)', async () => {
    renderPanel()
    expect(await screen.findByTestId('checks-headline')).toBeVisible()
    expect(screen.queryByTestId('checks-mesh')).toBeNull()
  })

  it('says the mesh checks judged the repaired mesh (#10191)', async () => {
    reportWith([overhangDiagnostic], { mesh: 'repaired' })
    renderPanel({ request: { ...request, repair_mesh: true } })
    expect(await screen.findByTestId('checks-mesh')).toHaveTextContent(MESH_REPAIRED_TEXT)
    expect(screen.getByTestId('diagnostic-SB1003')).toBeVisible()
  })

  it.each(['unavailable', 'layout', 'too_large', 'unreadable'] as const)(
    'says the findings are of the mesh as found when the repair did not run: %s (#10218)',
    async (skipped) => {
      reportWith([overhangDiagnostic], { mesh: 'not_repaired', mesh_skipped: skipped })
      renderPanel({ request: { ...request, repair_mesh: true } })
      const line = await screen.findByTestId('checks-mesh')
      expect(line).toHaveTextContent(MESH_NOT_REPAIRED_TEXT[skipped])
      expect(line).toHaveTextContent('of the mesh as found')
      expect(line).not.toHaveTextContent(MESH_REPAIRED_TEXT)
      // The file's own findings stay in view.
      expect(screen.getByTestId('diagnostic-SB1003')).toBeVisible()
    },
  )

  it('says the mesh was not repaired when the report names no reason (#10218)', async () => {
    reportWith([overhangDiagnostic], { mesh: 'not_repaired' })
    renderPanel({ request: { ...request, repair_mesh: true } })
    expect(await screen.findByTestId('checks-mesh')).toHaveTextContent(MESH_NOT_REPAIRED_FALLBACK)
  })

  it('waits for the repair and then shows the repaired mesh\u2019s findings (#10191)', async () => {
    let repaired = false
    const repairing = { ...request, repair_mesh: true }
    server.use(
      http.post('/api/v1/analyzers/run', () =>
        !repaired
          ? HttpResponse.json({
              ...analysisReport(output, repairing, []),
              mesh: 'repair_pending',
              skipped: [
                {
                  id: 'SB1001',
                  title: 'Open edges',
                  missing: [{ name: 'geometry', available: false, reason: 'the mesh repair is still running' }],
                },
              ],
            })
          : HttpResponse.json(analysisReport(output, repairing, [overhangDiagnostic])),
      ),
    )
    renderPanel({ request: repairing })
    expect(await screen.findByTestId('checks-mesh')).toHaveTextContent(MESH_REPAIR_PENDING_TEXT)
    expect(screen.queryByTestId('diagnostic-SB1001:part-2')).toBeNull()
    repaired = true
    // The run is read again by itself, and the repaired mesh's findings replace the line.
    expect(await screen.findByTestId('diagnostic-SB1003', undefined, { timeout: 5_000 })).toBeVisible()
    expect(screen.getByTestId('checks-mesh')).toHaveTextContent(MESH_REPAIRED_TEXT)
  })

  it('says the mesh is still measured, then shows its findings (#10194)', async () => {
    let measured = false
    server.use(
      http.post('/api/v1/analyzers/run', () =>
        !measured
          ? HttpResponse.json({
              ...analysisReport(output, request, []),
              geometry_pending: true,
              skipped: [
                {
                  id: 'SB1001',
                  title: 'Open edges',
                  missing: [{ name: 'geometry', available: false, reason: 'the mesh is still being measured' }],
                },
              ],
            })
          : HttpResponse.json(analysisReport(output, request, [overhangDiagnostic])),
      ),
    )
    renderPanel({ request })
    expect(await screen.findByTestId('checks-measuring')).toHaveTextContent(MESH_MEASURING_TEXT)
    expect(MESH_MEASURING_TEXT).not.toMatch(/minute|second/)
    expect(screen.queryByTestId('diagnostic-SB1003')).toBeNull()
    measured = true
    // The run is read again by itself, and the findings replace the line.
    expect(await screen.findByTestId('diagnostic-SB1003', undefined, { timeout: 5_000 })).toBeVisible()
    expect(screen.queryByTestId('checks-measuring')).toBeNull()
  })

  it('says plate fit is still checked, then shows the report without the line (#10293)', async () => {
    let fitted = false
    server.use(
      http.post('/api/v1/analyzers/run', () =>
        !fitted
          ? HttpResponse.json({
              ...analysisReport(output, request, []),
              plate_fit_pending: true,
              skipped: [
                {
                  id: 'SB4001',
                  title: 'Does not fit the plate',
                  missing: [{ name: 'plate', available: false, reason: 'the file is still laid out for the printer' }],
                },
              ],
            })
          : HttpResponse.json(analysisReport(output, request, [overhangDiagnostic])),
      ),
    )
    renderPanel({ request })
    expect(await screen.findByTestId('checks-fitting')).toHaveTextContent(PLATE_FIT_PENDING_TEXT)
    fitted = true
    // The run is read again by itself.
    expect(await screen.findByTestId('diagnostic-SB1003', undefined, { timeout: 5_000 })).toBeVisible()
    expect(screen.queryByTestId('checks-fitting')).toBeNull()
  })

  it('sets suppressed and hidden findings aside, with the reason and the scope', async () => {
    reportWith([
      overhangDiagnostic,
      {
        ...openEdgesDiagnostic,
        status: 'suppressed',
        decision: {
          stale: false,
          decision: {
            id: 'f'.repeat(32),
            diagnostic_id: 'SB1002',
            instance: 'SB1002:part-2',
            kind: 'suppress',
            scope: { kind: 'template', key: 'name-keychain' },
            reason: 'the seam is inside the ring',
            enforced: false,
          },
        },
      },
    ])
    const { user } = renderPanel()
    await screen.findByTestId('diagnostic-SB1003')
    expect(screen.queryByTestId('diagnostic-SB1002:part-2')).toBeNull()
    await user.click(screen.getByText('1 not shown'))
    expect(screen.getByTestId('checks-set-aside')).toHaveTextContent(
      'SB1002 Open edges — suppressed for This template: the seam is inside the ring',
    )
  })

  it('names the plate the mesh checks read when every plate is printed', async () => {
    renderPanel({ allPlates: true })
    await screen.findByTestId('diagnostic-SB1003')
    expect(screen.getByTestId('print-checks')).toHaveTextContent(
      'The mesh checks read plate 1; the plate-fit and filament checks read every plate.',
    )
  })

  it('names the plate the mesh checks read when several plates are chosen (#3762 review)', async () => {
    // `allPlates` only shows the note (the dialog sets it for any print of more than one
    // plate); the plate and the "each chosen plate" wording come from the request.
    renderPanel({ allPlates: true, request: { ...request, plate_id: 2, plate_ids: [2, 3] } })
    await screen.findByTestId('diagnostic-SB1003')
    expect(screen.getByTestId('print-checks')).toHaveTextContent(
      'The mesh checks read plate 2; the plate-fit and filament checks read each chosen plate.',
    )
  })

  it('says why decisions were not applied when the store cannot be read', async () => {
    reportWith([overhangDiagnostic], {
      decisions_available: false,
      decisions_reason: 'the decision store cannot be reached (OperationalError)',
    })
    renderPanel()
    await waitFor(() =>
      expect(screen.getByTestId('print-checks')).toHaveTextContent(
        'the decision store cannot be reached (OperationalError)',
      ),
    )
  })
})
