import { screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { McpSessionLimitSetting } from './McpSessionLimitSetting'

describe('McpSessionLimitSetting', () => {
  it('shows the default, saves a new limit, and goes back to the default', async () => {
    const { user } = renderPage(<McpSessionLimitSetting />)
    const field = await screen.findByRole('spinbutton', { name: 'Open connections per caller' })
    expect(field).toHaveValue(20)
    expect(screen.getByText(/This is the default, 20/)).toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Use the default' })).not.toBeInTheDocument()

    await user.clear(field)
    await user.type(field, '100')
    await user.click(save)
    expect(await screen.findByRole('status')).toHaveTextContent('Saved. New connections use this limit.')
    expect(field).toHaveValue(100)
    expect(screen.getByText(/The default is 20/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Use the default' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved. New connections use the default, 20.')
    expect(field).toHaveValue(20)
    expect(screen.queryByRole('button', { name: 'Use the default' })).not.toBeInTheDocument()
  })

  it('is for the user only', async () => {
    renderPage(<McpSessionLimitSetting />)
    expect(await screen.findByRole('button', { name: 'Save' })).toHaveAttribute('data-agent-user-only')
  })

  it('shows why the agent refused a value', async () => {
    server.use(
      http.put('/api/v1/ai/settings/mcp-sessions', () =>
        HttpResponse.json({ detail: 'max_sessions_per_caller: Too big' }, { status: 400 }),
      ),
    )
    const { user } = renderPage(<McpSessionLimitSetting />)
    const field = await screen.findByRole('spinbutton', { name: 'Open connections per caller' })
    await user.clear(field)
    await user.type(field, '30')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('max_sessions_per_caller: Too big')
  })

  it('is hidden when the agent service or its database is not there', async () => {
    server.use(
      http.get('/api/v1/ai/settings/mcp-sessions', () =>
        HttpResponse.json({ detail: 'AI features need the database' }, { status: 503 }),
      ),
    )
    renderPage(<McpSessionLimitSetting />)
    await new Promise((r) => setTimeout(r, 50))
    await waitFor(() => expect(screen.queryByText('Connections per caller')).not.toBeInTheDocument())
  })
})
