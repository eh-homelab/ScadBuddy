import { FileInputIcon, NfcIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useAssistantOpener } from '../../../agent/chat/opener'
import { api, ApiError } from '../../../api/client'
import {
  INVOICE_IMPORT_FLOW,
  invoiceImportEnd,
  invoiceImportGrant,
  isBuiltinImportFlow,
  type InvoiceDetail,
  type InvoiceImportEnd,
  type InvoiceLine,
  type InvoiceReceiveEnd,
} from '../../../api/purchasing'
import type { FlowPending, FlowRun, FlowRunView } from '../../../api/types'
import { cmpDecimals } from '../../../lib/decimal'
import { filamentLinks } from '../../../lib/filamentLinks'
import { FLOW_RUNS_TOPIC, FLOW_TERMINAL, FLOWS_TOPIC, flowRunPath, flowRunTopic, waitingText } from '../../../lib/flows'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { useAsync } from '../../../lib/useAsync'
import { countText } from './invoiceLines'
import { InvoiceImport } from './InvoiceImport'
import { Button } from '@/components/ui/button'

type Invoice = Pick<InvoiceDetail, 'id' | 'status' | 'file' | 'import_run_id'> & { lines: readonly Pick<InvoiceLine, 'owed_units'>[] }

const START_FAILED = 'The import could not start. Try again.'

