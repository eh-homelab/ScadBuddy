import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import * as THREE from 'three'
import type { ReactNode } from 'react'
import { Route, Routes, useNavigate, useParams } from 'react-router'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../api/client'
import type { Job } from '../api/types'
import { resetBambuddyLinks, setBambuddyLinks } from '../lib/bambuddyLinks'
import type * as embed from '../lib/embed'
import { DownloadBlockedError, downloadBlob, isEmbedded, openExternal } from '../lib/embed'
import { recolourParts } from '../lib/partOpacity'
import { previewOpacity } from '../lib/rgba'
import { outputs, prints, versionIds } from '../mocks/fixtures'
import { PLATE_DOCUMENT, setPlateDocumentsServed } from '../mocks/features/plateDocuments'
import { addAssociation, setPrintLibraryFileServed, setPrintLibraryNative } from '../mocks/features/associations'
import { addMockLibraryFile } from '../mocks/features/library'
import type { PlateViewportProps } from '../components/plate/PlateViewport'
import { partLook } from '../components/plate/plateModel'
import { mockSettings, setMockSettings } from '../mocks/handlers'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { PrintDetailPage } from './PrintDetailPage'

// WebGL does not exist in jsdom: the viewer is a stand-in that says what it was given.
vi.mock('../components/Preview', () => ({
  Preview: ({ job, leading }: { job?: Job; leading?: ReactNode }) => (
    <div data-testid="preview" data-url={job?.preview_url ?? ''}>
      {leading}
    </div>
  ),
}))

// #8639 — the print as printed: a stand-in that says which mesh and which colours it was given.
vi.mock('../components/print/PlateScene', () => ({
  PlateScene: ({ url, colors }: { url: string; colors: Map<string, string> }) => (
    <div data-testid="plate-scene" data-url={url} data-colors={JSON.stringify([...colors])} />
  ),
}))

// #6277 — the plate viewer: a stand-in that says each part and the colour of each slot.
vi.mock('../components/plate/PlateViewport', () => ({
  PlateViewport: ({ doc, objects }: PlateViewportProps) => (
    <div data-testid="plate-viewport" data-filaments={JSON.stringify(doc.filaments)}>
      {objects.flatMap(({ parts }) =>
        parts.map((part) => (
          <span key={part.id} data-slot={part.slot} data-opacity={partLook(doc, part).opacity}>
            {part.name}
          </span>
        )),
      )}
    </div>
  ),
}))

vi.mock('../lib/embed', async (original) => ({
  ...(await original<typeof embed>()),
  downloadBlob: vi.fn(async (load: () => Promise<Blob>) => {
    await load()
  }),
  openExternal: vi.fn(),
  isEmbedded: vi.fn(() => false),
}))

const REAGAN = outputs[0]!.id
const WORKSHOP = outputs[2]!.id

function render(archiveId: number | string) {
  return renderPage(
    <Routes>
      <Route path="/history/:archiveId" element={<PrintDetailPage />} />
      <Route path="/edit/:outputId" element={<Landed name="edit" />} />
      <Route path="/m/:slug" element={<Landed name="model" />} />
      <Route path="/m/:slug/versions" element={<Landed name="versions" />} />
    </Routes>,
    { route: `/history/${archiveId}` },
  )
}

/** Goes to another print while the detail page stays mounted. */
function NextPrint() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => void navigate('/history/91')}>
      Next print
    </button>
  )
}

function Landed({ name }: { name: string }) {
  const params = useParams()
  return <div data-testid="landed">{`${name}:${Object.values(params).join('/')}`}</div>
}

async function section(name: string): Promise<HTMLElement> {
  return await screen.findByRole('region', { name })
}

beforeEach(() => {
  vi.mocked(downloadBlob).mockReset()
  vi.mocked(downloadBlob).mockImplementation(async (load) => {
    await load()
  })
  vi.mocked(openExternal).mockClear()
  vi.mocked(isEmbedded).mockReturnValue(false)
})

