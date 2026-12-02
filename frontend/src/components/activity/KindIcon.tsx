import { createElement } from 'react'
import { cn } from '@/lib/utils'
import { kindIcon } from './kindIcons'

/** A kind's icon in a muted 32 px tile: the picture of a row that has none, or whose image failed. */
export function KindIcon({ kind, className }: { kind: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="kind-icon"
      className={cn('flex size-8 shrink-0 items-center justify-center rounded border border-line bg-muted text-muted-foreground', className)}
    >
      {createElement(kindIcon(kind), { className: 'size-4' })}
    </span>
  )
}
