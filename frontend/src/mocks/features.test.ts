import { describe, expect, it } from 'vitest'
import { features, toFeatures } from './features'
import * as mcpTokens from './features/mcpTokens'
import { handlers } from './handlers'

describe('mock features', () => {
  it('picks up every features/*.ts module without a line in handlers.ts', () => {
    expect(features).toContain(mcpTokens)
  })

  it('serves every feature handler from the one handler list', () => {
    for (const feature of features) {
      for (const handler of feature.handlers) expect(handlers).toContain(handler)
    }
  })

  it('never has two feature modules answer the same route', () => {
    const owner = new Map<string, number>()
    features.forEach((feature, index) => {
      for (const handler of feature.handlers) {
        // A WebSocket handler has no `info`: its address is in `url`, which its type hides.
        const { info, url } = handler as unknown as { info?: { method: unknown; path: unknown }; url?: unknown }
        const route = info ? `${String(info.method)} ${String(info.path)}` : `WS ${String(url)}`
        expect(owner.get(route) ?? index, route).toBe(index)
        owner.set(route, index)
      }
    })
  })

  it('puts a `first` scenario ahead of the rest, the rest in file-path order', () => {
    const scenario = { handlers: [], first: true }
    const loaded = toFeatures({ './features/a.ts': { handlers: [] }, './features/z.ts': scenario })
    expect(loaded[0]).toBe(scenario)
  })

  it('names the file when a feature module does not export handlers', () => {
    expect(() => toFeatures({ './features/broken.ts': { reset: () => {} } })).toThrow(
      './features/broken.ts',
    )
  })
})