describe('PrintDetailPage (#311)', () => {
  it('shows the outcome: status, times, filament, cost, printer and runs', async () => {
    render(35)
    const outcome = await section('Outcome')
    const facts = within(outcome.querySelector('dl') as HTMLElement)
    expect(facts.getByText('Succeeded')).toBeInTheDocument() // as the list's badge says it
    expect(facts.getByText('3DP-31B-598')).toBeInTheDocument()
    expect(facts.getByText('1h 47m')).toBeInTheDocument() // actual 6437 s
    expect(facts.getByText('1h 34m')).toBeInTheDocument() // estimate 5647 s
    expect(facts.getByText('16.36 g PLA')).toBeInTheDocument()
    expect(facts.getByText('0.43')).toBeInTheDocument()
    const runs = within(outcome).getByRole('list', { name: 'Runs' })
    expect(within(runs).getAllByRole('listitem')).toHaveLength(2)
    expect(runs).toHaveTextContent('Cancelled')
  })

  it('numbers a printer Bambuddy gave no name for as the list does (#2363)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/:id', () =>
        HttpResponse.json({ ...done, printer_id: 3, printer_name: null, outcome: { ...done.outcome, printer_id: 3, printer_name: null } }),
      ),
    )
    render(35)
    const outcome = await section('Outcome')
    const facts = within(outcome.querySelector('dl') as HTMLElement)
    expect(facts.getByText('Printer 3')).toBeInTheDocument()
    expect(facts.queryByText('#3')).not.toBeInTheDocument()
  })

  it('shows what the sliced file says, slot by slot (#1860)', async () => {
    render(35)
    const slicing = await section('Slicing')
    const facts = within(slicing.querySelector('dl') as HTMLElement)
    expect(facts.getByText('H2C')).toBeInTheDocument()
    expect(facts.getByText('Textured PEI Plate')).toBeInTheDocument()
    expect(facts.getByText('86')).toBeInTheDocument()
    expect(facts.getByText('230 °C')).toBeInTheDocument()
    // Not length()'s one decimal, which showed 0.08 mm as 0.1 mm.
    expect(facts.getByText('0.08 mm')).toBeInTheDocument()
    expect(facts.getByText('0.4 mm')).toBeInTheDocument()
    expect(facts.getByText('3.57 m')).toBeInTheDocument()
    const slots = within(slicing).getByRole('list', { name: 'Filament by slot' })
    expect(within(slots).getAllByRole('listitem').map((slot) => slot.textContent)).toEqual([
      'Slot 1PLA11.34 g',
      'Slot 2PLA5.02 g',
    ])
    expect(within(slots).getByRole('img', { name: '#FF9425' })).toBeInTheDocument()
  })

  it('shows Bambuddy’s bookkeeping and every other field it has (#1860)', async () => {
    const { user } = render(35)
    const record = await section('In Bambuddy')
    expect(record).toHaveTextContent('3 keychains')
    expect(record).toHaveTextContent('87.7%')
    expect(record).toHaveTextContent('1 succeeded, 0 failed')
    await user.click(within(record).getByText('All other fields (2)'))
    expect(within(record).getByLabelText('All other fields')).toHaveTextContent('original_archive_id—')
  })

  it('rounds a time accuracy Bambuddy answers as a long float', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, record: { ...done.record!, time_accuracy_percent: 87.666666 } }),
      ),
    )
    render(35)
    const record = await section('In Bambuddy')
    expect(record).toHaveTextContent('87.7%')
    expect(record).not.toHaveTextContent('87.666666')
  })

  it('paints only a hex colour as a swatch (#1860)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          slicing: {
            ...done.slicing!,
            filament_slots: [{ slot_id: 1, used_grams: 1, filament_type: 'PLA', color: 'url(https://x.example/t.png)' }],
          },
        }),
      ),
    )
    render(35)
    const slots = within(await section('Slicing')).getByRole('list', { name: 'Filament by slot' })
    expect(within(slots).getByRole('img', { name: 'url(https://x.example/t.png)' })).not.toHaveAttribute('style')
  })

  it('rounds Bambuddy’s amounts, names whose currency the cost is in, and opens its links (#1860 review)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          record: {
            ...done.record!,
            filament_actual_grams: 16.300000001,
            energy_kwh: 0.123456,
            energy_cost: 0.5,
            makerworld_url: 'https://makerworld.com/en/models/1',
            external_url: 'javascript:alert(1)',
          },
        }),
      ),
    )
    const { user } = render(35)
    const record = await section('In Bambuddy')
    expect(record).toHaveTextContent('16.3 g')
    expect(record).not.toHaveTextContent('16.300000001')
    expect(record).toHaveTextContent('0.12 kWh')
    expect(record).toHaveTextContent("0.50 (in Bambuddy's currency)")
    await user.click(within(record).getByRole('button', { name: 'https://makerworld.com/en/models/1' }))
    expect(openExternal).toHaveBeenCalledWith('https://makerworld.com/en/models/1')
    expect(within(record).queryByRole('button', { name: 'javascript:alert(1)' })).toBeNull()
    expect(record).toHaveTextContent('javascript:alert(1)')
  })

  it('says why a library print has no provenance (#1860)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, output_id: null, slug: null, library_file_id: 89, provenance: null }),
      ),
    )
    render(35)
    expect(await section('Provenance')).toHaveTextContent('Printed from a Bambuddy library file, not a ScadBuddy template')
  })

  it('names the library file a print was imported onto, never "null" (#8296)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    const imported = {
      archive_id: 35,
      subject: 'library:1000001802',
      slug: null,
      source: 'archive',
      library_file_id: 1000001802,
      printer_id: null,
      printer_path: null,
      filename: 'Sunlu_Spool_Adapter_V3.gcode.3mf',
      size: null,
      sha256: null,
      content_hash: null,
      created_model: false,
      imported_at: null,
    }
    const library = { ...done, output_id: null, slug: null, provenance: null, imported, library_file_id: 1000001802 }
    server.use(
      http.get('/api/v1/prints/35', () => HttpResponse.json({ ...library, library_file_name: 'Sunlu_Spool_Adapter_V3.3mf' })),
    )
    const { unmount } = render(35)
    const provenance = await section('Provenance')
    expect(provenance).toHaveTextContent(
      "Imported onto the library file Sunlu_Spool_Adapter_V3.3mf from the archive's file Sunlu_Spool_Adapter_V3.gcode.3mf.",
    )
    expect(provenance).not.toHaveTextContent('null')
    unmount()

    // The print's file name belongs to the print's file: an import onto another file is named by its id.
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...library, library_file_id: 7, library_file_name: 'Other.3mf' }),
      ),
    )
    const other = render(35)
    const elsewhere = await section('Provenance')
    expect(elsewhere).toHaveTextContent("Imported onto the library file #1000001802 from the archive's file Sunlu_Spool_Adapter_V3.gcode.3mf.")
    expect(elsewhere).not.toHaveTextContent('Other.3mf')
    other.unmount()

    // With neither a model nor a file to name, the sentence leaves the "onto" part out.
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...library, library_file_id: null, library_file_name: null, imported: { ...imported, library_file_id: null } }),
      ),
    )
    render(35)
    const bare = await section('Provenance')
    expect(bare).toHaveTextContent("Imported from the archive's file Sunlu_Spool_Adapter_V3.gcode.3mf.")
    expect(bare).not.toHaveTextContent('null')
  })

  it('names the model a print was imported onto (#4698)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          provenance: null,
          imported: {
            archive_id: 35,
            subject: 'model:spool-adapter',
            slug: 'spool-adapter',
            source: 'printer',
            library_file_id: null,
            printer_id: 1,
            printer_path: '/cache/a.3mf',
            filename: 'a.3mf',
            size: null,
            sha256: null,
            content_hash: null,
            created_model: false,
            imported_at: null,
          },
        }),
      ),
    )
    render(35)
    expect(await section('Provenance')).toHaveTextContent("Imported onto spool-adapter from the printer's file a.3mf.")
  })

  it('marks a run whose filament reading is not believed (#950)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    const [, last] = done.outcome.runs
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          outcome: {
            ...done.outcome,
            runs: [{ ...last!, filament_used_grams: 1004.2, cost: 0.43, filament_reading_suspect: true }],
          },
        }),
      ),
    )
    render(35)
    const outcome = await section('Outcome')
    const runs = within(outcome).getByRole('list', { name: 'Runs' })
    const reading = within(runs).getByText('1004.2 g, not this print\'s')
    expect(reading).toHaveAccessibleDescription(expect.stringContaining('not used for the cost'))
    // Its tooltip opens from the keyboard too (#3674 review).
    act(() => reading.focus())
    expect(await screen.findByRole('tooltip')).toHaveTextContent('not used for the cost')
  })

  it('shows why a failed print failed', async () => {
    render(36)
    const outcome = await section('Outcome')
    expect(within(outcome).getByText('Failed')).toBeInTheDocument()
    expect(within(outcome).getByText('Spaghetti detected')).toBeInTheDocument()
  })

  it('shows the provenance: template, revision linked to Versions, and the parameters', async () => {
    const { user } = render(35)
    const provenance = await section('Provenance')
    const params = within(provenance).getByRole('table', { name: 'Parameters' })
    expect(within(params).getByText('name')).toBeInTheDocument()
    expect(within(params).getByText('Reagan')).toBeInTheDocument()
    await user.click(within(provenance).getByRole('link', { name: versionIds.edited.slice(0, 7) }))
    expect(await screen.findByTestId('landed')).toHaveTextContent('versions:name-keychain')
  })

  it('shows a library file print without a template, parameters or ScadBuddy files (#976)', async () => {
    const base = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/90', () =>
        HttpResponse.json({
          ...base,
          archive_id: 90,
          output_id: null,
          slug: null,
          library_file_id: 89,
          library_file_name: null,
          output_name: 'Bambu Spool Lock',
          params_diff: null,
          provenance: null,
          files: base.files.filter((file) => file.kind === 'sliced' || file.kind === 'source'),
          links: { ...base.links, customize_url: null },
        }),
      ),
    )
    render(90)
    expect(await screen.findByRole('heading', { name: 'Bambu Spool Lock' })).toBeInTheDocument()
    // #1755 — with no name for the file (gone from Bambuddy), the breadcrumb says what it
    // was, and still leads to every print of it.
    expect(screen.getByRole('link', { name: 'Bambuddy library file' })).toHaveAttribute('href', '/history?file=89')
    // #1860 — the section says why it is empty.
    expect(screen.getByRole('region', { name: 'Provenance' })).toHaveTextContent('not a ScadBuddy template')
    expect(screen.queryByRole('link', { name: 'Customize from this' })).not.toBeInTheDocument()
    // No preview mesh in its files: no render section of any kind.
    for (const name of ['As printed', 'Design render', 'Library file']) {
      expect(screen.queryByRole('region', { name })).not.toBeInTheDocument()
    }
    const files = await section('Files')
    expect(within(files).getByText('Sliced file')).toBeInTheDocument()
    expect(within(files).queryByText('Parameters')).not.toBeInTheDocument()
  })

  it('shows a library print’s plate beside it and lists the library file (#1753)', async () => {
    const base = prints.find((print) => print.archive_id === 35)!
    const preview = '/api/v1/print/library/89/preview.glb?plate=2'
    server.use(
      http.get('/api/v1/prints/90', () =>
        HttpResponse.json({
          ...base,
          archive_id: 90,
          output_id: null,
          slug: null,
          library_file_id: 89,
          output_name: 'Bambu Spool Lock',
          params_diff: null,
          provenance: null,
          files: [
            { kind: 'library_file', name: 'spool-lock.3mf', size: 1234, url: '/api/v1/print/library/89/file' },
            { kind: 'preview_glb', name: 'spool-lock.glb', size: null, url: preview },
            ...base.files.filter((file) => file.kind === 'sliced'),
          ],
          links: { ...base.links, customize_url: null },
        }),
      ),
    )
    const { user } = render(90)
    // #2731 — the plate's image first: its mesh can be megabytes, loaded only when asked.
    const plate = await section('Library file')
    expect(within(plate).getByRole('img', { name: 'Plate 2 of the library file' })).toHaveAttribute(
      'src',
      '/api/v1/print/library/89/plates/2/thumbnail',
    )
    expect(screen.queryByTestId('preview')).not.toBeInTheDocument()
    await user.click(within(plate).getByRole('button', { name: 'Show in 3D' }))
    expect(await screen.findByTestId('preview')).toHaveAttribute('data-url', preview)
    const files = await section('Files')
    expect(within(files).getByText('Library file')).toBeInTheDocument()
    expect(within(files).getByText('spool-lock.3mf')).toBeInTheDocument()
  })

  it('shows a library print’s plate from its document once asked, on the plate it printed (#6277)', async () => {
    setPlateDocumentsServed(true)
    const base = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/90', () =>
        HttpResponse.json({
          ...base,
          archive_id: 90,
          output_id: null,
          slug: null,
          library_file_id: 89,
          files: [{ kind: 'preview_glb', name: 'p.glb', size: null, url: '/api/v1/print/library/89/preview.glb?plate=2' }],
        }),
      ),
    )
    const { user } = render(90)
    const plate = await section('Library file')
    expect(within(plate).queryByTestId('plate-viewport')).not.toBeInTheDocument()
    await user.click(within(plate).getByRole('button', { name: 'Show in 3D' }))
    expect(await within(plate).findByTestId('plate-viewport')).toHaveTextContent('Peg')
    expect(within(plate).getByRole('button', { name: 'Plate 2' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('preview')).not.toBeInTheDocument()
  })

  it('finds a library print’s plate by its number when the file’s plate numbers have a gap (#10817)', async () => {
    setPlateDocumentsServed(true)
    const base = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/90', () =>
        HttpResponse.json({
          ...base,
          archive_id: 90,
          output_id: null,
          slug: null,
          library_file_id: 89,
          files: [{ kind: 'preview_glb', name: 'p.glb', size: null, url: '/api/v1/print/library/89/preview.glb?plate=2' }],
        }),
      ),
      // Plate 2 is the file's first plate: no plate 1, then plate 5. The document numbers
      // its plates as the file does (`DocPlate.index`, #10796).
      http.get('/api/v1/print/library/89/plates', () =>
        HttpResponse.json([
          { index: 2, has_thumbnail: true },
          { index: 5, has_thumbnail: true },
        ]),
      ),
      http.get('/api/v1/library/files/89/plate-document', () =>
        HttpResponse.json({
          ...PLATE_DOCUMENT,
          plates: PLATE_DOCUMENT.plates.map((plate, at) => ({ ...plate, index: [2, 5][at] })),
        }),
      ),
    )
    const { user } = render(90)
    const plate = await section('Library file')
    await user.click(within(plate).getByRole('button', { name: 'Show in 3D' }))
    expect(await within(plate).findByTestId('plate-viewport')).toHaveTextContent('Shell')
    expect(within(plate).getByRole('button', { name: 'Body and lid' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(plate).getByRole('button', { name: 'Plate 5' })).toHaveAttribute('aria-pressed', 'false')
  })

  it.each([
    { served: false, shown: 'preview' },
    { served: true, shown: 'plate-viewport' },
  ])('starts each library print on its image, even in the same mounted page (#2915, plate documents $served)', async ({ served, shown }) => {
    setPlateDocumentsServed(served)
    const base = prints.find((print) => print.archive_id === 35)!
    const libraryPrint = (archiveId: number, fileId: number) => ({
      ...base,
      archive_id: archiveId,
      output_id: null,
      slug: null,
      library_file_id: fileId,
      params_diff: null,
      provenance: null,
      files: [
        {
          kind: 'preview_glb',
          name: 'plate.glb',
          size: null,
          url: `/api/v1/print/library/${fileId}/preview.glb?plate=1`,
        },
      ],
      links: { ...base.links, customize_url: null },
    })
    server.use(
      http.get('/api/v1/prints/:id', ({ params }) =>
        HttpResponse.json(params['id'] === '90' ? libraryPrint(90, 89) : libraryPrint(91, 88)),
      ),
    )
    const { user } = renderPage(
      <Routes>
        <Route
          path="/history/:archiveId"
          element={
            <>
              <PrintDetailPage />
              <NextPrint />
            </>
          }
        />
      </Routes>,
      { route: '/history/90' },
    )
    await user.click(within(await section('Library file')).getByRole('button', { name: 'Show in 3D' }))
    expect(await screen.findByTestId(shown)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Next print' }))

    const plate = await screen.findByRole('img', { name: 'Plate 1 of the library file' })
    expect(plate).toHaveAttribute('src', '/api/v1/print/library/88/plates/1/thumbnail')
    expect(screen.queryByTestId(shown)).not.toBeInTheDocument()
  })

  it('shows a placeholder, not a broken image, for a plate image that will not load (#2915)', async () => {
    const base = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/90', () =>
        HttpResponse.json({
          ...base,
          archive_id: 90,
          output_id: null,
          slug: null,
          library_file_id: 89,
          params_diff: null,
          provenance: null,
          files: [
            { kind: 'preview_glb', name: 'p.glb', size: null, url: '/api/v1/print/library/89/preview.glb?plate=2' },
          ],
          links: { ...base.links, customize_url: null },
        }),
      ),
    )
    render(90)
    const plate = await section('Library file')
    fireEvent.error(within(plate).getByRole('img', { name: 'Plate 2 of the library file' }))

    expect(within(plate).queryByRole('img')).not.toBeInTheDocument()
    expect(within(plate).getByText('No image of plate 2')).toBeInTheDocument()
    expect(within(plate).getByRole('button', { name: 'Show in 3D' })).toBeInTheDocument()
  })

  it('links the template', async () => {
    const { user } = render(35)
    const provenance = await section('Provenance')
    await user.click(within(provenance).getByRole('link', { name: 'name-keychain' }))
    expect(await screen.findByTestId('landed')).toHaveTextContent('model:name-keychain')
  })

  it('shows the photos, timelapse and plate image in the gallery, and opens the lightbox', async () => {
    const { user } = render(35)
    const gallery = await section('Gallery')
    expect(within(gallery).getByText('1 of 3')).toBeInTheDocument()
    expect(within(gallery).getByTestId('play-badge-timelapse')).toBeInTheDocument()
    await user.click(within(gallery).getByRole('button', { name: 'Open Finish photo' }))
    await screen.findByRole('dialog', {}, { timeout: 3000 })
  })

  it('names the plate image by what the plate holds (#2055)', async () => {
    render(35)
    const gallery = await section('Gallery')
    const slides = within(gallery).getAllByRole('group')
    expect(within(slides.at(-1)!).getByRole('img')).toHaveAttribute('alt', 'Keychain as sliced')
  })

  it('leads the gallery with the finish photo, then the other photos', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          media: { ...done.media, photos: [{ name: 'a1b2c3d4.jpg', url: '/api/v1/prints/35/photos/a1b2c3d4.jpg' }] },
        }),
      ),
    )
    render(35)
    const gallery = await section('Gallery')
    const slides = within(gallery).getAllByRole('group')
    expect(within(slides[0]!).getByRole('img')).toHaveAttribute('alt', 'Finish photo')
    expect(within(slides[1]!).getByRole('img')).toHaveAttribute('alt', 'Photo 1')
    expect(within(gallery).getByText('1 of 4')).toBeInTheDocument()
  })

  it('shows the print in the colours it printed in, not the design colours (#8639)', async () => {
    // The output's design colours are #1B6CA8 and #E8532F; the sliced file printed its
    // slots 1 and 2 in #00629B and #FF9425 (`mocks/fixtures.ts` print 35).
    render(35)
    const printed = await section('As printed')
    const scene = await within(printed).findByTestId('plate-scene')
    expect(scene).toHaveAttribute('data-url', `/api/v1/outputs/${REAGAN}/preview.glb`)
    expect(JSON.parse(scene.getAttribute('data-colors')!)).toEqual([
      ['#1B6CA8', '#00629B'],
      ['#E8532F', '#FF9425'],
    ])
    expect(screen.queryByTestId('preview')).not.toBeInTheDocument()
    const remap = within(printed).getByRole('list', { name: 'Design colour to printed colour' })
    const rows = within(remap).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual(['Slot 1', 'Slot 2'])
    expect(printed).toHaveTextContent('in the colours the sliced file printed it in')
    expect(within(rows[0]!).getByRole('img', { name: 'Design #1B6CA8' })).toBeInTheDocument()
    expect(within(rows[0]!).getByRole('img', { name: 'Printed #00629B' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Design render' })).not.toBeInTheDocument()
  })

  it('draws the plate from its document in the colours it printed in, where core serves it (#6277)', async () => {
    setPlateDocumentsServed(true)
    render(35)
    const printed = await section('As printed')
    const viewport = await within(printed).findByTestId('plate-viewport')
    expect(JSON.parse(viewport.getAttribute('data-filaments')!)).toEqual(['#00629B', '#FF9425'])
    expect(within(printed).getByRole('list', { name: 'Objects in print order' })).toBeInTheDocument()
    expect(within(printed).queryByTestId('plate-scene')).not.toBeInTheDocument()
    // The slots' remap stays under the plate.
    expect(within(printed).getByRole('list', { name: 'Design colour to printed colour' })).toBeInTheDocument()
  })

  it('draws a slot printed in a translucent filament see-through (#9636)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    const slots = done.slicing!.filament_slots
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, slicing: { ...done.slicing!, filament_slots: [slots[0]!, { ...slots[1]!, color: '#ff942580' }] } }),
      ),
    )
    render(35)
    const printed = await section('As printed')
    const scene = await within(printed).findByTestId('plate-scene')
    const colors = new Map<string, string>(JSON.parse(scene.getAttribute('data-colors')!))
    expect(colors.get('#E8532F')).toBe('#FF942580')
    // What the real PlateScene does with that map: the part takes the slot's alpha.
    const material = new THREE.MeshStandardMaterial()
    material.userData.designColor = '#E8532F'
    material.userData.designOpacity = 1
    const part = new THREE.Mesh(new THREE.BoxGeometry(), material)
    recolourParts(part, colors)
    expect(material.opacity).toBeCloseTo(previewOpacity('#FF942580'))
    expect(material.opacity).toBeLessThan(1)
    expect(material.transparent).toBe(true)
    const rows = within(within(printed).getByRole('list', { name: 'Design colour to printed colour' })).getAllByRole('listitem')
    expect(within(rows[1]!).getByRole('img', { name: 'Printed #FF9425' })).toBeInTheDocument()
  })

  it('draws a translucent slot see-through in the plate viewer too (#9636, #6277)', async () => {
    setPlateDocumentsServed(true)
    const done = prints.find((print) => print.archive_id === 35)!
    const slots = done.slicing!.filament_slots
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, slicing: { ...done.slicing!, filament_slots: [slots[0]!, { ...slots[1]!, color: '#ff942580' }] } }),
      ),
    )
    render(35)
    const printed = await section('As printed')
    const viewport = await within(printed).findByTestId('plate-viewport')
    expect(JSON.parse(viewport.getAttribute('data-filaments')!)).toEqual(['#00629B', '#FF942580'])
    const opacities = Array.from(viewport.querySelectorAll('[data-slot="2"]'), (part) => Number(part.getAttribute('data-opacity')))
    expect(opacities.length).toBeGreaterThan(0)
    for (const opacity of opacities) expect(opacity).toBeCloseTo(previewOpacity('#FF942580'))
  })

  it.each([
    { served: true, shown: 'plate-viewport', hidden: 'preview' },
    { served: false, shown: 'preview', hidden: 'plate-viewport' },
  ])('draws the design render in the plate viewer only where core serves it (#10817, served $served)', async ({ served, shown, hidden }) => {
    setPlateDocumentsServed(served)
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(http.get('/api/v1/prints/35', () => HttpResponse.json({ ...done, slicing: null })))
    render(35)
    const design = await section('Design render')
    expect(await within(design).findByTestId(shown)).toBeInTheDocument()
    expect(within(design).queryByTestId(hidden)).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'As printed' })).not.toBeInTheDocument()
  })

  it('says the output could not be read, not that the printed colours are unknown (#9636)', async () => {
    server.use(http.get('/api/v1/outputs/:id', () => HttpResponse.json({ detail: 'boom' }, { status: 500 })))
    render(35)
    const design = await section('Design render')
    expect(await within(design).findByTestId('preview')).toHaveAttribute('data-url', `/api/v1/outputs/${REAGAN}/preview.glb`)
    expect(design).toHaveTextContent('ScadBuddy could not read the output, so it cannot show the colours it printed in.')
    expect(design).not.toHaveTextContent('are not known')
    expect(design).not.toHaveTextContent('was deleted')
    expect(screen.queryByTestId('plate-scene')).not.toBeInTheDocument()
  })

  it('says a deleted output was deleted, not that it could not be read (#9793)', async () => {
    server.use(http.get('/api/v1/outputs/:id', () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    render(35)
    const design = await section('Design render')
    expect(await within(design).findByTestId('preview')).toHaveAttribute('data-url', `/api/v1/outputs/${REAGAN}/preview.glb`)
    expect(design).toHaveTextContent('the output was deleted, so ScadBuddy cannot show the colours it printed in.')
    expect(design).not.toHaveTextContent('could not read the output')
    expect(screen.queryByTestId('plate-scene')).not.toBeInTheDocument()
  })

  it('shows a slot the sliced file does not list in its design colour, and says so (#8639)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, slicing: { ...done.slicing!, filament_slots: [done.slicing!.filament_slots[0]!] } }),
      ),
    )
    render(35)
    const printed = await section('As printed')
    const scene = await within(printed).findByTestId('plate-scene')
    expect(JSON.parse(scene.getAttribute('data-colors')!)).toEqual([['#1B6CA8', '#00629B']])
    const rows = within(within(printed).getByRole('list', { name: 'Design colour to printed colour' })).getAllByRole('listitem')
    expect(rows[1]).toHaveTextContent('Slot 2')
    expect(rows[1]).toHaveTextContent('not in the sliced file')
  })

  it.each([
    ['the print has no slicing record', { slicing: null }],
    ['its sliced file lists no slots', { slicing: { filament_slots: [] } }],
  ])('labels the design render as such when %s (#8639)', async (_, change) => {
    const done = prints.find((print) => print.archive_id === 35)!
    const slicing = change.slicing === null ? null : { ...done.slicing!, ...change.slicing }
    server.use(http.get('/api/v1/prints/35', () => HttpResponse.json({ ...done, slicing })))
    render(35)
    const design = await section('Design render')
    expect(await within(design).findByTestId('preview')).toHaveAttribute(
      'data-url',
      `/api/v1/outputs/${REAGAN}/preview.glb`,
    )
    expect(design).toHaveTextContent("In the design's colours: the colours it printed in are not known.")
    expect(screen.queryByTestId('plate-scene')).not.toBeInTheDocument()
  })

  it('plays the timelapse from the proxy, and its frames seek it', async () => {
    const { user } = render(35)
    const timelapse = await section('Timelapse')
    const video = timelapse.querySelector('video') as HTMLVideoElement
    expect(video).toHaveAttribute('src', '/api/v1/prints/35/timelapse')
    // ScadBuddy's own controls, not the browser's, which a zoom would scale (#11644).
    expect(video).not.toHaveAttribute('controls')
    expect(within(timelapse).getByRole('button', { name: 'Play' })).toBeEnabled()
    expect(video).toHaveAttribute('playsinline')
    // #2512 — the still by URL, never base64 in the detail's JSON.
    expect(video).toHaveAttribute('poster', '/api/v1/prints/35/timelapse/frames/0')
    video.currentTime = 3
    await user.click(await within(timelapse).findByRole('button', { name: 'Go to 0:00' }))
    expect(video.currentTime).toBe(0)
    expect(within(timelapse).getByText(/1680×1080/)).toBeInTheDocument()
  })

  it('shows the print before the timelapse stills arrive, then shows them (#2360)', async () => {
    let release: () => void = () => undefined
    const arrived = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/v1/prints/:archiveId/timelapse/frames', async () => {
        await arrived
        return HttpResponse.json({
          info: null,
          frames: [
            { timestamp: 0, url: '/api/v1/prints/35/timelapse/frames/0' },
            { timestamp: 2, url: '/api/v1/prints/35/timelapse/frames/1' },
          ],
        })
      }),
    )
    render(35)
    const timelapse = await section('Timelapse')
    expect(timelapse.querySelector('video')).toHaveAttribute('poster', '/api/v1/prints/35/timelapse/frames/0')
    expect(within(timelapse).queryByRole('list', { name: 'Timelapse frames' })).not.toBeInTheDocument()
    release()
    const strip = await within(timelapse).findByRole('list', { name: 'Timelapse frames' })
    expect(within(strip).getByRole('button', { name: 'Go to 0:02' }).querySelector('img')).toHaveAttribute(
      'src',
      '/api/v1/prints/35/timelapse/frames/1',
    )
  })

  it('lists every file with its size and downloads it as a blob', async () => {
    const requested: string[] = []
    server.events.on('request:start', ({ request }) => requested.push(new URL(request.url).pathname))
    const { user } = render(35)
    const files = await section('Files')
    const rows = within(files).getAllByRole('listitem')
    // The editable 3MF, its preview mesh, the sliced file, the parameters, then (#894)
    // the finish photo and the timelapse.
    expect(rows).toHaveLength(6)
    expect(rows[0]).toHaveTextContent('Editable model (3MF)')
    expect(rows[0]).toHaveTextContent('48 kB')
    expect(rows[2]).toHaveTextContent('Sliced file')
    expect(rows[2]).toHaveTextContent('2.1 MB')

    await user.click(within(rows[2]!).getByRole('button', { name: /Download/ }))
    await waitFor(() =>
      expect(downloadBlob).toHaveBeenCalledWith(expect.any(Function), 'name-keychain-reagan.gcode.3mf'),
    )
    expect(requested).toContain('/api/v1/prints/35/files/sliced')
    server.events.removeAllListeners()
  })

  it('saves the timelapse from its URL under its own extension, not through memory (#3107)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          media: { ...done.media, timelapse: { ...done.media.timelapse!, filename: 'print-35-timelapse.avi' } },
        }),
      ),
    )
    const clicked: { href: string; download: string }[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.getAttribute('href') ?? '', download: this.download })
    })
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: 'Download print-35-timelapse.avi' }))

    expect(clicked).toEqual([{ href: '/api/v1/prints/35/timelapse', download: 'print-35-timelapse.avi' }])
    expect(downloadBlob).not.toHaveBeenCalled()

    // In Bambuddy's frame the sandbox drops that: the popup's path, as for any file.
    vi.mocked(isEmbedded).mockReturnValue(true)
    await user.click(within(files).getByRole('button', { name: 'Download print-35-timelapse.avi' }))
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(expect.any(Function), 'print-35-timelapse.avi'))
    expect(clicked).toHaveLength(1)
    click.mockRestore()
  })

  it('reads the output once to open the editable 3MF with its mesh (#3108)', async () => {
    const read = vi.spyOn(api, 'getOutput')
    const { user } = render(35)
    const files = await section('Files')
    // The page reads it too, for itself: only what the dialog reads is counted.
    const before = read.mock.calls.length
    await user.click(within(files).getByRole('button', { name: /^Editable model \(3MF\), .*, open$/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Editable model (3MF)' })
    expect(await within(dialog).findByTestId('preview')).toBeInTheDocument()
    expect(read.mock.calls.slice(before).filter(([id]) => id === REAGAN)).toHaveLength(1)
    read.mockRestore()
  })

  it("says a slicer project's view is the print's slicing, not the file's (#3108)", async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          files: [...done.files, { kind: 'source', name: 'keychain.3mf', size: 1000, url: '/api/v1/prints/35/files/source' }],
        }),
      ),
    )
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: /^Sliced file, .*, open$/ }))
    let dialog = await screen.findByRole('dialog', { name: 'Sliced file' })
    expect(within(dialog).queryByText('How this print was sliced')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    await user.click(within(files).getByRole('button', { name: /^Slicer project \(3MF\), .*, open$/ }))
    dialog = await screen.findByRole('dialog', { name: 'Slicer project (3MF)' })
    expect(within(dialog).getByText('How this print was sliced')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Slicing summary')).toBeInTheDocument()
  })

  it('gives each file an icon of its kind, a friendly label over its name, and a download of its own (#894)', async () => {
    render(35)
    const files = await section('Files')
    const rows = within(files).getAllByRole('listitem')
    expect(rows.map((row) => row.querySelector('[data-testid^="file-icon-"]')?.getAttribute('data-testid'))).toEqual([
      'file-icon-output_3mf',
      'file-icon-preview_glb',
      'file-icon-sliced',
      'file-icon-parameters',
      'file-icon-photo',
      'file-icon-timelapse',
    ])
    expect(
      within(rows[1]!).getByRole('button', { name: '3D preview, name-keychain-reagan.glb, open' }),
    ).toBeInTheDocument()
    expect(within(rows[1]!).getByRole('button', { name: 'Download name-keychain-reagan.glb' })).toBeInTheDocument()
  })

  it('opens a file in the app without downloading it (#894)', async () => {
    const { user } = render(35)
    const files = await section('Files')
    const open = (name: RegExp) => user.click(within(files).getByRole('button', { name }))

    await open(/^3D preview, .*, open$/)
    let dialog = await screen.findByRole('dialog', { name: '3D preview' })
    expect(await within(dialog).findByTestId('preview')).toHaveAttribute('data-url', `/api/v1/outputs/${REAGAN}/preview.glb`)
    await user.keyboard('{Escape}')

    await open(/^Sliced file, .*, open$/)
    dialog = await screen.findByRole('dialog', { name: 'Sliced file' })
    expect(within(dialog).getByRole('img', { name: 'Keychain' })).toHaveAttribute('src', '/api/v1/prints/35/plates/1/thumbnail')
    expect(within(dialog).getByLabelText('Slicing summary')).toHaveTextContent('Slot 2PLA · 5.02 g')
    await user.keyboard('{Escape}')

    await open(/^Parameters, .*, open$/)
    dialog = await screen.findByRole('dialog', { name: 'Parameters' })
    const table = within(dialog).getByRole('table', { name: 'Parameters' })
    expect(within(table).getByText('(changed from the default)', { exact: false })).toBeInTheDocument()
    await user.keyboard('{Escape}')

    await open(/^Photo, .*, open$/)
    dialog = await screen.findByRole('dialog', { name: 'Photo' })
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', expect.stringContaining('/api/v1/prints/35/photos/'))
    await user.keyboard('{Escape}')

    await open(/^Timelapse, .*, open$/)
    dialog = await screen.findByRole('dialog', { name: 'Timelapse' })
    expect(within(dialog).getByRole('group', { name: 'Timelapse' }).querySelector('video')).toHaveAttribute('src', '/api/v1/prints/35/timelapse')
    expect(downloadBlob).not.toHaveBeenCalled()
  })

  it('opens the editable 3MF: its mesh and colours, and its plates only when there are several (#894)', async () => {
    const { user } = render(35)
    const files = await section('Files')
    const open = () => user.click(within(files).getByRole('button', { name: /^Editable model \(3MF\), .*, open$/ }))

    await open()
    let dialog = await screen.findByRole('dialog', { name: 'Editable model (3MF)' })
    expect(await within(dialog).findByTestId('preview')).toHaveAttribute('data-url', `/api/v1/outputs/${REAGAN}/preview.glb`)
    const colours = outputs[0]!.colors ?? []
    expect(colours.length).toBeGreaterThan(0)
    for (const colour of colours) expect(dialog.querySelector(`[data-colour="${colour.toUpperCase()}FF"]`)).not.toBeNull()
    expect(within(dialog).queryByRole('list', { name: 'Plates' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true },
          { index: 2, has_thumbnail: true },
        ]),
      ),
    )
    await open()
    dialog = await screen.findByRole('dialog', { name: 'Editable model (3MF)' })
    const plates = await within(dialog).findByRole('list', { name: 'Plates' })
    expect(within(plates).getAllByRole('img').map((img) => img.getAttribute('src'))).toEqual([
      `/api/v1/outputs/${REAGAN}/plates/1/thumbnail`,
      `/api/v1/outputs/${REAGAN}/plates/2/thumbnail`,
    ])
  })

  it("opens the editable 3MF in the plate viewer where core serves its plate document, else its mesh (#6277)", async () => {
    setPlateDocumentsServed(true)
    const { user } = render(35)
    const files = await section('Files')
    const open = () => user.click(within(files).getByRole('button', { name: /^Editable model \(3MF\), .*, open$/ }))

    await open()
    let dialog = await screen.findByRole('dialog', { name: 'Editable model (3MF)' })
    expect(await within(dialog).findByTestId('plate-viewport')).toBeInTheDocument()
    expect(within(dialog).getByRole('list', { name: 'Objects in print order' })).toBeInTheDocument()
    expect(within(dialog).queryByTestId('preview')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    setPlateDocumentsServed(false)
    await open()
    dialog = await screen.findByRole('dialog', { name: 'Editable model (3MF)' })
    expect(await within(dialog).findByTestId('preview')).toHaveAttribute('data-url', `/api/v1/outputs/${REAGAN}/preview.glb`)
    expect(within(dialog).queryByTestId('plate-viewport')).not.toBeInTheDocument()
  })

  it('opens the editable 3MF without a mesh when its 3D preview is gone', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, files: done.files.filter((file) => file.kind !== 'preview_glb') }),
      ),
    )
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: /^Editable model \(3MF\), .*, open$/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Editable model (3MF)' })
    const first = `${(outputs[0]!.colors ?? [])[0]!.toUpperCase()}FF`
    await waitFor(() => expect(dialog.querySelector(`[data-colour="${first}"]`)).not.toBeNull())
    expect(within(dialog).queryByTestId('preview')).not.toBeInTheDocument()
  })

  it('copies the parameters as JSON, and says so when there is no clipboard', async () => {
    // user-event stands in a clipboard of its own.
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: /^Parameters, .*, open$/ }))
    let dialog = await screen.findByRole('dialog', { name: 'Parameters' })
    await user.click(within(dialog).getByRole('button', { name: 'Copy JSON' }))
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    expect(JSON.parse(await navigator.clipboard.readText())).toMatchObject({ name: 'Reagan' })
    await user.keyboard('{Escape}')

    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    try {
      await user.click(within(files).getByRole('button', { name: /^Parameters, .*, open$/ }))
      dialog = await screen.findByRole('dialog', { name: 'Parameters' })
      await user.click(within(dialog).getByRole('button', { name: 'Copy JSON' }))
      expect(within(dialog).getByRole('alert')).toHaveTextContent('could not be copied here')
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    }
  })

  it('downloads the parameters as JSON', async () => {
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: 'Download parameters as JSON' }))
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Function), 'name-keychain-reagan-params.json')
    const load = vi.mocked(downloadBlob).mock.calls[0]![0]
    expect(JSON.parse(await (await load()).text())).toMatchObject({ name: 'Reagan', text_size: 14 })
  })

  it('says to allow pop-ups when a download is blocked inside Bambuddy', async () => {
    vi.mocked(downloadBlob).mockRejectedValue(new DownloadBlockedError())
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: 'Download name-keychain-reagan.gcode.3mf' }))
    expect(await within(files).findByRole('alert')).toHaveTextContent('Allow pop-ups')
  })

  it('says so when the parameters cannot be saved either', async () => {
    vi.mocked(downloadBlob).mockRejectedValue(new DownloadBlockedError())
    const { user } = render(35)
    const files = await section('Files')
    await user.click(within(files).getByRole('button', { name: 'Download parameters as JSON' }))
    expect(await within(files).findByRole('alert')).toHaveTextContent('Allow pop-ups')
  })

  it('customizes from this print through the edit route', async () => {
    const { user } = render(35)
    await user.click(await screen.findByRole('link', { name: 'Customize from this' }))
    expect(await screen.findByTestId('landed')).toHaveTextContent(`edit:${REAGAN}`)
  })

  it('opens the print in Bambuddy', async () => {
    const { user } = render(35)
    await user.click(await screen.findByRole('button', { name: 'Open in Bambuddy' }))
    expect(openExternal).toHaveBeenCalledWith('https://bambuddy.example/archives')
  })

  // #6212 — the server builds its links on the default web URL; a page on the other
  // hostname moves them onto the Bambuddy beside it, as every other Bambuddy link does.
  it('opens the print in the Bambuddy beside the page', async () => {
    setBambuddyLinks({ bambuddy_url: 'http://bambuddy.svc', bambuddy_web_urls: 'https://bambuddy.example,https://bambuddy.sso.example' })
    vi.stubGlobal('location', { ...window.location, hostname: 'scadbuddy.sso.example' })
    onTestFinished(() => {
      vi.unstubAllGlobals()
      resetBambuddyLinks()
    })
    const { user } = render(35)
    await user.click(await screen.findByRole('button', { name: 'Open in Bambuddy' }))
    expect(openExternal).toHaveBeenCalledWith('https://bambuddy.sso.example/archives')
  })

  // #9480 — Print again is the print dialog on the print's own file, seeded with its choices.
  it("opens the print dialog on the print's output, and prints nothing until Print is pressed", async () => {
    let posted = 0
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/run')) posted += 1
    })
    onTestFinished(() => server.events.removeAllListeners())
    const { user } = render(35)
    await user.click(await screen.findByRole('button', { name: 'Print again' }))
    const dialog = await screen.findByRole('dialog', { name: 'Print again' })
    expect(dialog).toHaveTextContent('It opens on what this print chose')
    expect(posted).toBe(0)
  })

  it("reads the dialog's model by the output's slug, though the print names none (#9562)", async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    const again = done.print_again!
    server.use(http.get('/api/v1/prints/35', () => HttpResponse.json({ ...done, slug: null })))
    const asked: string[] = []
    server.events.on('request:start', ({ request }) => {
      const { pathname } = new URL(request.url)
      if (request.method === 'GET' && pathname.startsWith('/api/v1/models/')) asked.push(pathname)
    })
    onTestFinished(() => server.events.removeAllListeners())
    const { user } = render(35)
    await user.click(await screen.findByRole('button', { name: 'Print again' }))
    await screen.findByRole('dialog', { name: 'Print again' })
    await waitFor(() => expect(asked).toContain(`/api/v1/models/${again.slug}`))
  })

  it('offers no Print again when the print has no file left to print', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(http.get('/api/v1/prints/35', () => HttpResponse.json({ ...done, print_again: null })))
    render(35)
    await section('Outcome')
    expect(screen.queryByRole('button', { name: 'Print again' })).not.toBeInTheDocument()
  })

  it('offers no Print again while the print is still going (#2736)', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({ ...done, status: 'printing', outcome: { ...done.outcome, status: 'printing' } }),
      ),
    )
    render(35)
    await section('Outcome')
    expect(screen.queryByRole('button', { name: 'Print again' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open in Bambuddy' })).toBeInTheDocument()
  })

  it('shows what ScadBuddy still knows of a print deleted in Bambuddy', async () => {
    render(38)
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/This print was deleted in Bambuddy/),
    )
    const provenance = await section('Provenance')
    expect(within(provenance).getByRole('table', { name: 'Parameters' })).toHaveTextContent('Workshop')
    const files = await section('Files')
    // Its own 3MF and the parameters; Bambuddy's sliced file went with the archive.
    expect(within(files).getAllByRole('listitem')).toHaveLength(2)
    // #9480: Print again is a print run on its output, which needs nothing of the archive.
    expect(screen.getByRole('button', { name: 'Print again' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open in Bambuddy' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Gallery' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Customize from this' })).toHaveAttribute('href', `/edit/${WORKSHOP}`)
  })

  it('pulls a timelapse from the printer only on request', async () => {
    const asked: string[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/prints/36') asked.push(url.search)
    })
    const { user } = render(36)
    const timelapse = await section('Timelapse')
    expect(timelapse.querySelector('video')).toBeNull()
    expect(asked).toEqual([''])

    await user.click(within(timelapse).getByRole('button', { name: 'Look on the printer' }))
    const pull = await within(timelapse).findByRole('button', { name: 'Pull timelapse from printer' })
    expect(asked).toEqual(['', '?printer_media=1'])
    // An outward write: only a person may press it, never the agent's fallback click.
    expect(pull).toHaveAttribute('data-agent-user-only')
    // Only the timelapse is offered, not the camera recording.
    expect(timelapse).toHaveTextContent('video_2026-09-26_20-01-00.MP4')
    expect(timelapse).not.toHaveTextContent('ipcam-record')

    await user.click(pull)
    await waitFor(() => expect(timelapse.querySelector('video')).toHaveAttribute('src', '/api/v1/prints/36/timelapse'))
    // Saved under its own extension, lower-cased (#3107): the printer named it `.MP4`.
    const files = await section('Files')
    expect(within(files).getByRole('button', { name: 'Download print-36-timelapse.mp4' })).toBeInTheDocument()
    server.events.removeAllListeners()
  })

  it('says when the printer has no timelapse for it', async () => {
    const { user } = render(37)
    const timelapse = await section('Timelapse')
    await user.click(within(timelapse).getByRole('button', { name: 'Look on the printer' }))
    expect(await within(timelapse).findByText(/No timelapse on the printer/)).toBeInTheDocument()
    expect(within(timelapse).queryByRole('button', { name: 'Pull timelapse from printer' })).not.toBeInTheDocument()
  })

  it('explains a key that may not list the printer', async () => {
    server.use(
      http.get('/api/v1/prints/37', ({ request }) =>
        HttpResponse.json({
          ...prints.find((print) => print.archive_id === 37)!,
          printer_media: new URL(request.url).searchParams.has('printer_media')
            ? { archive_id: 37, printer_id: 2, local_timelapse: null, remote_files: [], warnings: ['printer_files_forbidden'] }
            : null,
        }),
      ),
    )
    const { user } = render(37)
    const timelapse = await section('Timelapse')
    await user.click(within(timelapse).getByRole('button', { name: 'Look on the printer' }))
    expect(await within(timelapse).findByText(/Control Printer/)).toBeInTheDocument()
  })

  it('says so when the print is not one of ScadBuddy’s', async () => {
    render(99)
    expect(await screen.findByRole('alert')).toHaveTextContent('not a print of any ScadBuddy output')
  })
})

