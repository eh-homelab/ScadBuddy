import { useState } from 'react'
import { LibraryFilePicker } from '../../library/LibraryFilePicker'
import type { LibraryPick } from '../../library/libraryPick'

/** A library file chosen in the picker, then marked as chosen until another is. */
export function LibraryField({ label, onPick }: { label: string; onPick: (file: LibraryPick | null) => void }) {
  const [picked, setPicked] = useState<LibraryPick | null>(null)
  return (
    <LibraryFilePicker
      label={label}
      chosen={picked}
      onChoose={(file) => {
        setPicked(file)
        onPick(file)
      }}
    />
  )
}
