import { RgbaSwatch } from './RgbaSwatch'
import type { SpoolGroup } from './spoolsQuery'

/** A group's heading on the Spools tab: its colours when it is grouped by colour (#11628), its name and its count. */
export function SpoolGroupLabel({ group }: { group: SpoolGroup }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {group.colours?.map((rgba) => <RgbaSwatch key={rgba} rgba={rgba} size="sm" />)}
      <span>
        {group.label} <span className="font-normal text-muted-foreground tabular-nums">{group.spools.length}</span>
      </span>
    </span>
  )
}