describe('the camera video (#7329)', () => {
  it('shows the print recording linked to the archive', async () => {
    render(35)
    const section = await screen.findByRole('region', { name: 'Camera video' })
    expect(within(section).getByTestId('recorded-player')).toBeInTheDocument()
    expect(within(section).getByRole('link', { name: 'The recording' })).toHaveAttribute(
      'href',
      '/recordings/20000000-0000-4000-8000-000000000002',
    )
  })

  it('offers the video download and the recording\'s timelapse (#7331)', async () => {
    const { user } = render(35)
    const section = await screen.findByRole('region', { name: 'Camera video' })
    expect(within(section).getByRole('button', { name: 'Download video' })).toBeEnabled()
    const timelapse = within(section).getByRole('region', { name: 'Timelapse' })
    await user.click(within(timelapse).getByRole('button', { name: 'Make the timelapse' }))
    expect(await within(timelapse).findByRole('button', { name: 'Download timelapse' })).toBeEnabled()
  })

  it('shows none for a print no recording is linked to', async () => {
    render(36)
    await screen.findByRole('region', { name: 'Outcome' })
    expect(screen.queryByRole('region', { name: 'Camera video' })).toBeNull()
  })
})

describe('the print conditions (#9261)', () => {
  it('shows the heaters at the start and end and each AMS unit during the print', async () => {
    const { user } = render(35)
    const section = await screen.findByRole('region', { name: 'Conditions' })
    const heaters = await within(section).findByRole('table', { name: 'Heaters' })
    const bed = within(heaters).getByRole('row', { name: /Bed/ })
    expect(bed).toHaveTextContent('55 °C (set 55 °C)')
    expect(bed).toHaveTextContent('54 °C (set 55 °C)')
    expect(within(heaters).getByRole('row', { name: /Chamber/ })).toHaveTextContent('31 °C34 °C')
    const amsA = within(section).getByRole('region', { name: 'AMS-A' })
    expect(amsA).toHaveTextContent(/Humidity18–21 %, mean [\d.]+ %, \d+ % at the start/)
    expect(amsA).toHaveTextContent(/Temperature26–28 °C/)
    expect(amsA).toHaveTextContent('DryingDried 5 h before the start')
    const ht = within(section).getByRole('region', { name: 'AMS-HT' })
    expect(within(ht).queryByText('Temperature')).toBeNull()
    expect(ht).toHaveTextContent('DryingDrying at the start, 40 min left')
    expect(within(amsA).queryByRole('img')).toBeNull()
    await user.click(within(amsA).getByRole('button', { name: 'Readings over time' }))
    expect(within(amsA).getAllByRole('img')).toHaveLength(2)
  })

  it("links each unit to its Grafana panels over the kept window, once Settings names a Grafana", async () => {
    setMockSettings({ ...mockSettings(), grafana_url: 'https://grafana.example' })
    const { user } = render(35)
    const section = await screen.findByRole('region', { name: 'Conditions' })
    const amsA = await within(section).findByRole('region', { name: 'AMS-A' })
    await user.click(within(amsA).getByRole('button', { name: 'Readings over time' }))
    const link = new URL(within(amsA).getByRole('link', { name: 'AMS-A in Grafana ↗' }).getAttribute('href')!)
    expect(link.origin + link.pathname).toBe('https://grafana.example/d/scadbuddy-filament')
    expect(link.searchParams.get('var-printer')).toBe('Spare')
    expect(link.searchParams.get('var-ams')).toBe('AMS-A')
    expect(Number(link.searchParams.get('from'))).toBeLessThan(Number(link.searchParams.get('to')))
  })

  it('shows no Grafana link without a Grafana URL', async () => {
    const { user } = render(35)
    const amsA = await within(await screen.findByRole('region', { name: 'Conditions' })).findByRole('region', { name: 'AMS-A' })
    await user.click(within(amsA).getByRole('button', { name: 'Readings over time' }))
    expect(within(amsA).queryByRole('link', { name: /Grafana/ })).toBeNull()
  })

  it('says how long before the start a unit dried, and nothing for a unit that never dried', async () => {
    server.use(
      http.get('/api/v1/prints/recordings/:id/conditions', ({ params }) =>
        HttpResponse.json({
          recording_id: String(params.id),
          started_at: '2026-12-21T10:00:00Z',
          ended_at: '2026-12-21T12:00:00Z',
          start_heaters: null,
          end_heaters: null,
          start_drying: { '0': { drying_minutes_left: null, last_drying_at: '2026-12-18T09:00:00Z' } },
          ams: {
            from: '2026-12-20T10:00:00Z',
            to: '2026-12-21T12:00:00Z',
            units: [
              { ams_id: 0, name: 'AMS-A', humidity: null, temperature: null },
              { ams_id: 1, name: 'AMS-B', humidity: null, temperature: null },
            ],
          },
          ams_pending: false,
        }),
      ),
    )
    render(35)
    const section = await screen.findByRole('region', { name: 'Conditions' })
    expect(await within(section).findByRole('region', { name: 'AMS-A' })).toHaveTextContent('DryingDried 3 days before the start')
    expect(within(within(section).getByRole('region', { name: 'AMS-B' })).queryByText('Drying')).toBeNull()
  })

  it('says a unit was drying at the start when it last dried after the start, with no time left known (#11298)', async () => {
    server.use(
      http.get('/api/v1/prints/recordings/:id/conditions', ({ params }) =>
        HttpResponse.json({
          recording_id: String(params.id),
          started_at: '2026-12-21T10:00:00Z',
          ended_at: '2026-12-21T12:00:00Z',
          start_heaters: null,
          end_heaters: null,
          // The recording opened late: the unit's last drying is at the start.
          start_drying: { '0': { drying_minutes_left: null, last_drying_at: '2026-12-21T10:00:00Z' } },
          ams: {
            from: '2026-12-20T10:00:00Z',
            to: '2026-12-21T12:00:00Z',
            units: [{ ams_id: 0, name: 'AMS-A', humidity: null, temperature: null }],
          },
          ams_pending: false,
        }),
      ),
    )
    render(35)
    const section = await screen.findByRole('region', { name: 'Conditions' })
    const amsA = await within(section).findByRole('region', { name: 'AMS-A' })
    expect(amsA).toHaveTextContent(/DryingDrying at the start$/)
    expect(amsA).not.toHaveTextContent(/min left|before the start/)
  })

  it('says the AMS readings come once an open print ends', async () => {
    server.use(
      http.get('/api/v1/prints/recordings/:id/conditions', ({ params }) =>
        HttpResponse.json({
          recording_id: String(params.id),
          started_at: '2026-12-21T10:00:00Z',
          ended_at: null,
          start_heaters: { bed: { temp: 60, target: 60 } },
          end_heaters: null,
          start_drying: null,
          ams: null,
          ams_pending: true,
        }),
      ),
    )
    render(35)
    const section = await screen.findByRole('region', { name: 'Conditions' })
    expect(await within(section).findByText(/kept once the print ends/)).toBeInTheDocument()
    const bed = within(section).getByRole('row', { name: /Bed/ })
    expect(bed).toHaveTextContent('60 °C (set 60 °C)—')
    expect(within(section).queryByRole('row', { name: /Chamber/ })).toBeNull()
  })

  it('tells a server that keeps no conditions from a read that failed', async () => {
    server.use(http.get('/api/v1/prints/recordings/:id/conditions', () => new HttpResponse(null, { status: 404 })))
    const first = render(35)
    const section = await screen.findByRole('region', { name: 'Conditions' })
    expect(await within(section).findByText('This server keeps no conditions for this print.')).toBeInTheDocument()
    first.unmount()

    server.use(http.get('/api/v1/prints/recordings/:id/conditions', () => new HttpResponse(null, { status: 500 })))
    render(35)
    const again = await screen.findByRole('region', { name: 'Conditions' })
    expect(await within(again).findByText("Could not read this print's conditions.")).toBeInTheDocument()
  })

  it('shows none for a print no recording is linked to', async () => {
    render(36)
    await screen.findByRole('region', { name: 'Outcome' })
    expect(screen.queryByRole('region', { name: 'Conditions' })).toBeNull()
  })
})

