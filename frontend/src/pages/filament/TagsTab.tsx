import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { ApiError } from '../../api/client'
import { cancelNfcJob, createNfcJob, getNfcJob, getTag, listSpools, listTags, type TagDetail, type TagRow } from '../../api/filament'
import { TD, TH, when } from '../../components/filament/formClasses'
import { KINDS } from '../../components/filament/tagKinds'
import { EntityLink } from '../../components/filament/EntityLink'
import { TagDumpView } from '../../components/filament/TagDumpView'
import { ScanQueryBox } from '../../components/filament/ScanQueryBox'
import { fixed } from '../../components/search/fields'
import type { QueryField } from '../../components/search/QueryBox'
import { useQueryText } from '../../components/search/useQueryText'
import { readQueryText, writeQueryText } from '../../lib/queryTokens'
import { filamentLinks } from '../../lib/filamentLinks'
import { matchesSearch, parseSearch } from '../../lib/filamentSearch'
import { Button } from '@/components/ui/button'

const kindName = (kind: string) => KINDS.find((one) => one.id === kind)?.name ?? kind

const message = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The tags could not be loaded. Try again.')

const SHOWN = ['all', 'bound', 'unbound'] as const

/** How often a waiting "Read chip" reads its job again. */
export const PROBE_POLL_MS = 2000

const ENDED = new Set(['done', 'failed', 'expired', 'cancelled'])

/** What an NFC read job's result says of the chip (`finish_job`, #8366). */
type ProbeResult = { uid?: string | null; chip?: string | null; max_ndef_bytes?: number | null; writable?: boolean | null; tag?: { id?: string } | null; error?: string }

function probeText(tag: TagRow, state: string, result: ProbeResult | null | undefined): string | null {
  if (state === 'expired') return 'No phone took the read in time. Nothing was read.'
  if (state === 'cancelled') return 'Stopped. Nothing was read.'
  if (state === 'failed') return `The read failed: ${result?.error ?? 'try again'}.`
  if (result?.tag?.id && result.tag.id !== tag.id) return `A different tag was read (${result.uid ?? 'no UID'}). Hold this tag and try again.`
  if (result?.chip == null && result?.max_ndef_bytes == null && result?.writable == null) return 'The phone read no chip. Use Scan in the ScadBuddy app on Android, which reads it.'
  return null
}

/**
 * #8366 — a tag's chip and capacity as the ScadBuddy app last read them, and, when no app read
 * told them, "Read chip": an NFC read job (`POST /nfc-jobs`) that the phone's Scan page runs, as
 * an agent's `nfc_probe` does. It only reads the tag. A Bambu tag (MIFARE Classic) has no NTAG chip.
 */
