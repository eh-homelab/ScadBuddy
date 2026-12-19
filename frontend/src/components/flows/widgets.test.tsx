import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, delay, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { installCamera } from '../../test/cameraStub'
import { installNdefStub, type NdefStub } from '../../test/ndefStub'
import { renderPage } from '../../test/utils'
import { choose } from '../../test/select'
import { SchemaForm } from './SchemaForm'
import { ScanButton } from './widgets/ScanButton'
import { ScanField } from './widgets/ScanField'

// #8062 — the widgets a task's form draws from `x-sb-widget` and the plain types.

function draw(
  properties: Record<string, unknown>,
  { required = [], taskId = 'task-1', expect: target }: { required?: string[]; taskId?: string; expect?: { weight_g: number; tolerance_g?: number } } = {},
) {
  const onSubmit = vi.fn()
  const schema = { type: 'object', properties, required }
  const view = renderPage(
    <SchemaForm answer schema={schema} taskId={taskId} expect={target} submitLabel="Answer" busy={false} onSubmit={onSubmit} />,
  )
  return { ...view, onSubmit }
}

const press = () => screen.getByRole('button', { name: 'Answer' })

describe('task widgets (#8062)', () => {
  it('draws an enum of three options as a radiogroup of buttons and six as a select', async () => {
    const { user, onSubmit } = draw({
      size: { type: 'string', enum: ['S', 'M', 'L'], title: 'Size' },
      colour: { type: 'string', enum: ['a', 'b', 'c', 'd', 'e', 'f'], title: 'Colour' },
    })
    const group = screen.getByRole('radiogroup', { name: /Size/ })
    expect(group).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'M' }))
    expect(screen.getByRole('radio', { name: 'M' })).toBeChecked()
    await choose(user, screen.getByRole('combobox', { name: /Colour/ }), 'd')
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ size: 'M', colour: 'd' })
  })

  it('draws a boolean as a switch', async () => {
    const { user, onSubmit } = draw({ ok: { type: 'boolean', title: 'Looks fine' } })
    const control = screen.getByRole('switch', { name: /Looks fine/ })
    await user.click(control)
    expect(control).toBeChecked()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ ok: true })
  })

  it('draws a bounded integer as a stepper that stops at its bounds', async () => {
    const { user, onSubmit } = draw({ n: { type: 'integer', minimum: 0, maximum: 2, default: 1, title: 'Count' } })
    const less = screen.getByRole('button', { name: 'Less' })
    const more = screen.getByRole('button', { name: 'More' })
    await user.click(more)
    expect(more).toBeDisabled()
    expect(screen.getByLabelText(/Count/)).toHaveValue(2)
    await user.click(less)
    await user.click(less)
    expect(less).toBeDisabled()
    expect(screen.getByLabelText(/Count/)).toHaveValue(0)
    await user.click(more)
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ n: 1 })
  })

  it('takes a typed code ended by Enter, shows the place it names and sends it as a scan (#8787)', async () => {
    const { user, onSubmit } = draw({ place: { 'x-sb-widget': 'scan', type: 'string', title: 'Shelf', expects: { kinds: ['location'] } } })
    server.use(
      http.get('/api/v1/codes/:code', () =>
        HttpResponse.json({ kind: 'location', id: 'l7', code: 'L-7', name: 'Shelf seven', archived: false }),
      ),
    )
    await user.type(screen.getByLabelText(/Shelf/), 'L-7{Enter}')
    expect(await screen.findByText('Shelf seven')).toBeInTheDocument()
    // A scanner that types ends its code with Enter, so Enter is a scan.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ place: 'L-7' }, { note: 'Sent L-7' }))
  })

  it('shows a scanned spool\'s name and colour under the field, not its code (#8527)', async () => {
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    server.use(
      // A spool has no name of its own in the code lookup; the field reads the spool for it.
      http.get('/api/v1/codes/:code', () => HttpResponse.json({ kind: 'spool', id: 's36', code: 'S-36', name: null, archived: false })),
      http.get('/api/v1/filament/spools/:id', () =>
        HttpResponse.json({ id: 's36', number: 36, colour_name: 'Blue Gray', rgba: '#5B6770FF', names: { brand: 'Bambu', material: 'PLA', subtype: 'Matte' } }),
      ),
    )
    await user.type(screen.getByLabelText(/Spool/), 'S-36')
    await user.tab()
    expect(await screen.findByText('Bambu PLA Matte — Blue Gray')).toBeInTheDocument()
    expect(screen.getByTestId('rgba-swatch')).toHaveAttribute('data-colour', '#5B6770FF')
  })

  it('looks a typed code up when the field is left, with no Enter', async () => {
    const { user, onSubmit } = draw({ place: { 'x-sb-widget': 'scan', type: 'string', title: 'Shelf' } })
    server.use(
      http.get('/api/v1/codes/:code', () =>
        HttpResponse.json({ kind: 'location', id: 'l7', code: 'L-7', name: 'Shelf seven', archived: false }),
      ),
    )
    await user.type(screen.getByLabelText(/Shelf/), 'L-7')
    await user.tab()
    expect(await screen.findByText('Shelf seven')).toBeInTheDocument()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ place: 'L-7' })
  })

  it('says what a code of the wrong kind should have been', async () => {
    const { user, onSubmit } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } }, { required: ['spool'] })
    server.use(
      http.get('/api/v1/codes/:code', () =>
        HttpResponse.json({ kind: 'location', id: 'l7', code: 'L-7', name: 'Shelf seven', archived: false }),
      ),
    )
    await user.type(screen.getByLabelText(/Spool/), 'L-7{Enter}')
    expect(await screen.findByText('L-7 is a place; this field wants a spool')).toBeInTheDocument()
    // The picker opens too (#8787); its list is named "Spools".
    expect(screen.getByRole('textbox', { name: /^Spool/ })).toHaveAttribute('aria-invalid', 'true')
    // The rejected code is no answer.
    await user.click(press())
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('drops a lookup that the person has typed past', async () => {
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool' } })
    server.use(
      http.get('/api/v1/codes/:code', async ({ params }) => {
        if (params['code'] === 'S-1') await delay(150)
        return HttpResponse.json({ kind: 'spool', id: 'x', code: String(params['code']), name: `Name of ${String(params['code'])}`, archived: false })
      }),
    )
    const box = screen.getByLabelText(/Spool/)
    await user.type(box, 'S-1{Enter}')
    await user.clear(box)
    await user.type(box, 'S-2{Enter}')
    expect(await screen.findByText('Name of S-2')).toBeInTheDocument()
    await delay(300)
    expect(screen.queryByText('Name of S-1')).not.toBeInTheDocument()
    expect(box).toHaveValue('S-2')
  })

  it('moves and chooses with the arrow keys, and Home and End move the focus', async () => {
    const { user } = draw({ size: { type: 'string', enum: ['S', 'M', 'L'], title: 'Size' } })
    const radio = (name: string) => screen.getByRole('radio', { name })
    // Radix reads an arrow key as held while it moves the focus, so hold it until the focus lands.
    const arrow = async (key: string, to: string) => {
      await user.keyboard(`{${key}>}`)
      await waitFor(() => expect(radio(to)).toHaveFocus())
      await user.keyboard(`{/${key}}`)
    }
    await user.tab()
    expect(radio('S')).toHaveFocus()
    await arrow('ArrowRight', 'M')
    expect(radio('M')).toBeChecked()
    expect(radio('M')).toHaveAttribute('tabindex', '0')
    await user.keyboard('{End}')
    await waitFor(() => expect(radio('L')).toHaveFocus())
    await user.keyboard(' ')
    expect(radio('L')).toBeChecked()
    await arrow('ArrowDown', 'S')
    expect(radio('S')).toBeChecked()
    await arrow('ArrowLeft', 'L')
    expect(radio('L')).toBeChecked()
    await user.keyboard('{Home}')
    await waitFor(() => expect(radio('S')).toHaveFocus())
    await user.keyboard(' ')
    expect(radio('S')).toBeChecked()
  })

  it('shows a failed upload and leaves the answer empty', async () => {
    const { user, onSubmit } = draw({ shot: { 'x-sb-widget': 'photo', type: 'string', title: 'Photo' } }, { required: ['shot'] })
    server.use(http.post('/api/v1/entities/:ref/attachments', () => HttpResponse.json({ title: 'Too large', status: 413, detail: 'the file is too large' }, { status: 413 })))
    await user.upload(screen.getByLabelText(/Photo/), new File(['x'], 'big.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/too large/i)
    await user.click(press())
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('sends a parsed code that is submitted before its lookup answers; the server refuses one that names nothing (#8550)', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const { user, onSubmit } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } }, { required: ['spool'] })
    server.use(
      http.get('/api/v1/codes/:code', async () => {
        await held
        return HttpResponse.json({ title: 'Not found', status: 404, detail: 'none' }, { status: 404 })
      }),
    )
    await user.type(screen.getByLabelText(/Spool/), 's77{Enter}')
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-77' })
    release()
  })

  it('says when no thing has the code', async () => {
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool' } })
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ title: 'Not found', status: 404, detail: 'none' }, { status: 404 })))
    await user.type(screen.getByLabelText(/Spool/), 'Z-9{Enter}')
    expect(await screen.findByText('No thing has this code')).toBeInTheDocument()
  })

  it('uploads a photo and answers with the attachment id', async () => {
    const { user, onSubmit } = draw({ shot: { 'x-sb-widget': 'photo', type: 'string', title: 'Photo of the part' } }, { taskId: 't9' })
    const sent: string[] = []
    server.use(
      http.post('/api/v1/entities/:ref/attachments', ({ params }) => {
        sent.push(decodeURIComponent(String(params['ref'])))
        return HttpResponse.json({ id: 'att-42', filename: 'part.jpg' })
      }),
    )
    const input = screen.getByLabelText(/Photo of the part/)
    await user.upload(input, new File(['jpg'], 'part.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByText(/part\.jpg/)).toBeInTheDocument()
    await user.click(press())
    expect(sent).toEqual(['task:t9'])
    expect(onSubmit).toHaveBeenCalledWith({ shot: 'att-42' })
  })

  it('draws a file field that takes any file', () => {
    draw({ doc: { 'x-sb-widget': 'file', type: 'string', title: 'Delivery note' } })
    expect(screen.getByLabelText(/Delivery note/)).not.toHaveAttribute('accept')
  })

  it('opens the library picker for a library_file entity and answers with the file id', async () => {
    const { user, onSubmit } = draw({ file: { 'x-sb-widget': 'entity', kind: 'library_file', type: 'string', title: 'Model' } })
    await user.type(screen.getByRole('combobox', { name: /Model/ }), 'a')
    const hit = await screen.findAllByRole('option', { name: /\.(3mf|stl)/i })
    await user.click(hit[0]!)
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ file: expect.stringMatching(/^\d+$/) as unknown })
  })

  it('clears a chosen library file, so an optional field is sent empty', async () => {
    const { user, onSubmit } = draw({ file: { 'x-sb-widget': 'entity', kind: 'library_file', type: 'string', title: 'Model' } })
    await user.type(screen.getByRole('combobox', { name: /Model/ }), 'a')
    const hit = await screen.findAllByRole('option', { name: /\.(3mf|stl)/i })
    await user.click(hit[0]!)
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({})
  })

  it('draws a location entity as a scan field', () => {
    draw({ place: { 'x-sb-widget': 'entity', kind: 'location', type: 'string', title: 'Place' } })
    expect(screen.getByLabelText(/Place/)).toHaveAttribute('data-widget', 'scan')
  })

  it('takes weight in grams and shows the target', async () => {
    const { user, onSubmit } = draw(
      { grams: { 'x-sb-widget': 'weight', type: 'number', title: 'Weight' } },
      { expect: { weight_g: 640, tolerance_g: 96 } },
    )
    expect(screen.getByText('Expect 640 g ± 96 g')).toBeInTheDocument()
    await user.type(screen.getByLabelText(/Weight/), '612.5')
    expect(screen.getByText('g')).toBeInTheDocument()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ grams: 612.5 })
  })

  it('draws confirm as one large button that submits true', async () => {
    const { user, onSubmit } = draw({ done: { 'x-sb-widget': 'confirm', type: 'boolean', title: 'Plate is clear' } })
    await user.click(screen.getByRole('button', { name: 'Plate is clear' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ done: true }))
  })

  // #10698: a required lone confirm starts unpicked, and its one button still sends true.
  it('sends true from a required lone confirm with no Required error', async () => {
    const { user, onSubmit } = draw({ done: { 'x-sb-widget': 'confirm', type: 'boolean', title: 'Plate is clear' } }, { required: ['done'] })
    await user.click(screen.getByRole('button', { name: 'Plate is clear' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ done: true }))
    expect(screen.queryByText('Required')).not.toBeInTheDocument()
  })

  // #8532: beside other fields, a confirm sets a value and the form's own button sends it.
  it('draws confirm beside other fields as Yes and No that send nothing', async () => {
    const { user, onSubmit } = draw({
      done: { 'x-sb-widget': 'confirm', type: 'boolean', title: 'Plate is clear' },
      note: { type: 'string' },
    })
    const group = screen.getByRole('group', { name: /Plate is clear/ })
    await user.click(within(group).getByRole('button', { name: 'Yes' }))
    expect(within(group).getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true')
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(within(group).getByRole('button', { name: 'No' }))
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ done: false })
  })

  // #10683: a required confirm with no default is the person's pick, never a silent No.
  it('starts a required confirm with neither pressed and sends it only once picked', async () => {
    const { user, onSubmit } = draw(
      { done: { 'x-sb-widget': 'confirm', type: 'boolean', title: 'Plate is clear' }, note: { type: 'string' } },
      { required: ['done'] },
    )
    const group = screen.getByRole('group', { name: /Plate is clear/ })
    expect(within(group).getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'false')
    expect(within(group).getByRole('button', { name: 'No' })).toHaveAttribute('aria-pressed', 'false')
    await user.click(press())
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText('Required')).toBeInTheDocument()
    await user.click(within(group).getByRole('button', { name: 'No' }))
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ done: false })
  })

  // #10683: the field and the form share one rule, so a confirm beside a field the form cannot
  // draw is a Yes and No pair under the form's own button.
  it('draws a lone confirm beside an undrawn field as Yes and No under the Answer button', async () => {
    const { user, onSubmit } = draw({
      done: { 'x-sb-widget': 'confirm', type: 'boolean', title: 'Plate is clear' },
      extra: { type: 'object', title: 'Extra' },
    })
    expect(screen.getByText('This field cannot be answered here.')).toBeInTheDocument()
    const group = screen.getByRole('group', { name: /Plate is clear/ })
    await user.click(within(group).getByRole('button', { name: 'Yes' }))
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ done: true })
  })

  it('has no second button when a confirm is the only field', () => {
    draw({ done: { 'x-sb-widget': 'confirm', type: 'boolean', title: 'Plate is clear' } })
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull()
  })

  // #8532: a field with no title reads as words; the answer keeps its name.
  it('labels a field with no title by its name made readable', async () => {
    const { user, onSubmit } = draw({ weight_g: { type: 'number' } })
    expect(screen.queryByText('weight_g')).toBeNull()
    await user.type(screen.getByLabelText(/^Weight \(g\)/), '640')
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ weight_g: 640 })
  })

  it('draws the plain field for an unknown widget and logs it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    draw({ note: { 'x-sb-widget': 'hologram', type: 'string', title: 'Note' } })
    expect(screen.getByLabelText(/Note/)).toHaveAttribute('type', 'text')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('hologram'))
    warn.mockRestore()
    fireEvent.click(press())
  })
})

