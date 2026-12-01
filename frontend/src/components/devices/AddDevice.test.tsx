import { act, screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { useEffect, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { AddDevice } from './AddDevice'

function Host({ onPairing, onReady }: { onPairing: (open: boolean) => void; onReady: (hide: () => void) => void }) {
  const [shown, setShown] = useState(true)
  useEffect(() => onReady(() => setShown(false)), [onReady])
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
