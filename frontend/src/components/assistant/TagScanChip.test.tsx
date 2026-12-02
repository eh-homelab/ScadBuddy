import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { recordSlotRead, type TagReadView } from '../../api/tagReads'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { SEED_READ } from '../../mocks/features/filament/tags'
import { server } from '../../mocks/server'
import { TagScanChip } from './TagScanChip'

const ref = (id: string) => ({ kind: 'tag_read' as const, id })

describe('TagScanChip (#7905)', () => {
  it("loads an AMS slot's read by id and shows its colour, spool and slot", async () => {
    setLanLinked(H2C)
    const read = await recordSlotRead({ printer_id: H2C, ams_id: 0, tray_id: 0 })
    render(<TagScanChip scan={ref(read.id)} />)
    expect(await screen.findByText('PLA')).toBeInTheDocument()
    expect(screen.getByText('Spool #4')).toBeInTheDocument()
    expect(screen.getByText(/^From AMS 0, slot 1, reported /)).toBeInTheDocument()
    expect(screen.getByTestId('rgba-swatch')).toHaveAttribute('data-colour', '#000000FF')
  })

  it("loads a seed read with no decode, and shows no swatch", async () => {
    render(<TagScanChip scan={ref(SEED_READ.BLACK)} />)
    expect(await screen.findByText('Bambu tag')).toBeInTheDocument()
    expect(screen.getByText('Spool #4')).toBeInTheDocument()
    expect(screen.queryByTestId('rgba-swatch')).not.toBeInTheDocument()
  })

  it('names its remove button by the scan, and calls onRemove', async () => {
    const onRemove = vi.fn()
    render(<TagScanChip scan={ref(SEED_READ.BLACK)} onRemove={onRemove} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove the scan of Bambu tag' }))
    expect(onRemove).toHaveBeenCalledOnce()
  })

  it('says a scan that is gone is not kept any more, and keeps the remove button', async () => {
    const onRemove = vi.fn()
    render(<TagScanChip scan={ref('62620009-0000-4000-8000-00000000dead')} onRemove={onRemove} />)
    expect(await screen.findByText('This scan is not kept any more')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Remove this scan' }))
    expect(onRemove).toHaveBeenCalledOnce()
  })

  it('says a failed read could not be read, and keeps the remove button', async () => {
    server.use(http.get('/api/v1/filament/tag-reads/:id', () => HttpResponse.json({ title: 'Internal Server Error', status: 500 }, { status: 500 })))
    render(<TagScanChip scan={ref(SEED_READ.BLACK)} onRemove={vi.fn()} />)
    expect(await screen.findByText('Could not read this scan')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove this scan' })).toBeInTheDocument()
  })

  it('shows a view it is given without a read, and a markup-like name as text', async () => {
    const reads = vi.fn()
    server.use(
      http.get('/api/v1/filament/tag-reads/:id', () => {
        reads()
        return HttpResponse.json({}, { status: 500 })
      }),
    )
    const view = {
      id: SEED_READ.BLACK,
      uid: 'A1B2C3D4',
      bambu: true,
      ams_id: null,
      tray_id: null,
      spool: null,
      decoded: { detailed_filament_type: '<script>alert(1)</script>', color: '#FFFFFFFF' },
    } as unknown as TagReadView
    const { container } = render(<TagScanChip scan={ref(SEED_READ.BLACK)} view={view} />)
    expect(screen.getByText('<script>alert(1)</script>')).toBeInTheDocument()
    expect(screen.getByText('No spool holds this tag')).toBeInTheDocument()
    expect(container.querySelector('script')).toBeNull()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(reads).not.toHaveBeenCalled()
  })

  it("says how long ago an old slot report was made, not when the scan was attached", () => {
    const now = Date.now()
    const view = {
      id: SEED_READ.BLACK,
      at: new Date(now).toISOString(),
      uid: 'A1B2C3D4',
      bambu: true,
      ams_id: 0,
      tray_id: 0,
      spool: { id: 's', number: 4 },
      decoded: { format: 'ams_report', decoder_version: 1, bambu: true, tray_type: 'PLA', reported_at: new Date(now - 3 * 3600_000).toISOString() },
    } as unknown as TagReadView
    render(<TagScanChip scan={ref(SEED_READ.BLACK)} view={view} />)
    expect(screen.getByText('From AMS 0, slot 1, reported 3 hours ago')).toBeInTheDocument()
  })

  it('reads a scan once per mount, when its parent renders again with an equal ref', async () => {
    const reads = vi.fn()
    server.use(
      http.get('/api/v1/filament/tag-reads/:id', () => {
        reads()
        return HttpResponse.json({}, { status: 500 })
      }),
    )
    const { rerender } = render(<TagScanChip scan={ref(SEED_READ.BLACK)} />)
    expect(await screen.findByText('Could not read this scan')).toBeInTheDocument()
    rerender(<TagScanChip scan={ref(SEED_READ.BLACK)} />)
    rerender(<TagScanChip scan={ref(SEED_READ.BLACK)} onRemove={vi.fn()} />)
    await screen.findByRole('button', { name: 'Remove this scan' })
    expect(reads).toHaveBeenCalledOnce()
  })
})
