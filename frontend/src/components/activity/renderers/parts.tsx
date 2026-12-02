import type { ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'

/** One fact beside a hero's picture: a label and its value. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-[13px]">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

/** A hero's read that failed, said in place of the hero. */
export function Failed({ thing, message }: { thing: string; message: string }) {
  return (
    <p role="alert" className="text-[13px] text-warn">
      Could not load the {thing}: {message}
    </p>
  )
}

/** A hero's picture while its read is out. */
export function Loading({ what }: { what: string }) {
  return <Skeleton role="status" aria-label={`Loading the ${what}`} className="h-64 w-full rounded-lg" />
}

/**
 * A hero: its picture, with the facts beside it on a wide drawer and under it on a narrow
 * one. With no picture the facts take the width.
 */
export function HeroLayout({ image, children }: { image: ReactNode; children: ReactNode }) {
  return (
    <div className="@container">
      <div className={image ? 'grid items-start gap-4 @lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]' : ''}>
        {image}
        <dl className="flex flex-col gap-2">{children}</dl>
      </div>
    </div>
  )
}
