import './lib/zodConfig'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { installAgentBridge } from './agent'
import { App } from './App'
import { AssistantWindowRoot } from './components/assistant/AssistantWindowRoot'
import { POPOUT_PATH } from './components/assistant/popout'
import { installRequestHeader } from './lib/requestHeader'
import { installStaleChunkReload, loadOptionalChunk } from './lib/staleChunks'
import './index.css'

async function start() {
  // Before anything fetches: every request to the API carries the CSRF header (#4975).
  installRequestHeader()
  installStaleChunkReload()
  if (import.meta.env.VITE_MOCK_API === '1') {
    const { worker } = await import('./mocks/browser')
    await worker.start({
      onUnhandledFrame: 'bypass',
      serviceWorker: { url: `${import.meta.env.BASE_URL}mockServiceWorker.js` },
    })
  }

  const root = document.getElementById('root')
  if (!root) throw new Error('#root is missing from index.html')

  // #11491 — the assistant's own window: its chat alone, about the page in the tab it came
  // from. That page is the one an agent drives, so this window installs no bridge.
  const chatWindow = window.location.pathname === POPOUT_PATH
  if (!chatWindow) installAgentBridge()

  createRoot(root).render(
    <StrictMode>
      {chatWindow ? (
        <AssistantWindowRoot />
      ) : (
        <BrowserRouter>
          <App />
        </BrowserRouter>
      )}
    </StrictMode>,
  )
  loadTracingAfterFirstPaint()
}

/** The tracing chunk's URL in a build (`assets/tracing-<hash>.js`) and under `vite dev`. */
const TRACING_CHUNK = /\/tracing[-.][\w.-]*\.(?:js|ts)/

/**
 * Tracing spec 2026-10-01 §5.3: the SDK is its own chunk, fetched after the first
 * paint (the frame after the next one), so it never delays the page or the 3D viewer.
 * Until it loads, `lib/traceAction.ts` makes no-op spans. The chunk is optional: it
 * loads through `loadOptionalChunk`, so a failure (often a blocker, not a stale deploy)
 * does not trigger `installStaleChunkReload`'s reload (only an error naming the tracing
 * chunk is ignored; any other chunk's still reloads); the `catch` keeps the rejection
 * from surfacing, and a page that stays untraced is the fallback.
 */
function loadTracingAfterFirstPaint() {
  requestAnimationFrame(() => {
    setTimeout(() => {
      loadOptionalChunk(() => import('./lib/tracing'), TRACING_CHUNK).then(({ startTracing }) => startTracing()).catch(() => undefined)
    }, 0)
  })
}

void start()