describe("the print's source file (#9603)", () => {
  const BRACKET = 1_000_000_701
  const BRACKET_V2 = 1_000_000_702

  async function linkFile(user: ReturnType<typeof render>['user'], name: string, typed: string) {
    const dialog = await screen.findByRole('dialog', { name: 'Link a library file' })
    await user.type(within(dialog).getByLabelText('Library file'), typed)
    await user.click(await within(dialog).findByRole('option', { name }))
    await user.click(within(dialog).getByRole('button', { name: 'Link file' }))
  }

  it('links the print to a library file, changes the file and removes the link', async () => {
    addMockLibraryFile('wall-bracket.3mf', null, BRACKET)
    addMockLibraryFile('wall-bracket-v2.3mf', null, BRACKET_V2)
    const { user } = render(36)
    const section = await screen.findByRole('region', { name: 'Source file' })
    expect(section).toHaveTextContent('No library file is linked.')

    await user.click(within(section).getByRole('button', { name: 'Link a file…' }))
    await linkFile(user, 'wall-bracket.3mf', 'wall-bracket.3')
    const linked = await within(section).findByRole('link', { name: 'wall-bracket.3mf' })
    expect(linked).toHaveAttribute('href', `/library?details=${BRACKET}`)
    expect(section).toHaveTextContent('Printed from wall-bracket.3mf')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(within(section).getByRole('button', { name: 'Change…' }))
    await linkFile(user, 'wall-bracket-v2.3mf', 'v2')
    expect(await within(section).findByRole('link', { name: 'wall-bracket-v2.3mf' })).toHaveAttribute(
      'href',
      `/library?details=${BRACKET_V2}`,
    )
    // One link per print: the change replaced the first file's.
    const read = await (await fetch('/api/v1/prints/36/library-file')).json()
    expect(read.library_file.id).toBe(BRACKET_V2)

    await user.click(within(section).getByRole('button', { name: 'Remove link' }))
    expect(await within(section).findByText(/No library file is linked/)).toBeInTheDocument()
    expect(within(section).queryByRole('link')).toBeNull()
  })

  it("suggests the print's recorded file only when a link can take it", async () => {
    const bracket = addMockLibraryFile('wall-bracket.3mf', null, BRACKET)
    const print = prints.find((one) => one.archive_id === 36)!
    const before = print.library_file_id
    print.library_file_id = BRACKET
    onTestFinished(() => {
      print.library_file_id = before
    })
    bracket.per_print = true
    const first = render(36)
    const section = await screen.findByRole('region', { name: 'Source file' })
    await first.user.click(within(section).getByRole('button', { name: 'Link a file…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Link a library file' })
    expect(within(dialog).queryByText('Suggested')).toBeNull()
    first.unmount()

    bracket.per_print = false
    const next = render(36)
    const again = await screen.findByRole('region', { name: 'Source file' })
    await next.user.click(within(again).getByRole('button', { name: 'Link a file…' }))
    const offered = await screen.findByRole('dialog', { name: 'Link a library file' })
    expect(await within(offered).findByText('Suggested')).toBeInTheDocument()
  })

  it("lists only ScadBuddy's own files that are not a print's copy", async () => {
    addMockLibraryFile('wall-bracket.3mf', null, BRACKET)
    // 9000: below the native id base, as a Bambuddy library file's id is.
    addMockLibraryFile('wall-bracket-bambuddy.3mf', null)
    const { user } = render(36)
    const section = await screen.findByRole('region', { name: 'Source file' })
    await user.click(within(section).getByRole('button', { name: 'Link a file…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Link a library file' })
    await user.type(within(dialog).getByLabelText('Library file'), 'wall-bracket')
    expect(await within(dialog).findByRole('option', { name: 'wall-bracket.3mf' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('option', { name: 'wall-bracket-bambuddy.3mf' })).toBeNull()
  })

  it('says why a link was refused, in the dialog', async () => {
    addMockLibraryFile('wall-bracket.3mf', null, BRACKET)
    server.use(
      http.put('/api/v1/prints/:archiveId/library-file', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'the file is in the trash', reason: 'library_file_not_found' },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const { user } = render(36)
    const section = await screen.findByRole('region', { name: 'Source file' })
    await user.click(within(section).getByRole('button', { name: 'Link a file…' }))
    await linkFile(user, 'wall-bracket.3mf', 'wall-bracket')
    const dialog = screen.getByRole('dialog', { name: 'Link a library file' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('the file is in the trash')
    expect(section).toHaveTextContent('No library file is linked.')
  })

  it('leaves the section out where the server does not serve the link', async () => {
    setPrintLibraryFileServed(false)
    const answered = new Promise<void>((resolve) => {
      const heard = ({ request }: { request: Request }) => {
        if (!request.url.endsWith('/prints/36/library-file')) return
        server.events.removeListener('response:mocked', heard)
        resolve()
      }
      server.events.on('response:mocked', heard)
    })
    render(36)
    await screen.findByRole('region', { name: 'Outcome' })
    await answered
    // The answer lands on the page after its promise settles.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByRole('region', { name: 'Source file' })).toBeNull()
  })

  it("leaves the section out on Bambuddy's library, unless a file is linked already", async () => {
    setPrintLibraryNative(false)
    const answered = new Promise<void>((resolve) => {
      const heard = ({ request }: { request: Request }) => {
        if (!request.url.endsWith('/prints/36/library-file')) return
        server.events.removeListener('response:mocked', heard)
        resolve()
      }
      server.events.on('response:mocked', heard)
    })
    const first = render(36)
    await screen.findByRole('region', { name: 'Outcome' })
    await answered
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByRole('region', { name: 'Source file' })).toBeNull()
    first.unmount()

    addMockLibraryFile('wall-bracket.3mf', null, BRACKET)
    addAssociation({ library_file_id: BRACKET, target: 'archive:36', relation: 'source_of' })
    render(36)
    const section = await screen.findByRole('region', { name: 'Source file' })
    expect(await within(section).findByText('wall-bracket.3mf')).toBeInTheDocument()
  })
})
