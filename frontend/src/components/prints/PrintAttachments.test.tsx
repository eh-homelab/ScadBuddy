import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { LIST_POLL_MS } from '../devices/useDevices'
import { OLD_PHONE, PHONE, setDevices, setStepMs } from '../../mocks/features/devices'
import { attachmentsOf } from '../../mocks/features/printAttachments'
import { prints } from '../../mocks/fixtures'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { PrintDetailPage } from '../../pages/PrintDetailPage'

function render() {
  return renderPage(
    <Routes>
      <Route path="/history/:archiveId" element={<PrintDetailPage />} />
    </Routes>,
    { route: '/history/35' },
  )
}

async function attachments(): Promise<HTMLElement> {
  return await screen.findByRole('region', { name: 'Photos and videos' })
}

const photo = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'desk.png', { type: 'image/png' })
const video = () => new File([new Uint8Array(64)], 'spin.mp4', { type: 'video/mp4' })
const MB = 1024 * 1024
/** Over a 1 MB upload limit. */
const big = (name = 'spin.mp4') => new File([new Uint8Array(2 * MB)], name, { type: 'video/mp4' })
const limitOf = (bytes: number) =>
  http.get('/api/v1/settings', ({ request }) =>
    request.url.endsWith('/settings') ? HttpResponse.json({ media_upload_max_bytes: bytes }) : undefined,
  )

