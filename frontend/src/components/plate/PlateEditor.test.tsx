import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { HttpResponse, http } from 'msw'
import { readPlateDocument } from '../../api/plateDocument'
import { setPlateDocumentsServed } from '../../mocks/features/plateDocuments'
import { server } from '../../mocks/server'
import type { PlateViewportProps } from './PlateViewport'
import { PlateEditor } from './PlateEditor'
import { VIEW_AND_SELECT, type Capabilities } from './capabilities'

// jsdom has no WebGL: the viewport is a stand-in with one button per part, which picks as a
// click on that part's mesh does, and marks what is selected.
vi.mock('./PlateViewport', () => ({
  PlateViewport: ({ objects, selected, mode, onPick }: PlateViewportProps) => (
    <div data-testid="viewport">
      {objects.flatMap(({ object, parts }) =>
        parts.map((part) => (
          <button
            key={part.id}
            type="button"
            data-testid={`mesh-${part.id}`}
            data-selected={(mode === 'object' && selected.has(object.id)) || (mode === 'part' && selected.has(part.id))}
            onClick={(event) => onPick(object.id, { partId: part.id, shift: event.shiftKey, alt: event.altKey })}
          >
            {part.name}
          </button>
        )),
      )}
    </div>
  ),
}))

const SOURCE = { library_file_id: 7 }

function editor(capabilities: Capabilities, plate?: number) {
  return (
    <PlateEditor
      source={SOURCE}
      capabilities={capabilities}
      plate={plate}
      background="#000"
      fallback={<p>old viewer</p>}
    />
  )
}

async function renderEditor(capabilities: Capabilities, plate?: number) {
  setPlateDocumentsServed(true)
  const view = render(editor(capabilities, plate))
  await screen.findByTestId('viewport')
  return view
}

const pressed = (id: string) => screen.getByTestId(id).getAttribute('aria-pressed')
const lit = (id: string) => screen.getByTestId(id).getAttribute('data-selected')

