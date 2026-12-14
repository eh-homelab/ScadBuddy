import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { RECORDED_PRINTER, RECORDING } from '../mocks/features/printRecordings'
import { renderPage } from '../test/utils'
import { RecordingPage } from './RecordingPage'

const open = (id: string) =>
  renderPage(
    <Routes>
      <Route path="/recordings/:recordingId" element={<RecordingPage />} />
      <Route path="/printers/:printerId" element={<p>Printer page</p>} />
    </Routes>,
    { route: `/recordings/${id}` },
  )

describe('RecordingPage (#7329)', () => {
  it('shows the print, its video and what it was found to be', async () => {
    open(RECORDING.ARCHIVED)
    expect(await screen.findByRole('heading', { level: 1, name: 'name-keychain-reagan' })).toBeInTheDocument()
    expect(screen.getByText('Finished')).toBeInTheDocument()
    expect(screen.getByText('112')).toBeInTheDocument()
    expect(screen.getByTestId('recorded-player')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Bambuddy archive #35' })).toHaveAttribute('href', '/history/35')
    expect(screen.getByRole('link', { name: 'Spare' })).toHaveAttribute('href', `/printers/${RECORDED_PRINTER}`)
  })

  it('keeps the video once, and not while the print runs', async () => {
    const { user } = open(RECORDING.ARCHIVED)
    await user.click(await screen.findByRole('button', { name: 'Keep this video' }))
    expect(await screen.findByRole('button', { name: 'Video kept' })).toBeDisabled()
    expect(screen.getByText('Video')).toBeInTheDocument()
  })

  it('cannot keep the video of a print that still runs', async () => {
    open(RECORDING.RUNNING)
    expect(await screen.findByRole('button', { name: 'Keep this video' })).toBeDisabled()
    expect(screen.getByText('Still printing')).toBeInTheDocument()
  })

  it('deletes after a confirm and returns to the printer', async () => {
    const { user } = open(RECORDING.FAILED)
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete recording' }))
    expect(await screen.findByText('Printer page')).toBeInTheDocument()
  })

  it('says so for a recording that does not exist', async () => {
    open('20000000-0000-4000-8000-0000000000ff')
    await waitFor(() => expect(screen.getByText('no print recording has this id')).toBeInTheDocument())
  })
})