describe('a print’s own photos and videos (#309, #311)', () => {
  it('offers the camera on a phone, and files, and says when there are none yet', async () => {
    render()
    const section = await attachments()
    const camera = within(section).getByLabelText('Take a photo')
    expect(camera).toHaveAttribute('capture', 'environment')
    expect(camera).toHaveAttribute('accept', 'image/*')
    expect(within(section).getByLabelText('Choose files')).toHaveAttribute('multiple')
    expect(section).toHaveTextContent('No photos or videos added yet.')
  })

  it('adds chosen files and shows them, in the gallery and the files too', async () => {
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), [photo(), video()])

    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2))
    expect(sent.mock.calls.map(([archive, file]) => [archive, file.name])).toEqual([
      [35, 'desk.png'],
      [35, 'spin.mp4'],
    ])
    // Print 35 printed twice: what is added goes to its newest run, the second (#9558).
    const added = await within(section).findByRole('list', { name: 'Photos and videos of run 2' })
    await waitFor(() => expect(within(added).getAllByRole('listitem')).toHaveLength(2))
    // The two uploads run at once, so either can be given the first id.
    expect(within(added).getByRole('img', { name: 'desk.png' })).toHaveAttribute(
      'src',
      expect.stringMatching(/^\/api\/v1\/prints\/35\/attachments\/\d+\/file$/),
    )
    expect(within(added).getByRole('group', { name: 'spin.mp4' }).querySelector('video')).toBeInTheDocument()
    const files = screen.getByRole('region', { name: 'Files' })
    expect(within(files).getByRole('button', { name: 'Video, spin.mp4, open' })).toBeInTheDocument()
    expect(within(files).getByRole('button', { name: 'Photo, desk.png, open' })).toBeInTheDocument()
    sent.mockRestore()
  })

  it('takes a dropped file', async () => {
    render()
    const drop = within(await attachments()).getByTestId('attach-drop')
    const data = { files: [photo()], types: ['Files'] }
    drop.dispatchEvent(Object.assign(new Event('drop', { bubbles: true }), { dataTransfer: data }))
    expect(await within(await attachments()).findByRole('img', { name: 'desk.png' })).toBeInTheDocument()
  })

  it('refuses a file over the upload limit before sending it, naming the limit', async () => {
    let posted = false
    server.use(
      http.get('/api/v1/settings', ({ request }) =>
        request.url.endsWith('/settings') ? HttpResponse.json({ media_upload_max_bytes: MB }) : undefined,
      ),
      http.post('/api/v1/prints/35/attachments', () => {
        posted = true
        return HttpResponse.json({}, { status: 500 })
      }),
    )
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), big())

    // A figure that tells a person something (#3114), not "the 0 MB upload limit".
    expect(await within(section).findByRole('alert')).toHaveTextContent('spin.mp4 is larger than the 1 MB upload limit.')
    expect(posted).toBe(false)
  })

  it('captions, promotes to the template’s gallery, and removes behind a confirmation', async () => {
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), photo())
    const item = await within(section).findByRole('listitem', { name: 'desk.png' })

    await user.type(within(item).getByLabelText('Caption for desk.png'), 'On the desk')
    await user.click(within(item).getByRole('button', { name: 'Save' }))
    const captioned = await within(section).findByRole('listitem', { name: 'On the desk' })

    await user.click(within(captioned).getByRole('button', { name: 'Add to the template’s gallery' }))
    expect(await within(captioned).findByRole('button', { name: 'Added to the gallery' })).toBeDisabled()
    const done = prints.find((print) => print.archive_id === 35)!
    expect(within(captioned).getByRole('link', { name: 'See the gallery' })).toHaveAttribute('href', `/m/${done.slug}`)

    await user.click(within(captioned).getByRole('button', { name: 'Remove' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Remove On the desk?' })
    expect(confirm).toHaveTextContent('Delete it from ScadBuddy and Bambuddy?')
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(within(section).getByRole('listitem', { name: 'On the desk' })).toBeInTheDocument()

    await user.click(within(captioned).getByRole('button', { name: 'Remove' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    expect(await within(section).findByText('No photos or videos added yet.')).toBeInTheDocument()
  })

  it('keeps one progress row per upload, though a phone names every photo alike', async () => {
    const pending: Array<() => void> = []
    const sent = vi.spyOn(api, 'addPrintAttachment').mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve(undefined as never))),
    )
    const { user } = render()
    const section = await attachments()
    const same = () => new File([new Uint8Array([0xff, 0xd8, 0xff])], 'image.jpg', { type: 'image/jpeg' })
    await user.upload(within(section).getByLabelText('Choose files'), same())
    await user.upload(within(section).getByLabelText('Take a photo'), same())
    const uploading = await within(section).findByRole('list', { name: 'Uploading' })
    await waitFor(() => expect(within(uploading).getAllByRole('listitem')).toHaveLength(2))
    pending[0]!()
    await waitFor(() => expect(within(uploading).getAllByRole('listitem')).toHaveLength(1))
    pending[1]!()
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Uploading' })).toBeNull())
    sent.mockRestore()
  })

  it('takes a caption as long as the server does', async () => {
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), photo())
    const item = await within(section).findByRole('listitem', { name: 'desk.png' })
    expect(within(item).getByLabelText('Caption for desk.png')).toHaveAttribute('maxlength', '1000')
  })

  it('remembers a copy in the gallery after a reload, so it is not offered twice', async () => {
    const done = prints.find((print) => print.archive_id === 35)!
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          attachment_count: 1,
          media: {
            ...done.media,
            attachments: [
              {
                id: 7,
                kind: 'photo',
                caption: null,
                url: '/api/v1/prints/35/attachments/7/file',
                filename: 'kept.png',
                size_bytes: 10,
                promoted_to: [done.slug!],
                created_at: null,
              },
            ],
          },
        }),
      ),
    )
    render()
    const item = await within(await attachments()).findByRole('listitem', { name: 'kept.png' })
    expect(within(item).getByRole('button', { name: 'Added to the gallery' })).toBeDisabled()
  })

  it('takes a copy made elsewhere as made, not as an error (#3114)', async () => {
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), photo())
    const item = await within(section).findByRole('listitem', { name: 'desk.png' })
    // Another tab copies it into the gallery first: this one's promote is answered 409.
    const done = prints.find((print) => print.archive_id === 35)!
    attachmentsOf(35)[0]!.promoted_to.push(done.slug!)

    await user.click(within(item).getByRole('button', { name: 'Add to the template’s gallery' }))
    expect(await within(item).findByRole('button', { name: 'Added to the gallery' })).toBeDisabled()
    expect(within(item).queryByRole('alert')).toBeNull()
  })

  it('lists two refusals in the same words twice (#3114)', async () => {
    server.use(limitOf(MB))
    const errors = vi.spyOn(console, 'error')
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), [big('image.jpg'), big('image.jpg')])

    const alert = await within(section).findByRole('alert')
    expect(within(alert).getAllByRole('listitem')).toHaveLength(2)
    expect(errors.mock.calls.some((call) => String(call[0]).includes('same key'))).toBe(false)
    errors.mockRestore()
  })

  it('sends at most four at a time, across picks, and starts the next as one ends', async () => {
    const pending: Array<{ name: string; done: () => void }> = []
    const sent = vi.spyOn(api, 'addPrintAttachment').mockImplementation(
      (_archive, file) => new Promise((resolve) => pending.push({ name: file.name, done: () => resolve(undefined as never) })),
    )
    const { user } = render()
    const section = await attachments()
    const named = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: 'image/jpeg' })
    const choose = within(section).getByLabelText('Choose files')
    await user.upload(choose, ['1', '2', '3'].map((n) => named(`${n}.jpg`)))
    await user.upload(choose, ['4', '5', '6'].map((n) => named(`${n}.jpg`)))

    await waitFor(() => expect(pending.map((p) => p.name)).toEqual(['1.jpg', '2.jpg', '3.jpg', '4.jpg']))
    // The waiting ones are listed too.
    const uploading = within(section).getByRole('list', { name: 'Uploading' })
    expect(within(uploading).getAllByRole('listitem')).toHaveLength(6)

    pending[1]!.done()
    await waitFor(() => expect(pending).toHaveLength(5))
    expect(pending[4]!.name).toBe('5.jpg')
    for (const p of [...pending]) p.done()
    await waitFor(() => expect(pending).toHaveLength(6))
    pending[5]!.done()
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Uploading' })).toBeNull())
    sent.mockRestore()
  })

  it('sends as many at once as the setting says (#9391)', async () => {
    server.use(
      http.get('/api/v1/settings', ({ request }) =>
        request.url.endsWith('/settings') ? HttpResponse.json({ media_upload_max_bytes: 1024 * MB, media_uploads_at_once: 2 }) : undefined,
      ),
    )
    const pending: Array<{ name: string; done: () => void }> = []
    const sent = vi.spyOn(api, 'addPrintAttachment').mockImplementation(
      (_archive, file) => new Promise((resolve) => pending.push({ name: file.name, done: () => resolve(undefined as never) })),
    )
    const { user } = render()
    const section = await attachments()
    const named = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: 'image/jpeg' })
    await user.upload(within(section).getByLabelText('Choose files'), ['1', '2', '3'].map((n) => named(`${n}.jpg`)))

    await waitFor(() => expect(pending.map((p) => p.name)).toEqual(['1.jpg', '2.jpg']))
    pending[0]!.done()
    await waitFor(() => expect(pending.map((p) => p.name)).toEqual(['1.jpg', '2.jpg', '3.jpg']))
    for (const p of [...pending]) p.done()
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Uploading' })).toBeNull())
    sent.mockRestore()
  })

  it('hands a failed upload’s slot to the next waiting one, and says it failed (#9544)', async () => {
    const pending: Array<{ name: string; done: () => void; fail: () => void }> = []
    const sent = vi.spyOn(api, 'addPrintAttachment').mockImplementation(
      (_archive, file) =>
        new Promise((resolve, reject) =>
          pending.push({ name: file.name, done: () => resolve(undefined as never), fail: () => reject(new Error('the store refused it')) }),
        ),
    )
    const { user } = render()
    const section = await attachments()
    const named = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: 'image/jpeg' })
    await user.upload(
      within(section).getByLabelText('Choose files'),
      ['1', '2', '3', '4', '5', '6'].map((n) => named(`${n}.jpg`)),
    )
    await waitFor(() => expect(pending.map((p) => p.name)).toEqual(['1.jpg', '2.jpg', '3.jpg', '4.jpg']))

    pending[1]!.fail()
    await waitFor(() => expect(pending.map((p) => p.name)).toEqual(['1.jpg', '2.jpg', '3.jpg', '4.jpg', '5.jpg']))
    expect(await within(section).findByRole('alert')).toHaveTextContent('2.jpg:')
    // The failure freed one slot only: a sixth upload would run five at once (#9716).
    expect(pending.map((p) => p.name)).not.toContain('6.jpg')
    for (const p of [...pending]) p.done()
    await waitFor(() => expect(pending).toHaveLength(6))
    pending[5]!.done()
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Uploading' })).toBeNull())
    sent.mockRestore()
  })

  it('shows each upload as it lands, not once the batch has (#3114)', async () => {
    const pending: Array<() => void> = []
    const add = api.addPrintAttachment.bind(api)
    const sent = vi
      .spyOn(api, 'addPrintAttachment')
      .mockImplementation((...args) => new Promise((resolve) => pending.push(() => resolve(add(...args)))))
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), [photo(), video()])
    // Both go at once (at most four at a time).
    await waitFor(() => expect(pending).toHaveLength(2))
    pending[0]!()

    // The video still uploads; the photo is listed already.
    expect(await within(section).findByRole('img', { name: 'desk.png' })).toBeInTheDocument()
    expect(within(section).getByRole('list', { name: 'Uploading' })).toHaveTextContent('spin.mp4')
    pending[1]!()
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Uploading' })).toBeNull())
    sent.mockRestore()
  })

  it('keeps an earlier drop’s refusals while it still uploads (#3114)', async () => {
    server.use(limitOf(MB))
    const pending: Array<() => void> = []
    const sent = vi.spyOn(api, 'addPrintAttachment').mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve(undefined as never))),
    )
    const { user } = render()
    const section = await attachments()
    const choose = within(section).getByLabelText('Choose files')
    await user.upload(choose, [big('first.mp4'), photo()])
    await waitFor(() => expect(pending).toHaveLength(1))
    await user.upload(choose, big('second.mp4'))

    const alert = await within(section).findByRole('alert')
    await waitFor(() => expect(alert).toHaveTextContent('second.mp4'))
    expect(alert).toHaveTextContent('first.mp4')

    // Nothing uploads now: a new pick starts a new list.
    pending[0]!()
    await waitFor(() => expect(within(section).queryByRole('list', { name: 'Uploading' })).toBeNull())
    await user.upload(choose, big('third.mp4'))
    await waitFor(() => expect(within(section).getByRole('alert')).toHaveTextContent('third.mp4'))
    expect(within(section).getByRole('alert')).not.toHaveTextContent('first.mp4')
    sent.mockRestore()
  })
})

