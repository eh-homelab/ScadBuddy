import { useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router'
import { api, ApiError } from '../api/client'
import { resolveCode } from '../api/filament'
import type { TaskQuestion } from '../api/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { TaskPanel } from '../components/flows/TaskPanel'
import { useStartableFlows } from '../components/flows/useStartableFlows'
import { CodeCard } from '../components/filament/scan/CodeCard'
import { SpoolScanButton } from '../components/filament/SpoolScanButton'
import { filamentLinks } from '../lib/filamentLinks'
import { parseRead } from '../lib/scanRead'
import { inputFields } from '../lib/flowInputs'
import { flowsForSubject } from '../lib/flowsForSubject'
import { flowRunPath } from '../lib/flows'
import { misfit } from '../lib/scanMisfit'
import { codeTarget } from '../lib/resolvedCode'
import { isScadBuddyCode, scanSearchPath } from '../lib/scanSearch'
import { useAsync } from '../lib/useAsync'

/**
 * #6955 — `/x/<code>`: the address a label's QR holds. It opens the place, spool, spool type, item or item kind the code names. #8062: an open task that waits for the code comes first.
 * #9833: with no task, the flows whose inputs take the thing are offered beside Open (`CodeCard`, `FlowsForScan`); with none, the thing opens.
 * #9846: the flow reads hold only that choice. A task, a 404 and an archived thing do not wait for them, and the thing's card, with Open, shows while they run.
 */
export function CodePage() {
  const { code = '' } = useParams()
  const navigate = useNavigate()
  const [typed, setTyped] = useState('')
  /** Keystrokes: a tag read that began before one opens nothing (`SpoolScanButton`'s `generation`). */
  const [keys, setKeys] = useState(0)
  const found = useAsync(() => resolveCode(code), [code])

  // A failed read is logged and leaves today's navigation.
  const waiting = useAsync(
    () =>
      api.listTasks({ code }).catch((cause: unknown) => {
        console.warn('code page: could not read the tasks that wait for the code', cause)
        return [] as TaskQuestion[]
      }),
    [code],
  )

  // Read beside the code; `CodeCard` gets the same read (`readStartableFlows`).
  const flows = useStartableFlows(code)

  const [done, setDone] = useState<'sent' | 'elsewhere' | null>(null)

  const to = found.data ? codeTarget(found.data) : null
  const tasks = waiting.data ?? []
  // Both reads first: a task that waits for the code comes before the code's own page.
  if (found.loading || waiting.loading) return <Skeleton role="status" aria-label="Looking up the code" className="m-4 h-8 w-48" />
  if (tasks.length > 0) {
    const open = (word: string) => to && <Link to={to} className="text-sm underline">{`Open ${code}${word}`}</Link>
    const instead = open(' instead')
    // The field the code fits (the server's rule); the first scan field when the code did not resolve or fits none.
    const fields = tasks.length === 1 ? inputFields(tasks[0]!.schema).filter((field) => field.widget === 'scan') : []
    const scan = (found.data && fields.find((field) => misfit(found.data!, field.expects) === null)) ?? fields[0]
    if (done) {
      return (
        <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-4">
          <h1 role="status" className="text-lg font-semibold">{done === 'elsewhere' ? 'This task was answered elsewhere.' : 'Answered.'}</h1>
          {open('')}
        </div>
      )
    }
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-4">
        {tasks.length === 1 ? (
          <Card size="sm" role="region" aria-label={tasks[0]!.title}>
            <CardContent className="flex flex-col gap-2 text-base">
              <h1 className="text-lg font-semibold break-words">{tasks[0]!.title}</h1>
              <TaskPanel
                task={tasks[0]!}
                open
                respond={async (send) => {
                  await send()
                }}
                onClosed={(by) => setDone(by)}
                onSettled={() => undefined}
                // The code comes from the address, which any link can open: the person still taps Answer (#8787).
                offer={scan ? { field: scan.name, code: found.data?.code ?? code, n: 1, send: false } : undefined}
              />
            </CardContent>
          </Card>
        ) : (
          <>
            <h1 className="text-lg font-semibold">{`${tasks.length} tasks wait for ${code}`}</h1>
            <ul className="flex flex-col gap-2">
              {tasks.map((task) => (
                <li key={task.id}>
                  {/* An entry the assistant parked on a person has no run (#9275). */}
                  {task.run_id === null ? (
                    <span className="text-base">{task.title}</span>
                  ) : (
                    <Link to={flowRunPath(task.run_id)} className="text-base underline">
                      {task.title}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {instead}
      </div>
    )
  }
  // Null while the flows are read: the card shows meanwhile, and opens the thing in one tap.
  const offers = found.data && (found.data.archived || !flows.loading) ? flowsForSubject(flows.data ?? [], found.data) : null
  if (found.data && (offers === null || offers.length > 0)) {
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-4">
        <CodeCard resolved={found.data} page />
      </div>
    )
  }
  if (to) return <Navigate to={to} replace />

  const unknown = found.error instanceof ApiError && found.error.status === 404
  // #8372: a text that is not a ScadBuddy code, such as a barcode, searches the spools.
  if (unknown && !isScadBuddyCode(code)) return <Navigate to={scanSearchPath(code)} replace />
  const open = (text: string) => {
    const next = text.trim()
    if (next) void navigate(`/x/${encodeURIComponent(next)}`)
  }
  const go = (event: FormEvent) => {
    event.preventDefault()
    open(typed)
  }
  // #9030: a read fills the box and opens, as Open does; an old spool label opens its spool.
  const scanned = (text: string) => {
    setTyped(text)
    const read = parseRead(text)
    if (read && 'id' in read) void navigate(filamentLinks.spool(read.id))
    else open(read?.code ?? text)
  }
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-4">
      <h1 className="text-lg font-semibold">{unknown ? `No such code: ${code}` : `Could not look up ${code}`}</h1>
      {found.error && !unknown && <p role="alert" className="text-sm text-destructive">{found.error.message}</p>}
      <form onSubmit={go} className="flex items-start gap-2">
        <SpoolScanButton small generation={keys} className="min-w-0 flex-1" onRead={scanned} onSpool={(spool) => void navigate(filamentLinks.spool(spool.id))}>
          <Input aria-label="Code" placeholder="L-12, T-4 or I-9" value={typed} onChange={(event) => {
            setKeys((count) => count + 1)
            setTyped(event.target.value)
          }} autoCapitalize="characters" autoComplete="off" />
        </SpoolScanButton>
        <Button type="submit">Open</Button>
      </form>
    </div>
  )
}
