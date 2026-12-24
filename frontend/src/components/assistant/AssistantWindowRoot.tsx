import { Suspense } from 'react'
import { isChunkLoadError } from '../../lib/frontendFailures'
import { lazyRetry } from '../../lib/lazyRetry'
import { Button } from '@/components/ui/button'
import { ErrorBoundary } from '../ErrorBoundary'

const AssistantWindow = lazyRetry(async () => ({ default: (await import('./AssistantWindow')).AssistantWindow }))

/** #11491 — what `main.tsx` renders at `popout.ts` `POPOUT_PATH`, in place of the app and its shell. */
export function AssistantWindowRoot() {
  return (
    <ErrorBoundary
      name="assistant-window"
      fallback={(error) => (
        <div role="alert" className="flex flex-col items-start gap-3 p-3 text-sm">
          <p>
            {isChunkLoadError(error)
              ? 'ScadBuddy was updated while this window was open. Reload to get the current version.'
              : 'The assistant failed to load. The details are in the browser console.'}
          </p>
          <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </div>
      )}
    >
      <Suspense fallback={<p className="p-3 text-sm text-muted-foreground">Loading the assistant…</p>}>
        <AssistantWindow />
      </Suspense>
    </ErrorBoundary>
  )
}