function ChipCell({ tag, onRead }: { tag: TagRow; onRead: () => unknown }) {
  const [job, setJob] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const jobRef = useRef<string | null>(null)

  useEffect(() => {
    if (!job) return
    let alive = true
    const timer = window.setInterval(() => {
      void getNfcJob(job).then(
        (found) => {
          if (!alive || !ENDED.has(found.state)) return
          setJob(null)
          jobRef.current = null
          setNote(probeText(tag, found.state, found.result as ProbeResult | null))
          onRead()
        },
        () => {},
      )
    }, PROBE_POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [job, tag, onRead])

  // A read still waiting when the tab goes is cancelled, so no phone runs it later.
  useEffect(
    () => () => {
      if (jobRef.current) void cancelNfcJob(jobRef.current).catch(() => null)
    },
    [],
  )

  async function start() {
    setNote(null)
    try {
      const made = await createNfcJob({ kind: 'read', ttl_s: 600 })
      jobRef.current = made.id
      setJob(made.id)
    } catch (cause) {
      setNote(message(cause))
    }
  }

  async function stop() {
    const id = jobRef.current
    jobRef.current = null
    setJob(null)
    setNote('Stopped. Nothing was read.')
    if (id) await cancelNfcJob(id).catch(() => null)
  }

  if (tag.kind === 'bambu_mifare') return <span className="text-muted-foreground">MIFARE Classic</span>
  const parts = [tag.chip, tag.max_ndef_bytes != null ? `${tag.max_ndef_bytes} bytes` : null].filter(Boolean)
  const known = parts.length > 0 || tag.writable != null
  return (
    <div className="flex flex-col items-start gap-1">
      {known ? (
        <span aria-label={`Chip of ${keyOf(tag)}`} className="tabular-nums">
          {parts.join(' · ')}
          {tag.writable === false && <span className="text-warn">{parts.length > 0 ? ', read-only' : 'Read-only'}</span>}
        </span>
      ) : job ? (
        <span role="status" className="text-muted-foreground">
          Open Scan on the phone, tap Arm, then hold this tag.
        </span>
      ) : (
        <span className="text-muted-foreground">Not read yet</span>
      )}
      {!known &&
        (job ? (
          <Button type="button" size="xs" variant="ghost" onClick={() => void stop()}>
            Stop
          </Button>
        ) : (
          <Button type="button" size="xs" variant="outline" aria-label={`Read the chip of ${keyOf(tag)}`} onClick={() => void start()}>
            Read chip
          </Button>
        ))}
      {note && <span className="text-warn">{note}</span>}
    </div>
  )
}

/** The query box's keys (#9487): the tag's kind, and whether it is on a spool. */
const TAG_FIELDS: QueryField[] = [
  { key: 'kind', label: 'Kind', values: fixed(KINDS.map((one) => ({ value: one.id, label: one.name }))) },
  {
    key: 'show',
    label: 'Show',
    values: fixed([
      { value: 'bound', label: 'On a spool' },
      { value: 'unbound', label: 'Not on a spool' },
    ]),
  },
]
const TAG_KEYS = new Set(TAG_FIELDS.map((field) => field.key))

/** A tag's key as a person finds it printed: the UID, else the tray UUID. */
const keyOf = (tag: Pick<TagRow, 'tag_uid' | 'tray_uuid'>) => tag.tag_uid ?? tag.tray_uuid ?? ''

/**
 * #6262 — the Tags tab: every RFID tag the spools have had, the spool each is on now, since
 * when, and whether it was taken over from another spool. A row opens the tag's history,
 * newest first, and the raw dump of a tag that has one (#8271). The kind and bound filters are in the URL, and so is the search (#7151):
 * `q=` finds a tag by its UID or tray UUID, as a reader prints it, or by its spool's number. The query box
 * holds all three (#9487: `kind:`, `show:bound` or `show:unbound`, and the free text).
 */
export function TagsTab() {
  const [params, setParams] = useSearchParams()
  const kind = params.get('kind') ?? ''
  const shown = SHOWN.find((one) => one === params.get('show')) ?? 'all'
  const search = params.get('q') ?? ''
  const [tags, setTags] = useState<TagRow[] | null>(null)
  // Spool numbers by id: read each time a history opens (a row already carries its spool's number).
  const [numbers, setNumbers] = useState<Map<string, number> | null>(null)
  const asked = useRef(0)
  const historyRef = useRef<HTMLElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<TagDetail | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setTags(await listTags({ includeUnbound: true }))
      setError(null)
    } catch (cause) {
      setError(message(cause))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const box = useQueryText(params.toString(), writeQueryText([['kind', kind], ['show', shown === 'all' ? '' : shown]], search, TAG_KEYS))
  /** The box's text as the URL's `q`, `kind` and `show`; a kind or show it does not know (a half-typed one) filters nothing. */
  const onText = (text: string) => {
    const { values, free } = readQueryText(text, TAG_KEYS)
    const typedKind = values.get('kind')?.at(-1) ?? ''
    const typedShow = values.get('show')?.at(-1) ?? ''
    const next = new URLSearchParams(params)
    const put = (key: string, value: string) => (value ? next.set(key, value) : next.delete(key))
    put('q', free.trim())
    put('kind', typedKind === kind || KINDS.some((one) => one.id === typedKind) ? typedKind : '')
    put('show', typedShow === 'bound' || typedShow === 'unbound' ? typedShow : '')
    box.typed(text, next.toString())
    setParams(next, { replace: true })
  }

  const rows = useMemo(() => {
    const tokens = parseSearch(search)
    const found = (tag: TagRow) =>
      matchesSearch({ number: tag.binding ? tag.spool_number : null, texts: [], hexes: [], tags: [tag.tag_uid, tag.tray_uuid].filter((key): key is string => !!key) }, tokens)
    return (tags ?? []).filter((tag) => (!kind || tag.kind === kind) && (shown === 'all' || (shown === 'bound') === (tag.binding != null)) && found(tag))
  }, [tags, kind, shown, search])

  useEffect(() => {
    if (open) historyRef.current?.focus()
  }, [open])

  async function openHistory(tag: TagRow) {
    const mine = ++asked.current
    setHistoryError(null)
    try {
      const detail = await getTag(tag.id)
      // A history the numbers cannot name still lists its spools, as "Spool".
      // Read at each opening: a spool made since is named too.
      const known = await listSpools({ includeArchived: true }).then((spools) => new Map(spools.map((spool) => [spool.id, spool.number])), () => numbers)
      if (mine !== asked.current) return
      if (known) setNumbers(known)
      setOpen(detail)
    } catch (cause) {
      if (mine !== asked.current) return
      setOpen(null)
      setHistoryError(message(cause))
    }
  }

  const spoolLink = (id: string, number: number | null | undefined, deleted = false) => (
    <EntityLink to={filamentLinks.spool(id)} deleted={deleted} className="font-medium">
      {number == null ? 'Spool' : `#${number}`}
    </EntityLink>
  )

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <ScanQueryBox label="Search tags" placeholder="Search: tag UID, tray UUID, #87, or key:value" value={box.text} fields={TAG_FIELDS} onChange={onText} className="w-full sm:w-96" />
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {!tags && !error && <p className="text-[13px] text-muted-foreground">Loading tags…</p>}
      {tags && (
        <div className="overflow-x-auto rounded-md border">
          <table aria-label="Tags" className="w-full text-left text-[13px]">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th scope="col" className={TH}>Tag</th>
                <th scope="col" className={TH}>Kind</th>
                <th scope="col" className={TH}>Chip</th>
                <th scope="col" className={TH}>Spool</th>
                <th scope="col" className={TH}>Bound since</th>
                <th scope="col" className={TH}>Taken over</th>
                <th scope="col" className={TH}>
                  <span className="sr-only">History</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((tag) => (
                <tr key={tag.id} data-tag={tag.id} className="border-t">
                  <td className={`${TD} font-mono text-[12px]`}>{keyOf(tag)}</td>
                  <td className={TD}>{kindName(tag.kind)}</td>
                  <td className={TD}>
                    <ChipCell tag={tag} onRead={load} />
                  </td>
                  <td className={TD}>
                    {tag.binding ? spoolLink(tag.binding.spool_id, tag.spool_number) : <span className="text-muted-foreground">Not on a spool</span>}
                  </td>
                  <td className={TD}>
                    {tag.binding ? <time dateTime={tag.binding.bound_at}>{when(tag.binding.bound_at)}</time> : ''}
                  </td>
                  <td className={TD}>{tag.binding ? (tag.binding.override ? 'Yes' : 'No') : ''}</td>
                  <td className={`${TD} text-right`}>
                    <Button type="button" size="xs" variant="outline" aria-label={`History of ${keyOf(tag)}`} onClick={() => void openHistory(tag)}>
                      History
                    </Button>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr className="border-t">
                  <td colSpan={7} className="px-2 py-3 text-muted-foreground">
                    No tags match. A spool&apos;s page binds a tag to it.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {historyError && (
        <p role="alert" className="text-[13px] text-warn">
          {historyError}
        </p>
      )}
      {open && (
        <section ref={historyRef} tabIndex={-1} aria-label="Tag history" className="flex flex-col gap-2 rounded-md border p-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold tracking-tight">History of {keyOf(open)}</h2>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                // An answer still on its way must not reopen what was just closed.
                asked.current += 1
                setOpen(null)
              }}
            >
              Close
            </Button>
          </div>
          <ul className="flex flex-col gap-1 text-[13px]">
            {(open.history ?? []).map((binding) => (
              <li key={binding.id} className="flex flex-wrap items-baseline gap-x-2">
                {/* A spool missing from the read of every spool (archived too) is gone (R-6869-5). */}
                {spoolLink(binding.spool_id, numbers?.get(binding.spool_id), numbers != null && !numbers.has(binding.spool_id))}
                <span className="text-muted-foreground">
                  <time dateTime={binding.bound_at}>{when(binding.bound_at)}</time>
                  {' to '}
                  {binding.unbound_at ? <time dateTime={binding.unbound_at}>{when(binding.unbound_at)}</time> : 'now'}
                </span>
                {binding.override && <span className="text-muted-foreground">Taken over</span>}
                {binding.reason && <span>{binding.reason}</span>}
              </li>
            ))}
          </ul>
          {/* #8271: the raw dump a complete read stored, as hex. */}
          {open.raw_blob && <TagDumpView key={open.id} tagId={open.id} tagKey={keyOf(open)} />}
        </section>
      )}
    </div>
  )
}
