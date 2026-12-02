import { createContext } from 'react'

/**
 * Which JSON blocks are closed, per row shown, kept above the sheet: its content remounts
 * when `modal` flips. The drawer provides it.
 */
export const JsonClosed = createContext<{ isOpen: (label: string) => boolean; toggle: (label: string, open: boolean) => void }>({
  isOpen: () => true,
  toggle: () => {},
})
