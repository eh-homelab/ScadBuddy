import { screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { SessionRef } from '../../../api/fleetSession'
import { renderPage } from '../../../test/utils'
import { REFS_SHOWN, SessionRefs } from './SessionRefs'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 12, minute)).toISOString()
const ref = (repo: string, number: number, count: number, minute: number): SessionRef => ({ repo, number, count, first_at: at(0), last_at: at(minute) })
const SB = 'eh-homelab/ScadBuddy'
const CL = 'eh-homelab/clusters'

const many = [ref(SB, 11492, 40, 30), ref(CL, 6301, 3, 50), ref(SB, 11497, 12, 40), ...Array.from({ length: 20 }, (_, i) => ref(SB, 100 + i, 1, i)), ref(CL, 6297, 2, 10)]
const names = (within_: HTMLElement) => within(within_).getAllByRole('link').map((link) => link.getAttribute('aria-label'))

it('shows every ref of a session that named few, and no list to open', () => {
  renderPage(<SessionRefs refs={[ref(SB, 1, 1, 1), ref(CL, 2, 4, 2)]} />)
  expect(names(screen.getByRole('list', { name: 'Issues and pull requests it named' }))).toEqual([`${CL}#2`, `${SB}#1`])
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

it('shows nothing for a session that named none', () => {
  renderPage(<SessionRefs refs={[]} />)
  expect(screen.queryByText(/pull requests/)).not.toBeInTheDocument()
})

it('shows the ones it named most, and all of them by repository on request', async () => {
  const { user } = renderPage(<SessionRefs refs={many} />)
  const most = names(screen.getByRole('list', { name: 'Issues and pull requests it named most' }))
  expect(most).toHaveLength(REFS_SHOWN)
  expect(most.slice(0, 4)).toEqual([`${SB}#11492`, `${SB}#11497`, `${CL}#6301`, `${CL}#6297`])
  expect(screen.queryByRole('region', { name: SB })).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: `All ${many.length}` }))
  // The latest named first.
  expect(names(screen.getByRole('region', { name: SB })).slice(0, 3)).toEqual([`${SB}#11497`, `${SB}#11492`, `${SB}#119`])
  expect(names(screen.getByRole('region', { name: CL }))).toEqual([`${CL}#6301`, `${CL}#6297`])
  expect(within(screen.getByRole('region', { name: SB })).getByRole('link', { name: `${SB}#11492` })).toHaveAttribute('href', `https://github.com/${SB}/issues/11492`)
  expect(within(screen.getByRole('region', { name: SB })).getByRole('link', { name: `${SB}#11492` })).toHaveTextContent('named 40 times')

  await user.click(screen.getByRole('button', { name: 'Hide the list' }))
  expect(screen.queryByRole('region', { name: SB })).not.toBeInTheDocument()
})

it('filters the list by number and repository', async () => {
  const { user } = renderPage(<SessionRefs refs={many} />)
  await user.click(screen.getByRole('button', { name: `All ${many.length}` }))
  const filter = screen.getByRole('searchbox', { name: 'Filter the issues and pull requests' })
  await user.type(filter, 'clusters 63')
  expect(names(screen.getByRole('region', { name: CL }))).toEqual([`${CL}#6301`])
  expect(screen.queryByRole('region', { name: SB })).not.toBeInTheDocument()
  await user.type(filter, '99')
  expect(screen.getByText('None matches.')).toBeInTheDocument()
})