describe('the Scan button (#8550)', () => {
  let camera: ReturnType<typeof installCamera> | null = null
  let nfc: NdefStub | null = null
  afterEach(() => {
    camera?.restore()
    nfc?.restore()
    camera = null
    nfc = null
  })
  const urlRecord = (url: string) => ({ recordType: 'url', data: new TextEncoder().encode(url) })

  it('fills a scan field from the camera, then names the spool with its colour', async () => {
    camera = installCamera('https://sb.example.com/x/S-9')
    const { user, onSubmit } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { codes: ['S-9'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.getByLabelText(/Spool/)).toHaveValue('S-9'))
    expect(await screen.findByText(/Gold/)).toBeInTheDocument()
    expect(screen.getByLabelText('Fits')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Scanner' })).not.toBeInTheDocument()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9' })
  })

  it('fills an entity field of kind location from an NFC tag', async () => {
    nfc = installNdefStub()
    const { user, onSubmit } = draw({ shelf: { 'x-sb-widget': 'entity', type: 'string', title: 'Shelf', kind: 'location' } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(screen.getByText('This browser cannot read codes with the camera. Hold a tag to the phone, or type the code.')).toBeInTheDocument()
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:aa', records: [urlRecord('https://sb.example.com/x/L-01')] })
    await waitFor(() => expect(screen.getByLabelText(/Shelf/)).toHaveValue('L-1'))
    expect(await screen.findByText('Workshop')).toBeInTheDocument()
    expect(nfc.scanning).toBe(false)
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ shelf: 'L-1' })
  })

  it('refuses a read of the wrong kind at once, naming what the field wants', async () => {
    camera = installCamera('L-1')
    const codes = vi.fn()
    server.use(
      http.get('/api/v1/codes/:code', () => {
        codes()
        return HttpResponse.json({ kind: 'location', id: 'l1', code: 'L-1', name: 'Workshop', archived: false })
      }),
    )
    const { user, onSubmit } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { codes: ['S-9'] } } }, { required: ['spool'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText('L-1 is a place; this field wants spool S-9')).toBeInTheDocument()
    expect(codes).not.toHaveBeenCalled()
    await user.click(press())
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('reads an old spool label by the spool it names', async () => {
    camera = installCamera(`scadbuddy:spool:${spoolId(9)}`)
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { codes: ['S-9'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.getByLabelText(/Spool/)).toHaveValue('S-9'))
    expect(await screen.findByText(/Gold/)).toBeInTheDocument()
  })

  it('fills a scan field from a tag that holds no code, by the spool the tag is on', async () => {
    nfc = installNdefStub()
    const { user, onSubmit } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(screen.getByLabelText(/Spool/)).toHaveValue('S-3'))
    expect(screen.queryByText(/This tag holds no code/)).not.toBeInTheDocument()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-3' })
  })

  it('says a tag that holds no code is on no spool', async () => {
    nfc = installNdefStub()
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:99:88:77:66:55:44', records: [] })
    expect(await screen.findByText('This tag is on no spool and names no place. Scan the label, or type the code.')).toBeInTheDocument()
    expect(await screen.findByRole('group', { name: 'Pick the spool' })).toBeInTheDocument()
    expect(screen.getByLabelText('Find a spool')).toHaveValue('04:99:88:77:66:55:44')
  })

  it('opens no spool picker for a tag on no spool in a field that takes places', async () => {
    nfc = installNdefStub()
    const { user } = draw({ place: { 'x-sb-widget': 'scan', type: 'string', title: 'Place', expects: { kinds: ['location'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:99:88:77:66:55:44', records: [] })
    expect(await screen.findByText('This tag is on no spool and names no place. Scan the label, or type the code.')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Pick the spool' })).not.toBeInTheDocument()
  })

  it('says it could not look up a tag when the read fails', async () => {
    nfc = installNdefStub()
    server.use(http.post('/api/v1/filament/tags/reads', () => HttpResponse.json({ title: 'Busy', status: 503, detail: 'try later' }, { status: 503 })))
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    expect(await screen.findByText(/^ScadBuddy could not look up the tag/)).toBeInTheDocument()
    expect(screen.getByLabelText(/Spool/)).toHaveValue('')
  })

  it('drops a tag read that answers after the person typed', async () => {
    nfc = installNdefStub()
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        await answered
        return HttpResponse.json({ title: 'Busy', status: 503, detail: 'try later' }, { status: 503 })
      }),
    )
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    expect(await screen.findByText('Looking up…')).toBeInTheDocument()
    const field = screen.getByLabelText(/Spool/)
    await user.type(field, 'S-9')
    answer()
    await waitFor(() => expect(screen.queryByText('Looking up…')).not.toBeInTheDocument())
    await delay(50)
    expect(screen.queryByText(/could not look up the tag/)).not.toBeInTheDocument()
    expect(field).toHaveValue('S-9')
  })

  it('drops a tag read that a newer tag read overtook', async () => {
    nfc = installNdefStub()
    let first = true
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        if (!first) return undefined
        first = false
        await answered
        return HttpResponse.json({ title: 'Busy', status: 503, detail: 'try later' }, { status: 503 })
      }),
    )
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:99:88:77:66:55:44', records: [] })
    expect(await screen.findByText('Looking up…')).toBeInTheDocument()
    await waitFor(() => expect(nfc!.scanning).toBe(false))
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(screen.getByLabelText(/Spool/)).toHaveValue('S-3'))
    answer()
    await delay(50)
    expect(screen.queryByText(/could not look up the tag/)).not.toBeInTheDocument()
    expect(screen.getByLabelText(/Spool/)).toHaveValue('S-3')
  })

  it('drops a tag read that answers after a newer tag read set the field (#10495)', async () => {
    nfc = installNdefStub()
    let first = true
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        if (!first) return undefined
        first = false
        await answered
        // On to the mocks' own answer: this tag is on no spool, which refuses and opens the picker.
        return undefined
      }),
    )
    const { user } = draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } } })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:99:88:77:66:55:44', records: [] })
    expect(await screen.findByText('Looking up…')).toBeInTheDocument()
    await waitFor(() => expect(nfc!.scanning).toBe(false))
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(screen.getByLabelText(/Spool/)).toHaveValue('S-3'))
    answer()
    await delay(50)
    expect(screen.queryByText(/on no spool/)).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/Spool/)).toHaveValue('S-3')
  })

  it('hands a tag with no code to onTag, and says it holds no code without onTag (#9030)', async () => {
    nfc = installNdefStub()
    const onRead = vi.fn()
    const onTag = vi.fn()
    const view = renderPage(
      <ScanButton onRead={onRead} onTag={onTag}>
        <input aria-label="Box" />
      </ScanButton>,
    )
    await view.user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:aa', records: [] })
    await waitFor(() => expect(onTag).toHaveBeenCalledWith(expect.objectContaining({ uid: '04:aa', records: [] })))
    expect(onRead).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Scanner' })).not.toBeInTheDocument()
    view.unmount()

    const plain = renderPage(
      <ScanButton onRead={onRead}>
        <input aria-label="Box" />
      </ScanButton>,
    )
    await plain.user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:bb', records: [] })
    expect(await screen.findByText('This tag holds no code. Hold a label’s tag to the phone, or type the code.')).toBeInTheDocument()
    expect(onRead).not.toHaveBeenCalled()
    expect(onTag).toHaveBeenCalledTimes(1)
  })

  it('shows no Scan button where the device reads neither the camera nor NFC', () => {
    draw({ spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool' } })
    expect(screen.queryByRole('button', { name: 'Scan' })).not.toBeInTheDocument()
  })
})

