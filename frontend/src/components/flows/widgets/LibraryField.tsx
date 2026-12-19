import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { LibraryFilePicker } from '../../library/LibraryFilePicker'
import type { LibraryPick } from '../../library/libraryPick'

/** A library file chosen in the picker, then marked as chosen until another is or "Clear" empties it. */
export function LibraryField({ label, onPick }: { label: string; onPick: (file: LibraryPick | null) => void }) {
  const [picked, setPicked] = useState<LibraryPick | null>(null)
  return (
    <div className="space-y-1">
      <LibraryFilePicker
        label={label}
        chosen={picked}
        onChoose={(file) => {
          setPicked(file)
          onPick(file)
        }}
      />
      {picked && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setPicked(null)
            onPick(null)
          }}
        >
          Clear
        </Button>
      )}
    </div>
  )
}
