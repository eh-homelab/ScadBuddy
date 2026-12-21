import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import type { ServiceCredentialView } from '../../api/types'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { ServiceCredentials } from './ServiceCredentials'

// #4975 phase 4 — Settings › Access & security › Service credentials, against src/mocks/features/serviceCredentials.ts.

/** A section's button once it is enabled: a suspend or resume holds every button until its list read lands. */
async function enabledButton(section: HTMLElement, name: string) {
  const button = await within(section).findByRole('button', { name })
  await waitFor(() => expect(button).toBeEnabled())
  return button
}

describe('ServiceCredentials', () => {
  it('says the credentials are loading, not that none were issued, while the first read is out (#11138)', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/v1/auth/service-credentials', async () => {
        await held
        return undefined
      }),
    )
    renderPage(<ServiceCredentials />)
    const list = await screen.findByRole('list', { name: 'Render worker credentials' })
    expect(within(list).getByText('Loading credentials…')).toBeInTheDocument()
    expect(within(list).queryByText('None issued.')).toBeNull()
    release()
    expect(await within(list).findByText('None issued.')).toBeInTheDocument()
    expect(within(list).queryByText('Loading credentials…')).toBeNull()
  })

  it('lists each service’s credentials, never a secret', async () => {
    renderPage(<ServiceCredentials />)
    const agent = await screen.findByRole('list', { name: 'Agent credentials' })
    expect(await within(agent).findByText(/last used/)).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Print worker credentials' })).getByText(/never used/)).toBeInTheDocument()
  })

  it('lists and revokes an exchanged credential, with no rotation (#5298)', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const section = await screen.findByRole('region', { name: 'Projects worker' })
    expect(within(section).queryByRole('button', { name: 'Rotate now' })).not.toBeInTheDocument()
    const list = within(section).getByRole('list', { name: 'Projects worker credentials' })
    await user.click(await within(list).findByRole('button', { name: 'Revoke' }))
    expect(await within(list).findByText('revoked')).toBeInTheDocument()
    expect(within(list).queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Render worker' })).getByText('None issued.')).toBeInTheDocument()
  })

  it('rotates and revokes', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const printWorker = await screen.findByRole('region', { name: 'Print worker' })
    expect(within(printWorker).queryByRole('button', { name: 'Rotate now' })).not.toBeInTheDocument()
    const section = screen.getByRole('region', { name: 'Agent' })
    await user.click(within(section).getByRole('button', { name: 'Rotate now' }))
    const list = screen.getByRole('list', { name: 'Agent credentials' })
    expect(await within(list).findAllByRole('button', { name: 'Revoke' })).toHaveLength(2)
    await user.click(within(list).getAllByRole('button', { name: 'Revoke' })[0]!)
    expect(await within(list).findByText('revoked')).toBeInTheDocument()
  })

  it('names each credential\u2019s proof and pod, and lists every caller (#5499)', async () => {
    renderPage(<ServiceCredentials />)
    const print = await screen.findByRole('list', { name: 'Print worker credentials' })
    expect(await within(print).findByText('Kubernetes service account, pod scadbuddy-print-0')).toBeInTheDocument()
    expect(within(print).getByText('00000002-0000-4000-8000-000000000000')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Agent credentials' })).getByText('Sealed credential')).toBeInTheDocument()
    const render = screen.getByRole('region', { name: 'Render worker' })
    expect(await within(render).findByRole('button', { name: 'Suspend' })).toBeInTheDocument()
  })

  it('revokes a pod\u2019s credentials only once confirmed (#5499)', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const list = await screen.findByRole('list', { name: 'Print worker credentials' })
    await user.click(await within(list).findByRole('button', { name: 'Revoke this pod\'s credentials' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Revoke every credential of scadbuddy-print-0?' })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(within(list).queryByText('revoked')).not.toBeInTheDocument()

    await user.click(within(list).getByRole('button', { name: 'Revoke this pod\'s credentials' }))
    const again = await screen.findByRole('alertdialog')
    await user.click(within(again).getByRole('button', { name: 'Revoke the pod\u2019s credentials' }))
    expect(await within(list).findByText('revoked')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(within(list).queryByRole('button', { name: 'Revoke this pod\'s credentials' })).not.toBeInTheDocument()
  })

  it('shows a pod revoke\u2019s refusal in its dialog (#5499)', async () => {
    server.use(
      http.delete('/api/v1/auth/service-credentials/pods/:podUid', () =>
        HttpResponse.json({ detail: 'No live credential is bound to that pod' }, { status: 404 }),
      ),
    )
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const list = await screen.findByRole('list', { name: 'Print worker credentials' })
    await user.click(await within(list).findByRole('button', { name: 'Revoke this pod\'s credentials' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Revoke the pod\u2019s credentials' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No live credential is bound to that pod')
  })

  it('suspends and resumes a caller, each once confirmed (#5499)', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const section = await screen.findByRole('region', { name: 'Print worker' })
    await user.click(await within(section).findByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Suspend the print worker?' })
    await user.click(within(dialog).getByRole('button', { name: 'Suspend' }))
    expect(await within(section).findByText('Suspended')).toBeInTheDocument()
    expect(within(section).getByText(/Its exchanges are refused/)).toBeInTheDocument()
    expect(await within(within(section).getByRole('list')).findByText('revoked')).toBeInTheDocument()

    await user.click(await enabledButton(section, 'Resume'))
    const resume = await screen.findByRole('alertdialog', { name: 'Resume the print worker?' })
    expect(within(resume).getByText('It gets a new credential at its next exchange.')).toBeInTheDocument()
    await user.click(within(resume).getByRole('button', { name: 'Resume' }))
    expect(await within(section).findByRole('button', { name: 'Suspend' })).toBeInTheDocument()
    expect(within(section).queryByText('Suspended')).not.toBeInTheDocument()
  })

  it('holds "Rotate now" while the agent is suspended (#5499)', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const section = await screen.findByRole('region', { name: 'Agent' })
    await user.click(await within(section).findByRole('button', { name: 'Suspend' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Suspend' }))
    expect(await within(section).findByRole('button', { name: 'Resume' })).toBeInTheDocument()
    expect(within(section).getByRole('button', { name: 'Rotate now' })).toBeDisabled()
  })

  it('resumes the agent with a new live credential, and "Rotate now" again (#10946)', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const section = await screen.findByRole('region', { name: 'Agent' })
    await user.click(await within(section).findByRole('button', { name: 'Suspend' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Suspend' }))
    await user.click(await enabledButton(section, 'Resume'))
    const resume = await screen.findByRole('alertdialog', { name: 'Resume the agent?' })
    expect(within(resume).getByText('ScadBuddy issues it a new credential now.')).toBeInTheDocument()
    await user.click(within(resume).getByRole('button', { name: 'Resume' }))
    expect(await within(section).findByRole('button', { name: 'Suspend' })).toBeInTheDocument()
    const list = within(section).getByRole('list')
    expect(await within(list).findAllByRole('button', { name: 'Revoke' })).toHaveLength(1)
    expect(within(section).getByRole('button', { name: 'Rotate now' })).toBeEnabled()
  })

  it('closes the dialog once a resume answers, and shows a failed list read on the page (#10946)', async () => {
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const section = await screen.findByRole('region', { name: 'Print worker' })
    await user.click(await within(section).findByRole('button', { name: 'Suspend' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Suspend' }))
    expect(await within(section).findByText('Suspended')).toBeInTheDocument()
    const resumeButton = await enabledButton(section, 'Resume')

    let resumes = 0
    server.use(
      http.delete('/api/v1/auth/service-callers/:caller/suspension', () => {
        resumes += 1
        return HttpResponse.json([])
      }),
      http.get('/api/v1/auth/service-credentials', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Service Unavailable', status: 503, detail: 'the list is down' }, { status: 503 }),
      ),
    )
    await user.click(resumeButton)
    const resume = await screen.findByRole('alertdialog', { name: 'Resume the print worker?' })
    await user.click(within(resume).getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(await screen.findByText('the list is down')).toBeInTheDocument()
    expect(resumes).toBe(1)
  })

  it('folds a service\u2019s expired and revoked credentials behind a toggle, and says when none is live (#8538)', async () => {
    const row = (id: string, caller: 'print' | 'projects', ended: 'expired' | 'revoked' | null): ServiceCredentialView => ({
      id,
      caller,
      scopes: [`crud.${caller}`],
      created_at: '2026-11-01T12:00:00Z',
      expires_at: ended === 'expired' ? '2026-11-01T12:15:00Z' : '2026-12-01T12:00:00Z',
      revoked_at: ended === 'revoked' ? '2026-11-01T12:05:00Z' : null,
      last_used_at: null,
      proof: 'k8s',
      pod_name: `scadbuddy-${caller}-0`,
      pod_uid: null,
      machine: null,
      live: ended === null,
    })
    server.use(
      http.get('/api/v1/auth/service-credentials', () =>
        HttpResponse.json([
          row('00000000000000a1', 'print', null),
          row('00000000000000a2', 'print', 'expired'),
          row('00000000000000a3', 'print', 'revoked'),
          row('00000000000000b1', 'projects', 'expired'),
        ]),
      ),
    )
    /** A row's id line: an ended row's id shares it with "expired" or "revoked". */
    const idLine = (id: string) => (_: string, element: Element | null) =>
      element?.tagName === 'P' && element.textContent?.startsWith(id) === true
    const user = userEvent.setup()
    renderPage(<ServiceCredentials />)
    const print = await screen.findByRole('region', { name: 'Print worker' })
    const list = within(print).getByRole('list', { name: 'Print worker credentials' })
    expect(await within(list).findByText(idLine('00000000000000a1'))).toBeInTheDocument()
    expect(within(list).queryByText(idLine('00000000000000a2'))).toBeNull()
    expect(within(list).queryByText(idLine('00000000000000a3'))).toBeNull()

    const toggle = within(print).getByRole('button', { name: 'Show 2 expired or revoked' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    for (const id of ['00000000000000a1', '00000000000000a2', '00000000000000a3']) {
      expect(within(list).getByText(idLine(id))).toBeInTheDocument()
    }
    expect(within(print).getByRole('button', { name: 'Hide 2 expired or revoked' })).toHaveAttribute('aria-expanded', 'true')

    const projects = screen.getByRole('region', { name: 'Projects worker' })
    expect(within(projects).getByText('None live.')).toBeInTheDocument()
    expect(within(projects).queryByText(idLine('00000000000000b1'))).toBeNull()
    expect(within(projects).getByRole('button', { name: 'Show 1 expired or revoked' })).toBeInTheDocument()
  })
})
