import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { exportFollow, timelapseFollow } from '../api/printRecordings'
import {
  RECORDED_PRINTER,
  RECORDING,
  exportCalls,
  finishTimelapse,
  holdTimelapses,
  timelapseRuns,
} from '../mocks/features/printRecordings'
import { renderPage } from '../test/utils'
import { RecordingPage } from './RecordingPage'

const open_ = (id: string) =>
  renderPage(
    <Routes>
      <Route path="/recordings/:recordingId" element={<RecordingPage />} />
      <Route path="/printers/:printerId" element={<p>Printer page</p>} />
    </Routes>,
    { route: `/recordings/${id}` },
  )

describe('RecordingPage (#7329)', () => {
  it('shows the print, its video and what it was found to be', async () => {
    open_(RECORDING.ARCHIVED)
    expect(await screen.findByRole('heading', { level: 1, name: 'name-keychain-reagan' })).toBeInTheDocument()
    expect(screen.getByText('Finished')).toBeInTheDocument()
    expect(screen.getByText('112')).toBeInTheDocument()
    expect(screen.getByTestId('recorded-player')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Bambuddy archive #35' })).toHaveAttribute('href', '/history/35')
    expect(screen.getByRole('link', { name: 'Spare' })).toHaveAttribute('href', `/printers/${RECORDED_PRINTER}`)
  })

  it('keeps the video once, and not while the print runs', async () => {
    const { user } = open_(RECORDING.ARCHIVED)
    await user.click(await screen.findByRole('button', { name: 'Keep this video' }))
    expect(await screen.findByRole('button', { name: 'Video kept' })).toBeDisabled()
    expect(screen.getByText('Video')).toBeInTheDocument()
  })

  it('cannot keep the video of a print that still runs', async () => {
    open_(RECORDING.RUNNING)
    expect(await screen.findByRole('button', { name: 'Keep this video' })).toBeDisabled()
    expect(screen.getByText('Still printing')).toBeInTheDocument()
  })

  it('downloads the video as one MP4 once the recorders have made it (#10490)', async () => {
    exportFollow.intervalMs = 1
    const popup = { closed: false, opener: window, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    const { user } = open_(RECORDING.ARCHIVED)
    await user.click(await screen.findByRole('button', { name: 'Download video' }))
    // The window opens at the click, before the file is made.
    expect(open).toHaveBeenCalledWith('', '_blank')
    await waitFor(() => expect(popup.location.href).toContain(`/exports/${RECORDING.ARCHIVED}.mp4?`))
    // The mock answers 202 first: the page asked again.
    expect(exportCalls(RECORDING.ARCHIVED)).toBe(2)
    expect(popup.opener).toBeNull()
    open.mockRestore()
  })

  it('stops asking for the video file when the page goes', async () => {
    exportFollow.intervalMs = 60_000
    const popup = { closed: false, opener: window, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    const { user, unmount } = open_(RECORDING.ARCHIVED)
    await user.click(await screen.findByRole('button', { name: 'Download video' }))
    await waitFor(() => expect(exportCalls(RECORDING.ARCHIVED)).toBe(1))
    unmount()
    // The wait ends at once: the window closes and no second ask is sent.
    await waitFor(() => expect(popup.close).toHaveBeenCalled())
    expect(exportCalls(RECORDING.ARCHIVED)).toBe(1)
    open.mockRestore()
  })

  it('cannot download the video of a print that still runs', async () => {
    open_(RECORDING.RUNNING)
    expect(await screen.findByRole('button', { name: 'Download video' })).toBeDisabled()
  })

  it('deletes after a confirm and returns to the printer', async () => {
    const { user } = open_(RECORDING.FAILED)
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete recording' }))
    expect(await screen.findByText('Printer page')).toBeInTheDocument()
  })

  it('says so for a recording that does not exist', async () => {
    open_('20000000-0000-4000-8000-0000000000ff')
    await waitFor(() => expect(screen.getByText('no print recording has this id')).toBeInTheDocument())
  })

  describe('the timelapse (#7331)', () => {
    it('makes the timelapse, then plays it and offers it again', async () => {
      const { user } = open_(RECORDING.ARCHIVED)
      const section = await screen.findByRole('region', { name: 'Timelapse' })
      await user.click(within(section).getByRole('button', { name: 'Make the timelapse' }))
      // The mock makes it a moment later and announces it.
      const player = await within(section).findByRole('group', { name: 'Timelapse of name-keychain-reagan' })
      expect(player.querySelector('video')!.getAttribute('src')).toContain(`/entities/print_recording%3A${RECORDING.ARCHIVED}/attachments/`)
      expect(within(section).getByText(/112 frames/)).toBeInTheDocument()
      expect(within(section).getByRole('button', { name: 'Download timelapse' })).toBeEnabled()
      await user.click(within(section).getByRole('button', { name: 'Make the timelapse again' }))
      await waitFor(() => expect(timelapseRuns(RECORDING.ARCHIVED)).toBe(2))
    })

    it('says it is being made, and reads the recording again until it is', async () => {
      timelapseFollow.intervalMs = 20
      holdTimelapses()
      const { user } = open_(RECORDING.ARCHIVED)
      const section = await screen.findByRole('region', { name: 'Timelapse' })
      await user.click(within(section).getByRole('button', { name: 'Make the timelapse' }))
      expect(await within(section).findByText(/Making the timelapse from 112 layer changes/)).toBeInTheDocument()
      finishTimelapse(RECORDING.ARCHIVED, 'failed')
      expect(await within(section).findByText(/could not be made/)).toBeInTheDocument()
      expect(within(section).getByRole('button', { name: 'Make the timelapse again' })).toBeEnabled()
    })

    it('offers no timelapse of a print that still runs or that has no layer changes', async () => {
      open_(RECORDING.RUNNING)
      const running = await screen.findByRole('region', { name: 'Timelapse' })
      expect(within(running).queryByRole('button', { name: 'Make the timelapse' })).toBeNull()
      expect(within(running).getByText('The timelapse can be made once the print has ended.')).toBeInTheDocument()
    })

    it('offers no timelapse of a print with no layer changes', async () => {
      open_(RECORDING.FAILED)
      const section = await screen.findByRole('region', { name: 'Timelapse' })
      expect(within(section).queryByRole('button', { name: 'Make the timelapse' })).toBeNull()
      expect(within(section).getByText(/no layer changes/)).toBeInTheDocument()
    })
  })
})