describe('a print printed more than once: each run with its own photos (#9558)', () => {
  const done = prints.find((print) => print.archive_id === 35)!
  const shot = (id: number, filename: string, run_id: number | null) => ({
    id,
    kind: 'photo' as const,
    caption: null,
    url: `/api/v1/prints/35/attachments/${id}/file`,
    filename,
    size_bytes: 10,
    promoted_to: [],
    created_at: null,
    run_id,
  })
  const withAttachments = (shots: ReturnType<typeof shot>[], runs = done.outcome.runs) =>
    server.use(
      http.get('/api/v1/prints/35', () =>
        HttpResponse.json({
          ...done,
          attachment_count: shots.length,
          media: { ...done.media, attachments: shots },
          outcome: { ...done.outcome, runs },
        }),
      ),
    )

  it('shows each run, newest first, with its facts and only its own photos, then those with no run', async () => {
    // Run 72 started after run 71: it is run 2.
    withAttachments([shot(1, 'second.png', 72), shot(2, 'first.png', 71), shot(3, 'loose.png', null), shot(4, 'gone.png', 99)])
    render()
    const section = await attachments()
    const runs = await within(section).findByRole('list', { name: 'Runs and their photos' })
    const [second, first] = within(runs).getAllByRole('listitem', { name: /^Run \d$/ })
    expect(second).toHaveAccessibleName('Run 2')
    expect(first).toHaveAccessibleName('Run 1')
    expect(second).toHaveTextContent('Succeeded')
    expect(second).toHaveTextContent('16.36 g')
    expect(first).toHaveTextContent('Cancelled')
    expect(first).toHaveTextContent('12m')
    expect(within(second!).getByRole('img', { name: 'second.png' })).toBeInTheDocument()
    expect(within(second!).queryByRole('img', { name: 'first.png' })).toBeNull()
    expect(within(first!).getByRole('img', { name: 'first.png' })).toBeInTheDocument()
    const loose = within(section).getByRole('list', { name: 'Photos and videos not assigned to a run' })
    expect(within(loose).getByRole('img', { name: 'loose.png' })).toBeInTheDocument()
    // A run the print no longer lists counts as none.
    expect(within(loose).getByRole('img', { name: 'gone.png' })).toBeInTheDocument()
  })

  it('says when a run has no photos yet', async () => {
    withAttachments([shot(1, 'second.png', 72)])
    render()
    const runs = await within(await attachments()).findByRole('list', { name: 'Runs and their photos' })
    const first = within(runs).getByRole('listitem', { name: 'Run 1' })
    expect(first).toHaveTextContent('No photos or videos of this run yet.')
  })

  it('adds to the newest run unless another is picked', async () => {
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    expect(within(section).getByRole('combobox', { name: 'Add to run' })).toHaveTextContent('Run 2')
    await user.upload(within(section).getByLabelText('Choose files'), photo())
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    expect(sent.mock.calls[0]![4]).toBe(72)
    expect(await within(section).findByRole('list', { name: 'Photos and videos of run 2' })).toBeInTheDocument()
    sent.mockRestore()
  })

  it('moves a photo to another run, then to no run, from its run picker (#9642)', async () => {
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const moved = vi.spyOn(api, 'movePrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.upload(within(section).getByLabelText('Choose files'), photo())
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    // The id the upload's answer gave the photo, which each move must name.
    const { id } = await (sent.mock.results[0]!.value as ReturnType<typeof api.addPrintAttachment>)
    expect(id).toEqual(expect.any(Number))
    const second = await within(section).findByRole('list', { name: 'Photos and videos of run 2' })
    const item = await within(second).findByRole('listitem', { name: 'desk.png' })

    await user.click(within(item).getByRole('combobox', { name: 'Run of desk.png' }))
    await user.click(await screen.findByRole('option', { name: /^Run 1/ }))
    await waitFor(() => expect(moved).toHaveBeenCalledTimes(1))
    expect(moved.mock.calls[0]).toEqual([35, id, 71])
    const first = await within(section).findByRole('list', { name: 'Photos and videos of run 1' })
    const there = await within(first).findByRole('listitem', { name: 'desk.png' })

    await user.click(within(there).getByRole('combobox', { name: 'Run of desk.png' }))
    await user.click(await screen.findByRole('option', { name: 'Not assigned to a run' }))
    await waitFor(() => expect(moved).toHaveBeenCalledTimes(2))
    expect(moved.mock.calls[1]).toEqual([35, id, null])
    const loose = await within(section).findByRole('list', { name: 'Photos and videos not assigned to a run' })
    expect(await within(loose).findByRole('listitem', { name: 'desk.png' })).toBeInTheDocument()
    sent.mockRestore()
    moved.mockRestore()
  })

  it('looks as before for a print with one run: one list and no run picker', async () => {
    const only = done.outcome.runs.at(-1)!
    withAttachments([shot(1, 'second.png', only.id)], [only])
    render()
    const section = await attachments()
    expect(await within(section).findByRole('list', { name: 'Added photos and videos' })).toBeInTheDocument()
    expect(within(section).queryByRole('list', { name: 'Runs and their photos' })).toBeNull()
    expect(within(section).queryByRole('combobox', { name: 'Add to run' })).toBeNull()
    expect(within(section).queryByRole('combobox', { name: /^Run of/ })).toBeNull()
  })
})

describe('Take a photo with a paired phone (#8996)', () => {
  it('stays one click to this device’s camera with no phone that takes photos', async () => {
    setDevices([OLD_PHONE, { ...PHONE, capabilities: ['nfc.read'] }])
    render()
    const section = await attachments()
    const camera = within(section).getByLabelText('Take a photo')
    expect(camera).toHaveAttribute('capture', 'environment')
    expect(camera.closest('label')).not.toBeNull()
    expect(within(section).queryByRole('button', { name: 'Take a photo' })).toBeNull()
  })

  it('offers this device’s camera and each phone that takes photos, and adds the phone’s photo', async () => {
    setStepMs(10)
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.click(await within(section).findByRole('button', { name: 'Take a photo' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['This device’s camera', 'Pixel 8'])

    await user.click(within(menu).getByRole('menuitem', { name: 'Pixel 8' }))
    const dialog = await screen.findByRole('dialog', { name: 'Take a photo with Pixel 8' })
    expect(within(dialog).getByTestId('device-call')).toBeInTheDocument()

    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    const [archive, file] = sent.mock.calls[0]!
    expect(archive).toBe(35)
    expect(file.name).toMatch(/^phone-photo-[\d-]+\.jpg$/)
    expect(file.type).toBe('image/jpeg')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    sent.mockRestore()
  })

  it('adds a photo from this device’s camera picked from the menu', async () => {
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.click(await within(section).findByRole('button', { name: 'Take a photo' }))
    await user.click(await screen.findByRole('menuitem', { name: 'This device’s camera' }))
    const shot = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'shot.jpg', { type: 'image/jpeg' })
    await user.upload(within(section).getByLabelText('Take a photo'), shot)
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    const [archive, file] = sent.mock.calls[0]!
    expect(archive).toBe(35)
    expect(file).toBe(shot)
    sent.mockRestore()
  })

  it('drops a phone’s photo still on its way when the dialog closes', async () => {
    setStepMs(10)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let served = false
    server.use(
      http.get('/api/v1/devices/reads/:id/blob', async () => {
        await gate
        served = true
        return new HttpResponse(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'Content-Type': 'image/jpeg' } })
      }),
    )
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.click(await within(section).findByRole('button', { name: 'Take a photo' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Pixel 8' }))
    const dialog = await screen.findByRole('dialog', { name: 'Take a photo with Pixel 8' })
    expect(await within(dialog).findByText('Getting the photo from the phone…')).toBeInTheDocument()
    expect(within(dialog).queryByText('Finished.')).not.toBeVisible()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    release()
    await waitFor(() => expect(served).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent).not.toHaveBeenCalled()
    sent.mockRestore()
  })

  it('keeps the dialog and the call when the phone stops being callable while it takes the photo', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      setStepMs(1500)
      const sent = vi.spyOn(api, 'addPrintAttachment')
      const { user } = render()
      const section = await attachments()
      await user.click(await within(section).findByRole('button', { name: 'Take a photo' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Pixel 8' }))
      await screen.findByRole('dialog', { name: 'Take a photo with Pixel 8' })

      // The camera pauses the app, so core stops calling the phone callable.
      setDevices([{ ...PHONE, callable: false }, OLD_PHONE])
      vi.advanceTimersByTime(LIST_POLL_MS)
      await waitFor(() => expect(within(section).queryByRole('button', { name: 'Take a photo' })).toBeNull())
      expect(screen.getByRole('dialog', { name: 'Take a photo with Pixel 8' })).toBeInTheDocument()

      await waitFor(() => expect(sent).toHaveBeenCalledTimes(1), { timeout: 5000 })
      expect(sent.mock.calls[0]![0]).toBe(35)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      sent.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a phone’s photo of a type the attachments do not take, by its own type', async () => {
    setStepMs(10)
    server.use(
      http.get('/api/v1/devices/reads/:id/blob', () =>
        new HttpResponse(new Uint8Array([0, 0, 0, 24]), { headers: { 'Content-Type': 'image/heic' } }),
      ),
    )
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.click(await within(section).findByRole('button', { name: 'Take a photo' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Pixel 8' }))
    expect(await within(section).findByText(/phone-photo-[\d-]+\.heic is not a PNG, JPEG or WebP image/)).toBeInTheDocument()
    expect(sent).not.toHaveBeenCalled()
    sent.mockRestore()
  })

  it('says why the phone’s photo did not come, and tries again', async () => {
    setStepMs(10)
    server.use(http.get('/api/v1/devices/reads/:id/blob', () => HttpResponse.json({ detail: 'No such read' }, { status: 404 })))
    const sent = vi.spyOn(api, 'addPrintAttachment')
    const { user } = render()
    const section = await attachments()
    await user.click(await within(section).findByRole('button', { name: 'Take a photo' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Pixel 8' }))
    const dialog = await screen.findByRole('dialog', { name: 'Take a photo with Pixel 8' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The phone took the photo, but ScadBuddy could not read it')
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(sent).not.toHaveBeenCalled()
    sent.mockRestore()
  })
})