/** Why the flow could not import the file, by the `reason` of an `assistant` end (Go `invoiceproposal`, and the flow's own in `invoice_import_flow.py`). */
const ASSISTANT_REASONS: Record<string, string> = {
  no_text: 'the PDF has no text to read',
  no_parser: "ScadBuddy has no reader for this supplier's invoices",
  does_not_add_up: "the invoice's amounts do not add up",
  unsupported: 'the invoice has a row the reader does not know',
  encrypted: 'the PDF is encrypted',
  not_a_pdf: 'the file is not a PDF',
  unread: 'the PDF could not be read',
  proposal_failed: 'reading the PDF failed',
  proposal_pending: 'the PDF was not read in time',
  supplier_mismatch: "the PDF names another supplier than the draft, and you kept the draft's",
  supplier_not_found: "the PDF's supplier is not in your suppliers",
  no_item_kind: 'no item kind takes its parts',
  too_many_pages: 'the PDF has more pages than the reader takes',
  too_much_text: 'the PDF has more text than the reader takes',
  unreadable: 'the PDF could not be read',
  file_changed: "the invoice's file changed while it was read",
  store_not_s3: "this server's file store cannot hand the file to the reader",
  invoice_files_unserved: 'this server does not hand invoice files to the reader yet',
  temporal_timeout: 'reading the PDF took too long',
  invoice_file_not_found: 'the invoice has no file to read',
  proposal_not_configured: 'the import is not set up on this server',
  // The tool's 404 with no code: core does not serve the proposal yet (`agent/src/tools/purchasing.ts` `proposalOk`).
  proposal_unserved: 'the import is not set up on this server',
  colour_table_missing: 'this server has no Bambu colour table to name the colours',
  invoice_confirmed: 'the invoice is confirmed already',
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

/** Whether a run of the flow receives by RFID (its input `receive`, #8778). */
const isReceive = (view: FlowRunView) => view.run?.inputs?.['receive'] === true

/** How many of the flow version's newest runs a confirmed invoice's page reads to find its open run. */
const RUNS_READ = 50

/** The run of `runs` that has not ended and whose input names the invoice, else `null`. */
const openRunOf = (runs: readonly FlowRun[] | null | undefined, invoiceId: string) =>
  runs?.find((one) => !FLOW_TERMINAL.has(one.status) && one.inputs?.['invoice_id'] === invoiceId) ?? null

/**
 * The end of the run on screen, and what the page does about it. The invoice is read again when
 * the run first asks, and when a run seen live here, or started here, ends: a run that had ended
 * before the page opened changes nothing, though its end still shows. A run started here that found
 * another import opens its holder (`onHolder`). A run first seen live goes to `onSeenLive`, so the
 * page keeps it on screen when its confirm turns the draft into a confirmed invoice.
 */
function useRunEnd(
  view: FlowRunView | null | undefined,
  started: string | null,
  onChanged: () => void,
  onHolder: (end: InvoiceImportEnd) => void,
  onSeenLive: (id: string) => void,
  draft: boolean,
): InvoiceImportEnd | null {
  const end = view && view.status === 'succeeded' ? invoiceImportEnd(view.run?.result_value) : null
  const told = useRef(new Set<string>())
  const seenLive = useRef(new Set<string>())
  const asking = isLive(view) && view.pending.length > 0
  useEffect(() => {
    if (!view) return
    const ended = FLOW_TERMINAL.has(view.status)
    if (!ended && !seenLive.current.has(view.id)) {
      seenLive.current.add(view.id)
      onSeenLive(view.id)
    }
    // A run that ended before this mount saw it live changed nothing since the page read the
    // invoice, unless it confirmed a draft on screen: that read predates the confirm (the run
    // ended between the invoice's read and the run's), and the page reads again.
    if (ended && !seenLive.current.has(view.id) && view.id !== started && (end?.outcome !== 'confirmed' || !draft)) return
    const mark = ended ? `${view.id}:end` : asking ? `${view.id}:asks` : null
    if (mark === null || told.current.has(mark)) return
    told.current.add(mark)
    if (ended && view.id === started && end?.outcome === 'import_running') onHolder(end)
    onChanged()
  }, [view, asking, end, onChanged, onHolder, onSeenLive, started, draft])
  return end
}

/**
 * #8774 — "Import" on a draft invoice whose file is a PDF: it starts the built-in flow
 * `invoice-import` (`api/purchasing.ts` `INVOICE_IMPORT_FLOW`) with the invoice as its input and
 * a grant for one `invoice_confirm` of it and its owed units' receives (`invoiceImportGrant`),
 * then follows the run on its realtime topic and on window focus. While the run is live it shows the run's questions and a
 * link to its page, where they are answered (as on the station and the phone).
 *
 * #8778 — "Receive by RFID" beside it starts the same version with the input `receive` and the
 * same grant: on a draft with lines or a PDF, and on a confirmed invoice that owes units. Its end
 * says what the run received (`ReceiveNote`). A draft's run claims the import, so the invoice's
 * `import_run_id` names it as it names Import's. A confirmed invoice takes no claim: the page
 * finds its open run among the newest `RUNS_READ` runs of the version it starts (`openRunOf`),
 * and reads them again before a start. While a run of this version that the page reads is open on
 * the invoice, neither button shows. Core refuses a second run's scan (`scan_held`, Ruling T7-7),
 * and that run ends with the reason, which the end note states.
 *
 * Only the build's own version gets that grant (Ruling T8-4): the newest version under the name
 * must be the built-in's (`isBuiltinImportFlow`), and the start names that version's id. When it is
 * not, both buttons are hidden and the page says why.
 *
 * The run the invoice's `import_run_id` names is shown while it is live, and a press reads it
 * again first: a live one is opened and no run starts. Once that run, or one this page started,
 * has ended, its end shows while the invoice is a draft, from the run's `result_value` (Ruling
 * T8-1): `left_as_draft` gives the reason and the next step, `duplicate` links the invoice with that
 * number, `assistant` says why and offers the assistant's import, a value the page cannot read
 * links the run, and `import_running` opens the holder: its run here, its session in the assistant
 * panel, or neither when the run could not see it (Ruling T6-1). A run seen live or started here
 * stays on screen after its confirm. On a confirmed invoice the run its `import_run_id` names is
 * read too, and its end shows when that run received by RFID, so the tags not bound and the
 * spools to label stay on the page after a reload. Such a stored end says the date its run ended,
 * and leaves out what is still owed: the lines table shows that (Ruling T7-8). A stored end that
 * left the invoice as a draft is not shown, as the invoice was confirmed after it.
 *
 * The assistant's import (`InvoiceImport`) shows alone for a draft with no PDF and no lines, and
 * beside these buttons on any other draft, except while a run is live. While a session of it
 * holds the import, both buttons are hidden.
 *
 * `unsaved` is true while the page holds edits it has not saved: both buttons are off until they
 * are saved, so the run reads the lines on screen and the page's late save cannot write over the
 * lines the run writes.
 */
export function InvoiceFlowImport({ invoice, onChanged, unsaved = false }: { invoice: Invoice; onChanged: () => void; unsaved?: boolean }) {
  const opener = useAssistantOpener()
  const draft = invoice.status === 'draft'
  const pdf = draft && invoice.file?.media_type.toLowerCase() === 'application/pdf'
  const receivable = draft ? pdf || invoice.lines.length > 0 : invoice.lines.some((line) => cmpDecimals(line.owed_units, '0') > 0)
  const wanted = pdf || receivable
  const flows = useAsync(() => (wanted ? api.listFlows() : Promise.resolve([])), [wanted], wanted ? [FLOWS_TOPIC] : [])
  const newest = flows.data?.find((one) => one.name === INVOICE_IMPORT_FLOW) ?? null
  const flow = newest && isBuiltinImportFlow(newest.created_by) ? newest : null
  // The version whose runs a confirmed invoice's page reads for its open run.
  const listed = !draft && receivable && flow !== null ? flow.id : null
  const openRuns = useAsync(
    () => (listed ? api.listFlowRuns({ definition_id: listed, limit: RUNS_READ }) : Promise.resolve([])),
    [listed],
    listed ? [FLOW_RUNS_TOPIC] : [],
  )
  const openRun = openRunOf(openRuns.data, invoice.id)
  // The run this page started or opened; until then, the one the invoice names.
  const [opened, setOpened] = useState<string | null>(null)
  // A run this page started: its end is said here, and a session that holds the import opens.
  const [started, setStarted] = useState<string | null>(null)
  const [held, setHeld] = useState<{ sessionId: string | null } | null>(null)
  // Whether a session of the assistant's import holds the invoice; null until it has said.
  const [assistantHolds, setAssistantHolds] = useState<boolean | null>(null)
  const [busy, setBusy] = useState<'import' | 'receive' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pressed = useRef(false)
  // A confirmed invoice watches its open run, else the run its draft named (`endedView` says when its end shows).
  const watched = opened ?? (draft ? (wanted ? invoice.import_run_id : null) : (openRun?.id ?? invoice.import_run_id))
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
  const onHolder = useCallback(
    (end: InvoiceImportEnd) => {
      setStarted(null)
      if (end.run_id) {
        setOpened(end.run_id)
        return
      }
      setHeld({ sessionId: end.session_id })
      if (end.session_id) opener?.openSession(end.session_id)
    },
    [opener],
  )
  const onSeenLive = useCallback((id: string) => setOpened((current) => current ?? id), [])
  const end = useRunEnd(view, started, onChanged, onHolder, onSeenLive, draft)

  if (draft && !wanted) return <InvoiceImport invoice={invoice} onChanged={onChanged} />
  if (!draft && !receivable && watched === null) return null

  async function start(receive: boolean) {
    if (pressed.current || !flow) return
    pressed.current = true
    setBusy(receive ? 'receive' : 'import')
    setError(null)
    setHeld(null)
    try {
      if (draft) {
        const named = invoice.import_run_id
        const linked = named ? await readRun(named) : null
        if (isLive(linked)) {
          // The run on screen may be this one, read before it went live again.
          if (linked.id === watched) run.setData(linked, { supersede: true })
          setOpened(linked.id)
          return
        }
      } else {
        // A run opened since the list was read is opened, and no second run starts.
        const open = openRunOf(await api.listFlowRuns({ definition_id: flow.id, limit: RUNS_READ }), invoice.id)
        if (open) {
          setOpened(open.id)
          return
        }
      }
      const answer = await api.startFlowRun(flow.id, undefined, {
        inputs: receive ? { invoice_id: invoice.id, receive: true } : { invoice_id: invoice.id },
        grant: invoiceImportGrant(invoice.id, new Date()),
      })
      setOpened(answer.id)
      setStarted(answer.id)
    } catch (cause) {
      setError(startProblem(cause))
    } finally {
      pressed.current = false
      setBusy(null)
    }
  }

  const live = isLive(view)
  // On a confirmed invoice, the end of a run this page did not start or see live shows only when
  // it is a receive's: an import's end there would describe the draft (Ruling T7-3).
  // An end this mount did not start or see live, on a confirmed invoice: its owed units may be
  // received since, so it shows with its date and no owed line (Ruling T7-8). One that left the
  // invoice as a draft is not shown: someone confirmed the invoice since.
  const stored = !draft && opened === null
  const shownStored = end?.receive != null && end.outcome !== 'left_as_draft'
  const endedView = view && FLOW_TERMINAL.has(view.status) && (draft || opened !== null || shownStored) ? view : null
  // Until the reloaded invoice names the session, which the assistant's import then shows.
  const heldBySession = held?.sessionId != null && invoice.import_run_id !== held.sessionId
  const free = flow !== null && !live && !run.loading && (draft ? !heldBySession && assistantHolds === false : !openRuns.loading && openRun === null)
  const showImport = pdf && free
  const showReceive = receivable && free
  // Mounted while the run is read too, so it has said whether a session holds the import by then,
  // but drawn only once the read has settled: a run it finds live hides it.
  const showAssistant = draft && !live

  return (
    <>
      {live && <RunningRun view={view} />}
      {showImport && (
        <Button type="button" variant="outline" size="sm" disabled={busy !== null || unsaved} onClick={() => void start(false)}>
          <FileInputIcon aria-hidden />
          {busy === 'import' ? 'Starting the import…' : 'Import'}
        </Button>
      )}
      {showReceive && (
        <Button type="button" variant="outline" size="sm" disabled={busy !== null || unsaved} onClick={() => void start(true)}>
          <NfcIcon aria-hidden />
          {busy === 'receive' ? 'Starting the receive…' : 'Receive by RFID'}
        </Button>
      )}
      {showAssistant && <InvoiceImport invoice={invoice} onChanged={onChanged} onHolding={setAssistantHolds} hidden={run.loading} />}
      {wanted && newest !== null && flow === null && (
        <p role="status" className="basis-full text-[13px] text-muted-foreground">
          {`${pdf ? 'Import and Receive by RFID are' : 'Receive by RFID is'} off: someone changed the invoice-import flow, and only the version ScadBuddy ships may confirm invoices and receive their units. It comes back when ScadBuddy restores that version.`}
        </p>
      )}
      {held && (held.sessionId === null || heldBySession) && <HeldElsewhere sessionId={held.sessionId} />}
      {endedView && <EndNote view={endedView} end={end} stored={stored} />}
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
  const receive = isReceive(view)
  const state = waiting ? (receive ? 'Receive by RFID waits for you' : 'The import waits for you') : receive ? 'Receive by RFID running' : 'Import running'
  return (
    <>
      <div className="flex items-center gap-2 text-[13px]">
        {!waiting && <span aria-hidden className="size-2 rounded-full bg-primary motion-safe:animate-pulse" />}
        <span>{state}</span>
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

/** How the run on screen ended, when the invoice page has something to say about it. */
function EndNote({ view, end, stored }: { view: FlowRunView; end: InvoiceImportEnd | null; stored: boolean }) {
  const what = isReceive(view) ? 'receive' : 'import'
  const runLink = (
    <Link to={flowRunPath(view.id)} className="text-primary hover:underline">
      the run
    </Link>
  )
  if (view.status !== 'succeeded') {
    return (
      <p role="alert" className="basis-full text-[13px] text-warn">
        The {what} did not finish. See {runLink}.
      </p>
    )
  }
  if (end === null) {
    return (
      <p role="status" className="flex basis-full items-center gap-2 text-[13px] text-muted-foreground">
        The {what} ended. Its result shows on the run&apos;s page.
        <Button asChild variant="outline" size="xs">
          <Link to={flowRunPath(view.id)}>Open the run</Link>
        </Button>
      </p>
    )
  }
  if (end.receive && (end.outcome === 'confirmed' || end.outcome === 'received' || end.outcome === 'left_as_draft')) {
    return <ReceiveNote end={end} receive={end.receive} endedAt={stored ? (view.run?.updated_at ?? null) : null} />
  }
  switch (end.outcome) {
    case 'left_as_draft':
      return (
        <p role="status" className="basis-full text-[13px] text-muted-foreground">
          The import left this invoice as a draft{end.reason ? ` (${end.reason})` : ''}. Check the lines, then confirm the invoice here, or
          press Import to run the import again.
        </p>
      )
    case 'assistant': {
      const why = end.reason ? (ASSISTANT_REASONS[end.reason] ?? `the reason is ${end.reason}`) : null
      return (
        <p role="status" className="basis-full text-[13px] text-muted-foreground">
          {isReceive(view) ? 'Receive by RFID' : 'The import flow'} cannot read this invoice{why ? `: ${why}` : ''}. Import it with the assistant
          instead.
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

/** The reasons after which the next step is to press Receive by RFID again. */
const START_AGAIN = new Set(['nothing_came', 'not_confirmed', 'no_device', 'scan_stopped'])

/** A receive run's `reason` (`invoice_import_flow.py` `receive_scan`, `receive_draft`, `receive_owed`) as a sentence. */
function receiveReason(outcome: InvoiceImportEnd['outcome'], reason: string): string {
  if (reason === 'nothing_came') return 'No owed units came, so nothing is received.'
  if (reason === 'not_confirmed') return 'You did not confirm the receive, so nothing is received.'
  if (reason === 'no_device') return 'No phone was ready to read the tags. Open the ScadBuddy app on your phone first.'
  if (reason === 'scan_stopped') return 'The scan stopped before it read the tags.'
  if (reason === 'scan_held') return 'Another scan is open on this invoice, so this run received nothing.'
  if (reason === 'no_item_kind') return 'No item kind takes the parts of a line, so nothing is received. Add an item kind for them first.'
  const unread = /^lines_unread:\s*(.*)$/s.exec(reason)
  if (unread) {
    return outcome === 'confirmed'
      ? `The invoice is confirmed, but its lines could not be read again (${unread[1]}), so no tag is on a spool. Bind each tag on its spool's page.`
      : `The invoice's lines could not be read again (${unread[1]}). Reload the page to see what is still owed.`
  }
  const line = /^line_not_received:(\d+)(?::\s*(.*))?$/s.exec(reason)
  if (line) return line[2] ? `Line ${line[1]} was not received: ${line[2]}.` : `Nothing came of line ${line[1]}, and none of it is owed.`
  return `The reason is ${reason}.`
}

/** Why a tag is not on a spool: `no_spool` (Ruling T5-13), else the bind's error. */
const unboundText = (reason: string) => (reason === 'no_spool' ? 'its line made no spool for it' : reason ? `the bind failed (${reason})` : 'the bind failed')

const LINK = 'text-primary underline-offset-4 hover:underline'

/**
 * What a receive run did (#8778): what it received, its tally, the tags it put on spools and the
 * tags it did not (each with a link to its spool), the new spools to label (a link to the Labels
 * page) and what is still owed. In owed mode the tally is the run's own (`counted`, Ruling T5-19),
 * as core's tally also counts an earlier delivery's reads; the flow gives `scan` with no
 * `counted` in draft mode only.
 */
function ReceiveNote({ end, receive, endedAt }: { end: InvoiceImportEnd; receive: InvoiceReceiveEnd; endedAt: string | null }) {
  const reason = end.reason ? receiveReason(end.outcome, end.reason) : null
  const again = end.reason !== null && (START_AGAIN.has(end.reason) || /^line_not_received:\d+:/.test(end.reason)) ? ' Press Receive by RFID to start again.' : ''
  const head =
    end.outcome === 'left_as_draft'
      ? `Receive by RFID left this invoice as a draft.${reason ? ` ${reason}` : ''} Check the lines, then confirm the invoice here, or press Receive by RFID to scan again.`
      : end.outcome === 'received'
        ? `The owed units that came are received.${reason ? ` ${reason}` : ''}${again}`
        : reason
          ? `${reason}${again}`
          : 'The delivery is received, and the invoice is confirmed.'
  const tally = receive.counted ?? receive.scan
  const bound = receive.bound.length
  const labels = receive.label_spool_ids.length
  // A stored end's owed units may be received since: the lines table shows what is owed (Ruling T7-8).
  const owed = endedAt === null ? (receive.owed ?? []) : []
  return (
    <div role="status" aria-label="What Receive by RFID did" className="flex basis-full flex-col gap-1.5 border-l-2 border-primary/40 py-0.5 pl-3 text-[13px]">
      {endedAt !== null && (
        <p className="text-muted-foreground">
          Receive by RFID ended on <time dateTime={endedAt}>{new Date(endedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}</time>. This is what it
          did then.
        </p>
      )}
      <p>
        {head}
        {end.reason === 'scan_held' && (
          <>
            {' '}
            <Link to="/workflows" className={LINK}>
              Open the workflow runs
            </Link>
          </>
        )}
      </p>
      {tally && (
        <p className="text-muted-foreground">
          Tags matched: {tally.matched} of {tally.expected} spools.
        </p>
      )}
      {bound > 0 && <p>{bound === 1 ? '1 tag is on its new spool.' : `${bound} tags are on their new spools.`}</p>}
      {receive.unbound.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <p className="text-warn">{receive.unbound.length === 1 ? '1 tag is not on a spool:' : `${receive.unbound.length} tags are not on a spool:`}</p>
          <ul aria-label="Tags not on a spool" className="flex flex-col gap-0.5">
            {receive.unbound.map((tag, at) => (
              <li key={`${tag.tray_uuid}:${at}`}>
                <span className="font-mono text-[12px]">{tag.tray_uuid}</span>: {unboundText(tag.reason)}.{' '}
                {tag.spool_id ? (
                  <Link to={filamentLinks.spool(tag.spool_id)} className={LINK}>
                    Bind it on the spool&apos;s page
                  </Link>
                ) : (
                  'Bind it on the page of a new spool of its line.'
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {labels > 0 && (
        <p>
          {labels === 1 ? '1 new spool has no tag.' : `${labels} new spools have no tag.`}{' '}
          <Link to={filamentLinks.labels(receive.label_spool_ids)} className={LINK}>
            Print labels
          </Link>
        </p>
      )}
      {owed.map((one) => (
        <p key={one.position}>
          Line {one.position} owes {countText(one.owed_units)} more {cmpDecimals(one.owed_units, '1') === 0 ? 'unit' : 'units'}.
        </p>
      ))}
    </div>
  )
}
