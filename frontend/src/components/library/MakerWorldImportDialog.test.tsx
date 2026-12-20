import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { useLocation } from 'react-router'
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { setMakerWorldImportDelay, setMakerWorldStatus } from '../../mocks/features/makerworld'
import { OPERATION_UNFINISHED } from '../../api/client'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { LibraryPage } from '../../pages/LibraryPage'

const LINK = 'https://makerworld.com/en/models/1400373-cable-clip-set#profileId-876011'

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}

async function openDialog(route = '/library') {
  const view = renderPage(
    <>
      <LibraryPage />
      <Where />
    </>,
    { route },
  )
  await view.user.click(await screen.findByRole('button', { name: 'From MakerWorld…' }))
  return { ...view, dialog: await screen.findByRole('dialog', { name: 'Import from MakerWorld' }) }
}

describe('Import from MakerWorld (#8585)', () => {
  beforeEach(() => {
    resetMockState()
  })

  it('looks up a link, picks the profile it names and imports it into the folder shown', async () => {
    let sent: unknown = null
    const listener = async ({ request }: { request: Request }) => {
      if (request.url.endsWith('/makerworld/import')) sent = await request.clone().json()
    }
    server.events.on('request:start', listener)
    onTestFinished(() => server.events.removeListener('request:start', listener))
    const { user, dialog } = await openDialog('/library/Supplies')

    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))

    expect(await within(dialog).findByText('Cable clip set')).toBeInTheDocument()
    expect(within(dialog).getByText('by Printworks')).toBeInTheDocument()
    expect(within(dialog).getByText('4 filaments, needs an AMS, made for the H2C')).toBeInTheDocument()
    // The link's #profileId- names an instance's id; its profile is picked first.
    expect(within(dialog).getByRole('radio', { name: /Single colour/ })).toBeChecked()
    expect(within(dialog).getByText('Into Supplies.')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    const done = await within(dialog).findByTestId('makerworld-imported')
    expect(done).toHaveTextContent('Imported: Cable clip set - Single colour.3mf')
    // The mocked library is Bambuddy's, so the page's folder is Bambuddy's folder.
    expect(sent).toEqual({ model_id: 1400373, profile_id: 186541617, bambuddy_folder_id: 3 })

    await user.click(within(dialog).getByRole('link', { name: 'Open the file' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/library\?file=\d+$/))
  })

  it('says a profile imported before is already in the library, and names the earlier file', async () => {
    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Import' }))
    await within(dialog).findByTestId('makerworld-imported')
    await user.click(within(dialog).getByRole('button', { name: 'Done' }))

    await user.click(screen.getByRole('button', { name: 'From MakerWorld…' }))
    const again = await screen.findByRole('dialog', { name: 'Import from MakerWorld' })
    await user.type(within(again).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(again).getByRole('button', { name: 'Look up' }))
    expect(await within(again).findByTestId('makerworld-earlier')).toHaveTextContent('An earlier import of this model is in the library')
    expect(within(again).getByText("Into Bambuddy's MakerWorld folder.")).toBeInTheDocument()
    await user.click(within(again).getByRole('button', { name: 'Import' }))
    expect(await within(again).findByTestId('makerworld-imported')).toHaveTextContent(
      'Already in the library: Cable clip set - Single colour.3mf',
    )
  })

  it('shows the download while it runs and holds the dialog open', async () => {
    setMakerWorldImportDelay(300)
    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Import' }))
    expect(within(dialog).getByText(/Downloading from MakerWorld/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Import from MakerWorld' })).toBeInTheDocument()
    expect(await within(dialog).findByTestId('makerworld-imported')).toBeInTheDocument()
  })

  it('says why a link is refused', async () => {
    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), 'https://example.com/models/1')
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Bambuddy does not take this link')
    expect(within(dialog).queryByRole('button', { name: 'Import' })).toBeNull()
  })

  it('says an import that failed, and keeps the pick for another try', async () => {
    server.use(
      http.post('/api/v1/makerworld/import', () =>
        HttpResponse.json({ title: 'Conflict', status: 409, detail: 'MakerWorld refused the download.' }, { status: 409 }),
      ),
    )
    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('MakerWorld refused the download.')
    expect(within(dialog).getByRole('radio', { name: /Single colour/ })).toBeChecked()
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeEnabled()
  })

  it('starts a new import on the next press after one that failed and did not run', async () => {
    const keys: (string | null)[] = []
    server.use(
      http.post('/api/v1/makerworld/import', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        // The first answers a refusal; the next falls through to the mock's own import.
        if (keys.length === 1) {
          return HttpResponse.json({ title: 'Conflict', status: 409, detail: 'MakerWorld refused the download.' }, { status: 409 })
        }
      }),
    )
    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('MakerWorld refused the download.')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(keys).toHaveLength(2))
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBeTruthy()
    expect(keys[1]).not.toBe(keys[0])
  })

  it('follows the same import on the next press after one that may have run (#10956)', async () => {
    const keys: (string | null)[] = []
    server.use(
      http.post('/api/v1/makerworld/import', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        if (keys.length === 1) {
          return HttpResponse.json(
            { type: OPERATION_UNFINISHED, title: 'Unfinished', status: 409, detail: 'The import may have started.' },
            { status: 409 },
          )
        }
      }),
    )
    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The import may have started.')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(keys).toHaveLength(2))
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBe(keys[0])
  })

  it('takes the looked-up design away when the link is edited (#10956)', async () => {
    const { user, dialog } = await openDialog()
    const field = within(dialog).getByLabelText('MakerWorld link')
    await user.type(field, LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    expect(await within(dialog).findByText('Cable clip set')).toBeInTheDocument()

    await user.type(field, 'x')
    expect(within(dialog).queryByText('Cable clip set')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Import' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Look up' })).toBeEnabled()
  })

  it("takes a failed import's error away with the design when the link is edited (#10972)", async () => {
    server.use(
      http.post('/api/v1/makerworld/import', () =>
        HttpResponse.json({ title: 'Conflict', status: 409, detail: 'MakerWorld refused the download.' }, { status: 409 }),
      ),
    )
    const { user, dialog } = await openDialog()
    const field = within(dialog).getByLabelText('MakerWorld link')
    await user.type(field, LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('MakerWorld refused the download.')

    await user.type(field, 'x')
    expect(within(dialog).queryByRole('alert')).toBeNull()
  })

  it('drops a lookup that answers after the dialog was closed and opened again (#10956)', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let answered = 0
    const listener = ({ request }: { request: Request }) => {
      if (request.url.endsWith('/makerworld/resolve')) answered += 1
    }
    server.events.on('response:mocked', listener)
    onTestFinished(() => server.events.removeListener('response:mocked', listener))
    // The first lookup waits, then falls through to the mock's own answer.
    server.use(http.post('/api/v1/makerworld/resolve', async () => held, { once: true }))

    const { user, dialog } = await openDialog()
    await user.type(within(dialog).getByLabelText('MakerWorld link'), LINK)
    await user.click(within(dialog).getByRole('button', { name: 'Look up' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Import from MakerWorld' })).toBeNull())

    await user.click(screen.getByRole('button', { name: 'From MakerWorld…' }))
    const again = await screen.findByRole('dialog', { name: 'Import from MakerWorld' })
    release()
    await waitFor(() => expect(answered).toBe(1))
    expect(within(again).queryByText('Cable clip set')).toBeNull()
    expect(within(again).getByLabelText('MakerWorld link')).toHaveValue('')
    expect(within(again).getByLabelText('MakerWorld link')).toBeEnabled()
  })

  it('is not offered where Bambuddy cannot download, or with no Bambuddy', async () => {
    let answered = 0
    const listener = ({ request }: { request: Request }) => {
      if (request.url.endsWith('/makerworld/status')) answered += 1
    }
    server.events.on('response:mocked', listener)
    onTestFinished(() => server.events.removeListener('response:mocked', listener))

    setMakerWorldStatus({ has_cloud_token: true, can_download: false, sign_in_expired: true })
    const first = renderPage(<LibraryPage />, { route: '/library' })
    await waitFor(() => expect(answered).toBe(1))
    expect(await screen.findByRole('button', { name: 'Upload…' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'From MakerWorld…' })).toBeNull()
    first.unmount()

    setMakerWorldStatus('no_bambuddy')
    renderPage(<LibraryPage />, { route: '/library' })
    await waitFor(() => expect(answered).toBe(2))
    expect(await screen.findByRole('button', { name: 'Upload…' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'From MakerWorld…' })).toBeNull()
  })
})
