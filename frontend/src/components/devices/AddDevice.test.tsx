import { act, screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import QRCode from 'qrcode'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { AddDevice } from './AddDevice'

function Host({
  onPairing,
  onReady,
  onHidden,
}: {
  onPairing: (open: boolean) => void
  onReady: (hide: () => void) => void
  onHidden?: () => void
}) {
  const [shown, setShown] = useState(true)
  useEffect(() => onReady(() => setShown(false)), [onReady])
  // In a ref, so the layout effect below runs once when the block goes, not at each render.
  const hidden = useRef(onHidden)
  useEffect(() => {
    hidden.current = onHidden
  })
  // A layout effect runs in the commit, before React runs the passive effects and their cleanups.
  useLayoutEffect(() => {
    if (!shown) hidden.current?.()
  }, [shown])
  return shown ? <AddDevice devices={[]} onPairing={onPairing} /> : null
}

// #9200: a code that tells the parent it is open in the same render that drops the block. The
// block never commits its code, so only the unmount can take the fast poll back.
it('tells the parent the code is closed when it goes away in the render that would show the code', async () => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(
    http.post('*/api/v1/devices/pairings', async () => {
      await held
      return HttpResponse.json({ code_url: `${location.origin}/api/v1/devices/pairings/late/claim`, expires_at: '2099-01-01T00:00:00Z' })
    }),
  )
  const onPairing = vi.fn()
  let hide: () => void = () => {}
  const { user } = renderPage(<Host onPairing={onPairing} onReady={(next) => (hide = next)} />)
  await user.click(screen.getByRole('button', { name: 'Add a device' }))
  // Inside one act, React renders nothing until the scope ends: the hide and the code land
  // in the same render.
  await act(async () => {
    hide()
    release()
    await vi.waitFor(() => expect(onPairing).toHaveBeenCalledWith(true))
  })
  expect(screen.queryByRole('button', { name: 'Add a device' })).not.toBeInTheDocument()
  expect(onPairing).toHaveBeenLastCalledWith(false)
})

// #9208: a code that tells the parent it is open after React committed the render that drops
// the block, but before React ran the block's passive cleanups. `mounted` is still true, so the
// code tells the parent. Only the cleanup that runs next can take the fast poll back.
it('tells the parent the code is closed when the code lands after the hide commits', async () => {
  let land: (svg: string) => void = () => {}
  const held = new Promise<string>((resolve) => {
    land = resolve
  })
  // The QR code is the last step before the block reads `mounted`: hold it there.
  const qr = vi.spyOn(QRCode, 'toString').mockImplementationOnce((() => held) as typeof QRCode.toString)
  const onPairing = vi.fn()
  let hide: () => void = () => {}
  const { user } = renderPage(<Host onPairing={onPairing} onReady={(next) => (hide = next)} onHidden={() => land('<svg></svg>')} />)
  await user.click(screen.getByRole('button', { name: 'Add a device' }))
  await vi.waitFor(() => expect(qr).toHaveBeenCalled())
  // Outside act, React renders the hide in a Scheduler task. The commit asks the Scheduler to
  // yield for paint, so the passive effects run in a later task. The code lands from the layout
  // effect, and `start` continues in the microtasks between the two tasks. In act, or with
  // flushSync, React runs the passive effects in the commit and leaves no gap.
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const actEnvironment = env.IS_REACT_ACT_ENVIRONMENT
  env.IS_REACT_ACT_ENVIRONMENT = false
  try {
    hide()
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Add a device' })).not.toBeInTheDocument())
    // `true` shows that the code landed while `mounted` was still true: a cleanup that ran first
    // stops `start` before it tells the parent anything.
    await vi.waitFor(() => expect(onPairing).toHaveBeenCalledWith(true))
    await vi.waitFor(() => expect(onPairing).toHaveBeenLastCalledWith(false))
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = actEnvironment
    qr.mockRestore()
  }
  expect(onPairing.mock.calls).toEqual([[true], [false]])
})
