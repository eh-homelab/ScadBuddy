import { FileInputIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useAssistantOpener } from '../../../agent/chat/opener'
import { api, ApiError } from '../../../api/client'
import { INVOICE_IMPORT_FLOW, invoiceImportEnd, invoiceImportGrant, type InvoiceDetail, type InvoiceImportEnd } from '../../../api/purchasing'
import type { FlowPending, FlowRunView } from '../../../api/types'
import { FLOW_TERMINAL, FLOWS_TOPIC, flowRunPath, flowRunTopic, waitingText } from '../../../lib/flows'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { useAsync } from '../../../lib/useAsync'
import { InvoiceImport } from './InvoiceImport'
import { Button } from '@/components/ui/button'

type Invoice = Pick<InvoiceDetail, 'id' | 'status' | 'file' | 'import_run_id'>

const START_FAILED = 'The import could not start. Try again.'

/** Why the flow could not import the file, by the `reason` of an `assistant` end (Go `invoiceproposal`, the flow's own). */
const ASSISTANT_REASONS: Record<string, string> = {
  no_text: 'the PDF has no text to read',
  no_parser: "ScadBuddy has no reader for this supplier's invoices",
  does_not_add_up: "the invoice's amounts do not add up",
  unsupported: 'the invoice has a row the reader does not know',
  encrypted: 'the PDF is encrypted',
  not_a_pdf: 'the file is not a PDF',
  supplier_mismatch: 'the supplier was kept',
  supplier_not_found: "the PDF's supplier is not in your suppliers",
  no_item_kind: 'no item kind takes its parts',
}

/** A run by id; `null` when no run has it (the id is a session's, or the run is gone). */
async function readRun(id: string): Promise<FlowRunView | null> {
  try {
    return await api.getFlowRun(id)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return null
    throw cause
  }
}

function startProblem(cause: unknown): string {
  if (!(cause instanceof ApiError)) return START_FAILED
  const type = cause.problem.type ?? ''
  if (type.endsWith('/flow-archived') || type.endsWith('/flow-deleted')) return 'The invoice import flow is turned off.'
  if (cause.status === 422) return cause.detail
  return START_FAILED
}

/** What a waiting call asks, as one line: its task's title, else the run page's wording. */
function questionText(entry: FlowPending): string {
  return entry.task?.title ?? waitingText(entry)
}

const isLive = (view: FlowRunView | null | undefined): view is FlowRunView => view != null && !FLOW_TERMINAL.has(view.status)

/**
 * #8774 — "Import" on a draft invoice whose file is a PDF: it starts the built-in flow
 * `invoice-import` (`api/purchasing.ts` `INVOICE_IMPORT_FLOW`) with the invoice as its input and
 * a grant for one `invoice_confirm` of it (`invoiceImportGrant`), then follows the run on its
 * realtime topic and on window focus. While the run is live it shows the run's questions and a
 * link to its page, where they are answered (as on the station and the phone).
 *
 * The run the invoice's `import_run_id` names is shown while it is live, and a press reads it
 * again first: a live one is opened and no run starts. A run this page started ends as its
 * result says (`invoiceImportEnd`): `confirmed` and `left_as_draft` reload the invoice,
 * `duplicate` links the invoice with that number, `assistant` says why and offers the
 * assistant's import, and `import_running` opens the holder: its run here, its session in the
 * assistant panel, or neither when the run could not see it (Ruling T6-1).
 *
 * The assistant's import (`InvoiceImport`) shows alone for a photo, and after this one for a
 * PDF, except while a run is live or a session holds the import.
 */
