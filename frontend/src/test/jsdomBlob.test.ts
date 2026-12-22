import { describe, expect, it } from 'vitest'

// The vitest jsdom environment hands a jsdom Blob to Node's own URL and Request through
// `createBlobImplGetter`. With jsdom 31.3 it found no implementation and threw "Vitest
// cannot read the bytes of a jsdom Blob" (https://github.com/vitest-dev/vitest/issues/12288);
// `patches/vitest@5.1.2.patch` (`patchedDependencies` in pnpm-workspace.yaml) adds jsdom's
// new path. Other tests mock `URL.createObjectURL`, so this one is the check of the bridge
// itself: when it fails, look at that patch and the jsdom and vitest versions first.
describe('the jsdom Blob bridge', () => {
  it('gives a jsdom Blob a blob: URL', () => {
    const url = URL.createObjectURL(new Blob(['x']))
    try {
      expect(url).toMatch(/^blob:/)
      // vitest.setup.ts puts in `blob:mock` only where the environment has no createObjectURL.
      expect(url).not.toBe('blob:mock')
    } finally {
      URL.revokeObjectURL(url)
    }
  })

  it('sends a jsdom Blob as a Request body', async () => {
    const request = new Request('http://localhost/', { method: 'POST', body: new Blob(['x']) })
    expect(await request.text()).toBe('x')
  })
})
