/**
 * The browser tracer's name. A module of its own, so a module the storefront's bundle can
 * reach (`frontendFailures.ts`, through `ErrorBoundary`) names it without importing
 * `traceAction.ts`, which imports the back office's API client (#8684).
 */
export const TRACER_NAME = 'scadbuddy-web'
