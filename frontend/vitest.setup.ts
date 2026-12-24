import path from 'node:path'
import '@testing-library/jest-dom/vitest'
import { cleanup, configure, getConfig } from '@testing-library/react'
import { delay, http } from 'msw'
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest'
import { resetMockState } from './src/mocks/handlers'
import { server } from './src/mocks/server'
import { resetDisplayUnit } from './src/lib/units'
import { resetRealtime } from './src/lib/realtime'
import { resetAiAvailability } from './src/agent/chat/availability'
import { resetMcpMinted } from './src/lib/mcpMintedToken'
import { resetSpoolPickerChoiceForTests, spoolPickerChoiceIdleForTests } from './src/lib/spoolPickerChoice'
import { resetDevicesMissingForTests } from './src/lib/devicesMissing'
import { resetStartableFlowsForTests } from './src/lib/flowsForSubject'
import { resetScanLogForTests } from './src/components/filament/scan/scanLog'
import { resetSwapLogForTests } from './src/lib/swapLog'
import { resetSettingsCatalogueForTests } from './src/api/settingsCatalogue'
import { resetPlateDocumentsUnservedForTests } from './src/api/plateDocument'
import { forgetSharedSettingsReadForTests } from './src/api/client'
import { clearToasts } from './src/lib/toast'
import { forgetRecentForTests } from './src/components/library/libraryPick'
import { FakeIntersectionObserver, resetIntersections } from './src/test/intersection'
import { resending } from './src/test/resend'
import { sharedInFlight } from './src/test/inFlight'
import { waitOutHistoryTraversal } from './src/test/historyTasks'

// A find*/waitFor re-runs its query on every DOM change, and by default each miss
// builds its error with prettyDOM of the whole document: on a page of ~1000 elements
// (Settings) that alone took ~0.2 s of each second the page had to render, so the page
// came in after the 1 s wait under load (#1485). Inside a wait (Testing Library
// disables its "expensive error diagnostics" there) a miss is the message alone; the
// error a wait finally throws still gets the DOM, from waitFor's onTimeout.
const elementError = getConfig().getElementError
configure({
  // As testTimeout in vitest.config.ts: a find*/waitFor on a busy host gets 3 s, not 1 s,
  // to see what a page shows (#1485). A wait that is meant to fail still fails.
  asyncUtilTimeout: 3000,
  getElementError(message, container) {
    if (!(getConfig() as { _disableExpensiveErrorDiagnostics?: boolean })._disableExpensiveErrorDiagnostics) {
      return elementError(message, container)
    }
    const error = new Error(message ?? '')
    error.name = 'TestingLibraryElementError'
    return error
  },
})

// jsdom parses its whole default stylesheet the first time anything asks for a computed
// style (~0.15-0.45 s), and every role query asks. Done here, before the tests, it no
// longer lands inside the first findByRole's 1 s wait in each file (#1485).
getComputedStyle(document.documentElement)

// jsdom has no canvas: its `getContext` prints "Not implemented" on every first call. Answer
// null, which is what it returns, quietly; a test that needs a context spies on this.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext

/** `fetch` as MSW patched it, put back once the file is done. */
let mswFetch: typeof fetch | undefined
/** How long a test's requests still in flight are waited for once it ends (#3243). */
const IN_FLIGHT_WAIT_MS = 500
const inFlight = sharedInFlight(server)

