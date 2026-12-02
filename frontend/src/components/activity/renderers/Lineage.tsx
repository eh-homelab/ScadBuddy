import { createElement, useId, useState } from 'react'
import { ChevronRightIcon, ImageIcon, type LucideIcon } from 'lucide-react'
import { Link } from 'react-router'
import { safeHttpUrl } from '../../../lib/safeUrl'
import { KindIcon } from '../KindIcon'

export interface LineageStep {
  label: string
  caption?: string
  thumb?: string | null
  /**
   * An app path, or an `/api/` path or an http(s) URL (a plain anchor in a new tab: the
   * router has no such page, and the Bambuddy frame stays). Left out, the step is no link.
   */
  to?: string
  /** The row's own asset, marked with the accent ring. */
  current?: boolean
  /** Drawn in the tile where the step has no picture, or it fails to load. */
  icon?: LucideIcon
}

const SIZES = { sm: 'size-8 rounded', md: 'size-14 rounded-md', lg: 'w-full aspect-square max-h-64 rounded-lg' } as const

function To({ to, className, children, ...rest }: { to?: string; className?: string; children: React.ReactNode; 'aria-current'?: 'step' }) {
  if (to === undefined) {
    return (
      <span className={className} {...rest}>
        {children}
      </span>
    )
  }
  if (to.startsWith('/api/') || safeHttpUrl(to)) {
    return (
      <a href={to} target="_blank" rel="noreferrer" className={className} {...rest}>
        {children}
      </a>
    )
  }
  return (
    <Link to={to} className={className} {...rest}>
      {children}
    </Link>
  )
}

/** A lineage step's image, or its icon in the tile where there is none or it fails to load. */
function Thumb({ src, icon = ImageIcon, size, className = '' }: { src?: string | null; icon?: LucideIcon; size: keyof typeof SIZES; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null)
  const box = `${SIZES[size]} shrink-0 border border-line bg-surface ${className}`
  if (!src || broken === src) {
    return (
      <span aria-hidden="true" data-testid="step-icon" className={`flex items-center justify-center text-muted-foreground ${box}`}>
        {createElement(icon, { className: 'size-5' })}
      </span>
    )
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setBroken(src)}
      className={`${box} object-contain`}
    />
  )
}

/**
 * An asset's image, in a link to it when `to` is given. Where it fails to load, the list's
 * small one is the kind's icon, and a hero's is a compact line with the icon that says so.
 */
export function AssetThumb({ src, alt, to, size, kind }: { src: string; alt: string; to?: string; size: 'sm' | 'lg'; kind: string }) {
  const [broken, setBroken] = useState<string | null>(null)
  if (broken === src) {
    if (size === 'sm') return <KindIcon kind={kind} />
    return (
      <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <KindIcon kind={kind} />
        {alt ? `${alt}: the picture did not load.` : 'The picture did not load.'}
      </p>
    )
  }
  const thumb = (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      onError={() => setBroken(src)}
      className={`${SIZES[size]} block shrink-0 border border-line bg-surface object-contain`}
    />
  )
  if (!to) return thumb
  return (
    <To to={to} className="block rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      {thumb}
    </To>
  )
}

/** How the asset came to be: a row of thumbnails, each a link to its asset, oldest first. */
export function Lineage({ steps }: { steps: LineageStep[] }) {
  const heading = useId()
  return (
    <section>
      <h3 id={heading} className="mb-2 text-xs text-muted-foreground">
        How it was made
      </h3>
      <ol aria-labelledby={heading} className="flex flex-wrap items-start gap-x-1 gap-y-3">
        {steps.map((step, i) => (
          <li key={`${i}:${step.label}`} className="flex items-start gap-1">
            {i > 0 && <ChevronRightIcon aria-hidden="true" className="mt-5 size-4 shrink-0 text-muted-foreground" />}
            <To
              to={step.to}
              aria-current={step.current ? 'step' : undefined}
              className="group flex w-16 flex-col items-center gap-1 rounded-md text-center outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <Thumb
                src={step.thumb}
                icon={step.icon}
                size="md"
                className={step.current ? 'ring-2 ring-[var(--sb-accent)] ring-offset-2 ring-offset-background' : 'group-hover:border-line-strong'}
              />
              <span className="text-xs font-medium">{step.label}</span>
              {step.caption && (
                <>
                  {' '}
                  <span className="w-full truncate text-[11px] text-muted-foreground">{step.caption}</span>
                </>
              )}
            </To>
          </li>
        ))}
      </ol>
    </section>
  )
}
