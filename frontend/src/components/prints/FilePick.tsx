import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'

/** A button that opens the file picker: `capture` asks a phone for its rear camera. */
export function FilePick({
  label,
  icon,
  accept,
  capture,
  multiple,
  onPick,
}: {
  label: string
  icon: ReactNode
  accept: string
  capture?: boolean
  multiple?: boolean
  onPick: (files: File[]) => void
}) {
  return (
    // The file input inside it is what takes focus and opens the picker, so the ring
    // follows its focus.
    <Button
      asChild
      variant="outline"
      size="sm"
      className="cursor-pointer has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50"
    >
      <label>
        {icon}
        {label}
        <input
          type="file"
          aria-label={label}
          accept={accept}
          multiple={multiple}
          // A phone opens its camera rather than the photo library.
          capture={capture ? 'environment' : undefined}
          className="sr-only"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            onPick(files)
          }}
        />
      </label>
    </Button>
  )
}