/** `line` on stderr with the test it is about, as files run in parallel. */
function report(line: string) {
  // One refused in a file's own hooks has no test (`> -`); "outside a test" means not
  // even a file. Neither is a fault.
  const { testPath, currentTestName } = expect.getState()
  const file = testPath ? path.relative(process.cwd(), testPath) : 'outside a test'
  process.stderr.write(`${line} [${file} > ${currentTestName ?? '-'}]\n`)
}
beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
  // MSW lets some requests through to the real network; `resending` sends them again.
  const intercepted = globalThis.fetch
  mswFetch = intercepted
  globalThis.fetch = resending(intercepted, report)
})
afterEach(async () => {
  // Unmounted here, before the ticks below, rather than in Testing Library's own hook,
  // which runs after this one: a page left dirty (Settings, useLeaveGuard) takes its
  // history sentinel off with `history.back()` as it unmounts, and so does a page that
  // a save made clean during the test. Waited for here, its popstate cannot reach the next
  // test's page as a Back pressed there (#3671, #11106). Under fake timers jsdom's
  // traversal waits on them too, so there is nothing to wait for.
  cleanup()
  // The toast stack is module state; an approval's toast (#4813) would outlive its test.
  clearToasts()
  if (!vi.isFakeTimers()) {
    await waitOutHistoryTraversal()
  }
  // #9169 — the spool picker's queue sends a save only once the read ahead of it ends, which
  // can be after the in-flight wait below has seen nothing in flight; that save then wrote
  // this test's choice into the next test's mock settings. So the queue settles first.
  if (!vi.isFakeTimers()) {
    await Promise.race([
      spoolPickerChoiceIdleForTests(),
      new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_WAIT_MS)),
    ])
  }
  // #3243 — the next test starts with none of this one's requests still in flight; one
  // that does not end in time is named here, against the test that left it, rather than
  // turning up as a dropped connection in the next. Under fake timers a mocked delay
  // would never end, so nothing is waited for.
  const left = await inFlight.drained(vi.isFakeTimers() ? 0 : IN_FLIGHT_WAIT_MS)
  if (left.length > 0) report(`vitest.setup: the test ended with ${left.length} request(s) in flight: ${left.join(', ')}`)
  server.resetHandlers()
  resetMockState()
  resetDisplayUnit()
  resetRealtime()
  resetAiAvailability()
  resetMcpMinted()
  // #8704 — the spool picker's style is module state, shared by every picker on a page.
  resetSpoolPickerChoiceForTests()
  // #9030 — the scan button remembers a missing devices route for the page load.
  resetDevicesMissingForTests()
  // #9846 — the scans' read of the flows is shared for a while; each test reads its own.
  resetStartableFlowsForTests()
  // #11551 — the Scan and Swap pages' logs outlive the page; each test starts with empty ones.
  resetScanLogForTests()
  resetSwapLogForTests()
  resetSettingsCatalogueForTests()
  resetPlateDocumentsUnservedForTests()
  // #11111 — a settings read this test left held by a mocked delay is shared with every
  // caller for SETTINGS_SHARE_MS; the next test's callers must not join it.
  forgetSharedSettingsReadForTests()
  resetIntersections()
  // #2372 — the assistant panel remembers per tab; every test starts in a fresh one.
  window.sessionStorage.clear()
  // #7337 — the library file picker's Recent lives in localStorage.
  forgetRecentForTests()
  // A Radix select or dialog still open when its test ends can leave the body
  // `pointer-events: none`, and the next test could click nothing (#3671).
  document.body.style.pointerEvents = ''
})
afterAll(() => {
  // MSW's fetch back first, so `server.close()` then finds its own and restores the real one.
  if (mswFetch) globalThis.fetch = mswFetch
  server.close()
})

if (!globalThis.matchMedia) {
  globalThis.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof globalThis.matchMedia
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

if (!URL.createObjectURL) {
  URL.createObjectURL = () => 'blob:mock'
  URL.revokeObjectURL = () => {}
}

// Embla watches which slides are in view, and a catalogue card waits to be near it
// (#558); jsdom lays nothing out, so nothing is until a test says so with `intersect`.
if (!globalThis.IntersectionObserver) {
  globalThis.IntersectionObserver =
    FakeIntersectionObserver as unknown as typeof IntersectionObserver
}

// Radix's Select captures the pointer on open and scrolls its options into view (#3653),
// and cmdk scrolls its active item; jsdom has neither.
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
}
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

// SCADBUDDY_SLOW_READS=<ms> answers every mock GET that many milliseconds late. A test that
// checks a page before its reads land then fails on every run, not only on a loaded runner
// (#11111). The handler returns nothing, so msw goes on to the real handler after the wait.
const slowReads = Number(process.env.SCADBUDDY_SLOW_READS ?? 0)
if (slowReads > 0) {
  beforeEach(() => {
    server.use(http.get('*', async () => { await delay(slowReads) }))
  })
}
