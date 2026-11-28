import { render, screen } from '@testing-library/react'
import { Suspense } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '../components/ErrorBoundary'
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
    vi.spyOn(staleChunks, 'isReloading').mockReturnValue(true)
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
})
