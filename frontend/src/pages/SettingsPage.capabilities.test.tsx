import { screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { SettingsPage } from './SettingsPage'

describe('Settings → Tools & plugins (#8642)', () => {
  it('reads /ai/capabilities once', async () => {
    let reads = 0
    let lists = 0
    const onResponse = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') return
      const path = new URL(request.url).pathname
      if (path === '/api/v1/ai/capabilities') reads += 1
      if (path === '/api/v1/ai/plugin-packages') lists += 1
    }
    server.events.on('response:mocked', onResponse)
    try {
      renderPage(<SettingsPage />, { route: '/settings/tools' })
      await screen.findAllByRole('region', { name: /^Source / }, { timeout: 10_000 })
      // The subscription's confirmation reads the list again; a tree read would start once it lands.
      await waitFor(() => expect(lists).toBeGreaterThanOrEqual(2), { timeout: 5_000 })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(reads).toBe(1)
    } finally {
      server.events.removeListener('response:mocked', onResponse)
    }
  })
})
