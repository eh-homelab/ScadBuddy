import type { FlowRun } from '../../api/types'
import { newId } from '../newId'
import { endFlowRun, onFlowRunStarted, setFlowRunWaiting } from './flows'
import { addTask, onTaskAnswered, taskAnswers } from './tasks'

/**
 * #9484 — the built-in intake flow's runs, played in the mocks. It is a short stand-in for
 * the script (`backend/scadbuddy/filament/intake_flow.py`): the scan list, the menu, Make
 * spools (each new tag's row gets a spool code), Set location (one question per spool, or
 * Skip), Collect more and End. The other actions only say that the server does them.
 */

type Row = { key: string; reads: string[]; code: string | null; summary: string; type: string | null; spool: boolean; place: boolean; marks: string[] }
type Run = { rows: Row[]; note: string | null; step: Step; queue: Row[] }
type Step = 'collect' | 'menu' | 'place'

const ACTIONS = ['Make spools', 'Add to invoice', 'Add location', 'Set location', 'Add photo', 'Print labels', 'Edit spools', 'Ask the assistant', 'Collect more', 'End']
const PUT = 'Put it here'
const SKIP = 'Skip this item'

const played = new Map<string, Run>()
const tasks = new Map<string, string>()
let spoolNumber = 900

export function reset(): void {
  played.clear()
  tasks.clear()
  spoolNumber = 900
}

export const handlers = []

const textOf = (row: Row) => JSON.stringify({ key: row.key, reads: row.reads, code: row.code, summary: row.summary, type: row.type })
const labelsOf = (rows: Row[]) => rows.map((row, index) => `${index + 1}. ${row.summary}`)

function ask(runId: string, title: string, schema: Record<string, unknown>, context: unknown[] = []): void {
  const id = newId()
  addTask({ id, run_id: runId, title, schema, context: context as never, created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  tasks.set(id, runId)
  setFlowRunWaiting(runId, id, title)
}

function collect(runId: string, run: Run): void {
  run.step = 'collect'
  const rows = { type: 'array', items: { type: 'string' }, 'x-sb-widget': 'scan_list', title: 'Items', default: run.rows.map(textOf) }
  ask(runId, 'Scan the items', { type: 'object', properties: { rows } })
}

function menu(runId: string, run: Run): void {
  run.step = 'menu'
  const labels = labelsOf(run.rows)
  const properties: Record<string, unknown> = { action: { type: 'string', enum: ACTIONS, title: 'Action', default: run.rows.length > 0 ? 'Make spools' : 'Collect more' } }
  if (labels.length > 0) properties['rows'] = { type: 'array', items: { type: 'string', enum: labels }, title: 'Items', default: labels }
  const cells = run.rows.map((row) => [row.summary, row.spool ? row.code : null, null, row.place ? 'Placed' : null, row.marks.join(', ') || null])
  const context: unknown[] = [{ table: { columns: ['Item', 'Spool', 'Invoice line', 'Place', 'Done'], rows: cells } }]
  if (run.note) context.push({ text: run.note })
  ask(runId, 'What next?', { type: 'object', properties, required: ['action'] }, context)
}

function nextPlace(runId: string, run: Run): void {
  const row = run.queue.shift()
  if (!row) return menu(runId, run)
  run.step = 'place'
  run.queue.unshift(row)
  const place = { type: 'string', 'x-sb-widget': 'scan', expects: { kinds: ['location'] }, title: 'Place' }
  const step = { type: 'string', enum: [PUT, SKIP], title: 'Step', default: PUT }
  ask(runId, 'Where does it go?', { type: 'object', properties: { place, step } }, [{ text: `${row.summary}. Code ${row.code ?? 'none'}, on no invoice line.` }])
}

function act(runId: string, run: Run, action: string, ticked: Row[]): void {
  run.note = null
  if (action === 'End') return endFlowRun(runId, { rows: run.rows, session: { invoice_id: null, location_id: null } })
  if (action === 'Collect more') return collect(runId, run)
  if (action === 'Make spools') {
    for (const row of ticked) {
      if (row.spool || row.code || !row.type) continue
      spoolNumber += 1
      row.spool = true
      row.code = `S-${spoolNumber}`
      row.summary = `${row.code} ${row.summary}`.slice(0, 120)
      row.marks.push('made')
    }
  } else if (action === 'Set location') {
    run.queue = ticked.filter((row) => row.spool)
    return nextPlace(runId, run)
  } else run.note = `${action} runs on the server; the mocks do not play it.`
  menu(runId, run)
}

onFlowRunStarted((run: FlowRun) => {
  if (run.name !== 'intake') return
  const state: Run = { rows: [], note: null, step: 'collect', queue: [] }
  played.set(run.id, state)
  collect(run.id, state)
})

onTaskAnswered((task) => {
  const runId = tasks.get(task.id)
  const run = runId ? played.get(runId) : undefined
  if (!runId || !run) return
  const answer = (taskAnswers().filter((one) => one.id === task.id).at(-1)?.body as { answer: Record<string, unknown> }).answer
  if (run.step === 'collect') {
    const known = new Map(run.rows.map((row) => [row.key, row]))
    run.rows = ((answer['rows'] as string[] | undefined) ?? []).map((text) => {
      const read = JSON.parse(text) as Omit<Row, 'spool' | 'place' | 'marks'>
      const old = known.get(read.key)
      return old ? { ...old, reads: read.reads, summary: read.summary } : { ...read, spool: !!read.code?.startsWith('S-'), place: false, marks: [] }
    })
    return menu(runId, run)
  }
  if (run.step === 'menu') {
    const chosen = (answer['rows'] as string[] | undefined) ?? []
    const labels = labelsOf(run.rows)
    return act(runId, run, String(answer['action']), run.rows.filter((_, index) => chosen.includes(labels[index]!)))
  }
  const row = run.queue.shift()
  if (row && answer['step'] === PUT && answer['place']) {
    row.place = true
    row.marks.push('placed')
  }
  nextPlace(runId, run)
})