describe('PlateEditor (#6277)', () => {
  it('renders no control for a capability that is off', async () => {
    await renderEditor({})
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Redo' })).toBeNull()
    // The plate chooser is the only toolbar: this document has two plates.
    expect(within(screen.getByRole('toolbar', { name: 'Plate' })).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Body and lid',
      'Plate 2',
    ])
    fireEvent.click(screen.getByTestId('mesh-o1.p1'))
    expect(lit('mesh-o1.p1')).toBe('false')
  })

  it('draws undo and redo once an editing capability is on', async () => {
    await renderEditor({ select: 'both', delete: true })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled()
  })

  it('an object action is an edit that undo takes back (#6279)', async () => {
    await renderEditor({ select: 'both', delete: true })
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(within(screen.getByRole('group', { name: 'Object actions' })).getByRole('button', { name: 'Delete' }))
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled()
  })

  it('click selects object, second click selects part', async () => {
    await renderEditor(VIEW_AND_SELECT)
    fireEvent.click(screen.getByTestId('mesh-o1.p2'))
    expect(lit('mesh-o1.p1')).toBe('true')
    expect(lit('mesh-o1.p2')).toBe('true')
    fireEvent.click(screen.getByTestId('mesh-o1.p2'))
    expect(lit('mesh-o1.p1')).toBe('false')
    expect(lit('mesh-o1.p2')).toBe('true')
    expect(pressed('plate-part-o1.p2')).toBe('true')
  })

  it('shift-click adds', async () => {
    await renderEditor(VIEW_AND_SELECT)
    fireEvent.click(screen.getByTestId('mesh-o1.p1'))
    fireEvent.click(screen.getByTestId('mesh-o2.p1'), { shiftKey: true })
    expect(pressed('plate-object-o1')).toBe('true')
    expect(pressed('plate-object-o2')).toBe('true')
  })

  it('list and viewport share selection', async () => {
    await renderEditor(VIEW_AND_SELECT)
    fireEvent.click(screen.getByTestId('plate-object-o2'))
    expect(lit('mesh-o2.p1')).toBe('true')
    expect(lit('mesh-o1.p1')).toBe('false')
    fireEvent.click(screen.getByTestId('plate-part-o1.p2'))
    expect(lit('mesh-o1.p2')).toBe('true')
    expect(lit('mesh-o2.p1')).toBe('false')
    fireEvent.click(screen.getByTestId('mesh-o1.p1'))
    expect(pressed('plate-object-o1')).toBe('true')
    expect(pressed('plate-part-o1.p2')).toBe('false')
  })

  it('settings marker shows on an object with settings', async () => {
    await renderEditor(VIEW_AND_SELECT)
    expect(screen.getByTestId('plate-settings-marker-o1')).toHaveAccessibleName(/has its own settings/i)
    expect(screen.getByTestId('plate-settings-marker-o1.p2')).toBeInTheDocument()
    expect(screen.queryByTestId('plate-settings-marker-o2')).toBeNull()
    expect(within(screen.getByTestId('plate-object-o2')).getByText('in Box')).toBeInTheDocument()
  })

  it('opens on the plate the host names, and the chooser moves between plates', async () => {
    await renderEditor(VIEW_AND_SELECT, 2)
    expect(screen.getByTestId('mesh-o3.p1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Body and lid' }))
    expect(screen.getByTestId('mesh-o1.p1')).toBeInTheDocument()
    expect(screen.queryByTestId('mesh-o3.p1')).toBeNull()
  })

  it('clears the selection when the host names another plate', async () => {
    const { rerender } = await renderEditor(VIEW_AND_SELECT, 1)
    fireEvent.click(screen.getByTestId('mesh-o1.p1'))
    expect(lit('mesh-o1.p1')).toBe('true')
    rerender(editor(VIEW_AND_SELECT, 2))
    expect(screen.getByTestId('mesh-o3.p1')).toBeInTheDocument()
    rerender(editor(VIEW_AND_SELECT, 1))
    expect(lit('mesh-o1.p1')).toBe('false')
    expect(lit('mesh-o1.p2')).toBe('false')
  })

  it('opens on the plate by its index in the file, and shows the fallback for a plate the document leaves out (#10796)', async () => {
    setPlateDocumentsServed(true)
    const doc = await readPlateDocument(SOURCE)
    // The file's plate 2 held nothing, so its document keeps plates 1 and 3.
    server.use(
      http.get('/api/v1/library/files/7/plate-document', () =>
        HttpResponse.json({ ...doc!, plates: doc!.plates.map((p, at) => ({ ...p, index: at === 0 ? 1 : 3 })) }),
      ),
    )
    const { unmount } = render(
      <PlateEditor source={SOURCE} capabilities={VIEW_AND_SELECT} plate={3} background="#000" fallback={<p>old viewer</p>} />,
    )
    expect(await screen.findByTestId('mesh-o3.p1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plate 3' })).toHaveAttribute('aria-pressed', 'true')
    unmount()
    render(<PlateEditor source={SOURCE} capabilities={VIEW_AND_SELECT} plate={2} background="#000" fallback={<p>old viewer</p>} />)
    expect(await screen.findByText('old viewer')).toBeInTheDocument()
    expect(screen.queryByTestId('viewport')).toBeNull()
  })

  it('opens a document whose plates carry no index on the plate at that place (#10842)', async () => {
    setPlateDocumentsServed(true)
    const doc = await readPlateDocument(SOURCE)
    // A 3MF with no plates in its model_settings.config: the document's one plate has no index.
    server.use(
      http.get('/api/v1/library/files/7/plate-document', () =>
        HttpResponse.json({ ...doc!, plates: doc!.plates.slice(0, 1).map((p) => ({ ...p, index: null, name: null })) }),
      ),
    )
    const { unmount } = render(
      <PlateEditor source={SOURCE} capabilities={VIEW_AND_SELECT} plate={1} background="#000" fallback={<p>old viewer</p>} />,
    )
    expect(await screen.findByTestId('viewport')).toBeInTheDocument()
    expect(screen.queryByText('old viewer')).toBeNull()
    unmount()
    // The file's plate 2 has no place in a one-plate document: the host's fallback, not plate 1.
    render(<PlateEditor source={SOURCE} capabilities={VIEW_AND_SELECT} plate={2} background="#000" fallback={<p>old viewer</p>} />)
    expect(await screen.findByText('old viewer')).toBeInTheDocument()
    expect(screen.queryByTestId('viewport')).toBeNull()
  })

  it("shows the host's fallback where core does not serve plate documents", async () => {
    setPlateDocumentsServed(false)
    render(<PlateEditor source={SOURCE} capabilities={VIEW_AND_SELECT} background="#000" fallback={<p>old viewer</p>} />)
    expect(await screen.findByText('old viewer')).toBeInTheDocument()
    expect(await readPlateDocument(SOURCE)).toBeNull()
  })

  it('asks no more once core has said it does not serve plate documents', async () => {
    setPlateDocumentsServed(false)
    expect(await readPlateDocument(SOURCE)).toBeNull()
    // Served now, but this page asks no more: the fallback shows at once, with no skeleton.
    setPlateDocumentsServed(true)
    render(<PlateEditor source={SOURCE} capabilities={VIEW_AND_SELECT} background="#000" fallback={<p>old viewer</p>} />)
    expect(screen.getByText('old viewer')).toBeInTheDocument()
    expect(screen.queryByTestId('plate-editor-reading')).toBeNull()
    expect(await readPlateDocument(SOURCE)).toBeNull()
  })
})

