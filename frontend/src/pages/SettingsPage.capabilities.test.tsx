import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { SettingsPage } from './SettingsPage'

describe('Settings → Tools & plugins (#8642)', () => {
  it('reads /ai/capabilities once', async () => {
    let reads = 0
    const onRequest = ({ request }: { request: Request }) => {
      if (request.method === 'GET' && new URL(request.url).pathname === '/api/v1/ai/capabilities') reads += 1
    }
    server.events.on('request:start', onRequest)
    try {
      renderPage(<SettingsPage />, { route: '/settings/tools' })
      await screen.findAllByRole('region', { name: /^Source / }, { timeout: 10_000 })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(reads).toBe(1)
    } finally {
      server.events.removeListener('request:start', onRequest)
    }
  })
})
