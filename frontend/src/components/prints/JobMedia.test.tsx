import { screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpResponse, http } from 'msw'
import { outputs } from '../../mocks/fixtures'
import { server } from '../../mocks/server'
import type { PrinterNow } from '../../api/types'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { intersect, leave } from '../../test/intersection'
import { renderPage } from '../../test/utils'
import { JOB_VIEW_KEY, JobMedia } from './JobMedia'

// The viewer's input, not its WebGL: the box and colours the mesh is framed by.
vi.mock('../Preview', () => ({
  Preview: ({ job }: { job: { bbox_mm: unknown; colors: unknown } }) => (
    <div data-testid="preview-job" data-bbox={JSON.stringify(job.bbox_mm)} data-colors={JSON.stringify(job.colors)} />
  ),
}))
import type { NowCard } from './nowCards'

/** Printer 3 has ScadBuddy's live camera. */
const card = (patch: Partial<PrinterNow> = {}, stale: string | null = null): NowCard => ({
  printer: { ...(PRINTERS_NOW[2] as PrinterNow), activity: 'printing', ...patch },
  seenAt: 1,
  stale,
})
const PICTURE = '/api/v1/prints/37/thumbnail'
const GLB = '/api/v1/outputs/luna-0001/preview.glb'

function media(id: string) {
  return screen.getByTestId(`job-media-${id}`)
}

afterEach(() => localStorage.clear())

describe('JobMedia (#9561)', () => {
  it('starts on Model with the plate render', () => {
    renderPage(<JobMedia card={card()} picture={PICTURE} label="Luna" />)
    const row = screen.getByRole('radiogroup', { name: 'Show for Luna' })
    expect(within(row).getByRole('radio', { name: 'Model' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('job-picture').querySelector('img')).toHaveAttribute('src', PICTURE)
    expect(screen.queryByTestId('live-player')).toBeNull()
  })

  it('switches to Camera and remembers it for the next row', async () => {
    const { user, unmount } = renderPage(
      <div data-testid="job-media-a">
        <JobMedia card={card()} picture={PICTURE} label="Luna" />
      </div>,
    )
    intersect(media('a'))
    await user.click(screen.getByRole('radio', { name: 'Camera' }))
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
    expect(screen.queryByTestId('job-picture')).toBeNull()
    expect(localStorage.getItem(JOB_VIEW_KEY)).toBe('camera')
    unmount()

    renderPage(
      <div data-testid="job-media-b">
        <JobMedia card={card()} picture={PICTURE} label="Nova" />
      </div>,
    )
    intersect(media('b'))
    expect(screen.getByRole('radio', { name: 'Camera' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
  })

  it('opens the 3D view when the print has a preview', async () => {
    const { user } = renderPage(<JobMedia card={card()} picture={PICTURE} previewGlbUrl={GLB} label="Luna" />)
    await user.click(screen.getByRole('button', { name: 'Open the 3D view of Luna' }))
    const dialog = await screen.findByRole('dialog', { name: '3D view' })
    expect(within(dialog).getByText('Luna')).toBeInTheDocument()
    expect(await within(dialog).findByTestId('file-mesh')).toBeInTheDocument()
  })

  it("frames the 3D view by the print's output (#10119)", async () => {
    const output = outputs[0]!
    const asked: string[] = []
    server.use(
      http.get('/api/v1/outputs/:id', ({ params }) => {
        asked.push(String(params.id))
        return HttpResponse.json(output)
      }),
    )
    const { user } = renderPage(
      <JobMedia card={card()} picture={PICTURE} previewGlbUrl={GLB} label="Luna" outputId={output.id} slug={output.slug} />,
    )
    await user.click(screen.getByRole('button', { name: 'Open the 3D view of Luna' }))
    const dialog = await screen.findByRole('dialog', { name: '3D view' })
    const preview = await within(dialog).findByTestId('preview-job')
    expect(asked).toEqual([output.id])
    expect(preview).toHaveAttribute('data-bbox', JSON.stringify(output.bbox_mm))
    expect(preview).toHaveAttribute('data-colors', JSON.stringify(output.colors))
  })

  it("opens the print's media from the model picture (#10119)", async () => {
    const onOpen = vi.fn()
    const { user } = renderPage(<JobMedia card={card()} picture={PICTURE} label="Luna" onOpen={onOpen} />)
    await user.click(screen.getByRole('button', { name: 'Open media of Luna' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('offers no 3D view without a preview', () => {
    renderPage(<JobMedia card={card()} picture={PICTURE} previewGlbUrl={null} label="Luna" />)
    expect(screen.queryByRole('button', { name: /3D view/ })).toBeNull()
  })

  it('stops the stream when the row leaves the screen, and starts it when it is back', async () => {
    localStorage.setItem(JOB_VIEW_KEY, 'camera')
    renderPage(
      <div data-testid="job-media-a">
        <JobMedia card={card()} picture={PICTURE} label="Luna" />
      </div>,
    )
    intersect(media('a'))
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
    leave(media('a'))
    expect(screen.queryByTestId('live-player')).toBeNull()
    expect(screen.getByText('Camera paused off screen')).toBeInTheDocument()
    intersect(media('a'))
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
  })

  it('offers no camera for a stale or offline printer, and shows the model', () => {
    localStorage.setItem(JOB_VIEW_KEY, 'camera')
    const { rerender } = renderPage(<JobMedia card={card({}, 'read failed')} picture={PICTURE} label="Luna" />)
    expect(screen.queryByRole('radio', { name: 'Camera' })).toBeNull()
    expect(screen.getByTestId('job-picture')).toBeInTheDocument()
    expect(screen.queryByTestId('live-player')).toBeNull()
    rerender(<JobMedia card={card({ activity: 'offline' })} picture={PICTURE} label="Luna" />)
    expect(screen.queryByRole('radio', { name: 'Camera' })).toBeNull()
    expect(screen.getByTestId('job-picture')).toBeInTheDocument()
    // A native printer without ScadBuddy's live camera has none: Bambuddy's is not asked.
    rerender(<JobMedia card={card({ path: 'native', camera_live: false, printer_id: 3 })} picture={PICTURE} label="Luna" />)
    expect(screen.queryByRole('radio', { name: 'Camera' })).toBeNull()
  })
})