describe('PlateEditor unsaved edits (#10954)', () => {
  const EDIT: Capabilities = {
    select: 'both',
    multiSelect: true,
    delete: true,
    split: { toObjects: true, toParts: true },
    merge: true,
    filament: true,
  }
  const tool = (name: string) => within(screen.getByRole('group', { name: 'Object actions' })).getByRole('button', { name })

  it('takes a deleted object off the plate until undo brings it back', async () => {
    await renderEditor(EDIT)
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(tool('Delete'))
    expect(screen.queryByTestId('plate-object-o1')).toBeNull()
    expect(screen.queryByTestId('mesh-o1.p1')).toBeNull()
    expect(screen.getByTestId('plate-object-o2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByTestId('plate-object-o1')).toBeInTheDocument()
  })

  it('acts on no object a merge took, though the selection still named it', async () => {
    await renderEditor(EDIT)
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(screen.getByTestId('plate-object-o2'), { shiftKey: true })
    fireEvent.click(tool('Merge'))
    expect(screen.queryByTestId('plate-object-o1')).toBeNull()
    expect(screen.queryByTestId('plate-object-o2')).toBeNull()
    expect(tool('Delete')).toBeDisabled()
    expect(tool('Merge')).toBeDisabled()
  })

  it('takes an object with its last part', async () => {
    await renderEditor(EDIT)
    // Alt picks the lid's one part, which has no row of its own.
    fireEvent.click(screen.getByTestId('mesh-o2.p1'), { altKey: true })
    expect(lit('mesh-o2.p1')).toBe('true')
    fireEvent.click(tool('Delete'))
    expect(screen.queryByTestId('plate-object-o2')).toBeNull()
  })

  it('keeps Delete off for the last object of the document', async () => {
    await renderEditor(EDIT)
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(screen.getByTestId('plate-object-o2'), { shiftKey: true })
    // The peg on plate 2 stays, so these two may go.
    expect(tool('Delete')).toBeEnabled()
    fireEvent.click(tool('Delete'))
    fireEvent.click(screen.getByRole('button', { name: 'Plate 2' }))
    fireEvent.click(screen.getByTestId('plate-object-o3'))
    expect(tool('Delete')).toBeDisabled()
    expect(tool('Delete')).toHaveAttribute('title', 'A plate keeps at least one object')
  })

  it('lets the last shown object go when a pending merge adds one on save', async () => {
    await renderEditor(EDIT)
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(screen.getByTestId('plate-object-o2'), { shiftKey: true })
    fireEvent.click(tool('Merge'))
    fireEvent.click(screen.getByRole('button', { name: 'Plate 2' }))
    fireEvent.click(screen.getByTestId('plate-object-o3'))
    // The save merges o1 and o2 into a new object first, so the document keeps one.
    expect(tool('Delete')).toBeEnabled()
  })

  it('lets the last shown object go when a pending duplicate adds copies on save (#10996)', async () => {
    await renderEditor({ ...EDIT, duplicate: true })
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(tool('Duplicate…'))
    fireEvent.click(await screen.findByRole('button', { name: 'Duplicate' }))
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(screen.getByTestId('plate-object-o2'), { shiftKey: true })
    fireEvent.click(tool('Delete'))
    fireEvent.click(screen.getByRole('button', { name: 'Plate 2' }))
    fireEvent.click(screen.getByTestId('plate-object-o3'))
    // The save makes the copy of o1 before it deletes anything, so the document keeps one.
    expect(tool('Delete')).toBeEnabled()
  })

  it('names no part a pending split to parts may replace', async () => {
    await renderEditor(EDIT)
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    fireEvent.click(tool('Split to parts'))
    fireEvent.click(screen.getByTestId('plate-part-o1.p2'))
    expect(tool('Delete')).toBeDisabled()
    expect(tool('Filament')).toBeDisabled()
    // The object itself is still there to act on.
    fireEvent.click(screen.getByTestId('plate-object-o1'))
    expect(tool('Delete')).toBeEnabled()
  })
})
