import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import * as fixtures from '../mocks/fixtures'
import { PrintProgressPanel } from './PrintProgressPanel'

describe('PrintProgressPanel', () => {
  it('names the printer, or says Bambuddy has still to pick one', () => {
    const entry = fixtures.queuedSliceProgress.copies_detail![0]!
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          copies_detail: [{ ...entry, printer_name: null }],
        }}
        polling
      />,
    )

    expect(screen.getByTestId('print-progress-copy-0')).toHaveTextContent(
      'Copy on a printer Bambuddy picks',
    )
  })

  it('deep-links each queue entry from the URL the backend sent', () => {
    render(<PrintProgressPanel progress={fixtures.queuedSliceProgress} polling />)

    const link = within(screen.getByTestId('print-progress-copy-0')).getByRole('link', {
      name: '#4471',
    })
    expect(link).toHaveAttribute(
      'href',
      'https://bambuddy.internal.nullreference.io/queue/4471',
    )
    // ScadBuddy runs inside Bambuddy's sandboxed iframe, so the link has to escape it.
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('does not claim to be slicing a job Bambuddy no longer has (#898)', () => {
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.failedSliceProgress,
          stage: 'unknown',
          copies_failed: 0,
          fix: null,
          error_message: 'Slice job not found or expired',
        }}
        polling={false}
      />,
    )

    const panel = screen.getByTestId('print-progress')
    expect(panel).toHaveTextContent('Slice job no longer in Bambuddy')
    expect(panel).not.toHaveTextContent('Slicing…')
  })

  it('shows a failed slice verbatim, with the fix the backend chose', () => {
    const progress = fixtures.failedSliceProgress
    render(<PrintProgressPanel progress={progress} polling={false} />)

    expect(screen.getByTestId('print-progress')).toHaveTextContent('Slice — failed')
    const error = screen.getByTestId('print-progress-error')
    expect(error).toHaveTextContent(
      'Slice failed: The selected printer is not compatible with the process preset in the 3mf.',
    )
    expect(error).toHaveClass('text-warn')
    expect(screen.getByTestId('print-progress-fix')).toHaveTextContent(
      'Bambuddy could not slice this plate. Change the plate or print settings, or fix the model, and print again.',
    )
  })

  it('reads a waiting queue entry as information, not as a failure', () => {
    render(<PrintProgressPanel progress={fixtures.queuedSliceProgress} polling />)

    expect(screen.getByTestId('print-progress')).toHaveTextContent('Queue entry #4471')
    const reason = screen.getByText('No active H2C printers are idle')
    expect(reason).toHaveClass('text-muted-foreground')
    expect(screen.queryByTestId('print-progress-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('print-progress-fix')).not.toBeInTheDocument()
  })

  it('follows every plate of an all-plates print, not only the last', () => {
    const plate = fixtures.queuedSliceProgress.copies_detail![0]!
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          copies: 2,
          copies_detail: [
            { ...plate, plate_id: 1, queue_entry_id: 4470, stage: 'running' },
            { ...plate, plate_id: 2 },
          ],
        }}
        polling
      />,
    )

    expect(screen.getByTestId('print-progress')).toHaveTextContent('2 plates queued')
    expect(screen.getByTestId('print-progress-copy-0')).toHaveTextContent(
      'Plate 1 on 3DP-31B-598 as queue #4470 · running',
    )
    expect(screen.getByTestId('print-progress-copy-1')).toHaveTextContent(
      'Plate 2 on 3DP-31B-598 as queue #4471 · queued',
    )
  })

  it('names a plate by what it holds when its name is known (#986)', () => {
    const plate = fixtures.queuedSliceProgress.copies_detail![0]!
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          copies: 2,
          copies_detail: [
            { ...plate, plate_id: 1, queue_entry_id: 4470, stage: 'running' },
            { ...plate, plate_id: 2 },
          ],
        }}
        polling
        plates={[
          { index: 1, has_thumbnail: true, name: 'Base + Lid' },
          { index: 2, has_thumbnail: true, name: null },
        ]}
      />,
    )

    expect(screen.getByTestId('print-progress-copy-0')).toHaveTextContent('Base + Lid on 3DP-31B-598')
    expect(screen.getByTestId('print-progress-copy-1')).toHaveTextContent('Plate 2 on 3DP-31B-598')
  })

  it('says it is slicing before the queue entry exists', () => {
    render(
      <PrintProgressPanel
        progress={{ ...fixtures.queuedSliceProgress, queue_item_id: null, copies_detail: [] }}
        polling
      />,
    )

    expect(screen.getByTestId('print-progress')).toHaveTextContent('Slicing…')
  })

  it('says an all-plates print is slicing before any plate reaches the queue', () => {
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          queue_item_id: null,
          copies: 2,
          copies_detail: [
            { plate_id: 1, queue_entry_id: null, stage: 'running' },
            { plate_id: 2, queue_entry_id: null, stage: 'running' },
          ],
        }}
        polling
      />,
    )

    expect(screen.getByTestId('print-progress')).toHaveTextContent('Slicing…')
    expect(screen.getByTestId('print-progress')).not.toHaveTextContent('plates queued')
  })

  it('counts the plates that have reached the queue while the rest still slice', () => {
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          copies: 3,
          copies_detail: [
            { plate_id: 1, queue_entry_id: 4470, stage: 'queued' },
            { plate_id: 2, queue_entry_id: null, stage: 'running' },
            { plate_id: 3, queue_entry_id: null, stage: 'running' },
          ],
        }}
        polling
      />,
    )

    expect(screen.getByTestId('print-progress')).toHaveTextContent('1 of 3 plates queued')
  })

  it('says an all-plates print failed when a plate fails before it is queued', () => {
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          queue_item_id: null,
          stage: 'failed',
          settled: false,
          copies: 2,
          copies_detail: [
            { plate_id: 1, queue_entry_id: null, stage: 'failed' },
            { plate_id: 2, queue_entry_id: 4471, stage: 'running' },
          ],
        }}
        polling
      />,
    )

    const panel = screen.getByTestId('print-progress')
    expect(panel).toHaveTextContent('2 plates — failed')
    expect(panel).not.toHaveTextContent('Slicing…')
    expect(panel).not.toHaveTextContent('plates queued')
  })

  it('says a single-plate slice failed rather than that it is still slicing', () => {
    render(
      <PrintProgressPanel
        progress={{
          ...fixtures.queuedSliceProgress,
          queue_item_id: null,
          stage: 'failed',
          settled: true,
          copies_detail: [],
        }}
        polling={false}
      />,
    )

    const panel = screen.getByTestId('print-progress')
    expect(panel).toHaveTextContent('Slice — failed')
    expect(panel).not.toHaveTextContent('Slicing…')
  })

  it('spins only while the caller is still polling', () => {
    const { container, rerender } = render(
      <PrintProgressPanel progress={fixtures.queuedSliceProgress} polling />,
    )
    expect(container.querySelector('.animate-spin')).toBeInTheDocument()

    rerender(<PrintProgressPanel progress={fixtures.failedSliceProgress} polling={false} />)
    expect(container.querySelector('.animate-spin')).not.toBeInTheDocument()
  })

  it('renders nothing for an output that has never been printed', () => {
    const { container } = render(<PrintProgressPanel progress={null} polling={false} />)

    expect(container).toBeEmptyDOMElement()
  })

  describe('a print started over the LAN (#9857)', () => {
    const lan = {
      route: 'lan' as const,
      stage: 'running' as const,
      settled: false,
      copies: 1,
      copies_completed: 0,
      copies_failed: 0,
      copies_cancelled: 0,
      copies_in_progress: 1,
      bambuddy_url: '',
    }

    it('names no Bambuddy for a copy whose printer has no name (#10295)', () => {
      render(
        <PrintProgressPanel progress={{ ...lan, copies_detail: [{ printer_name: null, stage: 'running' }] }} polling />,
      )
      const copy = screen.getByTestId('print-progress-copy-0')
      expect(copy).toHaveTextContent('on the printer')
      expect(copy).not.toHaveTextContent('Bambuddy')
    })

    it.each([
      ['running', 'Printing'],
      ['queued', 'Queued'],
      ['unknown', 'Starting on the printer…'],
    ] as const)('says a %s print is %s, not slicing', (stage, said) => {
      render(
        <PrintProgressPanel
          progress={{ ...lan, stage, copies_detail: [{ printer_name: 'H2C', stage }] }}
          polling
        />,
      )

      const panel = screen.getByTestId('print-progress')
      expect(panel).toHaveTextContent(said)
      expect(panel).not.toHaveTextContent('Slic')
    })

    it('says how an ended print ended, not that Bambuddy dropped a slice job', () => {
      render(
        <PrintProgressPanel
          progress={{ ...lan, stage: 'done', settled: true, copies_completed: 1, copies_in_progress: 0 }}
          polling={false}
        />,
      )

      const panel = screen.getByTestId('print-progress')
      expect(panel).toHaveTextContent('Print — done')
      expect(panel).not.toHaveTextContent('Slic')
    })

    it('counts the prints done, printing and still to come', () => {
      render(
        <PrintProgressPanel
          progress={{
            ...lan,
            copies: 4,
            copies_completed: 1,
            copies_detail: [
              { copy_index: 0, stage: 'done' },
              { copy_index: 1, stage: 'running' },
              { copy_index: 2, stage: 'queued' },
              { copy_index: 3, stage: 'queued' },
            ],
          }}
          polling
        />,
      )

      const panel = screen.getByTestId('print-progress')
      expect(panel).toHaveTextContent('1 of 4 prints done, 1 printing, 2 queued')
      expect(panel).not.toHaveTextContent('Slic')
    })

    it('says the copies Bambuddy queues are queued, with none printing yet', () => {
      render(
        <PrintProgressPanel
          progress={{
            ...lan,
            stage: 'queued',
            copies: 2,
            copies_in_progress: 0,
            copies_detail: [
              { copy_index: 0, stage: 'queued' },
              { copy_index: 1, stage: 'queued' },
            ],
          }}
          polling
        />,
      )

      expect(screen.getByTestId('print-progress')).toHaveTextContent('0 of 2 prints done, 2 queued')
    })

    it('says a copy that ended unseen is not known, not starting (#9891)', () => {
      render(
        <PrintProgressPanel
          progress={{
            ...lan,
            copies: 3,
            copies_completed: 1,
            copies_detail: [
              { copy_index: 0, stage: 'done' },
              {
                copy_index: 1,
                stage: 'unknown',
                message:
                  'The printer has not reported for a while, so how this print ended is not known.',
              },
              { copy_index: 2, stage: 'unknown' },
            ],
          }}
          polling
        />,
      )

      expect(screen.getByTestId('print-progress')).toHaveTextContent(
        '1 of 3 prints done, 1 starting, 1 outcome not known',
      )
    })

    it('says a run failed once one print fails, while later prints are still queued (#9891)', () => {
      render(
        <PrintProgressPanel
          progress={{
            ...lan,
            stage: 'failed',
            settled: false,
            copies: 3,
            copies_failed: 1,
            copies_in_progress: 0,
            copies_detail: [
              { copy_index: 0, stage: 'failed' },
              { copy_index: 1, stage: 'queued' },
              { copy_index: 2, stage: 'queued' },
            ],
          }}
          polling
        />,
      )

      const panel = screen.getByTestId('print-progress')
      expect(panel).toHaveTextContent('3 prints — failed')
      expect(panel).not.toHaveTextContent('prints done')
    })

    it('says how a run of several prints ended', () => {
      render(
        <PrintProgressPanel
          progress={{ ...lan, stage: 'cancelled', settled: true, copies: 3, copies_in_progress: 0 }}
          polling={false}
        />,
      )

      expect(screen.getByTestId('print-progress')).toHaveTextContent('3 prints — cancelled')
    })
  })

  it('says a run that failed before queueing anything failed there, with its reason (#1049)', () => {
    render(
      <PrintProgressPanel
        progress={{
          route: 'run',
          stage: 'failed',
          settled: true,
          copies: 1,
          copies_completed: 0,
          copies_failed: 0,
          copies_cancelled: 0,
          copies_in_progress: 0,
          error_message: 'Slot 2 has no spool chosen.',
          fix: 'Nothing was queued. Fix what it says, then print again.',
          bambuddy_url: 'https://bambuddy.internal.nullreference.io/queue',
        }}
        polling={false}
      />,
    )

    const panel = screen.getByTestId('print-progress')
    expect(panel).toHaveTextContent('Print failed before it was queued')
    expect(panel).not.toHaveTextContent('Slice')
    expect(screen.getByTestId('print-progress-error')).toHaveTextContent(
      'Slot 2 has no spool chosen.',
    )
  })
})