export function InvoiceFlowImport({ invoice, onChanged }: { invoice: Invoice; onChanged: () => void }) {
  const opener = useAssistantOpener()
  const pdf = invoice.status === 'draft' && invoice.file?.media_type.toLowerCase() === 'application/pdf'
  const flows = useAsync(() => (pdf ? api.listFlows() : Promise.resolve([])), [pdf], pdf ? [FLOWS_TOPIC] : [])
  const flow = flows.data?.find((one) => one.name === INVOICE_IMPORT_FLOW) ?? null
  // The run this page started or opened; until then, the one the invoice names.
  const [opened, setOpened] = useState<string | null>(null)
  // A run this page started: its end is said here, and a session that holds the import opens.
  const [started, setStarted] = useState<string | null>(null)
  const [held, setHeld] = useState<{ sessionId: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pressed = useRef(false)
  const watched = pdf ? (opened ?? invoice.import_run_id) : null
  const run = useAsync(() => (watched ? readRun(watched) : Promise.resolve(null)), [watched], watched ? [flowRunTopic(watched)] : [])

  const refreshRun = useRef(run.refresh)
  useEffect(() => {
    refreshRun.current = run.refresh
  })
  useEffect(() => {
    if (watched === null) return
    const read = () => refreshRun.current()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [watched])

  const view = run.data
  const end: InvoiceImportEnd | null = view && view.status === 'succeeded' ? invoiceImportEnd(view.run?.result) : null

  // The invoice changes as the run writes it: read it again when the run first asks, and when a
  // run seen live here ends (one that had ended before the page opened changes nothing).
  const told = useRef(new Set<string>())
  const seenLive = useRef(new Set<string>())
  const asking = isLive(view) && view.pending.length > 0
  useEffect(() => {
    if (!view) return
    const ended = FLOW_TERMINAL.has(view.status)
    if (!ended) seenLive.current.add(view.id)
    if (ended && !seenLive.current.has(view.id) && view.id !== started) return
    const mark = ended ? `${view.id}:end` : asking ? `${view.id}:asks` : null
    if (mark === null || told.current.has(mark)) return
    told.current.add(mark)
    if (!ended || end?.outcome !== 'import_running') onChanged()
  }, [view, asking, end, onChanged, started])

  // A run this page started that found another import: open its holder.
  useEffect(() => {
    if (!view || view.id !== started || end?.outcome !== 'import_running') return
    setStarted(null)
    if (end.run_id) {
      setOpened(end.run_id)
      return
    }
    setHeld({ sessionId: end.session_id })
    if (end.session_id) opener?.openSession(end.session_id)
  }, [view, started, end, opener])

  if (invoice.status !== 'draft') return null
  if (!pdf) return <InvoiceImport invoice={invoice} onChanged={onChanged} />

  async function start() {
    if (pressed.current || !flow) return
    pressed.current = true
    setBusy(true)
    setError(null)
    setHeld(null)
    try {
      const named = invoice.import_run_id
      const linked = named ? await readRun(named) : null
      if (isLive(linked)) {
        // The run on screen may be this one, read before it went live again.
        if (linked.id === watched) run.setData(linked, { supersede: true })
        setOpened(linked.id)
        return
      }
      const answer = await api.startFlowRun(flow.id, undefined, {
        inputs: { invoice_id: invoice.id },
        grant: invoiceImportGrant(invoice.id, new Date()),
      })
      setOpened(answer.id)
      setStarted(answer.id)
    } catch (cause) {
      setError(startProblem(cause))
    } finally {
      pressed.current = false
      setBusy(false)
    }
  }

  const live = isLive(view)
  const ownEnd = view && view.id === opened && FLOW_TERMINAL.has(view.status) ? view : null
  const heldBySession = held?.sessionId != null
  const showImport = flow !== null && !live && !run.loading && !heldBySession
  const showAssistant = !live && !heldBySession && !run.loading

  return (
    <>
      {live && <RunningRun view={view} />}
      {showImport && (
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void start()}>
          <FileInputIcon aria-hidden />
          {busy ? 'Starting the import…' : 'Import'}
        </Button>
      )}
      {showAssistant && <InvoiceImport invoice={invoice} onChanged={onChanged} />}
      {held && <HeldElsewhere sessionId={held.sessionId} />}
      {ownEnd && <EndNote view={ownEnd} end={end} />}
      {error && (
        <p role="alert" className="basis-full text-[13px] text-warn">
          {error}
        </p>
      )}
    </>
  )
}

/** A live run: whether it works or waits, its questions, and its page. */
function RunningRun({ view }: { view: FlowRunView }) {
  const waiting = view.pending.length > 0
  return (
    <>
      <div className="flex items-center gap-2 text-[13px]">
        {!waiting && <span aria-hidden className="size-2 rounded-full bg-primary motion-safe:animate-pulse" />}
        <span>{waiting ? 'The import waits for you' : 'Import running'}</span>
        <Button asChild variant="outline" size="sm">
          <Link to={flowRunPath(view.id)}>Open the run</Link>
        </Button>
      </div>
      {waiting && (
        <ul aria-label="The import's questions" className="flex basis-full flex-col gap-0.5 border-l-2 border-primary/40 pl-3 text-[13px]">
          {view.pending.map((entry) => (
            <li key={entry.call_id}>{questionText(entry)}</li>
          ))}
        </ul>
      )}
    </>
  )
}

/** Another import holds the invoice: an assistant session, or one this person cannot see. */
function HeldElsewhere({ sessionId }: { sessionId: string | null }) {
  const opener = useAssistantOpener()
  return (
    <p role="status" className="flex basis-full items-center gap-2 text-[13px]">
      {sessionId ? 'The assistant is importing this invoice.' : 'Another import of this invoice is running.'}
      {sessionId && opener && (
        <Button type="button" variant="outline" size="xs" onClick={() => opener.openSession(sessionId)}>
          Open the session
        </Button>
      )}
    </p>
  )
}

/** How a run this page started ended, when the invoice page has something to say about it. */
function EndNote({ view, end }: { view: FlowRunView; end: InvoiceImportEnd | null }) {
  const runLink = (
    <Link to={flowRunPath(view.id)} className="text-primary hover:underline">
      the run
    </Link>
  )
  if (view.status !== 'succeeded' || end === null) {
    return (
      <p role="alert" className="basis-full text-[13px] text-warn">
        The import did not finish. See {runLink}.
      </p>
    )
  }
  switch (end.outcome) {
    case 'left_as_draft':
      return (
        <p role="status" className="basis-full text-[13px] text-muted-foreground">
          The import left this invoice as a draft{end.reason ? `: ${end.reason}` : '.'}
        </p>
      )
    case 'assistant': {
      const why = end.reason ? (ASSISTANT_REASONS[end.reason] ?? `the reason is ${end.reason}`) : null
      return (
        <p role="status" className="basis-full text-[13px] text-muted-foreground">
          The import flow cannot read this invoice{why ? `: ${why}` : ''}. Import it with the assistant instead.
        </p>
      )
    }
    case 'duplicate':
      return (
        <p role="alert" className="basis-full text-[13px] text-warn">
          Another invoice from this supplier has this number.{' '}
          {end.existing_invoice_id && (
            <Link to={inventoryPaths.invoice(end.existing_invoice_id)} className="text-primary hover:underline">
              Open that invoice
            </Link>
          )}
        </p>
      )
    default:
      return null
  }
}
