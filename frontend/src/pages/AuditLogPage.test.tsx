import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderPage } from '../test/utils'
import { AUDIT_LOGS } from '../components/audits/logs'
import { AuditLogPage } from './AuditLogPage'

const availability = vi.hoisted(() => ({ available: true, state: 'configured', reason: null as string | null }))
vi.mock('../agent/chat/availability', () => ({
  useAiAvailability: () => availability,
}))

// The arrow-key test needs a second log; the module's list gets one only while it runs.
const extraLog = vi.hoisted(() => ({ on: false }))
vi.mock('../components/audits/logs', async (importOriginal) => {
  const original = await importOriginal<{ AUDIT_LOGS: readonly unknown[] }>()
  return {
    get AUDIT_LOGS() {
      return extraLog.on
        ? [...original.AUDIT_LOGS, { value: 'other', label: 'Other log', Component: () => <p>other log body</p> }]
        : original.AUDIT_LOGS
    },
  }
})

describe('Audit log', () => {
  afterEach(() => {
    availability.available = true
    availability.state = 'configured'
    availability.reason = null
    extraLog.on = false
  })

  it('links to the Activity page for background jobs (spec §3.2)', async () => {
    renderPage(<AuditLogPage />, { route: '/activity/audit' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Audit log' })).toBeInTheDocument()
    expect(screen.getByText(/Background jobs are on the/)).toHaveTextContent('Background jobs are on the Activity page.')
    expect(screen.getAllByRole('link', { name: 'Activity page' })).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Activity page' })).toHaveAttribute('href', '/activity')
    const panel = screen.getByRole('tabpanel', { name: 'AI activity' })
    expect(within(panel).queryByRole('link', { name: 'Activity page' })).toBeNull()
  })

  it('names the log once: the panel has the tab name, the card no region of its own', async () => {
    renderPage(<AuditLogPage />, { route: '/activity/audit' })
    const panel = await screen.findByRole('tabpanel', { name: 'AI activity' })
    await within(panel).findByRole('list', { name: 'AI activity entries' })
    expect(within(panel).queryByRole('region')).toBeNull()
  })

  it('moves between tabs with the arrow keys', async () => {
    extraLog.on = true
    renderPage(<AuditLogPage />, { route: '/activity/audit' })
    const first = await screen.findByRole('tab', { name: 'AI activity' })
    const user = userEvent.setup()
    await user.click(first)
    await user.keyboard('{ArrowRight}')
    const second = screen.getByRole('tab', { name: 'Other log' })
    await waitFor(() => expect(second).toHaveAttribute('aria-selected', 'true'))
    expect(second).toHaveFocus()
    expect(screen.getByRole('tabpanel', { name: 'Other log' })).toHaveTextContent('other log body')
  })

  it('shows the logs as tabs, even with one (#781)', async () => {
    renderPage(<AuditLogPage />, { route: '/activity/audit' })
    const tabs = await screen.findByRole('tablist', { name: 'Audit logs' })
    const names = within(tabs)
      .getAllByRole('tab')
      .map((t) => t.textContent)
    expect(names).toEqual(['AI activity'])
    expect(within(tabs).getByRole('tab', { name: 'AI activity' })).toHaveAttribute('aria-selected', 'true')
    const panel = screen.getByRole('tabpanel', { name: 'AI activity' })
    expect(await within(panel).findByRole('list', { name: 'AI activity entries' })).toBeInTheDocument()
  })

  it('builds one tab per entry of AUDIT_LOGS', () => {
    expect(AUDIT_LOGS.map((l) => l.value)).toEqual(['ai-activity'])
  })

  it('shows the Activity link while the assistant is unavailable', async () => {
    availability.available = false
    availability.state = 'not_configured'
    renderPage(<AuditLogPage />, { route: '/activity/audit' })
    expect(await screen.findByRole('link', { name: 'Activity page' })).toHaveAttribute('href', '/activity')
    expect(screen.getByText('The assistant service is not set up, so there is no audit log to show.')).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
    // The AI card keeps its own gate.
    expect(screen.queryByRole('list', { name: 'AI activity entries' })).toBeNull()
    expect(screen.queryByTestId('ai-audit-heading')).toBeNull()
  })

  it('says why when the assistant is set up but cannot serve', async () => {
    availability.available = false
    availability.state = 'unavailable'
    availability.reason = 'The API did not answer.'
    renderPage(<AuditLogPage />, { route: '/activity/audit' })
    expect(
      await screen.findByText('The assistant service is unavailable, so the audit log cannot be shown. The API did not answer.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
  })
})
