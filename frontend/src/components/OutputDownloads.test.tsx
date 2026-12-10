import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OUTPUT_DOWNLOADS } from '../lib/outputDownload'
import { OutputDownloads } from './OutputDownloads'

const output = { id: 'a'.repeat(32), slug: 'name-keychain' }
const top = window.top

function deferred<T>() {
  let release!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

afterEach(() => {
  vi.restoreAllMocks()
  Object.defineProperty(window, 'top', { value: top, configurable: true })
})

describe('OutputDownloads (#10192)', () => {
  it.each(['button', 'link'] as const)('offers every download of the output as a %s', (variant) => {
    render(<OutputDownloads output={output} variant={variant} />)
    // Buttons, never anchors: a plain link is dropped in Bambuddy's frame (#612).
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(
      OUTPUT_DOWNLOADS.map((way) => way.label),
    )
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Download for printer' })).toBeEnabled()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('marks the pressed download busy, keeps its focus, and starts no second one meanwhile', async () => {
    const held = deferred<Response>()
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(() => held.promise)
    const user = userEvent.setup()
    render(<OutputDownloads output={output} variant="link" />)
    const printer = screen.getByRole('button', { name: 'Download for printer' })
    const file = screen.getByRole('button', { name: 'Download 3MF' })

    printer.focus()
    await user.keyboard('{Enter}')

    expect(printer).toHaveFocus()
    expect(printer).toHaveAttribute('aria-busy', 'true')
    expect(printer).toHaveAttribute('aria-disabled', 'true')
    // The other one waits too, and says so, but is not the busy one.
    expect(file).toHaveAttribute('aria-disabled', 'true')
    expect(file).not.toHaveAttribute('aria-busy')
    await user.click(file)
    await user.click(printer)
    expect(fetched).toHaveBeenCalledTimes(1)

    held.release(new Response(new Blob(['3mf'])))
    await waitFor(() => expect(printer).not.toHaveAttribute('aria-busy'))
    expect(file).not.toHaveAttribute('aria-disabled')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it("shows the server's reason, and a second press tries again", async () => {
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ title: 'Unprocessable', status: 422, detail: 'Slot 2 has no spool.' }, { status: 422 }),
      )
      .mockResolvedValueOnce(new Response(new Blob(['3mf'])))
    const user = userEvent.setup()
    render(<OutputDownloads output={output} variant="link" />)

    await user.click(screen.getByRole('button', { name: 'Download for printer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Download for printer failed: Slot 2 has no spool.')

    await user.click(screen.getByRole('button', { name: 'Download for printer' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('says to allow pop-ups when the escape popup is blocked inside Bambuddy, and asks for no file', async () => {
    // Inside Bambuddy's iframe: its sandbox has no allow-downloads (#612).
    Object.defineProperty(window, 'top', { value: {}, configurable: true })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const fetched = vi.spyOn(globalThis, 'fetch')
    const user = userEvent.setup()
    render(<OutputDownloads output={output} variant="button" />)

    for (const way of OUTPUT_DOWNLOADS) {
      await user.click(screen.getByRole('button', { name: way.label }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Allow pop-ups')
    }

    expect(open).toHaveBeenCalledWith('', '_blank')
    expect(fetched).not.toHaveBeenCalled()
  })

  it('does not show a failure of one output on another', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 500 }))
    const user = userEvent.setup()
    const view = render(<OutputDownloads output={output} variant="link" />)
    await user.click(screen.getByRole('button', { name: 'Download 3MF' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Download failed.')

    view.rerender(<OutputDownloads output={{ ...output, id: 'b'.repeat(32) }} variant="link" />)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
