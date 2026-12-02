import { screen } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'

/**
 * Adds `text` at the end of the query box named `name` (`components/search/QueryBox.tsx`)
 * as one paste: a list page reads its list again on each change, so typing a long query
 * a key at a time is slow.
 */
export async function addToQueryBox(user: UserEvent, name: string, text: string) {
  const box = screen.getByRole('combobox', { name })
  await user.click(box)
  await user.keyboard('{End}')
  await user.paste(text)
}
