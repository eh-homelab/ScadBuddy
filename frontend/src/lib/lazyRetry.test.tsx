import { render, screen } from '@testing-library/react'
import { Suspense } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { isChunkLoadError } from './frontendFailures'
import { lazyRetry, retryFailedPages } from './lazyRetry'
import * as staleChunks from './staleChunks'

function Page() {
  return <h1>the page</h1>
}

describe('lazyRetry (#3241)', () => {
  // Restored even when an assertion fails, so console.error is never left silenced (#3753).
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('imports again on the next visit after a rejected import, not replaying its error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const load = vi
      .fn<() => Promise<{ default: typeof Page }>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValue({ default: Page })
    const Lazy = lazyRetry(load)
    const visit = () =>
      render(
        <ErrorBoundary fallback={() => <p>page failed</p>} onError={retryFailedPages}>
          <Suspense fallback={<p>loading</p>}>
            <Lazy />
          </Suspense>
        </ErrorBoundary>,
      )

    const first = visit()
    expect(await screen.findByText('page failed')).toBeInTheDocument()
    // Shown, not retried within the same visit.
    expect(load).toHaveBeenCalledTimes(1)
    first.unmount()

    // Back to the route: the import runs again, and this time the page renders.
    visit()
    expect(await screen.findByRole('heading', { name: 'the page' })).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('waits for the stale-chunk reload instead of showing the failure (#8684)', async () => {
    // As in a build: the reload is under way, and Vite's helper resolved the import with
    // undefined, so the page's own `(await import(…)).Page` throws a TypeError.
    vi.spyOn(staleChunks, 'whenReloadGivesUp').mockReturnValue(new Promise<never>(() => undefined))
    const load = vi.fn(async () => ({ default: (undefined as unknown as { Page: typeof Page }).Page }))
    const Lazy = lazyRetry(load)
    render(
      <ErrorBoundary fallback={() => <p>page failed</p>} onError={retryFailedPages}>
        <Suspense fallback={<p>loading</p>}>
          <Lazy />
        </Suspense>
      </ErrorBoundary>,
    )
    expect(await screen.findByText('loading')).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('page failed')).not.toBeInTheDocument()
    expect(screen.getByText('loading')).toBeInTheDocument()
  })

  it('shows the update notice when the page is still here after the reload (#8684)', async () => {
    // A `beforeunload` prompt answered "Stay on page": the reload never happens.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const remove = staleChunks.installStaleChunkReload(window, () => undefined, 'old', 30)
    try {
      const event = new Event('vite:preloadError', { cancelable: true })
      const stale = new TypeError('Failed to fetch dynamically imported module: https://x.test/assets/OrderPage-Cq-4JpkE.js')
      Object.assign(event, { payload: stale })
      window.dispatchEvent(event)
      expect(staleChunks.whenReloadGivesUp()).not.toBeNull()
      const load = vi.fn(async () => ({ default: (undefined as unknown as { Page: typeof Page }).Page }))
      const Lazy = lazyRetry(load)
      render(
        <ErrorBoundary
          fallback={(error) => <p>{isChunkLoadError(error) ? 'ScadBuddy was updated' : 'page failed'}</p>}
          onError={retryFailedPages}
        >
          <Suspense fallback={<p>loading</p>}>
            <Lazy />
          </Suspense>
        </ErrorBoundary>,
      )
      expect(await screen.findByText('loading')).toBeInTheDocument()
      expect(await screen.findByText('ScadBuddy was updated')).toBeInTheDocument()
      expect(staleChunks.whenReloadGivesUp()).toBeNull()
    } finally {
      remove()
      sessionStorage.clear()
    }
  })
})
