import { lazy } from 'react'

/** `PlateEditor` as a chunk of its own, loaded when a host first draws it. */
export const LazyPlateEditor = lazy(async () => ({ default: (await import('./PlateEditor')).PlateEditor }))
