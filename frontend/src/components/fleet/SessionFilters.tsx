import { SearchIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import type { MachineSummary } from './fleetView'
import { STATE_LABEL, type SessionState } from './sessionList'

/** Each group is one line on a phone, scrolled sideways, so the filters do not push the list off the screen. */
const ROW = 'flex flex-wrap gap-1 phone:flex-nowrap phone:overflow-x-auto'

/** The list's search, and its buttons by what a session is doing and by machine, each with how many it has. */
export function SessionFilters({
  text,
  onText,
  states,
  total,
  state,
  onState,
  machines,
  machineId,
  onMachine,
}: {
  text: string
  onText: (text: string) => void
  states: readonly { state: SessionState; count: number }[]
  total: number
  state: SessionState | null
  onState: (state: SessionState | null) => void
  machines: readonly MachineSummary[]
  machineId: string | null
  onMachine: (id: string | null) => void
}) {
  return (
    <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-center lg:gap-x-6">
      <InputGroup className="lg:w-72">
        <InputGroupAddon>
          <SearchIcon aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput type="search" aria-label="Search the sessions" placeholder="Name, repository, branch or id" value={text} onChange={(event) => onText(event.target.value)} />
      </InputGroup>
      {machines.length > 1 && (
        <div role="group" aria-label="Show the sessions of" className={ROW}>
          <Choice pressed={machineId === null} text="All machines" onClick={() => onMachine(null)} />
          {machines.map((machine) => (
            <Choice key={machine.id} pressed={machineId === machine.id} text={machine.hostname} count={machine.sessions} onClick={() => onMachine(machineId === machine.id ? null : machine.id)} />
          ))}
        </div>
      )}
      <div role="group" aria-label="Show the sessions that are" className={cn(ROW, 'lg:basis-full')}>
        <Choice pressed={state === null} text="All" count={total} onClick={() => onState(null)} />
        {states.map((each) => (
          <Choice key={each.state} pressed={state === each.state} text={STATE_LABEL[each.state]} count={each.count} onClick={() => onState(state === each.state ? null : each.state)} />
        ))}
      </div>
    </div>
  )
}

function Choice({ pressed, text, count, onClick }: { pressed: boolean; text: string; count?: number; onClick: () => void }) {
  return (
    <Button type="button" variant={pressed ? 'secondary' : 'ghost'} size="sm" aria-pressed={pressed} onClick={onClick} className={pressed ? 'phone:h-9' : 'text-muted-foreground phone:h-9'}>
      {/* The space keeps the words and the count apart in the button's accessible name. */}
      {text}{' '}
      {count !== undefined && <span className="text-muted-foreground tabular-nums">{count}</span>}
    </Button>
  )
}
