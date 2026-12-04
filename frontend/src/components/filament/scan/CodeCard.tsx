import { ExternalLinkIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { Resolved } from '../../../api/filament'
import { flowsForSubject, type FlowOffer } from '../../../lib/flowsForSubject'
import { codeLabel, codeTarget } from '../../../lib/resolvedCode'
import { Button } from '@/components/ui/button'
import { FlowsForScan } from '../../flows/FlowsForScan'
import { useStartableFlows } from '../../flows/useStartableFlows'

/**
 * #7273 — a tag or label whose records name a thing by a typed code (#6955) or a
 * `scadbuddy:spool:<id>` text (`next` of `open_code`): its kind and code, its name when it has
 * one, whether it is archived, and "Open". The tag is not offered for binding here: a tag that
 * names a place is a place's tag; a spool's own page can still bind it.
 *
 * #9833 — under it, the flows whose inputs take the thing (`FlowsForScan`). `offers` are the
 * caller's when it read them already (`CodePage`); left out, the card reads them. `page` makes
 * its heading the page's `<h1>`, which names the tab.
 */
export function CodeCard({ resolved, offers, page = false }: { resolved: Resolved; offers?: readonly FlowOffer[]; page?: boolean }) {
  const flows = useStartableFlows(offers === undefined)
  const name = codeLabel(resolved)
  const Heading = page ? 'h1' : 'h2'
  return (
    <section aria-label={name} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <Heading className="text-lg font-semibold tracking-tight tabular-nums">{name}</Heading>
        {resolved.name && <p className="break-words">{resolved.name}</p>}
        {resolved.archived && <p className="text-muted-foreground">Archived</p>}
      </div>
      <Button asChild variant="outline" className="h-11">
        <Link to={codeTarget(resolved)}>
          <ExternalLinkIcon /> Open
        </Link>
      </Button>
      <FlowsForScan offers={offers ?? flowsForSubject(flows.data ?? [], resolved)} code={resolved.code} />
    </section>
  )
}
