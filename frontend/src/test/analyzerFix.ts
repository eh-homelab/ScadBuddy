import { waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { expect } from 'vitest'
import { storedDecisions } from '../mocks/features/analyzers'

/**
 * #284 — accepts the mock's verified timelapse fix (`mocks/analyzers.ts`
 * `verifiedFixDiagnostic`, set with `setMockAnalyzerDiagnostics`) in the print dialog's
 * Checks, as a user does: Preview fix, then Apply. The decision id a print names it by.
 */
export async function acceptTimelapseFix(user: UserEvent, dialog: HTMLElement): Promise<string> {
  const row = await within(dialog).findByTestId('diagnostic-SB9901')
  await user.click(within(row).getByRole('button', { name: 'Preview fix: Record a timelapse' }))
  const preview = await within(row).findByTestId('fix-preview-timelapse-on')
  const apply = within(preview).getByRole('button', { name: 'Apply' })
  await waitFor(() => expect(apply).toBeEnabled())
  await user.click(apply)
  await waitFor(() =>
    expect(within(dialog).getByTestId('accepted-changes')).toHaveTextContent('1 accepted change goes with this print.'),
  )
  const decision = storedDecisions().at(-1)
  if (!decision) throw new Error('the fix was not accepted')
  return decision.id
}