describe('a scan that matches sends the answer by itself (#8787)', () => {
  let camera: ReturnType<typeof installCamera> | null = null
  afterEach(() => {
    camera?.restore()
    camera = null
  })
  const spool = (more: Record<string, unknown> = {}) => ({ 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] }, ...more })

  it('sends a matching scan when it fills the only required field', async () => {
    camera = installCamera('https://sb.example.com/x/S-9')
    const { user, onSubmit } = draw({ spool: spool() }, { required: ['spool'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9' }, { note: 'Sent S-9' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('waits for Send while another required field is empty', async () => {
    camera = installCamera('https://sb.example.com/x/S-9')
    const { user, onSubmit } = draw({ spool: spool(), note: { type: 'string', title: 'Note' } }, { required: ['spool', 'note'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(/Gold/)).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    await user.type(screen.getByLabelText(/Note/), 'ok')
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9', note: 'ok' })
  })

  it('waits for Send when the field opts out with x-sb-autosubmit false', async () => {
    camera = installCamera('https://sb.example.com/x/S-9')
    const { user, onSubmit } = draw({ spool: spool({ 'x-sb-autosubmit': false }) }, { required: ['spool'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(/Gold/)).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9' })
  })

  it('opens the spool picker with the read in its search for a read with no match, and a pick sends', async () => {
    camera = installCamera('S-99999')
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ title: 'Not found', status: 404, detail: 'none' }, { status: 404 })))
    const { user, onSubmit } = draw({ spool: spool() }, { required: ['spool'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByRole('group', { name: 'Pick the spool' })).toBeInTheDocument()
    const search = screen.getByLabelText('Find a spool')
    expect(search).toHaveValue('S-99999')
    expect(onSubmit).not.toHaveBeenCalled()
    await user.clear(search)
    await user.type(search, 'Gold')
    await user.click(await screen.findByRole('radio', { name: /^S-9 Gold/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9' }, { note: 'Sent S-9' }))
    expect(screen.queryByRole('group', { name: 'Pick the spool' })).not.toBeInTheDocument()
  })

  it('checks a pick against the field: a spool the field does not expect is refused and not sent', async () => {
    camera = installCamera('S-4')
    const { user, onSubmit } = draw({ spool: spool({ expects: { codes: ['S-3'] } }) }, { required: ['spool'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    const search = await screen.findByLabelText('Find a spool')
    await user.clear(search)
    await user.type(search, 'Gold')
    await user.click(await screen.findByRole('radio', { name: /^S-9 Gold/ }))
    expect(await screen.findByText(/S-3/)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /^Spool/ })).not.toHaveValue('S-9')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('waits when another scan field holds typed text that is not taken yet', async () => {
    camera = installCamera('S-9')
    // The shelf's text stays in its lookup: it is not taken and not refused.
    server.use(
      http.get('/api/v1/codes/:code', async ({ params }) => {
        if (params.code === 'L-') await delay('infinite')
      }),
    )
    const { user, onSubmit } = draw({ spool: spool(), shelf: spool({ title: 'Shelf', expects: { kinds: ['location'] } }) }, { required: ['spool'] })
    await user.type(screen.getByRole('textbox', { name: /^Shelf/ }), 'L-')
    await user.click(screen.getAllByRole('button', { name: 'Scan' })[0]!)
    await waitFor(() => expect(screen.getByRole('textbox', { name: /^Spool/ })).toHaveValue('S-9'))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('sends a matching read when another scan field holds a code it refused (#8828)', async () => {
    camera = installCamera('S-9')
    const { user, onSubmit } = draw({ spool: spool(), shelf: spool({ title: 'Shelf', expects: { kinds: ['location'] } }) }, { required: ['spool'] })
    await user.type(screen.getByRole('textbox', { name: /^Shelf/ }), 'S-9{Enter}')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'Scan' })[0]!)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9' }, { note: 'Sent S-9' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('goes back to the scan from the picker and sends nothing', async () => {
    camera = installCamera('L-1')
    const { user, onSubmit } = draw({ spool: spool() }, { required: ['spool'] })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByLabelText('Find a spool')).toHaveValue('L-1')
    await user.click(screen.getByRole('button', { name: 'Back to the scan' }))
    expect(screen.queryByRole('group', { name: 'Pick the spool' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /^Spool/ })).toHaveFocus()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('a photo field that attaches to an entity (#9003)', () => {
  const photo = (attach_to: unknown, more: Record<string, unknown> = {}) => ({ 'x-sb-widget': 'photo', type: 'string', title: 'Label photo', attach_to, ...more })
  const image = (id: string, entity: string) => ({ id, entity, kind: 'image', role: 'label', filename: `${id}.jpg`, media_type: 'image/jpeg' })

  it('uploads to the fixed entity with its role and offers its photos to pick', async () => {
    // jsdom's FormData does not reach msw, so the role sent is not read here.
    const sent: string[] = []
    server.use(
      http.get('/api/v1/entities/:ref/attachments', () =>
        HttpResponse.json({ attachments: [image('old', 'spool:s1'), { ...image('pdf', 'spool:s1'), kind: 'document' }] }),
      ),
      http.post('/api/v1/entities/:ref/attachments', ({ params }) => {
        sent.push(decodeURIComponent(String(params['ref'])))
        return HttpResponse.json(image('new', 'spool:s1'))
      }),
    )
    const { user, onSubmit } = draw({ shot: photo('spool:s1', { role: 'label' }), note: { type: 'string', title: 'Note' } }, { required: ['note'] })
    const offered = await screen.findByRole('radio', { name: 'old.jpg' })
    expect(screen.queryByRole('radio', { name: 'pdf.jpg' })).not.toBeInTheDocument()
    await user.click(offered)
    expect(offered).toHaveAttribute('aria-checked', 'true')
    await user.type(screen.getByLabelText(/Note/), 'ok')
    await user.click(press())
    expect(onSubmit).toHaveBeenCalledWith({ shot: 'old', note: 'ok' })
    await user.upload(screen.getByLabelText(/Label photo/), new File(['jpg'], 'label.jpg', { type: 'image/jpeg' }))
    await waitFor(() => expect(sent).toEqual(['spool:s1']))
    expect(await screen.findByRole('radio', { name: 'new.jpg' })).toHaveAttribute('aria-checked', 'true')
  })

  it('waits for the scan field, then uploads to what it names and sends by itself', async () => {
    const sent: string[] = []
    server.use(
      http.get('/api/v1/codes/:code', () => HttpResponse.json({ kind: 'spool', id: 's9', code: 'S-9', name: null, archived: false })),
      http.get('/api/v1/entities/:ref/attachments', () => HttpResponse.json({ attachments: [] })),
      http.post('/api/v1/entities/:ref/attachments', ({ params }) => {
        sent.push(decodeURIComponent(String(params['ref'])))
        return HttpResponse.json(image('a1', 'spool:s9'))
      }),
    )
    const { user, onSubmit } = draw(
      { spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } }, shot: photo({ field: 'spool' }) },
      { required: ['spool', 'shot'] },
    )
    expect(screen.getByText('Scan Spool first: the photo goes on what it names.')).toBeInTheDocument()
    expect(screen.getByLabelText(/Label photo/)).toBeDisabled()
    await user.type(screen.getByLabelText(/^Spool/), 'S-9{Enter}')
    await waitFor(() => expect(screen.getByLabelText(/Label photo/)).toBeEnabled())
    expect(onSubmit).not.toHaveBeenCalled()
    await user.upload(screen.getByLabelText(/Label photo/), new File(['jpg'], 'label.jpg', { type: 'image/jpeg' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ spool: 'S-9', shot: 'a1' }, { note: 'Sent the photo' }))
    expect(sent).toEqual(['spool:s9'])
  })

  it('drops an upload that ends after the scan field names another row', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const sent: string[] = []
    server.use(
      http.get('/api/v1/codes/:code', ({ params }) => {
        const n = String(params['code']).replace(/^S-/, '')
        return HttpResponse.json({ kind: 'spool', id: `s${n}`, code: `S-${n}`, name: null, archived: false })
      }),
      http.get('/api/v1/entities/:ref/attachments', () => HttpResponse.json({ attachments: [] })),
      http.post('/api/v1/entities/:ref/attachments', async ({ params }) => {
        sent.push(decodeURIComponent(String(params['ref'])))
        await held
        return HttpResponse.json(image('a1', 'spool:s9'))
      }),
    )
    const { user, onSubmit } = draw(
      { spool: { 'x-sb-widget': 'scan', type: 'string', title: 'Spool', expects: { kinds: ['spool'] } }, shot: photo({ field: 'spool' }) },
      { required: ['spool', 'shot'] },
    )
    await user.type(screen.getByLabelText(/^Spool/), 'S-9{Enter}')
    await waitFor(() => expect(screen.getByLabelText(/Label photo/)).toBeEnabled())
    await user.upload(screen.getByLabelText(/Label photo/), new File(['jpg'], 'label.jpg', { type: 'image/jpeg' }))
    await waitFor(() => expect(sent).toEqual(['spool:s9']))
    // Another spool is scanned while S-9's upload is still running.
    await user.clear(screen.getByLabelText(/^Spool/))
    await user.type(screen.getByLabelText(/^Spool/), 'S-10{Enter}')
    release()
    await waitFor(() => expect(screen.queryByText(/Uploading/)).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByLabelText(/Label photo/)).toBeEnabled())
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByText(/Uploaded/)).not.toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'a1.jpg' })).not.toBeInTheDocument()
    // The answer has no photo: the required field stops it.
    await user.click(press())
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('holds the upload while the code names a row the scan field does not take', async () => {
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ kind: 'location', id: 'l2', code: 'L-2', name: 'Shelf', archived: false })))
    const { user } = draw({ box: { 'x-sb-widget': 'scan', type: 'string', title: 'Box', expects: { kinds: ['spool'] } }, shot: photo({ field: 'box' }) })
    await user.type(screen.getByLabelText(/^Box/), 'L-2')
    await user.tab()
    // The scan field takes no place, so it holds no code: the photo waits for one.
    expect(await screen.findByText(/L-2 is a place/)).toBeInTheDocument()
    expect(screen.getByText('Scan Box first: the photo goes on what it names.')).toBeInTheDocument()
    expect(screen.getByLabelText(/Label photo/)).toBeDisabled()
  })
})

describe('a scan field that is gone', () => {
  it('drops the answer of a lookup that ends after the field unmounts', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let answered!: () => void
    const answer = new Promise<void>((resolve) => (answered = resolve))
    server.use(
      http.get('/api/v1/codes/:code', async ({ params }) => {
        await held
        answered()
        return HttpResponse.json({ kind: 'location', id: 'loc-1', code: String(params['code']), name: 'Shelf', archived: false })
      }),
    )
    const onChange = vi.fn()
    const onId = vi.fn()
    const { user, unmount } = renderPage(<ScanField id="where" expects={{ kinds: ['location'] }} value="" onChange={onChange} onId={onId} />)
    await user.type(screen.getByRole('textbox'), 'L-1{Enter}')
    onChange.mockClear()
    onId.mockClear()
    unmount()
    release()
    await answer
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(onChange).not.toHaveBeenCalled()
    expect(onId).not.toHaveBeenCalled()
  })
})
