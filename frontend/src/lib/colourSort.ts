import { useState } from 'react'

/** A table's sort by colour from its header: the colours in order, reversed, or off (the table's own order). */
export type ColourSort = 'colour' | '-colour' | null

/** The header's next press: in order, then reversed, then off. */
export const nextColourSort = (sort: ColourSort): ColourSort => (sort === null ? 'colour' : sort === 'colour' ? '-colour' : null)

export const ariaSortOf = (sort: ColourSort): 'ascending' | 'descending' | 'none' => (sort === null ? 'none' : sort === 'colour' ? 'ascending' : 'descending')

/** The `sort` of an address, or none for a value this does not know. */
export const readColourSort = (value: string | null): ColourSort => (value === 'colour' || value === '-colour' ? value : null)

/** The grids that keep "Sort by colour" in this browser: they have no address of their own. */
export type RememberedGrid = 'collection' | 'picker'
export const colourSortKey = (grid: RememberedGrid): string => `scadbuddy.sortByColour.${grid}`

function read(grid: RememberedGrid): boolean {
  try {
    return window.localStorage.getItem(colourSortKey(grid)) === 'true'
  } catch {
    // Blocked storage: the grid opens in its own order.
    return false
  }
}

/** Whether `grid` is sorted by colour, remembered in this browser. */
export function useSortByColour(grid: RememberedGrid): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => read(grid))
  const change = (next: boolean) => {
    setOn(next)
    try {
      window.localStorage.setItem(colourSortKey(grid), String(next))
    } catch {
      // Blocked storage: the choice lasts until the grid closes.
    }
  }
  return [on, change]
}
